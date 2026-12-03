// Private IPC driver for the synthetic continuity crash tests. No network.
import { openSyntheticContinuityLedger } from "./synthetic-continuity-ledger.mjs";
const [directory, configurationSha256, faultName] = process.argv.slice(2);
let ledger;
try {
  ledger = openSyntheticContinuityLedger({
    directory,
    configurationSha256,
    fault: faultName === "none" ? null : faultName,
  });
  process.send({ phase: "ready", scope: ledger.scope });
} catch {
  process.send({ phase: "unavailable" });
  process.disconnect();
}
let chain = Promise.resolve();
process.on("message", (message) => {
  if (message === "release-continuity-hold") return;
  chain = chain
    .then(async () => {
      if (message?.method === "close") {
        await ledger.close();
        process.send({ phase: "closed" });
        process.disconnect();
        return;
      }
      if (
        !["inspect", "reserve", "confirm", "revoke"].includes(message?.method)
      )
        throw Error("fixture command");
      const result =
        message.method === "inspect"
          ? await ledger.inspect()
          : await ledger[message.method](message.command, message.evidence);
      process.send({ phase: "result", result });
    })
    .catch(() => {
      process.send({ phase: "error" });
    });
});
