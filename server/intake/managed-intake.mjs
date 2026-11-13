// Reserved entry point for the managed coordinator described in ADR-013/015.
// No production authority, file-identity verifier or non-revocable fence has
// been implemented. Refuse before inspecting configuration, opening files or
// invoking any caller-supplied value. In particular, no flag or injected fake
// may turn the partial spool primitives into an operational intake.
//
// The lower-level primitives remain experimental and directly importable;
// this closed entry point does not itself enforce exclusive use of the future
// coordinator and must not be connected to HTTP, workers or service startup.
export function openManagedIntake() {
  throw new Error("managed intake unavailable");
}
