"""Synthetic fixture composition; no network and no production entry point."""
import json
import os
from pathlib import Path
import sys
from posta_spool_key_issuer_ledger import IssuerLedger, canonical

if os.environ.get('NODE_ENV') != 'test' or len(sys.argv) != 4:
    raise RuntimeError('fixture unavailable')
action, path, value = sys.argv[1:]
if action == 'prepare':
    Path(path).mkdir(mode=0o700)
fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
try:
    with IssuerLedger(fd, os.getuid(), os.getgid(), path) as ledger:
        if action == 'prepare':
            source = json.loads(Path(value).read_bytes())
            prepared = ledger.prepare(canonical(source['intent']), {key: bytes.fromhex(raw) for key, raw in source['materials'].items()})
            body = ledger.begin_dispatch(source['intent']['operationId'])
            print(json.dumps(dict(prepared=prepared, transactionBody=body.decode('utf8'))))
        elif action == 'inspect':
            prepared = ledger.inspect(value)
            assert ledger.begin_dispatch(value) is None
            print(json.dumps(dict(prepared=prepared, redispatched=False)))
        else:
            raise RuntimeError('fixture unavailable')
finally:
    os.close(fd)
