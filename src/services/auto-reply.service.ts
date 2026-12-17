// ═══════════════════════════════════════════════════════════════
// "AI reply when I'm away" — opt-in, 1:1 chats only.
//  • Someone writes to a person who turned it on. If that person isn't using the app and hasn't read or answered after
//    a short wait, the AI writes one reply in their name. The message is marked is_auto_reply and every client shows
//    a small ✨ ("AI reply") on it.
//  • The AI sees only this chat's recent messages (never other chats, names or ids) and only what the owner can see.
//  • It never answers another AI reply, message requests, groups or blocked people, and stops after a few replies in a
//    row until the owner writes again.
//  • Waiting happens in memory, like presence: a server restart just means no AI reply for those messages.
// ═══════════════════════════════════════════════════════════════
import { one, query } from '../config/db.js';
import { aiChatEnabled, awayPausedFor, awayReply, type AwayTurn } from '../lib/ai-chat.js';
import { logger } from '../lib/logger.js';
import { isUsingApp } from '../lib/realtime.js';
import { messageService } from './message.service.js';
import { getSettings } from './settings.service.js';

const CONTEXT_MESSAGES = 30;
const MAX_IN_A_ROW = 5; // AI replies in one chat without the owner writing in between
const KEEP_TRYING_MS = 15 * 60_000; // the owner is using the app right now: look again for this long, then let it be
const LOOK_AGAIN_MS = 10_000; // the wait is over: answer soon after they leave
const MAX_FAILURES = 3; // the AI provider didn't answer: try again this often
const MAX_AT_ONCE = 2; // the AI provider's limit is shared with the assistant

const waiting = new Map<string, { timer: NodeJS.Timeout; since: number; held: boolean }>(); // "<conversation>:<owner>"
let running = 0;

export const autoReplyOn = () => aiChatEnabled && getSettings().ai.enabled && getSettings().ai.autoReplyEnabled && getSettings().features.messagingEnabled;
const waitMs = () => getSettings().ai.autoReplyWaitSeconds * 1000;

function arm(conversationId: string, ownerId: string, since: number, ms: number, held = false, failures = 0) {
  const key = `${conversationId}:${ownerId}`;
  clearTimeout(waiting.get(key)?.timer);
  const timer = setTimeout(() => void fire(conversationId, ownerId, since, failures), ms);
  timer.unref();
  waiting.set(key, { timer, since, held });
}

/** A person sent a message in a 1:1 chat: the sender needs no AI there any more, the other person may. */
export async function afterPersonalMessage(conversationId: string, senderId: string, ownerId: string) {
  try {
    const mine = `${conversationId}:${senderId}`;
    clearTimeout(waiting.get(mine)?.timer);
    waiting.delete(mine);
    if (!autoReplyOn()) return;
    const on = await one(
      `SELECT 1 FROM conversation_participants p JOIN users u ON u.id = p.user_id
        WHERE p.conversation_id = $1 AND p.user_id = $2 AND p.status = 'accepted' AND NOT p.ai_reply_off AND u.ai_auto_reply AND NOT u.is_banned`,
      [conversationId, ownerId],
    );
    if (!on) return;
    // Several messages in a row get one answer: each new one restarts the wait, up to three waits in total
    const before = waiting.get(`${conversationId}:${ownerId}`);
    const since = before && !before.held ? before.since : Date.now();
    arm(conversationId, ownerId, since, Math.max(1000, Math.min(waitMs(), since + 3 * waitMs() - Date.now())));
  } catch (err) {
    logger.warn({ err }, 'auto reply: could not be scheduled');
  }
}

type Row = { id: string; sender_id: string | null; kind: string; content: string; media: { type?: string }[] | null; is_auto_reply: boolean; created_at: Date };

/** Everything that must hold for the AI to answer now. Checked before writing and again just before sending. */
async function unanswered(conversationId: string, ownerId: string): Promise<Row[] | null> {
  if (!autoReplyOn()) return null;
  const c = await one<{ last_read_at: Date | null }>(
    `SELECT p.last_read_at FROM conversation_participants p
       JOIN users u ON u.id = p.user_id
       JOIN conversations c ON c.id = p.conversation_id AND NOT c.is_group
       JOIN conversation_participants o ON o.conversation_id = p.conversation_id AND o.user_id <> p.user_id
       JOIN users ou ON ou.id = o.user_id AND NOT ou.is_banned
      WHERE p.conversation_id = $1 AND p.user_id = $2 AND p.status = 'accepted' AND NOT p.ai_reply_off AND u.ai_auto_reply AND NOT u.is_banned
        AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE (b.blocker_id = p.user_id AND b.blocked_id = o.user_id) OR (b.blocker_id = o.user_id AND b.blocked_id = p.user_id))`,
    [conversationId, ownerId],
  );
  if (!c) return null;
  const { rows } = await query<Row>(
    `SELECT m.id, m.sender_id, m.kind, m.content, m.media, m.is_auto_reply, m.created_at
       FROM messages m JOIN conversation_participants p ON p.conversation_id = m.conversation_id AND p.user_id = $2
      WHERE m.conversation_id = $1 AND m.kind IN ('text', 'media', 'heart') AND m.unsent_at IS NULL AND NOT m.removed_by_mod
        AND m.created_at > coalesce(p.cleared_at, '-infinity')
        AND NOT EXISTS (SELECT 1 FROM message_hidden h WHERE h.message_id = m.id AND h.user_id = $2)
      ORDER BY m.created_at DESC, m.id DESC LIMIT $3`,
    [conversationId, ownerId, CONTEXT_MESSAGES],
  );
  const last = rows[0];
  if (!last || last.sender_id === ownerId) return null; // the owner (or the AI) already had the last word
  if (c.last_read_at && c.last_read_at >= last.created_at) return null; // they saw it: it's theirs to answer
  let inARow = 0;
  for (const r of rows) {
    if (r.sender_id !== ownerId) continue;
    if (!r.is_auto_reply) break;
    inARow++;
  }
  if (inARow >= MAX_IN_A_ROW) return null;
  const used = await one<{ n: number }>(
    'SELECT count(*)::int AS n FROM messages WHERE sender_id = $1 AND is_auto_reply AND created_at >= CURRENT_DATE',
    [ownerId],
  );
  if ((used?.n ?? 0) >= getSettings().ai.autoRepliesPerDay) return null;
  return rows.reverse();
}

const asText = (r: Row) => {
  if (r.kind === 'heart') return '❤️';
  const type = r.media?.[0]?.type;
  const what = type === 'audio' ? '[voice message]' : type === 'video' ? '[video]' : type ? '[photo]' : '';
  return [what, r.content].filter(Boolean).join(' ').slice(0, 600);
};

async function fire(conversationId: string, ownerId: string, since: number, failures: number) {
  const key = `${conversationId}:${ownerId}`;
  waiting.delete(key);
  const again = (ms = LOOK_AGAIN_MS) => { if (!waiting.has(key) && Date.now() - since < KEEP_TRYING_MS) arm(conversationId, ownerId, since, ms, true, failures); };
  let counted = false;
  try {
    const model = getSettings().ai.chatModel;
    if (isUsingApp(ownerId)) return again();
    const rows = await unanswered(conversationId, ownerId);
    if (!rows) return;
    if (awayPausedFor(model) > 0 || running >= MAX_AT_ONCE) return again();
    running++;
    counted = true;
    const turns: AwayTurn[] = rows.map((r) => ({ from: r.sender_id !== ownerId ? 'them' : r.is_auto_reply ? 'me_ai' : 'me', text: asText(r) }));
    const text = await awayReply(turns, model, AbortSignal.timeout(45_000));
    if (!text) return; // nothing to answer ("ok", "good night"), or nothing safe to say
    // The owner may have come back, or more may have arrived, while the AI was writing
    const now = await unanswered(conversationId, ownerId);
    if (isUsingApp(ownerId)) return again();
    if (!now || now.at(-1)!.id !== rows.at(-1)!.id || waiting.has(key)) return;
    await messageService.sendAutoReply(conversationId, ownerId, text);
  } catch (err) {
    logger.warn({ reason: (err as Error)?.message }, 'auto reply failed'); // never the messages themselves
    if (++failures < MAX_FAILURES) again(failures * 20_000);
  } finally {
    if (counted) running--;
  }
}
