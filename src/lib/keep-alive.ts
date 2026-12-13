import { env, isProd } from '../config/env.js';
import { logger } from './logger.js';

/**
 * Keep-alive for Render's free plan: a web service with no incoming requests for ~15 minutes is put to sleep, and the
 * next visitor waits 30–60 s for it to start again (background jobs stop meanwhile). The API pings its own public
 * `/health` URL every few minutes — the request goes out through Render's router, so it counts as traffic.
 *
 * It can't wake the service once it's asleep (nothing runs then); it starts again with the next real request.
 * Mind the free plan's monthly instance hours: an API that never sleeps uses ~720–744 h of the 750 h per workspace.
 */
export function startKeepAlive() {
  const enabled = env.KEEP_ALIVE ? env.KEEP_ALIVE === 'true' : isProd;
  const base = (env.KEEP_ALIVE_URL ?? env.RENDER_EXTERNAL_URL ?? env.PUBLIC_API_URL).replace(/\/+$/, '');
  if (!enabled) return;
  if (!/^https:\/\//.test(base)) {
    logger.info({ base }, 'Keep-alive off: no public https URL (set KEEP_ALIVE_URL)');
    return;
  }
  const url = `${base}/health`;
  const every = env.KEEP_ALIVE_MINUTES * 60_000;
  const ping = async () => {
    try {
      const res = await fetch(url, { headers: { 'user-agent': 'MinyMask-keep-alive' }, signal: AbortSignal.timeout(20_000) });
      if (!res.ok) logger.warn({ status: res.status }, 'Keep-alive ping got a non-200 answer');
    } catch (err) {
      logger.warn({ err: (err as Error).message }, 'Keep-alive ping failed');
    }
  };
  const timer = setInterval(() => void ping(), every);
  timer.unref();
  logger.info(`Keep-alive: pinging ${url} every ${env.KEEP_ALIVE_MINUTES} min`);
}
