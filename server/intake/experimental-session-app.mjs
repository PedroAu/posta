// Session-only application slice for a separately authenticated test process.
// No database, provider or fallback application is opened by this module.
import express from 'express';
import { assertExperimentalSessionPeerClient } from './experimental-session-peer.mjs';

export function createExperimentalSessionOnlyApp(peer) {
  assertExperimentalSessionPeerClient(peer);
  const app = express();
  app.disable('x-powered-by');
  app.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  app.get('/api/session', async (req, res) => {
    try {
      assertExperimentalSessionPeerClient(peer);
      const token = (req.headers.cookie || '').split(';').map(item => item.trim()).find(item => item.startsWith('posta_session='))?.split('=')[1] || '';
      const user = await peer.resolveSession(/^[a-f0-9]{64}$/.test(token) ? token : '');
      assertExperimentalSessionPeerClient(peer);
      return res.json({ user, demoAvailable: false, registrationAvailable: false });
    } catch { return res.status(503).json({ error: 'Sessão indisponível.' }); }
  });
  // All not-yet-migrated routes remain unavailable, including login/logout.
  app.use((_req, res) => res.status(503).json({ error: 'Operação indisponível.' }));
  return app;
}
