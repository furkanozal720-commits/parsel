import { onRequest } from './functions/api/[[path]].js';
export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (u.pathname.startsWith('/api/')) {
      const path = u.pathname.slice(5).split('/').filter(Boolean);
      return onRequest({ request: req, env, params: { path } });
    }
    return env.ASSETS.fetch(req);
  }
};
