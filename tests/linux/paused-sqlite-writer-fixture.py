#!/usr/bin/env python3
"""One uncommitted synthetic SQLite write, in a disposable container only."""
import os
import sqlite3
import time
from pathlib import Path

if not Path('/.dockerenv').exists() or Path('/run/posta-paired-fixture-only').read_text() != 'disposable-slice':
    raise SystemExit('fixture unavailable')

path = '/run/posta-sqlite-fixture.sqlite'
with sqlite3.connect(path, timeout=3) as db:
    wal = os.environ.get('POSTA_FIXTURE_WAL') == '1'
    if wal:
        assert db.execute('PRAGMA journal_mode=WAL').fetchone() == ('wal',)
        db.execute('PRAGMA synchronous=FULL')
    db.execute('CREATE TABLE writes(value TEXT NOT NULL)')
    if wal:
        db.execute("INSERT INTO writes VALUES('committed-before-stop')")
        db.commit()
    db.execute('BEGIN IMMEDIATE')
    db.execute("INSERT INTO writes VALUES('must-not-commit')")
    Path('/run/posta-sqlite-writer-ready').write_text(str(os.getpid()))
    while not Path('/run/posta-sqlite-writer-continue').exists():
        time.sleep(.05)
