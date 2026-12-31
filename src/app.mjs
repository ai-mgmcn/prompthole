// Wires everything together: upstream prefixes -> proxy, /api/* -> dashboard API, everything else -> static files.
import { json, HttpError } from './http.mjs';
import { createProxy } from './proxy.mjs';
import { createApi } from './api.mjs';
import { createStatic } from './static.mjs';

export function createApp({ store, config, pool }) {
  const proxy = createProxy(store, { pool, config }), api = createApi({ store, config, pool }), serveStatic = createStatic(config.publicDir);
  return async function handle(req, res) {
    try {
      if (!req.url || !req.url.startsWith('/')) throw new HttpError(400, 'invalid request target');
      const url = new URL(req.url, 'http://x');
      for (const up of store.upstreams.value) {
        const prefix = '/' + up.prefix;
        if (url.pathname === prefix || url.pathname.startsWith(prefix + '/')) {
          const upPath = (url.pathname.slice(prefix.length) || '/') + url.search;
          return await proxy(req, res, prefix, up, upPath);
        }
      }
      if (url.pathname.startsWith('/api/')) return await api(req, res, url);
      if (serveStatic(req, res, url.pathname)) return;
      json(res, 404, { error: 'not found' });
    } catch (e) {
      if (!res.headersSent) { if (e instanceof HttpError) { if (e.status === 413) res.setHeader('connection', 'close'); json(res, e.status, { error: e.message }); } else json(res, 500, { error: 'internal error' }); } else res.end();
    }
  };
}
