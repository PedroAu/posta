// Separate synthetic HTTP process. It imports no SQLite or provider modules.
import { createExperimentalSessionPeerClient } from '../../server/intake/experimental-session-peer.mjs';
import { createExperimentalSessionOnlyApp } from '../../server/intake/experimental-session-app.mjs';

const sessionFd = process.env.POSTA_SESSION_CHANNEL_FD ?? process.env.FIXTURE_SESSION_FD;
if (process.env.NODE_ENV !== 'test' || !/^[1-9][0-9]*$/.test(sessionFd ?? '')) throw new Error('fixture unavailable');
if (process.moduleLoadList.some(name => /sqlite/i.test(name))) throw new Error('fixture loaded SQLite');
const peer = createExperimentalSessionPeerClient(Number(sessionFd), 1000);
const app = createExperimentalSessionOnlyApp(peer);
const server = app.listen(0, '127.0.0.1', () => process.stdout.write(`port:${server.address().port}\n`));
process.once('SIGTERM', () => { peer.close(); server.close(); });
