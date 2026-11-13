#!/usr/bin/env python3
"""Disposable Linux VM only: test the fixed-path public ledger API.

Uses no operational data. Does not establish fence, freshness or admission.
"""
import importlib.util
import json
import os
import signal
import sqlite3
import tempfile
import uuid
from pathlib import Path

assert os.geteuid() == 0
module = Path('/tmp/posta_generation_ledger.py')
state = Path('/var/lib/posta-supervisor')
assert module.is_file() and not state.exists() and not state.is_symlink()
spec = importlib.util.spec_from_file_location('posta_generation_ledger', module)
ledger = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ledger)
os.mkdir(state, 0o700)
identity = state.stat()
generation = str(uuid.uuid4())
invocation = '1' * 32
try:
    with tempfile.TemporaryDirectory(prefix='posta-ledger-probe-', dir='/tmp') as temp:
        database = Path(temp) / 'synthetic.sqlite'
        child = os.fork()
        if child == 0:
            try:
                result = ledger.record_generation(generation, invocation)
                assert result == {'recorded': True, 'admission': False, 'ack': False}
                assert (state / 'generation.dirty').is_file()
                with sqlite3.connect(database) as db:
                    db.execute('CREATE TABLE synthetic (x INTEGER)')
                    db.execute('INSERT INTO synthetic VALUES (1)')
                os.kill(os.getpid(), signal.SIGKILL)
            finally:
                os._exit(1)
        _, status = os.waitpid(child, 0)
        assert os.WIFSIGNALED(status) and os.WTERMSIG(status) == signal.SIGKILL
        stored = json.loads((state / 'generation.dirty').read_text())
        assert stored['generation'] == generation and stored['invocation'] == invocation
        try:
            ledger.record_generation(str(uuid.uuid4()), '2' * 32)
        except ledger.LedgerUnavailable:
            refused = True
        else:
            refused = False
        assert refused
        with sqlite3.connect(database) as db:
            assert db.execute('SELECT count(*) FROM synthetic').fetchone()[0] == 1
        print(json.dumps({'fixed_path': True, 'record_before_sqlite': True,
                          'second_generation_refused': True, 'admission': False, 'ack': False}))
finally:
    current = state.stat()
    assert (current.st_dev, current.st_ino) == (identity.st_dev, identity.st_ino)
    assert sorted(p.name for p in state.iterdir()) == ['generation.dirty']
    assert json.loads((state / 'generation.dirty').read_text())['generation'] == generation
    (state / 'generation.dirty').unlink()
    state.rmdir()
    assert not state.exists()
