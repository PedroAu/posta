import copy
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import ssl
import tempfile
import time
import types
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module
MODULE = load("witness_service", ROOT / "scripts/posta-witness-observe-service.py")
CORE = load("witness_service_core", ROOT / "scripts/posta-witness-observe-unix.py")

class Stream:
    def __init__(self, data, fragment=4096, receive=None):
        self.data = data
        self.fragment = fragment
        self.timeouts = []
        self.receive = receive
    def settimeout(self, value):
        self.timeouts.append(value)
    def recv(self, size):
        if self.receive: self.receive()
        size = min(size, self.fragment)
        part, self.data = self.data[:size], self.data[size:]
        return part


def response(body=b'{"ok":true}', headers=None):
    extra = headers or [b"Content-Length: " + str(len(body)).encode()]
    return b"HTTP/1.1 200 OK\r\nContent-Type: application/json; charset=utf-8\r\n" + b"\r\n".join(extra) + b"\r\n\r\n" + body


def unix_config():
    return {"protocol": CORE.PROTOCOL, "installationId": "install", "generationId": "generation", "epochId": "epoch", "coordinatorUid": os.geteuid()+100, "coordinatorGid": os.getegid()+100, "observerUid": os.geteuid(), "observerGid": os.getegid(), "socketPath": CORE.SOCKET_PATH}


def config():
    common = {"version": 1, "protocol": MODULE.PROTOCOL, **{k: unix_config()[k] for k in ("installationId", "generationId", "epochId")}}
    for index, kind in enumerate(("main", "dlq")):
        common[kind] = {"hostname": kind + ".example.test", "dialerUid": os.geteuid()+200+index, "dialerGid": os.getegid()+200+index, "operationId": str(index+1)*64, "rootVersion": "7", "bindingDigest": str(index+3)*64, **{key + "Sha256": "a"*64 for key in MODULE.MATERIALS}}
    return common


class WitnessObserveServiceTest(unittest.TestCase):
    def test_http_content_length_fragmentation_and_empty_tail(self):
        for fragment in (1, 7, 4096):
            stream = Stream(response(), fragment)
            self.assertEqual(MODULE.read_http_response(stream, time.monotonic()+1), b'{"ok":true}')
            self.assertTrue(all(0 < value <= 1 for value in stream.timeouts))

    def test_http_chunked_is_bounded_and_decoded_once(self):
        wire = response(b'5\r\n{"ok"\r\n6\r\n:true}\r\n0\r\n\r\n', [b"Transfer-Encoding: chunked"])
        self.assertEqual(MODULE.read_http_response(Stream(wire, 2), time.monotonic()+1), b'{"ok":true}')

    def test_http_ambiguous_encoding_status_and_headers_are_rejected(self):
        cases = [
            response(headers=[b"Content-Length: 11", b"Transfer-Encoding: chunked"]),
            response(headers=[b"Content-Length: 11", b"content-length: 11"]),
            response(headers=[b"Content-Length: 11", b"Content-Encoding: gzip"]),
            response(headers=[b"Content-Length: 011"]),
            response(headers=[b"Transfer-Encoding: gzip, chunked"]),
            response().replace(b"200 OK", b"302 Found"),
            response().replace(b"application/json", b"text/html"),
            response().replace(b"Content-Length", b" Content-Length"),
            response().replace(b"Content-Length", b"Bad\x00Name"),
            response(headers=[]).replace(b"Content-Length: 11\r\n", b""),
        ]
        for data in cases:
            with self.subTest(data=data[:80]), self.assertRaises(RuntimeError):
                MODULE.read_http_response(Stream(data), time.monotonic()+1)

    def test_http_truncation_extra_body_trailers_and_extensions_fail(self):
        cases = [response()[:-1], response()+b"extra", response(b'1\r\nx\r\n0\r\nX: y\r\n\r\n', [b"Transfer-Encoding: chunked"]), response(b'1;extension=x\r\nx\r\n0\r\n\r\n', [b"Transfer-Encoding: chunked"])]
        for data in cases:
            with self.subTest(data=data[-32:]), self.assertRaises(RuntimeError):
                MODULE.read_http_response(Stream(data), time.monotonic()+1)

    def test_http_size_caps_apply_to_header_body_chunks_and_wire(self):
        cases = [response(headers=[b"Content-Length: 32769"]), response(headers=[b"X: " + b"a"*MODULE.MAX_HEADERS]), response(b'8001\r\n', [b"Transfer-Encoding: chunked"]), response((b'1\r\nx\r\n'*4096)+b'0\r\n\r\n', [b"Transfer-Encoding: chunked"])]
        for data in cases:
            with self.subTest(size=len(data)), self.assertRaises(RuntimeError):
                MODULE.read_http_response(Stream(data), time.monotonic()+1)

    def test_absolute_deadline_is_not_reset_by_each_received_byte(self):
        now = [10.0]
        def tick(): now[0] += .11
        stream = Stream(response(), 1, tick)
        with mock.patch.object(MODULE.time, "monotonic", side_effect=lambda: now[0]), self.assertRaises(RuntimeError):
            MODULE.read_http_response(stream, 10.5)
        self.assertLess(len(stream.timeouts), 8)

    def test_backend_config_is_exact_and_prevents_cross_kind_identity_or_destination(self):
        valid = config()
        self.assertEqual(MODULE.capture_config(CORE, valid, unix_config()), valid)
        changes = [lambda c: c.update(extra=True), lambda c: c.update(epochId="other"), lambda c: c.update(version=True), lambda c: c["main"].update(hostname="https://main.example.test"), lambda c: c["main"].update(hostname="main.example.test\r\nSecret: x"), lambda c: c["dlq"].update(hostname=c["main"]["hostname"]), lambda c: c["dlq"].update(dialerUid=c["main"]["dialerUid"]), lambda c: c["main"].update(dialerUid=unix_config()["observerUid"]), lambda c: c["main"].update(rootVersion="07"), lambda c: c["main"].update(clientSecretSha256="invalid")]
        for change in changes:
            value = copy.deepcopy(valid)
            change(value)
            with self.assertRaises((RuntimeError, TypeError)):
                MODULE.capture_config(CORE, value, unix_config())

    def test_regular_credential_rejects_symlink_hardlink_and_writable_file(self):
        with tempfile.TemporaryDirectory() as root, mock.patch.object(MODULE, "trusted_parents"):
            path = Path(root)/"credential"
            path.write_bytes(b"fixed")
            path.chmod(0o400)
            self.assertEqual(MODULE.read_fixed(str(path), 16)[0], b"fixed")
            path.chmod(0o600)
            with self.assertRaises(RuntimeError): MODULE.read_fixed(str(path),16)
            path.chmod(0o400)
            alias=Path(root)/"alias"
            alias.symlink_to(path)
            with self.assertRaises((RuntimeError,OSError)): MODULE.read_fixed(str(alias),16)
            alias.unlink()
            os.link(path,alias)
            with self.assertRaises(RuntimeError): MODULE.read_fixed(str(path),16)

    def test_invalid_request_closes_backend_before_network_and_never_retries(self):
        view=types.SimpleNamespace(revalidate=lambda:None, config=config())
        backend=MODULE.ObserverBackend(CORE,view)
        with mock.patch.object(MODULE.socket,"socket") as create:
            with self.assertRaisesRegex(RuntimeError,"^witness observer unavailable$"):
                backend.observe({"kind":"main","url":"https://injected.invalid"},time.monotonic()+1)
            self.assertTrue(backend.closed)
            with self.assertRaises(RuntimeError): backend.observe({},time.monotonic()+1)
            create.assert_not_called()

    def test_expired_budget_closes_before_credential_or_socket_io(self):
        view=types.SimpleNamespace(revalidate=mock.Mock())
        backend=MODULE.ObserverBackend(CORE,view)
        with mock.patch.object(MODULE.socket,"socket") as create, self.assertRaises(RuntimeError):
            backend.observe({},time.monotonic()-1)
        view.revalidate.assert_not_called()
        create.assert_not_called()

    def test_main_fails_before_secret_io_without_the_fixed_production_role(self):
        with mock.patch.object(MODULE,"load_core") as loader, self.assertRaises(RuntimeError):
            MODULE.main()
        loader.assert_not_called()

    def test_listener_requires_exact_systemd_descriptor_identity(self):
        with mock.patch.dict(os.environ,{"LISTEN_PID":str(os.getpid()),"LISTEN_FDS":"2","LISTEN_FDNAMES":"witness-observe"}), mock.patch.object(MODULE.socket,"socket") as create, self.assertRaises(RuntimeError):
            MODULE.listener_from_systemd(CORE,unix_config())
        create.assert_not_called()

    def test_credential_view_pins_all_material_and_rejects_changed_generation(self):
        selected=config()
        material={}
        for index,kind in enumerate(("main","dlq")):
            item=selected[kind]
            plan={"format":1,"operationId":item["operationId"],"kind":kind,"previous":{},"pending":{**{k:selected[k] for k in ("installationId","generationId","epochId")},"rootVersion":item["rootVersion"],"bindingDigest":item["bindingDigest"]},"barrier":{},"clean":False,"admission":False,"ack":False,"send":False}
            pins={"authorityDomainId":"domain","objectId":kind+"-object","witnessId":kind+"-witness","observerKeyId":str(index+5)*64}
            raw={"plan":json.dumps(plan).encode(),"pins":json.dumps(pins).encode(),"ca":b"synthetic-ca","clientId":(str(index+1)*32+".access").encode(),"clientSecret":(str(index+3)*64).encode()}
            for key,(suffix,_) in MODULE.MATERIALS.items():
                item[key+"Sha256"]=hashlib.sha256(raw[key]).hexdigest()
                material[f"{MODULE.DIRECTORY}/posta-witness-{kind}-{suffix}"]=raw[key]
        material[CORE.OBSERVER_CONFIG_PATH]=CORE.canonical(unix_config())
        material[f"{MODULE.DIRECTORY}/posta-witness-observe-backend.json"]=CORE.canonical(selected)
        fake_context=types.SimpleNamespace(check_hostname=True,verify_mode=ssl.CERT_REQUIRED,load_verify_locations=lambda **_:None,set_alpn_protocols=lambda _:None)
        with mock.patch.object(MODULE,"read_fixed",side_effect=lambda path,limit:(material[path],("pin",))), mock.patch.object(MODULE.CredentialView,"revalidate"), mock.patch.object(MODULE.ssl,"SSLContext",return_value=fake_context):
            view=MODULE.CredentialView(CORE)
            self.assertEqual(len(view.pins),12)
            self.assertEqual(view.material["dlq"]["pins"]["witnessId"],"dlq-witness")
            material[f"{MODULE.DIRECTORY}/posta-witness-main-client-secret"]=b"wrong"
            with self.assertRaises(RuntimeError): MODULE.CredentialView(CORE)

if __name__ == "__main__": unittest.main()
