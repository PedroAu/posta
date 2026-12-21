"""Structural lint shared by the S4b-3a custody tests (not a test module: discovery skips it).

Risk 3 of the S4b design: the supervisor must never READ the writer end of the
handoff pair (it would steal the writer's frames). This is a structural lint over
the source text of the two supervisor modules. It catches ACCIDENTAL reads and the
regressions listed in the test mutants; it is NOT a sandbox and NOT a security
boundary (Python can always be written to evade a static check). The runtime
custody tests are what prove behaviour. What it enforces:

* imports: only the allow-listed top-level `import x` statements; no `from x import
  y`, no `import x as y`, no import inside a function or class body;
* every read-like attribute (any name containing `recv`, `read*`, `makefile`,
  `peek`, `splice`, `copy_file_range`, ...) must be an exact (function, receiver
  expression, attribute) entry of the policy;
* `os.read`, `os.readv`, `os.pread`, `os.preadv`, `os.fdopen`, `os.sendfile`,
  `socket.fromfd`, `socket.recv_fds`, `io.open`, `io.FileIO` only at policy sites;
* `open` inside a function only at policy sites; `getattr` only with a literal,
  harmless name; `setattr`, `delattr`, `eval`, `exec`, `compile`, `vars`,
  `globals`, `locals`, `object`, `builtins`, `__builtins__`, `__import__`, every
  dunder attribute (`__dict__`, `__class__`, `__getattribute__`, ...),
  `methodcaller`, `attrgetter` and `sys.modules` are forbidden; no call through a
  computed callee;
* `socket.socket(...)` that adopts a descriptor (`fileno=` or a 4th argument) only
  at the explicit adoption sites;
* call sites: `_serve`, `pump` and `VetoOwner` may be named only at the listed
  (function, call) sites;
* the receivers the allow-list names (`peer_channel`, `channel`, `self.channel`,
  `.control`, `._active`) are bound only by the listed statements;
* no `global`, `nonlocal`, walrus or `match` (a `match` capture rebinds a name
  as a plain string, which the bind rule would not see);
* (S4b-4a, QA P3-3) the factories that feed those receivers are guarded too:
  `_channel` (the veto control pair factory), `listener` (accept() source) and
  `_fd34` (the session's FD34 end) are bound only by the listed statements, and
  an explicit `.__init__` call is allowed only as `super().__init__`;
* (S4b-4a, QA P3-4) the production wiring module (posta_supervisor_owner_ses_session)
  is linted with the same rules, and no call in it may pass a test seam
  (`channel=`, `listener=`, `peercred=`, `material=`, `proc=`) to the modules it builds.
"""
import ast

READ_ATTRS = frozenset({'read', 'readinto', 'readline', 'readlines', 'read1', 'peek', 'makefile', 'readv', 'pread',
                        'preadv', 'fromfd', 'fdopen', 'sendfile', 'splice', 'copy_file_range'})
FORBIDDEN_FUNCTIONS = frozenset({'os.read', 'os.readv', 'os.pread', 'os.preadv', 'os.fdopen', 'os.sendfile',
                                 'os.splice', 'os.copy_file_range', 'socket.fromfd', 'socket.recv_fds',
                                 'socket.fromshare', 'io.open', 'io.FileIO'})
SENSITIVE_NAMES = frozenset({'open'})  # allowed inside a function only at policy sites
FORBIDDEN_NAMES = frozenset({'setattr', 'delattr', 'eval', 'exec', 'compile', 'vars', 'globals', 'locals', 'object',
                             'builtins', '__builtins__', '__import__', 'input'})
FORBIDDEN_ATTRS = frozenset({'methodcaller', 'attrgetter', 'modules', 'getattr', 'setattr', 'delattr', 'eval', 'exec',
                             '__import__', 'builtins',
                             # reads that never name a read method: a file wrapper, or handing the end to
                             # stdin or a child process
                             'SocketIO', 'dup2', 'set_inheritable', 'set_handle_inheritable', 'system', 'popen',
                             'posix_spawn', 'posix_spawnp', 'fork', 'forkpty', 'execv', 'execve', 'execl',
                             'execle', 'execlp', 'execlpe', 'execvp', 'execvpe', 'spawnl', 'spawnle', 'spawnlp',
                             'spawnlpe', 'spawnv', 'spawnve', 'spawnvp', 'spawnvpe'})
GUARDED_SITES = frozenset({'_serve', 'pump', 'VetoOwner'})
BOUND_NAMES = frozenset({'peer_channel', 'channel'})
BOUND_ATTRIBUTES = frozenset({'channel', 'control', '_active', '_channel', 'listener', '_fd34'})
SEAM_KEYWORDS = frozenset({'channel', 'listener', 'peercred', 'material', 'proc'})


def _read_attr(attr):
    return 'recv' in attr.lower() or attr in READ_ATTRS


def _dunder(attr):
    return attr.startswith('__') and attr.endswith('__')


POLICY = {
    'handoff': {
        'imports': {'array', 'json', 'os', 'secrets', 'socket', 'stat', 'struct', 'time'},
        'sites': set(),
        'reads': {('HandoffReceiver._recv', 'self.channel', 'recvmsg'), ('HandoffReceiver._step', 'self', '_recv'),
                  ('LinuxProc.start', 'stream', 'read'), ('LinuxProc.listed', 'stream', 'read')},
        'functions': set(),
        'names': {('LinuxProc.start', 'open'), ('LinuxProc.nonblocking', 'open'), ('LinuxProc.listed', 'open')},
        'adopt': {('HandoffReceiver._on_handoff', 'socket.socket(fileno=descriptor)')},
        'binds': {('HandoffReceiver._accept', 'channel', 'Assign:self.listener.accept()')},
        'attribute_binds': {('HandoffReceiver.__init__', 'self.channel', 'Assign:None'),
                            ('HandoffReceiver.revoke', 'self.channel', 'Assign:None'),
                            ('HandoffReceiver.close', 'self.channel', 'Assign:None'),
                            ('HandoffReceiver._accept', 'self.channel', 'Assign:channel'),
                            ('HandoffReceiver._on_closed', 'self.channel', 'Assign:None'),
                            ('HandoffReceiver.__init__', 'self.listener', 'Assign:(None, listener)'),
                            ('HandoffReceiver.__init__', 'self.listener', 'Assign:listener'),
                            ('HandoffReceiver.close', 'self.listener', 'Assign:None')},
    },
    'veto': {
        'imports': {'array', 'contextlib', 'errno', 'fcntl', 'hashlib', 'hmac', 'json', 'os', 're', 'secrets', 'socket',
                    'stat', 'struct', 'sys', 'threading', 'time'},
        'sites': {('call', 'VetoOwner.run', 'self.pump(attempt, step)'), ('ref', 'WriterBroker.__init__', 'VetoOwner'),
                  ('call', 'WriterBroker.poll', 'self._serve(peer_channel)')},
        'reads': {('AttemptLedger.pin_installation', 'self', 'read'), ('AttemptLedger.scan', 'self', 'read'),
                  ('AttemptLedger.read', 'os', 'read'),
                  ('VetoOwner.pump', 'attempt.control', 'recv'), ('WriterBroker._serve', 'peer_channel', 'recv')},
        'functions': {('AttemptLedger.read', 'os.read')},
        'names': set(),
        'adopt': set(),
        'binds': {('WriterBroker.poll', 'peer_channel', 'Assign:self.listener.accept()'),
                  ('WriterBroker._serve', 'peer_channel', 'arg'), ('VetoOwner.__init__', 'channel', 'arg')},
        'attribute_binds': {('Attempt.__init__', 'self.control', 'Assign:None'),
                            ('Attempt.close', 'self.control', 'Assign:None'),
                            ('VetoOwner.arm', 'attempt.control', 'Assign:self._channel()'),
                            ('VetoOwner.__init__', 'self._active', 'Assign:None'),
                            ('VetoOwner.arm', 'self._active', 'Assign:attempt'),
                            ('VetoOwner._abandon', 'self._active', 'Assign:(None, True, True)'),
                            ('VetoOwner._settle', 'self._active', 'Assign:(None, True)'),
                            ('VetoOwner.__init__', 'self._channel', 'Assign:channel or _seqpacket_pair'),
                            ('WriterBroker.__init__', 'self.listener', 'Assign:(None, listener)'),
                            ('WriterBroker.__init__', 'self.listener', 'Assign:listener'),
                            ('WriterBroker.close', 'self.listener', 'Assign:None')},
    },
    # The production wiring (S4b-4a): it may read only the sender's FD34 end and
    # the pinned anchor and /proc files; the veto control channel is read only by
    # VetoOwner.pump, which the session calls at one site.
    'session': {
        'imports': {'grp', 'hashlib', 'json', 'os', 'pwd', 're', 'secrets', 'select', 'time'},
        'seams': True,
        'sites': {('call', 'OwnerSesWriterSession._pump', 'self.owner.pump(attempt, 0.0)'),
                  ('call', 'OwnerSesWriterSession.__init__',
                   "veto.VetoOwner(installation=installation, arbitration=self.arbitration, ledger=self.ledger, "
                   "supervisor={'bootId': before[0], 'generation': self.generation, 'invocation': before[1]}, "
                   "generation_ok=self._generation_ok, sender_ok=self._sender_ok, "
                   "writer_inactive=self._writer_inactive, writer_proof=self._writer_proof, "
                   "writer_contained=self._writer_contained, coverage=self._coverage, pending=self._pending)")},
        'reads': {('OwnerSesWriterSession._relay_recv', 'self._fd34', 'recv'),
                  ('OwnerSesWriterSession._relay_step', 'self', '_relay_recv'),
                  ('OwnerSesWriterSession._process_start', 'stream', 'read'),
                  ('OwnerSesWriterSession._writer_processes', 'stream', 'read')},
        'functions': set(),
        'names': {('OwnerSesWriterSession._process_start', 'open'), ('OwnerSesWriterSession._writer_processes', 'open')},
        'adopt': set(),
        'binds': set(),
        'attribute_binds': {('OwnerSesWriterSession.__init__', 'self._fd34', 'Assign:None'),
                            ('OwnerSesWriterSession._relay_step', 'self._fd34', 'Assign:self.pair.pair[0]'),
                            ('OwnerSesWriterSession.close', 'self._fd34', 'Assign:None')},
    },
}


def _owner(stack):
    return '.'.join(stack)


def _bind_kind(node, parents):
    """How a Store `node` is bound: 'Assign:<value>' or the statement class name."""
    parent = parents.get(node)
    while isinstance(parent, (ast.Tuple, ast.List, ast.Starred)):
        parent = parents.get(parent)
    if isinstance(parent, ast.Assign):
        return 'Assign:' + ast.unparse(parent.value)
    return type(parent).__name__


def violations(source, kind):
    """Every way `source` (the text of a supervisor module) leaves the policy. Empty means clean."""
    policy = POLICY[kind]
    tree = ast.parse(source)
    parents = {child: node for node in ast.walk(tree) for child in ast.iter_child_nodes(node)}
    found = []

    def getattr_ok(call):
        args = call.args
        return (len(args) in (2, 3) and not call.keywords and not any(isinstance(arg, ast.Starred) for arg in args)
                and isinstance(args[1], ast.Constant) and isinstance(args[1].value, str)
                and not _read_attr(args[1].value) and not _dunder(args[1].value)
                and args[1].value not in FORBIDDEN_ATTRS | GUARDED_SITES | BOUND_ATTRIBUTES)

    def site(owner, node):
        """Guarded identifiers may be named only at the listed (function, call) sites."""
        parent = parents.get(node)
        if isinstance(parent, ast.Call) and parent.func is node:
            key = ('call', owner, ast.unparse(parent))
        else:
            key = ('ref', owner, ast.unparse(node))
        if key not in policy['sites']:
            found.append(('call-site', *key))

    def walk(node, stack):
        for child in ast.iter_child_nodes(node):
            inner = stack
            if isinstance(child, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
                inner = stack + [child.name]
            owner = _owner(stack)
            if isinstance(child, ast.Attribute):
                text = ast.unparse(child)
                if child.attr in GUARDED_SITES:
                    site(owner, child)
                if ((_dunder(child.attr) and child.attr != '__init__') or child.attr in FORBIDDEN_ATTRS
                        or (child.attr == '__init__' and text != 'super().__init__')):
                    found.append(('attribute', owner, text))
                if isinstance(child.ctx, ast.Load):
                    if _read_attr(child.attr):
                        if (owner, ast.unparse(child.value), child.attr) not in policy['reads']:
                            found.append(('read', owner, text))
                    if text in FORBIDDEN_FUNCTIONS and (owner, text) not in policy['functions']:
                        found.append(('function', owner, text))
                elif child.attr in BOUND_ATTRIBUTES:
                    bind = (owner, text, _bind_kind(child, parents))
                    if bind not in policy['attribute_binds']:
                        found.append(('attribute-bind', *bind))
            elif isinstance(child, ast.Name):
                if child.id in GUARDED_SITES:
                    site(owner, child)
                if child.id in FORBIDDEN_NAMES:
                    found.append(('name', owner, child.id))
                if child.id == 'getattr' and isinstance(child.ctx, ast.Load):
                    call = parents.get(child)
                    if not (isinstance(call, ast.Call) and call.func is child and getattr_ok(call)):
                        found.append(('getattr', owner, ast.unparse(call) if call is not None else 'getattr'))
                if isinstance(child.ctx, ast.Load) and child.id in SENSITIVE_NAMES \
                        and (not stack or (owner, child.id) not in policy['names']):
                    found.append(('name', owner, child.id))
                if not isinstance(child.ctx, ast.Load) and child.id in BOUND_NAMES:
                    bind = (owner, child.id, _bind_kind(child, parents))
                    if bind not in policy['binds']:
                        found.append(('bind', *bind))
            elif isinstance(child, ast.arg):
                if child.arg in BOUND_NAMES and (owner, child.arg, 'arg') not in policy['binds']:
                    found.append(('bind', owner, child.arg, 'arg'))
            elif isinstance(child, ast.Call):
                if not isinstance(child.func, (ast.Name, ast.Attribute)):
                    found.append(('computed-callee', owner, ast.unparse(child.func)))
                if policy.get('seams'):
                    for keyword in child.keywords:
                        if keyword.arg is None or keyword.arg in SEAM_KEYWORDS:
                            found.append(('seam', owner, ast.unparse(child.func), str(keyword.arg)))
                if ast.unparse(child.func) == 'socket.socket' and (
                        any(keyword.arg == 'fileno' or keyword.arg is None for keyword in child.keywords)
                        or len(child.args) > 3 or any(isinstance(arg, ast.Starred) for arg in child.args)):
                    if (owner, ast.unparse(child)) not in policy['adopt']:
                        found.append(('adopt', owner, ast.unparse(child)))
            elif isinstance(child, ast.ImportFrom):
                found.append(('import-from', owner, ast.unparse(child)))
            elif isinstance(child, ast.Import):
                if stack or not isinstance(parents.get(child), ast.Module):
                    found.append(('nested-import', owner, ast.unparse(child)))
                for alias in child.names:
                    if alias.asname is not None or alias.name not in policy['imports']:
                        found.append(('import', owner, ast.unparse(child)))
            elif isinstance(child, (ast.Global, ast.Nonlocal, ast.NamedExpr, ast.Match)):
                found.append(('scope', owner, type(child).__name__))
            walk(child, inner)

    walk(tree, [])
    return found
