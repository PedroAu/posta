import { fstatSync, readSync } from 'node:fs';

export async function observeClosedE2Pair(role, hold = true) {
  const env = process.env;
  const uid = role === 'coordinator' ? 23101 : 23106;
  if (process.version !== 'v22.23.5' || process.geteuid() !== uid || process.getegid() !== uid ||
      env.POSTA_INTAKE_ROLE !== role || env.SYSTEMD_EXEC_PID !== String(process.pid) ||
      !/^[a-f0-9]{32}$/.test(env.INVOCATION_ID ?? '') ||
      !/^[a-f0-9]{64}$/.test(env.POSTA_CLOSED_E2_PAIR_SHA256 ?? '') ||
      !/^[1-9][0-9]*$/.test(env.POSTA_CLOSED_E2_PEER_PID ?? '') ||
      !/^[0-9]+$/.test(env.POSTA_CLOSED_E2_PEER_STARTTIME ?? '') ||
      !/^[a-f0-9]{32}$/.test(env.POSTA_CLOSED_E2_PEER_INVOCATION ?? '') || !fstatSync(7).isSocket()) {
    throw new Error('CLOSED E2 paired Node boundary unavailable');
  }
  const reserved = role === 'coordinator';
  if (reserved) {
    const fd6 = fstatSync(6);
    const fd7 = fstatSync(7);
    if (!fd6.isSocket() || fd6.ino === fd7.ino || fd6.dev !== fd7.dev ||
        !/^[1-9][0-9]*$/.test(env.POSTA_CLOSED_E2_FD6_PEER_PID ?? '') ||
        !/^[0-9]+$/.test(env.POSTA_CLOSED_E2_FD6_PEER_STARTTIME ?? '') ||
        !/^[a-f0-9]{64}$/.test(env.POSTA_CLOSED_E2_FD6_GENERATION ?? '')) {
      throw new Error('CLOSED E2 reserved FD6 unavailable');
    }
    try {
      readSync(6, Buffer.alloc(1), 0, 1, null);
      throw new Error('CLOSED E2 reserved FD6 received data or closed');
    } catch (error) {
      if (error.code !== 'EAGAIN' && error.code !== 'EWOULDBLOCK') throw error;
    }
  } else if (env.POSTA_CLOSED_E2_FD6_PEER_PID !== undefined) {
    throw new Error('CLOSED E2 application inherited FD6 metadata');
  }
  try {
    readSync(7, Buffer.alloc(1), 0, 1, null);
    throw new Error('CLOSED E2 paired socket closed or received unexpected data');
  } catch (error) {
    if (error.code !== 'EAGAIN' && error.code !== 'EWOULDBLOCK') throw error;
  }
  console.log(JSON.stringify({protocol:'POSTA_CLOSED_E2_PAIRED_OBSERVATION_V1', role, pid:process.pid,
    invocation:env.INVOCATION_ID, pairSha256:env.POSTA_CLOSED_E2_PAIR_SHA256, peerPid:Number(env.POSTA_CLOSED_E2_PEER_PID),
    peerStarttime:Number(env.POSTA_CLOSED_E2_PEER_STARTTIME), peerInvocation:env.POSTA_CLOSED_E2_PEER_INVOCATION,
    fd:7, fd6Reserved:reserved, fd6PeerPid:reserved?Number(env.POSTA_CLOSED_E2_FD6_PEER_PID):null,
    fd6PeerStarttime:reserved?Number(env.POSTA_CLOSED_E2_FD6_PEER_STARTTIME):null,
    fd6Generation:reserved?env.POSTA_CLOSED_E2_FD6_GENERATION:null, domainRequests:false}));
  if (hold) await new Promise(resolve=>setTimeout(resolve,8000));
}
