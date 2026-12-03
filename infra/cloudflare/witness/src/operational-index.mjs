import { DurableObject } from "cloudflare:workers";
import {
  createOperationalWitnessDurableObject,
  createOperationalWitnessRouter,
} from "./operational-witness-runtime.mjs";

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

export class PostaOperationalAdministrativeWitness extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    try { this.runtime = createOperationalWitnessDurableObject(ctx, env); }
    catch { this.runtime = null; }
  }

  fetch(request) {
    if (!this.runtime) {
      try { this.runtime = createOperationalWitnessDurableObject(this.ctx, this.env); }
      catch { return unavailable(); }
    }
    return this.runtime ? this.runtime.fetch(request) : unavailable();
  }
}

export default {
  fetch(request, env) {
    return createOperationalWitnessRouter(env).fetch(request);
  },
};
