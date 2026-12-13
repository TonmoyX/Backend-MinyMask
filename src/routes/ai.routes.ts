import express, { Router, type Response } from 'express';
import { z } from 'zod';
import { one, query } from '../config/db.js';
import { AI_MAINTENANCE, aiChatEnabled, aiPausedFor, anonymityCheck, chatStream, chatTitle, describeImage, transcribe, type ChatTurn, type ModelTurn } from '../lib/ai-chat.js';
import { env } from '../config/env.js';
import { AppError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { getObject } from '../lib/storage.js';
import { requireAuth } from '../middleware/auth.middleware.js';
import { aiVoiceLimiter } from '../middleware/rateLimit.middleware.js';
import { validate } from '../middleware/validate.middleware.js';
import { deleteMediaFiles } from '../services/media.service.js';
import { getSettings } from '../services/settings.service.js';

// ── /ai — the assistant. Only what the person typed (and pictures they attached) goes to the AI provider; nothing
//    about who they are. Everything here is controlled live from admin → Settings → AI. ──
export const aiRoutes = Router();

const cfg = () => getSettings().ai;
const unavailable = () => new AppError(503, 'AI_UNAVAILABLE', 'The AI assistant is not available right now');
// Provider limit reached or provider down → a calm, professional notice instead of an error
const MAINTENANCE_TEXT = 'MinyMask AI is under maintenance right now. Please check back in a little while.';
const maintenance = () => new AppError(503, AI_MAINTENANCE, MAINTENANCE_TEXT);
/** The model this tool runs on — when it's resting, the tool shows as under maintenance. */
const modelOf = (tool?: 'images' | 'voice' | 'anonCheck') => (tool === 'voice' ? env.AI_TRANSCRIBE_MODEL : cfg().chatModel);
/** The assistant (and each tool) is on only with a provider key AND the admin switches on. */
function requireOn(tool?: 'images' | 'voice' | 'anonCheck') {
  const c = cfg();
  if (!aiChatEnabled || !c.enabled) throw unavailable();
  if (tool === 'images' && !c.imagesEnabled) throw new AppError(403, 'AI_IMAGES_OFF', 'Pictures are turned off for the AI right now');
  if (tool === 'voice' && !c.voiceEnabled) throw new AppError(403, 'AI_VOICE_OFF', 'Voice input is turned off right now');
  if (tool === 'anonCheck' && !c.anonCheckEnabled) throw new AppError(403, 'AI_CHECK_OFF', 'The anonymity check is turned off right now');
  if (aiPausedFor(modelOf(tool)) > 0 || (tool === 'images' && aiPausedFor(c.visionModel) > 0)) throw maintenance();
}

/** Uses one of today's AI requests. Returns how many are left, or null when the daily limit is reached. */
async function takeOne(userId: string): Promise<number | null> {
  const perDay = cfg().perDay;
  const row = await one<{ count: number }>(
    `INSERT INTO ai_usage (user_id, day, count) SELECT $1, CURRENT_DATE, 1 WHERE $2 > 0
     ON CONFLICT (user_id, day) DO UPDATE SET count = ai_usage.count + 1 WHERE ai_usage.count < $2
     RETURNING count`,
    [userId, perDay],
  );
  return row ? perDay - row.count : null;
}
/** Gives a request back when the AI failed before answering. */
const giveBack = (userId: string) =>
  one('UPDATE ai_usage SET count = GREATEST(count - 1, 0) WHERE user_id = $1 AND day = CURRENT_DATE', [userId]).catch(() => {});

const limitReached = () => new AppError(429, 'AI_LIMIT', `You've used today's ${cfg().perDay} AI requests — try again tomorrow`);
/** What a failed answer looks like to the person: maintenance when the provider is resting, otherwise a plain retry. */
const failedEvent = (err: unknown) =>
  (err as Error).message === AI_MAINTENANCE ? { error: MAINTENANCE_TEXT, code: AI_MAINTENANCE } : { error: 'The AI could not answer — try again', code: 'AI_FAILED' };

aiRoutes.get('/status', requireAuth, async (req, res) => {
  const c = cfg();
  const on = aiChatEnabled && c.enabled;
  // When the AI is off there's nothing to count (and no need for the usage table at all)
  const row = on ? await one<{ count: number }>('SELECT count FROM ai_usage WHERE user_id = $1 AND day = CURRENT_DATE', [req.user!.id]) : null;
  res.json({
    enabled: on,
    perDay: c.perDay,
    remaining: Math.max(0, c.perDay - (row?.count ?? 0)),
    images: c.imagesEnabled,
    maxImages: c.maxImagesPerMessage,
    voice: c.voiceEnabled,
    anonCheck: c.anonCheckEnabled,
    // provider limit/outage: clients show "under maintenance" and check again after this many seconds
    maintenance: on && aiPausedFor(c.chatModel) > 0,
    retryIn: Math.ceil(aiPausedFor(c.chatModel) / 1000),
  });
});

/** Opens a server-sent-events response: returns send() and an abort signal that fires when the client goes away. */
function openStream(res: Response) {
  res.set({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  const abort = new AbortController();
  res.on('close', () => abort.abort());
  return { send: (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`), signal: abort.signal };
}

type Img = { id: string; url: string; w?: number; h?: number; desc?: string };
type StoredTurn = ChatTurn & { images?: Img[] };
const MAX_IMAGES_IN_CONTEXT = 4; // the newest pictures in the conversation the model gets to see

/** The newest turns that fit the context budget (older ones are dropped, the newest always kept). */
function fitHistory<T extends StoredTurn>(all: T[]): T[] {
  const out: T[] = [];
  let chars = 0;
  for (const m of [...all].reverse()) {
    chars += m.content.length + (m.images?.length ?? 0) * 1000;
    if (out.length && (chars > 16_000 || out.length >= 20)) break;
    out.unshift(m);
  }
  return out;
}

/**
 * Pictures: the vision model writes a description of each new picture once (saved with the message), and the chat
 * model answers from that — so replies keep the chat model's language quality (Bangla / Banglish) and later turns
 * don't need the picture again.
 */
async function describeNew(chatIdValue: string, turns: (StoredTurn & { id: string })[], question: string) {
  const todo = turns.flatMap((t) => (t.images ?? []).filter((i) => !i.desc).map((i) => ({ turn: t, img: i }))).slice(-MAX_IMAGES_IN_CONTEXT);
  if (!todo.length) return;
  const { rows } = await query<{ id: string; object_key: string; storage: 'r2' | 'local'; mime: string; variants: { md?: { key: string; mime: string } } | null }>(
    `SELECT id, object_key, storage, mime, variants FROM media WHERE id = ANY($1::uuid[])`,
    [todo.map((x) => x.img.id)],
  );
  await Promise.all(todo.map(async ({ img }) => {
    const r = rows.find((x) => x.id === img.id);
    if (!r) { img.desc = '(picture no longer available)'; return; }
    try {
      const md = r.variants?.md; // the smaller copy when there is one
      const buf = await getObject(md?.key ?? r.object_key, r.storage);
      img.desc = await describeImage(`data:${md?.mime ?? r.mime};base64,${buf.toString('base64')}`, cfg().visionModel, question);
    } catch (err) {
      if ((err as Error).message === AI_MAINTENANCE) throw err; // not saved: it's read again once the AI is back
      logger.warn({ err }, 'AI: could not read an attached picture');
      img.desc = '(the picture could not be read)';
    }
  }));
  for (const t of new Set(todo.map((x) => x.turn))) {
    await query('UPDATE ai_messages SET images = $2 WHERE id = $1 AND chat_id = $3', [t.id, JSON.stringify(t.images), chatIdValue]);
  }
}

/** Saved messages → model messages, with each picture written out as [Picture n: description]. */
function toModelTurns(turns: StoredTurn[]): ModelTurn[] {
  return turns.map((t) => {
    if (!t.images?.length) return { role: t.role, content: t.content };
    const pics = t.images.map((img, n) => `[Picture ${n + 1}: ${img.desc ?? 'not available'}]`).join('\n');
    return { role: t.role, content: `${pics}\n\n${t.content || 'What do you see in this picture?'}` };
  });
}

// ── Quick, unsaved chat (kept for older app builds) ──
const chatSchema = z.object({
  messages: z.array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().trim().min(1).max(4000) })).min(1).max(30),
}).refine((b) => b.messages[b.messages.length - 1].role === 'user', 'The last message must be yours');

aiRoutes.post('/chat', requireAuth, validate({ body: chatSchema }), async (req, res) => {
  requireOn();
  const history = fitHistory(req.body.messages as ChatTurn[]);
  const remaining = await takeOne(req.user!.id);
  if (remaining === null) throw limitReached();
  const { send, signal } = openStream(res);
  let wrote = false;
  try {
    for await (const piece of chatStream(history, signal, { model: cfg().chatModel, maxTokens: cfg().maxReplyTokens })) {
      wrote = true;
      send({ t: piece });
    }
    send({ done: true, remaining });
  } catch (err) {
    if (!wrote) await giveBack(req.user!.id);
    if (!signal.aborted) send(failedEvent(err));
  }
  res.end();
});

// ── Saved chats (history). Every query is scoped to the signed-in owner — nobody else, staff included, reads them here. ──

type ChatRow = { id: string; title: string; pinned: boolean; created_at: Date; updated_at: Date };
const publicChat = (c: ChatRow) => ({ id: c.id, title: c.title, pinned: c.pinned, createdAt: c.created_at, updatedAt: c.updated_at });
const notFound = () => new AppError(404, 'NOT_FOUND', 'Chat not found');
async function ownChat(userId: string, id: string) {
  const chat = await one<ChatRow>('SELECT id, title, pinned, created_at, updated_at FROM ai_chats WHERE id = $1 AND user_id = $2', [id, userId]);
  if (!chat) throw notFound();
  return chat;
}
const chatId = z.object({ id: z.string().uuid() });
const publicImages = (imgs: Img[] | null) => (imgs ?? []).map(({ id, url, w, h }) => ({ id, url, w, h })); // descriptions stay on the server

/** Deletes the picture files of messages that are going away (call before deleting the rows). */
async function dropImages(where: string, params: unknown[]) {
  const { rows } = await query<{ id: string }>(
    `SELECT (img->>'id')::uuid AS id FROM ai_messages m, jsonb_array_elements(m.images) img WHERE ${where}`,
    params,
  );
  if (!rows.length) return;
  const { rows: media } = await query<{ object_key: string; storage: 'r2' | 'local' }>(
    `DELETE FROM media WHERE id = ANY($1::uuid[]) AND purpose = 'ai' RETURNING object_key, storage`,
    [rows.map((r) => r.id)],
  );
  for (const m of media) await deleteMediaFiles(m.object_key, m.storage);
}

/** Your chats, pinned first then most recent. ?q= searches titles and message text. */
aiRoutes.get('/chats', requireAuth, validate({ query: z.object({ q: z.string().trim().max(100).optional() }) }), async (req, res) => {
  const q = (req.query.q as string | undefined)?.trim();
  const like = q ? `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%` : null;
  const { rows } = await query<ChatRow>(
    `SELECT c.id, c.title, c.pinned, c.created_at, c.updated_at FROM ai_chats c
     WHERE c.user_id = $1
       AND ($2::text IS NULL OR c.title ILIKE $2 OR EXISTS (SELECT 1 FROM ai_messages m WHERE m.chat_id = c.id AND m.content ILIKE $2))
     ORDER BY c.pinned DESC, c.updated_at DESC LIMIT 200`,
    [req.user!.id, like],
  );
  res.json({ chats: rows.map(publicChat) });
});

aiRoutes.get('/chats/:id', requireAuth, validate({ params: chatId }), async (req, res) => {
  const chat = await ownChat(req.user!.id, req.params.id as string);
  const { rows } = await query<{ id: string; role: 'user' | 'assistant'; content: string; images: Img[]; created_at: Date }>(
    'SELECT id, role, content, images, created_at FROM ai_messages WHERE chat_id = $1 ORDER BY created_at, id',
    [chat.id],
  );
  res.json({
    chat: publicChat(chat),
    messages: rows.map((m) => ({ id: m.id, role: m.role, content: m.content, images: publicImages(m.images), createdAt: m.created_at })),
  });
});

aiRoutes.patch('/chats/:id', requireAuth, validate({ params: chatId, body: z.object({ title: z.string().trim().min(1).max(80).optional(), pinned: z.boolean().optional() }) }), async (req, res) => {
  await ownChat(req.user!.id, req.params.id as string);
  const { title, pinned } = req.body as { title?: string; pinned?: boolean };
  // Renaming / pinning doesn't move the chat to the top (updated_at is about messages)
  const chat = await one<ChatRow>(
    `UPDATE ai_chats SET title = COALESCE($3, title), pinned = COALESCE($4, pinned) WHERE id = $1 AND user_id = $2
     RETURNING id, title, pinned, created_at, updated_at`,
    [req.params.id, req.user!.id, title ?? null, pinned ?? null],
  );
  res.json({ chat: publicChat(chat!) });
});

aiRoutes.delete('/chats/:id', requireAuth, validate({ params: chatId }), async (req, res) => {
  const chat = await ownChat(req.user!.id, req.params.id as string);
  await dropImages('m.chat_id = $1', [chat.id]);
  await query('DELETE FROM ai_chats WHERE id = $1 AND user_id = $2', [chat.id, req.user!.id]);
  res.status(204).end();
});

/** Deletes all of your chats. */
aiRoutes.delete('/chats', requireAuth, async (req, res) => {
  await dropImages('m.chat_id IN (SELECT id FROM ai_chats WHERE user_id = $1)', [req.user!.id]);
  await query('DELETE FROM ai_chats WHERE user_id = $1', [req.user!.id]);
  res.status(204).end();
});

const sendSchema = z.object({
  chatId: z.string().uuid().optional(), // none → a new chat
  mode: z.enum(['send', 'edit', 'regenerate']).default('send'),
  content: z.string().trim().max(4000).default(''), // the message (send / edit)
  images: z.array(z.string().uuid()).max(4).default([]), // uploaded pictures (media purpose "ai"), send only
  messageId: z.string().uuid().optional(), // edit: which of your messages
}).refine((b) => b.mode === 'regenerate' || b.content.length > 0 || b.images.length > 0, 'Write a message')
  .refine((b) => b.mode !== 'edit' || (!!b.messageId && !!b.chatId && b.content.length > 0), 'Which message?')
  .refine((b) => b.mode !== 'regenerate' || !!b.chatId, 'Which chat?');

/**
 * Sends a message in a saved chat (or starts a new one) and streams the reply as server-sent events:
 *  {chat, userMessage?: {id, images}} first, then {t: "text"} pieces, then {done, remaining, assistantMessage: {id}, title?}.
 * edit: replaces one of your messages (keeping its pictures) and drops everything after it.
 * regenerate: drops the last reply and answers again. A reply stopped half-way is kept; one that failed before any
 * text costs nothing.
 */
aiRoutes.post('/chats/messages', requireAuth, validate({ body: sendSchema }), async (req, res) => {
  const userId = req.user!.id;
  const body = req.body as z.infer<typeof sendSchema>;
  requireOn(body.images.length ? 'images' : undefined);
  if (body.images.length > cfg().maxImagesPerMessage) throw new AppError(400, 'TOO_MANY_IMAGES', `Up to ${cfg().maxImagesPerMessage} pictures per message`);
  let chat = body.chatId ? await ownChat(userId, body.chatId) : null;

  let carried: Img[] = [];
  if (body.mode === 'edit') {
    const msg = await one<{ images: Img[] }>(`SELECT images FROM ai_messages WHERE id = $1 AND chat_id = $2 AND role = 'user'`, [body.messageId, chat!.id]);
    if (!msg) throw new AppError(404, 'NOT_FOUND', 'Message not found');
    carried = msg.images ?? [];
  }
  // Pictures: your own finished uploads made for the AI, not used anywhere yet
  let images: Img[] = [];
  if (body.mode === 'send' && body.images.length) {
    const { rows } = await query<{ id: string; url: string; variants: { w?: number; h?: number; md?: { url: string } } | null }>(
      `SELECT id, url, variants FROM media WHERE id = ANY($1::uuid[]) AND owner_id = $2 AND status = 'ready' AND purpose = 'ai' AND kind = 'image'`,
      [body.images, userId],
    );
    if (rows.length !== body.images.length) throw new AppError(400, 'BAD_IMAGES', 'A picture could not be used — attach it again');
    images = body.images.map((id) => rows.find((r) => r.id === id)!).map((r) => ({ id: r.id, url: r.variants?.md?.url ?? r.url, w: r.variants?.w, h: r.variants?.h }));
  }

  const remaining = await takeOne(userId);
  if (remaining === null) throw limitReached();

  if (!chat) chat = (await one<ChatRow>(`INSERT INTO ai_chats (user_id) VALUES ($1) RETURNING id, title, pinned, created_at, updated_at`, [userId]))!;
  if (body.mode === 'edit') {
    const after = `m.chat_id = $1 AND m.created_at >= (SELECT created_at FROM ai_messages WHERE id = $2 AND chat_id = $1) AND m.id <> $2`;
    await dropImages(after, [chat.id, body.messageId]); // the edited message keeps its own pictures
    await query(
      `DELETE FROM ai_messages WHERE chat_id = $1 AND created_at >= (SELECT created_at FROM ai_messages WHERE id = $2 AND chat_id = $1)`,
      [chat.id, body.messageId],
    );
  } else if (body.mode === 'regenerate') {
    await query(
      `DELETE FROM ai_messages WHERE chat_id = $1 AND role = 'assistant'
         AND created_at > COALESCE((SELECT max(created_at) FROM ai_messages WHERE chat_id = $1 AND role = 'user'), '-infinity')`,
      [chat.id],
    );
  }
  let userMessage: { id: string; images: Img[] } | null = null;
  if (body.mode !== 'regenerate') {
    const imgs = body.mode === 'edit' ? carried : images;
    const row = await one<{ id: string }>(
      `INSERT INTO ai_messages (chat_id, role, content, images) VALUES ($1, 'user', $2, $3) RETURNING id`,
      [chat.id, body.content, JSON.stringify(imgs)],
    );
    if (images.length) await query(`UPDATE media SET status = 'attached' WHERE id = ANY($1::uuid[])`, [images.map((i) => i.id)]);
    userMessage = { id: row!.id, images: publicImages(imgs) };
  }
  const { rows: all } = await query<StoredTurn & { id: string }>('SELECT id, role, content, images FROM ai_messages WHERE chat_id = $1 ORDER BY created_at, id', [chat.id]);
  if (!all.length || all[all.length - 1].role !== 'user') {
    await giveBack(userId);
    throw new AppError(400, 'NOTHING_TO_ANSWER', 'There is no message to answer');
  }
  const isFirst = all.length === 1 && chat.title === 'New chat';

  const { send, signal } = openStream(res);
  send({ chat: publicChat(chat), userMessage });
  let text = '';
  let failed: unknown = null;
  try {
    const recent = fitHistory(all);
    if (recent.some((t) => t.images?.some((i) => !i.desc))) {
      send({ status: 'looking' }); // "Looking at your picture…"
      await describeNew(chat.id, recent, all[all.length - 1].content);
    }
    const c = cfg();
    for await (const piece of chatStream(toModelTurns(recent), signal, { model: c.chatModel, maxTokens: c.maxReplyTokens })) {
      text += piece;
      send({ t: piece });
    }
  } catch (err) {
    failed = err;
  }
  const reply = text.trim()
    ? await one<{ id: string }>(`INSERT INTO ai_messages (chat_id, role, content) VALUES ($1, 'assistant', $2) RETURNING id`, [chat.id, text])
    : null;
  if (!reply) await giveBack(userId);
  const title = isFirst ? await chatTitle(all[0].content || 'Picture') : null;
  await query(`UPDATE ai_chats SET updated_at = now()${title ? ', title = $2' : ''} WHERE id = $1`, title ? [chat.id, title] : [chat.id]);
  if (!signal.aborted) {
    if (failed && !reply) send(failedEvent(failed));
    else send({ done: true, remaining: reply ? remaining : remaining + 1, assistantMessage: reply, title });
  }
  res.end();
});

// ── Voice input: speech → text, which then goes in the message box. The audio isn't kept. ──
const AUDIO_TYPES = ['audio/webm', 'audio/ogg', 'audio/mp4', 'audio/m4a', 'audio/x-m4a', 'audio/aac', 'audio/mpeg', 'audio/wav', 'audio/x-wav', 'video/webm', 'video/mp4'];
aiRoutes.post(
  '/transcribe',
  requireAuth,
  aiVoiceLimiter,
  express.raw({ type: AUDIO_TYPES, limit: '12mb' }),
  async (req, res) => {
    requireOn('voice');
    const mime = (req.headers['content-type'] ?? '').split(';')[0].trim();
    if (!AUDIO_TYPES.includes(mime) || !Buffer.isBuffer(req.body) || req.body.length < 200) throw new AppError(400, 'BAD_AUDIO', 'Could not read the recording — try again');
    try {
      res.json({ text: await transcribe(req.body, mime) });
    } catch (err) {
      throw (err as Error).message === AI_MAINTENANCE ? maintenance() : new AppError(502, 'AI_FAILED', 'Could not understand the recording — try again');
    }
  },
);

const checkSchema = z.object({ text: z.string().trim().min(1).max(5000) });

aiRoutes.post('/anon-check', requireAuth, validate({ body: checkSchema }), async (req, res) => {
  requireOn('anonCheck');
  const remaining = await takeOne(req.user!.id);
  if (remaining === null) throw limitReached();
  try {
    res.json({ ...(await anonymityCheck(req.body.text, cfg().chatModel)), remaining });
  } catch (err) {
    await giveBack(req.user!.id);
    throw (err as Error).message === AI_MAINTENANCE ? maintenance() : new AppError(502, 'AI_FAILED', 'The check could not run — try again');
  }
});
