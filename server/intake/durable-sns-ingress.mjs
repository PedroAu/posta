// Durable SNS processing boundary. It reuses the private coordinator's strict
// signature verification, idempotent spool persistence, journal authority and
// global fence. The public result is intentionally not a transport ACK: queue
// deletion remains closed until recovery/source coverage has its own trusted
// disposition capability.
import { types } from "node:util";
import { capturePlainData } from "../plain-data.mjs";
import {
  claimPrivateConfirmedIntakePersistence,
  consumePrivateConfirmedIntakePersistence,
} from "./private-async-spool.mjs";
import { notificationEvidence } from "./coordinator-core.mjs";
import { SNS_SQS_ENVELOPE_BYTES } from "./sns-size-limits.mjs";
import { parseStrictJson } from "./strict-json.mjs";

const unavailable = () => new Error("durable SNS ingress unavailable");
const durableOutcomes = new WeakMap();
const durableCapabilities = new WeakMap();

export function createDurableSnsIngress(input) {
  let coordinator;
  try {
    const captured = capturePlainData(input, ["coordinator"]);
    if (Object.keys(captured).length !== 1) throw unavailable();
    coordinator = captured.coordinator;
  } catch {
    throw unavailable();
  }
  if (
    !coordinator ||
    types.isProxy(coordinator) ||
    typeof coordinator.submitSns !== "function"
  ) {
    throw unavailable();
  }

  let busy = false;
  let closed = false;
  let ingress;

  const assertOpen = () => {
    if (closed || busy) throw unavailable();
  };

  ingress = Object.freeze({
    async submitBody(body) {
      assertOpen();
      if (
        !(body instanceof Uint8Array) ||
        body.byteLength < 1 ||
        body.byteLength > SNS_SQS_ENVELOPE_BYTES
      ) {
        throw unavailable();
      }

      busy = true;
      try {
        // Strict parsing and notificationEvidence snapshot all signed fields
        // before the coordinator performs any asynchronous verification.
        const parsed = parseStrictJson(Buffer.from(body), {
          maxBytes: SNS_SQS_ENVELOPE_BYTES,
        });
        const { copy } = notificationEvidence(parsed);
        const result = await coordinator.submitSns(copy);
        if (closed) throw unavailable();

        const capability = claimPrivateConfirmedIntakePersistence(
          coordinator,
          result,
        );
        const confirmed = consumePrivateConfirmedIntakePersistence(
          capability,
          coordinator,
          "sns",
        );
        if (
          confirmed.persistenceConfirmed !== true ||
          confirmed.authorityAndFenceConfirmedAtCommit !== true ||
          confirmed.authorityAndFenceCurrent !== false ||
          confirmed.recoveryValidated !== false ||
          confirmed.clean !== false ||
          confirmed.httpAcknowledgementPermitted !== false ||
          confirmed.deletePermitted !== false
        ) {
          throw unavailable();
        }

        durableOutcomes.set(confirmed, Object.freeze({
          ingress,
          status: confirmed.status,
          assertOpen: () => {
            if (closed) throw unavailable();
          },
        }));
        return confirmed;
      } catch {
        // Invalid signature/identity, conflict, quarantine, uncertain commit,
        // authority loss and shutdown all retain the source message.
        throw new Error("durable SNS ingress requires reconciliation");
      } finally {
        busy = false;
      }
    },
    close() {
      closed = true;
    },
    status() {
      return Object.freeze({
        closed,
        busy,
        clean: false,
        deletePermitted: false,
      });
    },
  });
  return ingress;
}

// Private one-shot handoff for the SQS disposition state machine. The
// capability attests only confirmed processing persistence. It never carries a
// receipt handle and cannot authorize DeleteMessage.
export function claimDurableSnsPersistence(ingress, outcome) {
  const state =
    outcome && typeof outcome === "object"
      ? durableOutcomes.get(outcome)
      : undefined;
  if (!state || state.ingress !== ingress) throw unavailable();
  durableOutcomes.delete(outcome);
  state.assertOpen();
  const capability = Object.freeze(Object.create(null));
  durableCapabilities.set(capability, state);
  return capability;
}

export function consumeDurableSnsPersistence(capability, ingress) {
  const state =
    capability && typeof capability === "object"
      ? durableCapabilities.get(capability)
      : undefined;
  durableCapabilities.delete(capability);
  if (!state || state.ingress !== ingress) throw unavailable();
  state.assertOpen();
  return Object.freeze({
    status: state.status,
    persistenceConfirmed: true,
    authorityAndFenceConfirmedAtCommit: true,
    authorityAndFenceCurrent: false,
    recoveryValidated: false,
    clean: false,
    deletePermitted: false,
  });
}
