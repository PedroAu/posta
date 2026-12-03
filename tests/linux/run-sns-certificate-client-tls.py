"""FD33 client -> real Python service -> real TLS/RSA, fixture CA and DNS only."""
import http.server,importlib.util,json,os,socket,ssl,subprocess,tempfile,threading,time
from pathlib import Path
from unittest import mock
ROOT=Path(__file__).resolve().parents[2]
def load(name,path):
    spec=importlib.util.spec_from_file_location(name,ROOT/path);module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module);return module
SERVICE=load('certificate_service','scripts/posta-sns-certificate-service.py')
TRANSPORT=load('certificate_transport','scripts/posta_sns_certificate_transport.py')
SESSION=dict(localGeneration='22222222-2222-4222-8222-222222222222',bootId='11111111-1111-4111-8111-111111111111',supervisorInvocationId='2'*32)
original_context=ssl.create_default_context;original_connect=socket.create_connection
results=[]
with tempfile.TemporaryDirectory() as directory:
    root=Path(directory)
    for label in ('good','bad'):
        subprocess.run(['openssl','req','-x509','-newkey','rsa:2048','-nodes','-keyout',str(root/(label+'.key')),'-out',str(root/(label+'.crt')),'-days','1','-subj','/CN=sns.us-east-2.amazonaws.com','-addext','subjectAltName=DNS:sns.us-east-2.amazonaws.com'],check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    for mode in ('good','pin','revoke','bad-session','untrusted-ca','bad-url','eof-cache'):
        calls=[]
        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                calls.append(self.path)
                if mode=='revoke':time.sleep(.2)
                body=(root/'signing.pem').read_bytes();self.send_response(200);self.send_header('Content-Length',str(len(body)));self.end_headers()
                try:self.wfile.write(body)
                except OSError:pass
            def log_message(self,*_args):pass
        server=http.server.HTTPServer(('127.0.0.1',0),Handler)
        tls=ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER);tls.load_cert_chain(root/'good.crt',root/'good.key');server.socket=tls.wrap_socket(server.socket,server_side=True)
        worker=threading.Thread(target=server.serve_forever,daemon=True);worker.start()
        left,right=socket.socketpair();left.setblocking(False);os.dup2(left.fileno(),33,inheritable=True)
        child=subprocess.Popen(['node',str(ROOT/'tests/helpers/sns-certificate-client-child.mjs'),str(root),mode],pass_fds=(33,),env={**os.environ,'NODE_ENV':'test'},stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
        os.close(33);left.close()
        try:
            first=child.stdout.readline()
            if not first:raise RuntimeError(child.stderr.read()[-2500:])
            ready=json.loads(first);assert ready['ready']
            context=original_context(cafile=str(root/('bad.crt' if mode=='untrusted-ca' else 'good.crt')))
            def connect(_address,*args,**kwargs):return original_connect(('127.0.0.1',server.server_port),*args,**kwargs)
            canonical=SERVICE._canonical;service_fd=right.detach();eof_timer=None
            def close_stream():
                try:
                    stream=socket.socket(fileno=os.dup(service_fd));stream.shutdown(socket.SHUT_RDWR);stream.close()
                except OSError:pass
            def encode(value):
                if mode=='bad-session' and 'status' in value:value=dict(value,session=dict(SESSION,supervisorInvocationId='3'*32))
                if mode=='bad-url' and 'status' in value:value=dict(value,url=value['url']+'?unexpected')
                if mode=='eof-cache' and 'status' in value:
                    timer=threading.Timer(.5,close_stream);timer.daemon=True;timer.start()
                return canonical(value)
            with mock.patch.object(TRANSPORT.ssl,'create_default_context',return_value=context),mock.patch.object(socket,'create_connection',side_effect=connect),mock.patch.object(SERVICE,'_canonical',side_effect=encode):
                try:SERVICE.run_session(service_fd,SESSION,ready['config'],TRANSPORT)
                except (RuntimeError,OSError):pass
            stdout,stderr=child.communicate(timeout=20)
            if child.returncode:raise RuntimeError(stderr[-2500:])
            outcome=json.loads(stdout);assert outcome['passed']
            if mode=='good':assert len(calls)==1
            results.append(outcome)
        finally:
            if child.poll() is None:child.kill();child.communicate()
            right.close();server.shutdown();server.server_close();worker.join(3)
print(json.dumps(dict(cases=results,realTLS=True,realRSA=True,realFD33=True,fixtureCA=True,fixtureDNS=True,productionPeerAuthenticated=False,ack=False,send=False)))
