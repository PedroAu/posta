// Zero-argument production surface. It issues only an opaque, pinned writable
// spool context; it does not expose paths, DB handles, keys or work methods.
export {
	consumeOperationalWritableCoordinatorContext,
	loadOperationalWritableCoordinatorContext,
	operationalWritableCoordinatorContextIdentity,
} from "./operational-writable-coordinator-context-engine.mjs";
