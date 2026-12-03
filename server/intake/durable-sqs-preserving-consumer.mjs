// Private SQS processing state machine for the pre-Recovery-V2 phase. It can
// receive and durably persist a signed SNS envelope, but intentionally cannot
// see a receipt handle or call DeleteMessage. Transport redrive/DLQ remains an
// SQS concern; processing conflict/quarantine blocks this consumer separately.
import { types } from "node:util";
import { capturePlainData } from "../plain-data.mjs";
import {
  claimDurableSnsPersistence,
  consumeDurableSnsPersistence,
} from "./durable-sns-ingress.mjs";

const unavailable = () => new Error("durable SQS disposition unavailable");

function bodies(response) {
  if (
    !response ||
    typeof response !== "object" ||
    types.isProxy(response) ||
    Object.getPrototypeOf(response) !== null &&
      Object.getPrototypeOf(response) !== Object.prototype
  ) {
    throw unavailable();
  }
  const responseDescriptors = Object.getOwnPropertyDescriptors(response);
  if (
    Reflect.ownKeys(responseDescriptors).length !== 1 ||
    !("value" in (responseDescriptors.Messages ?? {}))
  ) {
    throw unavailable();
  }
  const messages = responseDescriptors.Messages.value;
  if (!Array.isArray(messages) || types.isProxy(messages) || messages.length > 1) {
    throw unavailable();
  }
  return messages.map((message) => {
    if (
      !message ||
      typeof message !== "object" ||
      types.isProxy(message) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(message))
    ) {
      throw unavailable();
    }
    const descriptors = Object.getOwnPropertyDescriptors(message);
    if (
      Reflect.ownKeys(descriptors).length !== 1 ||
      !("value" in (descriptors.Body ?? {})) ||
      typeof descriptors.Body.value !== "string"
    ) {
      // In particular, ReceiptHandle is not accepted across this boundary.
      throw unavailable();
    }
    return descriptors.Body.value;
  });
}

export function createDurableSqsPreservingConsumer(input) {
  let source;
  let ingress;
  try {
    const captured = capturePlainData(input, ["source", "ingress"]);
    if (Object.keys(captured).length !== 2) throw unavailable();
    source = captured.source;
    ingress = captured.ingress;
  } catch {
    throw unavailable();
  }
  if (
    !source ||
    types.isProxy(source) ||
    typeof source.receive !== "function" ||
    typeof source.closeAndWait !== "function" ||
    !ingress ||
    types.isProxy(ingress) ||
    typeof ingress.submitBody !== "function"
  ) {
    throw unavailable();
  }

  let phase = "IDLE";
  let closed = false;
  let uncertain = false;
  let active;
  let shutdown;

  const consumer = Object.freeze({
    pollOnce() {
      if (closed || uncertain || active || phase !== "IDLE") throw unavailable();
      phase = "RECEIVING";
      active = (async () => {
        try {
          const response = await source.receive({
            maxNumberOfMessages: 1,
            waitTimeSeconds: 0,
            visibilityTimeout: 30,
          });
          if (closed) throw unavailable();
          const messages = bodies(response);
          if (messages.length === 0) {
            phase = "IDLE";
            return Object.freeze({
              status: "empty",
              clean: false,
              deletePermitted: false,
            });
          }

          phase = "PERSISTING";
          const outcome = await ingress.submitBody(Buffer.from(messages[0]));
          if (closed) throw unavailable();
          const capability = claimDurableSnsPersistence(ingress, outcome);
          const persisted = consumeDurableSnsPersistence(capability, ingress);
          if (
            persisted.persistenceConfirmed !== true ||
            persisted.authorityAndFenceConfirmedAtCommit !== true ||
            persisted.authorityAndFenceCurrent !== false ||
            persisted.recoveryValidated !== false ||
            persisted.clean !== false ||
            persisted.deletePermitted !== false
          ) {
            throw unavailable();
          }

          // Recovery V2 has no final capability yet. Preserve the provider
          // message and let visibility/redrive policy handle its transport
          // lifecycle instead of conflating it with processing quarantine.
          phase = "PRESERVED_RECOVERY_BLOCKED";
          return Object.freeze({
            status: persisted.status,
            persistenceConfirmed: true,
            authorityAndFenceConfirmedAtCommit: true,
            authorityAndFenceCurrent: false,
            recoveryValidated: false,
            disposition: "preserved",
            clean: false,
            deletePermitted: false,
          });
        } catch {
          uncertain = true;
          phase = "PROCESSING_BLOCKED";
          throw new Error("durable SQS disposition requires reconciliation");
        } finally {
          active = undefined;
        }
      })();
      return active;
    },
    closeAndWait() {
      if (shutdown) return shutdown;
      closed = true;
      phase = "STOPPING";
      let sourceClose;
      try {
        sourceClose = Promise.resolve(source.closeAndWait());
      } catch {
        sourceClose = Promise.reject(unavailable());
      }
      shutdown = (async () => {
        const [work, sourceResult] = await Promise.allSettled([
          active ?? Promise.resolve(),
          sourceClose,
        ]);
        if (
          work.status === "rejected" ||
          sourceResult.status !== "fulfilled" ||
          sourceResult.value?.closed !== true ||
          sourceResult.value.clean !== false ||
          sourceResult.value.deletePermitted !== false ||
          typeof sourceResult.value.uncertain !== "boolean"
        ) {
          uncertain = true;
        } else {
          uncertain ||= sourceResult.value.uncertain;
        }
        phase = "CLOSED";
        return Object.freeze({
          closed: true,
          uncertain,
          clean: false,
          deletePermitted: false,
        });
      })();
      return shutdown;
    },
    status() {
      return Object.freeze({
        phase,
        closed,
        uncertain,
        clean: false,
        deletePermitted: false,
      });
    },
  });
  return consumer;
}
