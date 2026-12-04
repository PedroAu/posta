import importlib.util, json, os, socket, threading
from types import SimpleNamespace

def load(name,path):
 s=importlib.util.spec_from_file_location(name,path); m=importlib.util.module_from_spec(s); s.loader.exec_module(m); return m
p=load('pair','/workspace/scripts/posta_supervisor_spool_closed_pair.py')
m=load('monitor','/workspace/scripts/posta_supervisor_spool_closed_monitor.py')
b=p.SupervisorSpoolClosedPair.__new__(p.SupervisorSpoolClosedPair)
b.closed=False; b.owner=('synthetic-owner',); b.generation='original-generation'
e=[x for _ in range(2) for x in socket.socketpair()]
for s in e:s.setblocking(False);s.setsockopt(socket.SOL_SOCKET,socket.SO_PASSCRED,1)
b.identities=tuple((os.fstat(s.fileno()).st_dev,os.fstat(s.fileno()).st_ino) for s in e)
b._receipt=p._OriginalPairReceipt(b.owner,b.generation,e,b.identities)
e[1].close();e[3].close();b._receipt.phase='handoff'
v=SimpleNamespace(closed_pair=b,closed_generation='other-generation',verified_spool_peers=lambda:{'spoolAuthority':(123,1000,1000),'spoolWitness':(124,1000,1000)})
profile=SimpleNamespace(spool_closed_pair=b,spool_closed_verifier=v);b.profile=profile
monitor=m.SpoolClosedPeerMonitor(profile=profile,pair=b,channels={'spoolAuthority':e[0],'spoolWitness':e[2]},generation='other-generation',stop=threading.Event())
first=monitor._fresh()
b.closed=True
second=monitor._fresh()
print(json.dumps({'scope':'unit-interface-only-no-topology-or-probe','crossGenerationMonitorConstructed':monitor.generation!=b.generation,'freshAcceptedCrossGeneration':bool(first),'freshAcceptedClosedPair':bool(second),'runtimeSelected':False}))
monitor.close()
