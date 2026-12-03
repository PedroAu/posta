"""Read-only causal observations before kill and after two closed reopen attempts."""
import json
import os
from pathlib import Path
import select
import shutil
import signal
import socket
import sqlite3
import subprocess


def read_tables(path, tables):
    with sqlite3.connect(path.as_uri() + '?mode=ro', uri=True) as db:
        return {table: db.execute(f'SELECT * FROM {table} ORDER BY rowid').fetchall()
                for table in tables}


def snapshot(directory):
    return {
        'main': read_tables(directory / 'main.sqlite', [
            'contacts', 'jobs', 'suppressions', 'intake_subscription_epochs',
            'intake_consent_audit', 'intake_replay_applied',
            'posta_freshness_head', 'posta_freshness_log']),
        'spool': read_tables(directory / 'spool.sqlite', [
            'intake_spool_intents', 'intake_candidate_receipt_order',
            'intake_spool_conflicts', 'posta_freshness_head', 'posta_freshness_log']),
        'authority': read_tables(directory / 'authority.sqlite', ['main_authority', 'state', 'log']),
    }


def main():
    child = Path(__file__).resolve().parents[1] / 'helpers/ingress-bound-recovery-crash-child.mjs'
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
        assert select.select([writer.stdout], [], [], 30)[0]
        info = json.loads(writer.stdout.readline())
        directory = Path(info['directory']).resolve()
        assert directory.name.startswith('posta-async-coordinator-')
        assert info['point'] == 'before-spool-reserve'
        # Observe from separate connections while the writer is still alive.
        # These committed observations establish the boundary independently
        # of the marker's name and the later reopen assertions.
        before = snapshot(directory)
        assert len(before['main']['intake_replay_applied']) == 1
        assert len(before['main']['intake_consent_audit']) == 1
        assert len(before['main']['suppressions']) == 1
        head = before['main']['posta_freshness_head'][0]
        remote = before['authority']['main_authority'][0]
        assert head[1] == remote[2] == '1'
        assert head[2] == remote[1]
        assert head[3] == remote[3]
        assert remote[0] == 'CONFIRMED' and remote[4] is None
        assert len(before['main']['posta_freshness_log']) == 1
        intents = before['spool']['intake_spool_intents']
        assert len(intents) == 1 and intents[0][-1] == 'pending'
        assert before['spool']['intake_candidate_receipt_order'] == [(1, intents[0][0])]
        barriers = before['spool']['intake_spool_conflicts']
        assert len(barriers) == 1 and barriers[0][1] == 'POSTA_INTERNAL_REPLAY_BARRIER_V1'
        assert all(row[2] != 'replay-spool' for row in before['authority']['log'])
        os.kill(writer.pid, signal.SIGKILL)
        writer.communicate(timeout=10)
        assert writer.returncode == -signal.SIGKILL
        assert snapshot(directory) == before
        for _ in range(2):
            reopened = subprocess.run(['node', str(child), 'reopen', json.dumps(info)],
                                      env=env, capture_output=True, text=True, timeout=60)
            assert reopened.returncode == 0, reopened.stderr
            outcome = json.loads(reopened.stdout)
            assert outcome['reopenDenied'] is True and outcome['spoolPending'] is True
            assert outcome['persistedBarrier'] is True and outcome['duplicateEffects'] is False
            assert all(outcome[key] is False for key in ['clean', 'ack', 'send'])
            assert snapshot(directory) == before
        print(json.dumps({'passed': True, 'mainCommitObservedBeforeKill': True,
                          'mainConfirmationObservedBeforeKill': True,
                          'spoolPendingBeforeKill': True, 'spoolReserveNotForwarded': True,
                          'persistentBarrier': True, 'unchangedAfterTwoNewProcesses': True,
                          'crossProcessExclusionProved': False,
                          'reconciliationPerformed': False, 'ack': False, 'send': False}))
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
