// Internal orchestration for the reviewed V2 protocol. This module does not
// supply a real fence or authorize deployment: a trusted composition must hold
// exclusive authority across the callback and its asynchronous completion.
// It is not currently wired to the application or the provider.
export function createV2SendFlow({ maintenance, withSendFence, send }) {
  if (!maintenance || typeof maintenance.claimWorker !== "function" || typeof maintenance.claimSesTest !== "function" || typeof maintenance.markStarted !== "function" || typeof maintenance.deliveryJob !== "function" || typeof maintenance.openSendSection !== "function" || typeof maintenance.assertSendSection !== "function" || typeof maintenance.closeSendSection !== "function" || typeof maintenance.finish !== "function" || typeof withSendFence !== "function" || typeof send !== "function") {
    throw new Error("Composição de envio indisponível.");
  }

  async function execute(claim, tenant) {
    let active = true;
    let entered = false;
    let completed = false;
    let recorded;
    let section;
    function closeSection() {
      if (section) {
        const current = section;
        section = undefined;
        maintenance.closeSendSection(current);
      }
    }
    try {
      const inside = async (capability) => {
        // A lock implementation that retains a callback cannot start a later
        // send after the guard has returned; duplicate entry is refused too.
        if (!active || entered) throw new Error("Guarda de envio indisponível.");
        entered = true;
        section = maintenance.openSendSection(capability);
        const attempt = claim(section);
        try {
          maintenance.assertSendSection(section, attempt);
          maintenance.markStarted(attempt, section);
        } catch (error) {
          // This is safe only because no provider call has been made. If this
          // commit fails, leave the original error unresolved and do not send.
          try { maintenance.finish(attempt, "not_started", undefined, section); }
          catch { throw new Error("Tentativa requer reconciliação."); }
          throw error;
        }
        // markStarted is a local transition, not proof of fencing. If the
        // authority changed while it ran, keep prepared for reconciliation.
        maintenance.assertSendSection(section, attempt);
        let providerId;
        try {
          providerId = await send(maintenance.deliveryJob(attempt, section));
        } catch {
          // The provider may have accepted the message before the error.
          // Never infer not_started or retry after entering the adapter.
          if (!active) throw new Error("Tentativa requer reconciliação.");
          maintenance.assertSendSection(section, attempt);
          maintenance.finish(attempt, "uncertain", undefined, section);
          maintenance.assertSendSection(section, attempt);
          recorded = { status: "uncertain" };
          completed = true;
          return recorded;
        }
        // A failed or uncertain result commit must not be followed by another
        // mutation: the accepted commit may already have succeeded.
        if (!active) throw new Error("Tentativa requer reconciliação.");
        maintenance.assertSendSection(section, attempt);
        maintenance.finish(attempt, "accepted", providerId, section);
        maintenance.assertSendSection(section, attempt);
        recorded = { status: "accepted" };
        completed = true;
        return recorded;
      };
      await withSendFence((capability) => {
        const pending = inside(capability);
        // A broken guard may drop the returned promise. Do not let its later
        // rejection become unhandled; it must never be treated as success.
        pending.catch(() => {});
        return pending;
      }, tenant);
      if (!entered || !completed) throw new Error("Guarda de envio indisponível.");
      return recorded;
    } finally {
      active = false;
      closeSection();
    }
  }

  return Object.freeze({
    worker(token, job) { return execute((section) => maintenance.claimWorker(token, job, section), job.tenant); },
    sesTest(token, request, work, input) { return execute((section) => maintenance.claimSesTest(token, request, work, input, section), request.tenant); },
  });
}
