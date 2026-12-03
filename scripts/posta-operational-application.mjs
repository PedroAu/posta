import { createOperationalApplication } from "../server/operational-application.mjs";
import {
	loadOperationalDomainApplicationChannel,
	closeOperationalDomainChannel,
} from "../server/intake/operational-domain-channel.mjs";

const channel = loadOperationalDomainApplicationChannel();
const app = createOperationalApplication({
	channel,
	appUrl: process.env.APP_URL ?? "http://127.0.0.1:4311",
});
const server = app.listen(4311, "127.0.0.1");
const stop = () => {
	closeOperationalDomainChannel(channel);
	server.close();
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
server.once("error", () => {
	process.exitCode = 1;
	stop();
});
