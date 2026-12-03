// Public production-only entrypoints. No path, FD, callback or client is
// accepted from callers; the authenticated launcher fixes inherited FDs.
import {
	loadOperationalClosedCoordinatorPeersCapability,
	runOperationalClosedPeer,
} from "./operational-closed-peer-engine.mjs";

export function loadOperationalClosedCoordinatorPeers() {
	return loadOperationalClosedCoordinatorPeersCapability();
}

export function runOperationalClosedReceiverPeer() {
	return runOperationalClosedPeer("receiver", "POSTA_CLOSED_RECEIVER_FD");
}

export function runOperationalClosedWorkerPeer() {
	return runOperationalClosedPeer("worker", "POSTA_CLOSED_WORKER_FD");
}
