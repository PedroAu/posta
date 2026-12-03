// IPC-only driver. The harness signs commands outside this process.
import { openSyntheticContinuityComposition } from "./synthetic-continuity-ledger.mjs";
const [directory, compositionSha256, faultName] = process.argv.slice(2);
const composition = openSyntheticContinuityComposition({
  directory,
  compositionSha256,
  fault: faultName === "none" ? null : faultName,
});
process.send({ phase: "ready", scope: composition.scope });
let chain = Promise.resolve();
process.on("message", (message) => {
  if (message === "release-composition-hold") return;
  if (message === "close-now") {
    void composition.close().then(() => process.send({ phase: "closed" }));
    return;
  }
  chain = chain
    .then(async () => {
      let result;
      if (message.method === "inspect") result = await composition.inspect();
      else if (message.method === "execute")
        result = await composition.execute(
          message.intent,
          message.authorization,
        );
      else if (message.method === "reconcile")
        result = await composition.reconcile(message.attemptId);
      else if (message.method === "revoke")
        result = await composition.revoke(
          message.intent,
          message.authorization,
        );
      else if (message.method === "observe") {
        const observed = await composition.observe(message.request);
        result = Buffer.isBuffer(observed)
          ? observed.toString("base64url")
          : observed;
      } else throw Error("fixture command");
      process.send({ phase: "result", result });
    })
    .catch(() => process.send({ phase: "error" }));
});
