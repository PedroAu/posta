#!/usr/bin/env node
import { runOperationalAuthorityObservedPublicReceiver } from "../server/intake/operational-authority-observed-receiver.mjs";

await runOperationalAuthorityObservedPublicReceiver();
