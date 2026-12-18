import { query } from '../config/db.js';
import { env } from '../config/env.js';
import { logger } from './logger.js';
import { deviceConnected } from './realtime.js';

/**
 * Mobile push via Expo's push service (https://exp.host). No server key is needed here: Expo forwards to FCM/APNs
 * using the credentials stored on the EAS project. Failures never break the caller — push is best-effort.
 */
const TOKEN_RE = /^Expo(nent)?PushToken\[[A-Za-z0-9_-]+\]$/;

export const isPushToken = (t: string) => TOKEN_RE.test(t);

/** Chat settings of one iPhone (lib/push.ts in the app). Anything not set counts as on. */
export interface PushPrefs {
  notifyPrivate?: boolean; notifyGroups?: boolean; notifyActivity?: boolean; preview?: boolean; msgSound?: boolean; callSound?: boolean;
}
interface IosNotification {
  /** What it is about; decides which of the phone's settings apply. `service`: security alerts, missed calls: always shown. */
  kind: 'private' | 'group' | 'activity' | 'call' | 'service';
  title: string;
  body: string;
  /** Answer / Decline buttons */
  categoryId?: string;
  /** Kept together in the notification list */
  threadId?: string;
  /** Takes the place of the earlier one with the same id */
  collapseId?: string;
  /** Goes into the list without lighting up the screen */
  quiet?: boolean;
}

export interface PushMessage {
  /** Read by the app (lib/push-task, and CallPushReceiver for calls). Never use the keys `title` or `message` here: Expo would show it as it is. */
  data: { type: string } & Record<string, unknown>;
  /** iOS only: what its notification says. Left out → iOS devices get nothing. */
  visible?: IosNotification;
  /** Seconds it may wait for a phone that is off or offline. */
  ttl?: number;
  /** Leave out devices with the app open right now: they got it over their live connection. */
  skipOpen?: boolean;
}

export async function saveToken(userId: string, token: string, platform: 'android' | 'ios', prefs?: PushPrefs) {
  await query(
    `INSERT INTO push_tokens (token, user_id, platform, prefs) VALUES ($1, $2, $3, $4)
     ON CONFLICT (token) DO UPDATE SET user_id = EXCLUDED.user_id, platform = EXCLUDED.platform, prefs = EXCLUDED.prefs, last_seen_at = now()`,
    [token, userId, platform, prefs ? JSON.stringify(prefs) : null],
  );
}

export async function removeToken(userId: string, token: string) {
  await query('DELETE FROM push_tokens WHERE token = $1 AND user_id = $2', [token, userId]);
}

/** The notification an iPhone shows, following that phone's own settings. Null: switched off there. */
function forIphone(v: IosNotification, prefs: PushPrefs | null) {
  const on = (k: keyof PushPrefs) => prefs?.[k] !== false;
  const { kind, quiet, ...rest } = v;
  if ((kind === 'private' && !on('notifyPrivate')) || (kind === 'group' && !on('notifyGroups')) || (kind === 'activity' && !on('notifyActivity'))) return null;
  const chat = kind === 'private' || kind === 'group';
  const out = chat && !on('preview') ? { ...rest, title: 'MinyMask', body: 'New message' } : rest;
  if (quiet) return { ...out, interruptionLevel: 'passive' };
  // call_ring.caf is in the app (modules/ios-sounds); time-sensitive: also shown at once in Focus
  if (kind === 'call') return { ...out, ...(on('callSound') ? { sound: 'call_ring.caf' } : null), interruptionLevel: 'time-sensitive' };
  return { ...out, ...(chat && !on('msgSound') ? null : { sound: 'default' }) };
}

/**
 * Send to every device of these people. Tokens Expo reports as DeviceNotRegistered are dropped.
 *
 * Android gets the data only ("headless"): the app builds the notification itself, and what goes through Google is just
 * ids (for a call also the caller's name and photo), never the text of a message. iOS can't do that, so it gets `visible`.
 */
export async function pushToUsers(userIds: string[], msg: PushMessage) {
  if (!userIds.length) return;
  try {
    const { rows } = await query<{ token: string; user_id: string; platform: string; prefs: PushPrefs | null }>('SELECT token, user_id, platform, prefs FROM push_tokens WHERE user_id = ANY($1::uuid[])', [userIds]);
    const to = msg.skipOpen ? rows.filter((r) => !deviceConnected(r.user_id, r.token)) : rows;
    const messages = to.map((r) => ({
      to: r.token,
      data: msg.data,
      ttl: msg.ttl,
      priority: 'high',
      ...(r.platform === 'ios' ? (msg.visible ? forIphone(msg.visible, r.prefs) : null) : { contentAvailable: true }),
    })).filter((m) => 'title' in m || 'contentAvailable' in m);
    for (let i = 0; i < messages.length; i += 100) await sendBatch(messages.slice(i, i + 100)); // Expo takes 100 at a time
  } catch (err) {
    logger.warn({ err }, 'push send failed');
  }
}
export const pushToUser = (userId: string, msg: PushMessage) => pushToUsers([userId], msg);

async function sendBatch(messages: { to: string }[]) {
  const res = await fetch(env.EXPO_PUSH_URL, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify(messages),
    signal: AbortSignal.timeout(8000),
  });
  const out = (await res.json().catch(() => null)) as { data?: { status: string; message?: string; details?: { error?: string } }[] } | null;
  const tickets = out?.data ?? [];
  const dead = tickets.map((t, i) => (t.details?.error === 'DeviceNotRegistered' ? messages[i]?.to : null)).filter(Boolean);
  if (dead.length) await query('DELETE FROM push_tokens WHERE token = ANY($1)', [dead]);
  // Anything else (wrong Firebase key, too big…) would otherwise fail in silence
  const other = tickets.find((t) => t.status === 'error' && t.details?.error !== 'DeviceNotRegistered');
  if (!res.ok || other) logger.warn({ status: res.status, error: other?.details?.error, message: other?.message }, 'push not accepted');
}
