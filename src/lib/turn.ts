// TURN relay for calls. Two phones on mobile data (carrier-grade NAT) or strict Wi-Fi usually can't reach each other
// directly; without a relay those calls stay on "Connecting…" and fail.
import { env } from '../config/env.js';
import { logger } from './logger.js';

export type IceServer = { urls: string | string[]; username?: string; credential?: string };
const urlsOf = (s: IceServer) => (Array.isArray(s.urls) ? s.urls : [s.urls]);
export const hasRelay = (list: IceServer[]) => list.some((s) => urlsOf(s).some((u) => /^turns?:/.test(u)));

let cached: { servers: IceServer[]; until: number } | null = null;
let failedUntil = 0;
let loading: Promise<IceServer[]> | null = null;

/** Cloudflare Realtime TURN: exchange the server-side key for short-lived credentials (24 h), cached for 12 h. */
async function cloudflareTurn(): Promise<IceServer[]> {
  if (!env.CLOUDFLARE_TURN_KEY_ID || !env.CLOUDFLARE_TURN_API_TOKEN) return [];
  if (cached && cached.until > Date.now()) return cached.servers;
  if (failedUntil > Date.now()) return [];
  loading ??= fetchCredentials().finally(() => { loading = null; });
  return loading;
}

async function fetchCredentials(): Promise<IceServer[]> {
  try {
    const r = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${env.CLOUDFLARE_TURN_KEY_ID!.trim()}/credentials/generate-ice-servers`, {
      method: 'POST',
      headers: { authorization: `Bearer ${env.CLOUDFLARE_TURN_API_TOKEN!.trim()}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ttl: 86_400 }),
      signal: AbortSignal.timeout(5_000), // both sides wait for this before they can connect
    });
    if (!r.ok) throw new Error(`Cloudflare TURN ${r.status}: ${(await r.text()).slice(0, 200)}`);
    const data = (await r.json()) as { iceServers?: IceServer | IceServer[] };
    const list = Array.isArray(data.iceServers) ? data.iceServers : data.iceServers ? [data.iceServers] : [];
    // Browsers block port 53; drop those URLs so ICE doesn't waste time on them
    const servers = list.map((s) => ({ ...s, urls: urlsOf(s).filter((u) => !/:53(\?|$)/.test(u)) })).filter((s) => s.urls.length);
    if (!hasRelay(servers)) throw new Error('Cloudflare TURN answered without a relay');
    cached = { servers, until: Date.now() + 12 * 3_600_000 };
    return servers;
  } catch (err) {
    failedUntil = Date.now() + 15_000; // don't make every call wait for an answer that isn't coming
    logger.error({ err }, 'Could not get Cloudflare TURN credentials — calls fall back to STUN only');
    return [];
  }
}

/** Every relay that's set up: Cloudflare's and/or a fixed one (TURN_URLS). Empty = direct connections only. */
export async function turnServers(): Promise<IceServer[]> {
  const servers = [...(await cloudflareTurn())];
  if (env.TURN_URLS) servers.push({ urls: env.TURN_URLS.split(',').map((u) => u.trim()), username: env.TURN_USERNAME, credential: env.TURN_CREDENTIAL });
  return servers;
}
