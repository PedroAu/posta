"""Independent read-only evidence around the fixture's post-commit SIGKILL."""
import json
import os
from pathlib import Path
import select
import shutil
import signal
import socket
import sqlite3
import subprocess


def business_snapshot(directory):
    with sqlite3.connect((directory / 'spool.sqlite').as_uri() + '?mode=ro', uri=True) as db:
        return {
            'intents': db.execute('SELECT * FROM intake_spool_intents ORDER BY id').fetchall(),
            'order': db.execute('SELECT * FROM intake_candidate_receipt_order ORDER BY sequence').fetchall(),
            'conflicts': db.execute('SELECT * FROM intake_spool_conflicts').fetchall(),
        }


def main():
    child = Path(__file__).resolve().parents[1] / 'helpers/ingress-spool-crash-replay-child.mjs'
    left, right = socket.socketpair()
    writer = None
    directory = None
    try:
        left.setblocking(False)
        right.setblocking(False)
        os.dup2(left.fileno(), 32, inheritable=True)
        os.dup2(right.fileno(), 33, inheritable=True)
        env = {**os.environ, 'NODE_ENV': 'test'}
        writer = subprocess.Popen(['node', str(child), 'write'], pass_fds=(32, 33),
                                  env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        assert select.select([writer.stdout], [], [], 30)[0], 'writer did not reach committed marker'
        info = json.loads(writer.stdout.readline())
        directory = Path(info['directory']).resolve()
        assert directory.name.startswith('posta-async-coordinator-')
        assert info['persisted'] is True and info['httpStatus'] == 503
        before = business_snapshot(directory)
        assert len(before['intents']) == len(before['order']) == 1
        assert before['intents'][0][-1] == 'pending'
        assert before['order'][0] == (1, before['intents'][0][0])
        assert before['conflicts'] == []
        assert not (directory / 'main.sqlite').exists(), 'main fixture is intentionally created only after crash'
        os.kill(writer.pid, signal.SIGKILL)
        writer.communicate(timeout=10)
        assert writer.returncode == -signal.SIGKILL
        assert business_snapshot(directory) == before

        # The fixture cannot be used under a production environment; refusal
        # must occur before creating the synthetic replay target or changing spool.
        denied = subprocess.run(['node', str(child), 'replay', json.dumps(info)],
                                env={**env, 'NODE_ENV': 'production'},
                                capture_output=True, text=True, timeout=15)
        assert denied.returncode != 0 and 'fixture only' in denied.stderr
        assert not (directory / 'main.sqlite').exists()
        assert business_snapshot(directory) == before

        replay = subprocess.run(['node', str(child), 'replay', json.dumps(info)], env=env,
                                capture_output=True, text=True, timeout=60)
        assert replay.returncode == 0, replay.stderr
        result = json.loads(replay.stdout)
        assert result == {'reopenedInNewProcess': True, 'duplicate': True,
                          'replayApplied': 1, 'replayAgain': 0,
                          'clean': False, 'ack': False, 'send': False}
        after = business_snapshot(directory)
        assert after['intents'][0][:-1] == before['intents'][0][:-1]
        assert after['intents'][0][-1] == 'applied'
        assert len(after['intents']) == 1 and after['order'] == before['order']
        assert after['conflicts'] == []
        with sqlite3.connect((directory / 'main.sqlite').as_uri() + '?mode=ro', uri=True) as db:
            # Replay preserves the legacy consent evidence column; revocation
            # is represented by status plus the current epoch and its audit.
            assert db.execute('SELECT status,consent FROM contacts').fetchall() == [('unsubscribed', 1)]
            assert db.execute('SELECT current FROM intake_subscription_epochs').fetchall() == [(0,)]
            assert db.execute("SELECT count(*) FROM intake_consent_audit WHERE action='revoke'").fetchone() == (1,)
            assert db.execute('SELECT status FROM jobs').fetchall() == [('suppressed',)]
            assert db.execute('SELECT count(*) FROM suppressions').fetchone() == (1,)
            assert db.execute('SELECT count(*) FROM intake_replay_applied').fetchone() == (1,)
        print(json.dumps({'passed': True, 'postCommitSigkill': True,
                          'businessRowsSurvive': True, 'immutableEnvelopePreserved': True,
                          'productionRefusedBeforeReplay': True,
                          'syntheticReplayEffects': True, 'httpServerTested': False,
                          'commitWindowCrashTested': False, 'ack': False, 'send': False}))
    finally:
        if writer is not None and writer.poll() is None:
            writer.kill()
            writer.communicate(timeout=10)
        left.close()
        right.close()
        os.close(32)
        os.close(33)
        if directory is not None and directory.name.startswith('posta-async-coordinator-'):
            shutil.rmtree(directory)


if __name__ == '__main__':
    main()
