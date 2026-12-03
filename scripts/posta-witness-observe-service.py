#!/usr/bin/python3
"""Single-process V2 observer: fixed Unix ingress and fixed-destination HTTPS.

This service forwards authenticated observations, not authority. The coordinator
independently verifies witness signatures. No AWS/database/email client exists.
"""
import hashlib
import importlib.util
import json
import os
import re
import signal
import socket
import ssl
import stat
import sys
import time
from pathlib import Path

UNIT = "posta-witness-observe.service"
DIRECTORY = f"/run/credentials/{UNIT}"
CORE_PATH = "/opt/posta/libexec/posta-witness-observe-unix.py"
PROTOCOL = "POSTA_WITNESS_OBSERVE_BACKEND_V1"
SOCKETS = {kind: f"/run/posta-authority-egress-v2/{kind}.sock" for kind in ("main", "dlq")}
TAG = {kind: f"posta-witness-egress/{kind}/v1\0".encode("ascii") for kind in SOCKETS}
HASH = re.compile(r"[a-f0-9]{64}\Z")
HOST = re.compile(r"(?=.{1,253}\Z)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?\Z")
CLIENT_ID = re.compile(r"[a-f0-9]{32}\.access\Z")
CLIENT_SECRET = re.compile(r"(?:[a-fA-F0-9]{64}|cfast_[A-Za-z0-9]{48})\Z")
MAX_BODY = 32_768
MAX_HEADERS = 16_384
MAX_WIRE = 65_536
REQUEST_SECONDS = 30.0
STABLE = ("st_dev", "st_ino", "st_uid", "st_gid", "st_mode", "st_nlink", "st_size", "st_mtime_ns", "st_ctime_ns")
MATERIALS = {"plan": ("plan.json", 16_384), "pins": ("pins.json", 4096), "ca": ("ca.pem", 131_072), "clientId": ("client-id", 128), "clientSecret": ("client-secret", 128)}


def unavailable():
    return RuntimeError("witness observer unavailable")


def require(value):
    if not value:
        raise unavailable()


def identity(info):
    return tuple(getattr(info, key) for key in STABLE)


def trusted_parents(path, credential=False):
    require(os.path.realpath(path) == str(path))
    current = Path(path).parent
    first = True
    while str(current) != "/":
        info = current.lstat()
        require(stat.S_ISDIR(info.st_mode) and not info.st_mode & 0o022)
        require(info.st_uid in ((0, os.geteuid()) if credential and first else (0,)))
        if credential and first:
            require(stat.S_IMODE(info.st_mode) in (0o500, 0o700))
            require(not os.access(current, os.W_OK))
        current = current.parent
        first = False


def read_fixed(path, limit, credential=True):
    trusted_parents(path, credential)
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
    try:
        before = os.fstat(descriptor)
        require(stat.S_ISREG(before.st_mode) and before.st_nlink == 1)
        require(before.st_uid == (os.geteuid() if credential else 0))
        require(before.st_gid in ((0, os.getegid()) if credential else (0,)))
        require(stat.S_IMODE(before.st_mode) == (0o400 if credential else 0o444))
        require(0 < before.st_size <= limit and identity(os.lstat(path)) == identity(before))
        chunks = []
        offset = 0
        while offset < before.st_size:
            chunk = os.pread(descriptor, before.st_size - offset, offset)
            require(chunk)
            chunks.append(chunk)
            offset += len(chunk)
        require(identity(os.fstat(descriptor)) == identity(before) == identity(os.lstat(path)))
        return b"".join(chunks), identity(before)
    finally:
        os.close(descriptor)


def load_core():
    expected, _ = read_fixed(f"{DIRECTORY}/posta-witness-observe-unix-sha256", 64)
    require(HASH.fullmatch(expected.decode("ascii")))
    source, pinned = read_fixed(CORE_PATH, 1024 * 1024, False)
    require(hashlib.sha256(source).hexdigest() == expected.decode("ascii"))
    # Execute the captured bytes, not a second path lookup after verification.
    spec = importlib.util.spec_from_loader("posta_witness_observe_core", loader=None)
    module = importlib.util.module_from_spec(spec)
    exec(compile(source, CORE_PATH, "exec"), module.__dict__)
    require(identity(os.lstat(CORE_PATH)) == pinned)
    return module, pinned


def capture_config(core, value, unix_config):
    require(isinstance(value, dict) and set(value) == {"version", "protocol", "installationId", "generationId", "epochId", "main", "dlq"})
    require(type(value["version"]) is int and value["version"] == 1 and value["protocol"] == PROTOCOL)
    require(all(value[k] == unix_config[k] for k in ("installationId", "generationId", "epochId")))
    fields = {"hostname", "dialerUid", "dialerGid", "operationId", "rootVersion", "bindingDigest", *(key + "Sha256" for key in MATERIALS)}
    for kind in SOCKETS:
        item = value[kind]
        require(isinstance(item, dict) and set(item) == fields)
        require(isinstance(item["hostname"], str) and HOST.fullmatch(item["hostname"]))
        require(all(type(item[k]) is int and item[k] > 1 for k in ("dialerUid", "dialerGid")))
        require(item["dialerUid"] not in (unix_config["observerUid"], unix_config["coordinatorUid"]))
        require(all(isinstance(item[k], str) and HASH.fullmatch(item[k]) for k in ("operationId", "bindingDigest", *(key + "Sha256" for key in MATERIALS))))
        core._counter(item["rootVersion"], positive=True)
    require(value["main"]["hostname"] != value["dlq"]["hostname"])
    require(value["main"]["dialerUid"] != value["dlq"]["dialerUid"])
    return value


class CredentialView:
    def __init__(self, core):
        self.core = core
        self.pins = {}
        unix_path = core.OBSERVER_CONFIG_PATH
        unix_bytes = self.read(unix_path, 4096)
        self.unix = core._validate_config(core.strict_json(unix_bytes), "observer")
        require(core.canonical(self.unix) == unix_bytes)
        raw = self.read(f"{DIRECTORY}/posta-witness-observe-backend.json", 16_384)
        self.config = capture_config(core, core.strict_json(raw), self.unix)
        require(core.canonical(self.config) == raw)
        self.material = {}
        for kind in SOCKETS:
            item = self.config[kind]
            material = {}
            for key, (suffix, limit) in MATERIALS.items():
                data = self.read(f"{DIRECTORY}/posta-witness-{kind}-{suffix}", limit)
                require(hashlib.sha256(data).hexdigest() == item[key + "Sha256"])
                material[key] = data
            material["clientId"] = material["clientId"].decode("ascii")
            material["clientSecret"] = material["clientSecret"].decode("ascii")
            require(CLIENT_ID.fullmatch(material["clientId"]) and CLIENT_SECRET.fullmatch(material["clientSecret"]))
            material["plan"] = core.strict_json(material["plan"])
            material["pins"] = core.strict_json(material["pins"])
            plan = material["plan"]
            require(set(plan) == {"format", "operationId", "kind", "previous", "pending", "barrier", "clean", "admission", "ack", "send"})
            require(type(plan["format"]) is int and plan["format"] == 1 and plan["kind"] == kind and plan["operationId"] == item["operationId"])
            require(all(plan[k] is False for k in ("clean", "admission", "ack", "send")))
            pending = plan["pending"]
            require(isinstance(pending, dict) and all(pending[k] == self.unix[k] for k in ("installationId", "generationId", "epochId")))
            require(pending["rootVersion"] == item["rootVersion"] and pending["bindingDigest"] == item["bindingDigest"])
            pins = material["pins"]
            require(set(pins) == {"authorityDomainId", "objectId", "witnessId", "observerKeyId"})
            require(all(isinstance(pins[k], str) and core.ID_PATTERN.fullmatch(pins[k]) for k in ("authorityDomainId", "objectId", "witnessId")))
            require(isinstance(pins["observerKeyId"], str) and HASH.fullmatch(pins["observerKeyId"]))
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
            context.minimum_version = ssl.TLSVersion.TLSv1_2
            context.load_verify_locations(cadata=material["ca"].decode("ascii"))
            context.set_alpn_protocols(["http/1.1"])
            require(context.check_hostname and context.verify_mode == ssl.CERT_REQUIRED)
            material["context"] = context
            self.material[kind] = material
        for key in ("clientId", "clientSecret"):
            require(self.material["main"][key] != self.material["dlq"][key])
        for key in ("objectId", "witnessId", "observerKeyId"):
            require(self.material["main"]["pins"][key] != self.material["dlq"]["pins"][key])
        self.revalidate()

    def read(self, path, limit):
        data, pinned = read_fixed(path, limit)
        self.pins[path] = pinned
        return data

    def revalidate(self):
        for path, pinned in self.pins.items():
            trusted_parents(path, True)
            require(identity(os.lstat(path)) == pinned)

    def close(self):
        # Python/SSL may retain immutable copies; process exit is the boundary.
        self.material.clear()


def remaining(deadline):
    value = deadline - time.monotonic()
    require(value > 0)
    return value


class ResponseReader:
    def __init__(self, stream, deadline):
        self.stream = stream
        self.deadline = deadline
        self.buffer = bytearray()
        self.total = 0

    def more(self):
        self.stream.settimeout(remaining(self.deadline))
        data = self.stream.recv(min(4096, MAX_WIRE - self.total + 1))
        self.total += len(data)
        require(self.total <= MAX_WIRE)
        self.buffer.extend(data)
        return bool(data)

    def until(self, marker, limit):
        while True:
            end = self.buffer.find(marker)
            if end >= 0:
                end += len(marker)
                require(end <= limit)
                data = bytes(self.buffer[:end])
                del self.buffer[:end]
                return data
            require(len(self.buffer) < limit and self.more())

    def exact(self, count):
        require(0 <= count <= MAX_BODY)
        while len(self.buffer) < count:
            require(self.more())
        data = bytes(self.buffer[:count])
        del self.buffer[:count]
        return data

    def eof(self):
        require(not self.buffer and not self.more())
        remaining(self.deadline)


def read_http_response(stream, deadline):
    reader = ResponseReader(stream, deadline)
    lines = reader.until(b"\r\n\r\n", MAX_HEADERS).split(b"\r\n")
    require(re.fullmatch(rb"HTTP/1\.[01] 200(?: [\x20-\x7e]*)?", lines[0]))
    headers = {}
    for line in lines[1:-2]:
        require(b":" in line and not line.startswith((b" ", b"\t")))
        name, value = line.split(b":", 1)
        require(re.fullmatch(rb"[!#$%&'*+.^_`|~0-9A-Za-z-]+", name))
        name = name.decode("ascii").lower()
        require(name not in headers and all(32 <= byte <= 126 or byte == 9 for byte in value))
        headers[name] = value.strip().decode("ascii")
    require(re.fullmatch(r"application/json(?:\s*;\s*charset=utf-8)?", headers.get("content-type", ""), re.IGNORECASE))
    require("content-encoding" not in headers)
    length, transfer = headers.get("content-length"), headers.get("transfer-encoding")
    require((length is None) != (transfer is None))
    if length is not None:
        require(re.fullmatch(r"[1-9][0-9]{0,4}", length) and int(length) <= MAX_BODY)
        body = reader.exact(int(length))
    else:
        require(transfer.lower() == "chunked")
        chunks = []
        size = 0
        for _ in range(4096):
            line = reader.until(b"\r\n", 64)[:-2]
            require(re.fullmatch(rb"[0-9a-fA-F]{1,8}", line))
            count = int(line, 16)
            if count == 0:
                require(reader.exact(2) == b"\r\n")
                break
            size += count
            require(size <= MAX_BODY)
            chunks.append(reader.exact(count))
            require(reader.exact(2) == b"\r\n")
        else:
            raise unavailable()
        body = b"".join(chunks)
        require(body)
    reader.eof()
    return body


def dialer_identity(kind, unix_config):
    path = SOCKETS[kind]
    parent = Path(path).parent.lstat()
    require(stat.S_ISDIR(parent.st_mode) and parent.st_uid == 0 and parent.st_gid == 0 and stat.S_IMODE(parent.st_mode) == 0o755)
    info = os.lstat(path)
    require(os.path.realpath(path) == path and stat.S_ISSOCK(info.st_mode) and info.st_nlink == 1)
    require(info.st_uid == unix_config["observerUid"] and info.st_gid == unix_config["observerGid"] and stat.S_IMODE(info.st_mode) == 0o600)
    return info.st_dev, info.st_ino


class ObserverBackend:
    def __init__(self, core, view):
        self.core, self.view = core, view
        self.closed = False

    def observe(self, request, deadline):
        stream = None
        try:
            require(not self.closed)
            remaining(deadline)
            self.core.validate_request(request)
            self.view.revalidate()
            kind = request["kind"]
            item = self.view.config[kind]
            material = self.view.material[kind]
            require(request["operationId"] == item["operationId"] and request["expectedRootVersion"] == item["rootVersion"] and request["expectedBindingDigest"] == item["bindingDigest"])
            pinned = dialer_identity(kind, self.view.unix)
            stream = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM | socket.SOCK_CLOEXEC)
            stream.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
            stream.settimeout(remaining(deadline))
            stream.connect(SOCKETS[kind])
            data, peer = bytearray(), None
            while len(data) < len(TAG[kind]):
                chunk, peer = self.core.credentialled_chunk(stream, len(TAG[kind]) - len(data), deadline, item["dialerUid"], item["dialerGid"], peer)
                data.extend(chunk)
            require(bytes(data) == TAG[kind] and dialer_identity(kind, self.view.unix) == pinned)
            stream.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 0)
            stream.settimeout(remaining(deadline))
            stream = material["context"].wrap_socket(stream, server_hostname=item["hostname"])
            require(stream.selected_alpn_protocol() in (None, "http/1.1"))
            body = json.dumps({"format": 1, "request": "observe", "challenge": request["challenge"], "operationId": request["operationId"], "kind": kind, "winner": None, "minimumWitnessVersion": request["minimumWitnessVersion"], "expectedRootVersion": item["rootVersion"], "expectedBindingDigest": item["bindingDigest"]}, separators=(",", ":")).encode("ascii")
            require(len(body) <= 4096)
            headers = (f"POST /v2/witness/observe HTTP/1.1\r\nHost: {item['hostname']}\r\nContent-Type: application/json\r\nAccept: application/json\r\nAccept-Encoding: identity\r\nConnection: close\r\nCF-Access-Client-Id: {material['clientId']}\r\nCF-Access-Client-Secret: {material['clientSecret']}\r\nContent-Length: {len(body)}\r\n\r\n").encode("ascii")
            stream.settimeout(remaining(deadline))
            stream.sendall(headers + body)
            response = self.core.strict_json(read_http_response(stream, deadline))
            result = {"protocol": request["protocol"], "id": request["id"], "op": "observe", "kind": kind, "signedObservation": response}
            self.core.validate_response(result, request)
            observation = response["observation"]
            require(all(observation[k] == value for k, value in material["pins"].items()))
            require(observation["challenge"] == request["challenge"] and observation["request"] == "observe" and observation["operationId"] == item["operationId"])
            state = observation["state"]
            require(state["plan"] == material["plan"] and state["kind"] == kind and state["operationId"] == item["operationId"] and state["state"] == "RESOLVED" and state["winner"] == "PENDING")
            version = self.core._counter(observation["head"]["witnessVersion"], positive=True)
            require(version >= self.core._counter(request["minimumWitnessVersion"]))
            require(all(observation[k] is False for k in ("production", "clean", "admission", "ack", "deletePermitted", "send")))
            require(dialer_identity(kind, self.view.unix) == pinned)
            self.view.revalidate()
            remaining(deadline)
            return result
        except BaseException:
            self.closed = True
            raise unavailable() from None
        finally:
            if stream is not None:
                stream.close()


def listener_from_systemd(core, config):
    require(os.environ.get("LISTEN_PID") == str(os.getpid()) and os.environ.get("LISTEN_FDS") == "1" and os.environ.get("LISTEN_FDNAMES") == "witness-observe")
    listener = socket.socket(fileno=3)
    require(listener.getsockopt(socket.SOL_SOCKET, socket.SO_DOMAIN) == socket.AF_UNIX and listener.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) == socket.SOCK_STREAM and listener.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN) == 1)
    core.validate_listener(listener, config)
    listener.settimeout(1)
    return listener


def main():
    require(sys.platform == "linux" and len(sys.argv) == 1)
    require(os.getuid() == os.geteuid() > 1 and os.getgid() == os.getegid() > 1)
    require(os.environ.get("NODE_ENV") == "production" and os.environ.get("POSTA_PROCESS_ROLE") == "witness-observe-service")
    require(os.environ.get("CREDENTIALS_DIRECTORY") == DIRECTORY and os.environ.get("SYSTEMD_EXEC_PID") == str(os.getpid()))
    require(re.fullmatch(r"[a-f0-9]{32}", os.environ.get("INVOCATION_ID", "")))
    require(not any(name.startswith(("AWS_", "SES_", "SQS_")) or name in ("POSTA_TEST_SLICE", "SSLKEYLOGFILE", "SSL_CERT_FILE", "SSL_CERT_DIR", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy") for name in os.environ))
    core, pinned_core = load_core()
    view = CredentialView(core)
    listener = None
    stopped = False
    def stop(_signum, _frame):
        nonlocal stopped
        stopped = True
        raise unavailable()
    old_signals = {kind: signal.signal(kind, stop) for kind in (signal.SIGTERM, signal.SIGINT)}
    try:
        backend = ObserverBackend(core, view)
        deadline = None
        service = core.WitnessObserveUnixService(view.unix, lambda request: backend.observe(request, deadline))
        listener = listener_from_systemd(core, view.unix)
        while not stopped:
            require(identity(os.lstat(CORE_PATH)) == pinned_core)
            view.revalidate()
            try:
                connection, _ = listener.accept()
            except socket.timeout:
                continue
            try:
                deadline = time.monotonic() + REQUEST_SECONDS
                service.serve_connection(connection)
            finally:
                connection.close()
    finally:
        if listener is not None:
            listener.close()
        view.close()
        for kind, handler in old_signals.items():
            signal.signal(kind, handler)


if __name__ == "__main__":
    try:
        main()
    except BaseException:
        sys.stderr.write("witness observer unavailable\n")
        raise SystemExit(1)
