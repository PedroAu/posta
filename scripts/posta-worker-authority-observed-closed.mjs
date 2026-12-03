#!/usr/bin/env node
import { runOperationalAuthorityObservedWorker } from "../server/intake/operational-authority-observed-peer.mjs";

await runOperationalAuthorityObservedWorker();
