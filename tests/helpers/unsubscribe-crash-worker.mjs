// Disposable receiver and coordinator. The test parent terminates this process
// after the ordered SQLite transaction but before the synthetic authority reply.
import { once } from "node:events";
import { createExperimentalIntakeServer } from "../../server/intake/receiver.mjs";
import { privateIntakeFixture } from "./private-intake-fixture.mjs";

const [dir, genesis] = process.argv.slice(2);
const fixture = privateIntakeFixture({
  ordered: true,
  authorityFactory(_genesis, authority) {
    return { ...authority, async confirm(request) {
      if (request.operationType !== "intent") return authority.confirm(request);
      process.send({ phase: "committed", operationId: request.operationId });
      return new Promise(() => {});
    } };
  },
}, { dir, genesis: JSON.parse(genesis) });
const receiver = createExperimentalIntakeServer({ coordinator: fixture.coordinator, headersTimeoutMs: 2000, bodyTimeoutMs: 2000 });
receiver.listen(0, "127.0.0.1");
await once(receiver, "listening");
process.send({ phase: "listening", port: receiver.address().port });
