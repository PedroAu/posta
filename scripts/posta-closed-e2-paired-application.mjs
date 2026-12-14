// This selected application holds the authenticated FD7 in CLOSED mode.
import { observeClosedE2Pair } from './posta-closed-e2-paired-observation.mjs';

await observeClosedE2Pair('application');
