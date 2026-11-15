import { DurableObject } from "cloudflare:workers";
import {
	createOperationalV2WitnessDurableObject,
	createOperationalV2WitnessRouter,
} from "./operational-v2-witness-runtime.mjs";

const headers = Object.freeze({
	"cache-control": "no-store",
	"content-type": "application/json; charset=utf-8",
	"referrer-policy": "no-referrer",
	"x-content-type-options": "nosniff",
});
const unavailable = () =>
	new Response('{"error":"unavailable"}', { status: 503, headers });

export class PostaOperationalAdministrativeWitnessV2 extends DurableObject {
	constructor(ctx, env) {
		super(ctx, env);
		try {
			this.runtime = createOperationalV2WitnessDurableObject(ctx, env);
		} catch {
			this.runtime = null;
		}
	}

	fetch(request) {
		return this.runtime ? this.runtime.fetch(request) : unavailable();
	}
}

export default {
	fetch(request, env) {
		return createOperationalV2WitnessRouter(env).fetch(request);
	},
};
