import {
	closeOperationalV2DispatchChannel,
	loadOperationalV2DispatchChannel,
} from "../../server/intake/operational-v2-dispatch-client.mjs";

if (process.argv.length !== 1) throw new Error("channel loader probe unavailable");
const channel = loadOperationalV2DispatchChannel();
for (const phase of ["open", "closed"]) {
	if (phase === "closed") await closeOperationalV2DispatchChannel(channel);
	let refused = false;
	try {
		loadOperationalV2DispatchChannel();
	} catch {
		refused = true;
	}
	if (!refused) throw new Error("channel alias accepted");
}
process.stdout.write("POSTA_AUTHORITY_V2_CHANNEL_LOADER_OK\n");
