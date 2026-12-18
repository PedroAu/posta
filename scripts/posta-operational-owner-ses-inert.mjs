// Policy 11, lote E1: the INERT owner SES sender entry (lab only).
//
// This entry exists so the supervisor can select, measure and keep alive a
// sender process that holds the supervisor-created FD34, without any path
// that could reach SES. It imports nothing: no AWS SDK, no network module,
// no credential reader and no delivery core. It never reads, writes, closes
// or duplicates FD34. The veto until the first write (E2) and the real
// transport (scripts/owner-ses-runtime.mjs) are deliberately absent.
if (
	process.env.POSTA_INTAKE_ROLE !== "owner-ses" ||
	process.env.SYSTEMD_EXEC_PID !== String(process.pid)
) {
	process.stderr.write('{"ownerSes":"unavailable"}\n');
	process.exit(1);
}
const timer = setInterval(() => {}, 1 << 30);
const stop = () => {
	clearInterval(timer);
	process.exitCode = 0;
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
process.stdout.write('{"ownerSes":"inert","send":false}\n');
