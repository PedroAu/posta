"""Closed-profile scope adapter, constructed only from captured modules.

No selection or grant for spool exists here. The selected release must inject a
live verifier of its FD3/29/30/31 and peers; absent or failed verification
closes the session. Module bytes and dependencies must be pinned by the root
supervisor before a profile can select this adapter.
"""


def closed_scope_server(base, spool, wire):
    class ClosedScopeServer(base.OperationScopeServer):
        def __init__(self, **kwargs):
            super().__init__(**kwargs)
            self.mode_required = True
            self.closed_launcher_identity = None
            self.closed_launcher_mode = None
            self.closed_spool_operations = set()

        def _check(self):
            main = super()._check()
            verifier = getattr(self.profile, 'spool_closed_verifier', None)
            if verifier is None or self.peer is None:
                base._fail()
            # This must revalidate the selected process, both helpers, all
            # physical slots, pin and current peer state, not caller values.
            spool_material = verifier.operation_scope_spool_material(self.peer[0])
            if type(spool_material) is not dict or set(spool_material) != {'spoolDev', 'spoolIno'}:
                base._fail()
            identity = dict(main, **spool_material)
            return wire.capture_identity(identity, 'runtime', self.closed_launcher_identity)

        def _send(self, value):
            # Runtime replies, including refusal and main grants, must never
            # bypass the live monitor/structural verifier immediately before
            # transmission. Launcher negotiation occurs before those peers exist.
            if self.mode_phase == 'runtime':
                self._check()
            return super()._send(value)

        def _mode(self, value, *, converged):
            if (set(value) != {'protocol', 'op', 'phase', 'requestId'} or self.scope is not None
                    or value.get('phase') not in ('launcher', 'runtime')):
                base._fail()
            phase = value['phase']
            if phase == 'launcher':
                if self.mode_phase is not None:
                    base._fail()
                identity = wire.capture_identity(self._launcher_identity(), 'launcher')
                self.closed_launcher_identity = identity
            else:
                if not converged or self.mode_phase != 'launcher' or self.closed_launcher_identity is None:
                    base._fail()
                identity = self._check()
            recovery = self.kinds == base.RECOVERY_KINDS
            selected_mode = 'recovery' if recovery else 'normal'
            if phase == 'launcher':
                self.closed_launcher_mode = selected_mode
            elif self.closed_launcher_mode != selected_mode:
                base._fail()
            digest = getattr(self.profile, 'recovery_request_sha256', None)
            if (recovery and not base._hex(digest, 64)) or (not recovery and digest is not None):
                base._fail()
            if any(getattr(self.profile, name, None) is None for name in
                   ('diagnostics_verifier', 'receiver_verifier', 'certificate_verifier')):
                base._fail()
            self.mode_phase = phase
            self._send(dict(value, protocol=wire.V5, mode=selected_mode,
                            recoveryRequestSha256=digest, identity=identity,
                            providerDiagnosticsConfigured=not recovery, ingressConfigured=not recovery,
                            certificateConfigured=not recovery, scopeProfile=wire.PROFILE,
                            spoolRequestProtocol=wire.SPOOL, spoolAdmission='closed'))

        def _request(self, raw, *, converged=True):
            try:
                value = wire.parse_frame(raw)
                if value.get('protocol') != wire.SPOOL:
                    return super()._request(raw, converged=converged)
                request = spool.parse_request(raw, recovery_only=self.kinds == base.RECOVERY_KINDS)
                if (not converged or self.mode_phase != 'runtime' or self.scope is not None
                        or request['op'] != 'begin' or request['requestId'] in self.seen
                        or len(self.seen) >= 65536
                        or request['operationId'] in self.closed_spool_operations
                        or len(self.closed_spool_operations) >= 65536):
                    base._fail()
                self.seen.add(request['requestId'])
                self.closed_spool_operations.add(request['operationId'])
                self._check()
                self._check()
                self._send({'protocol': wire.SPOOL, 'op': 'refuse',
                            'requestId': request['requestId'], 'operationId': request['operationId'],
                            'reason': 'spool-unavailable'})
            except BaseException:
                self.close()
                raise

    return ClosedScopeServer
