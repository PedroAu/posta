import { DurableObject } from "cloudflare:workers";
import {
  createIsolatedWitnessDurableObject,
  createIsolatedWitnessRouter,
} from "./isolated-witness-runtime.mjs";

const headers = Object.freeze({
  "cache-control": "no-store",
  "content-type": "application/json; charset=utf-8",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
});
const unavailable = () => new Response('{"error":"unavailable"}', {
  status: 503,
  headers,
});

export class PostaAdministrativeWitness extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    try {
      this.runtime = createIsolatedWitnessDurableObject(ctx, env);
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
    return createIsolatedWitnessRouter(env).fetch(request);
  },
};
