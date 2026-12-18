import type { Server as HttpServer } from 'http';
import { Server, type Socket } from 'socket.io';
import { corsOrigins } from '../config/env.js';
import { one, query } from '../config/db.js';
import { verifyAccessToken } from './jwt.js';
import { ROLE_RANK, type Role } from '../types/index.js';
import { logger } from './logger.js';
import { randomUUID } from 'crypto';
import { isPushToken, pushToUser, pushToUsers } from './push.js';

let io: Server | null = null;

function parseCookies(header?: string): Record<string, string> {
  const out: Record<string, string> = {};
  header?.split(';').forEach((p) => {
    const i = p.indexOf('=');
    if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}

// ── Presence (who is online) ─────────────────────────────────────
const connections = new Map<string, number>(); // userId → open sockets

export function isOnline(userId: string) {
  return (connections.get(userId) ?? 0) > 0;
}

/**
 * Is this person looking at the app or website right now? Being connected isn't enough: the phone app stays connected
 * in the background to ring for calls, and a browser tab (the admin panel too) can stay open all day. Only a client that
 * reports 'app:active' counts. Whoever is missed by this and opens the chat still marks it read, which stops the AI too.
 */
export function isUsingApp(userId: string) {
  for (const id of io?.sockets.adapter.rooms.get(`user:${userId}`) ?? []) {
    if (io!.sockets.sockets.get(id)?.data.active === true) return true;
  }
  return false;
}

/** Is the app open on this very phone? A browser tab or another phone being online must not keep this one silent. */
export function deviceConnected(userId: string, pushToken: string) {
  for (const id of io?.sockets.adapter.rooms.get(`user:${userId}`) ?? []) {
    if (io!.sockets.sockets.get(id)?.data.device === pushToken) return true;
  }
  return false;
}

/** Users who share a conversation with `userId` (they're the only ones who see presence). */
async function chatPartners(userId: string): Promise<string[]> {
  const { rows } = await query<{ user_id: string }>(
    `SELECT DISTINCT p2.user_id FROM conversation_participants p1
       JOIN conversation_participants p2 ON p2.conversation_id = p1.conversation_id
      WHERE p1.user_id = $1 AND p2.user_id <> $1`,
    [userId],
  );
  return rows.map((r) => r.user_id);
}

async function broadcastPresence(userId: string, online: boolean) {
  try {
    const u = await one<{ show_activity: boolean; last_active_at: Date | null }>(
      'SELECT show_activity, last_active_at FROM users WHERE id = $1',
      [userId],
    );
    if (!u?.show_activity) return; // activity status turned off → never broadcast
    for (const partner of await chatPartners(userId)) {
      io?.to(`user:${partner}`).emit('user:presence', { userId, online, lastActiveAt: u.last_active_at });
    }
  } catch (err) {
    logger.error({ err }, 'presence broadcast failed');
  }
}

// ── Conversation membership cache (for typing events) ────────────
const memberCache = new Map<string, { ok: boolean; at: number }>();
async function isMember(conversationId: string, userId: string): Promise<boolean> {
  const key = `${conversationId}:${userId}`;
  const hit = memberCache.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.ok;
  const row = await one('SELECT 1 FROM conversation_participants WHERE conversation_id = $1 AND user_id = $2', [conversationId, userId]).catch(() => undefined);
  memberCache.set(key, { ok: !!row, at: Date.now() });
  return !!row;
}
export function forgetMembership(conversationId: string, userId: string) {
  memberCache.delete(`${conversationId}:${userId}`);
}

async function participantIds(conversationId: string): Promise<string[]> {
  const { rows } = await query<{ user_id: string }>('SELECT user_id FROM conversation_participants WHERE conversation_id = $1', [conversationId]);
  return rows.map((r) => r.user_id);
}

/**
 * Rooms:
 *  feed          — everyone: new posts, counters, removals, settings changes
 *  post:<id>     — viewers of a post: new comments
 *  user:<id>     — private: notifications, DMs, presence, session revocation
 *  staff         — moderators/admins: new reports, live stats
 */
export function initRealtime(server: HttpServer) {
  io = new Server(server, {
    cors: { origin: corsOrigins, credentials: true },
    path: '/socket.io',
  });

  io.use(async (socket, next) => {
    const cookies = parseCookies(socket.handshake.headers.cookie);
    const token = cookies['ds_access'] ?? (socket.handshake.auth?.token as string | undefined);
    if (token) {
      const v = verifyAccessToken(token);
      if (v.ok) {
        const row = await one<{ is_banned: boolean }>(
          `SELECT u.is_banned FROM sessions s JOIN users u ON u.id = s.user_id
           WHERE s.id = $1 AND s.revoked_at IS NULL AND s.expires_at > now()`,
          [v.claims.sid],
        ).catch(() => undefined);
        if (row && !row.is_banned) socket.data.user = { id: v.claims.sub, role: v.claims.role };
      }
    }
    next(); // anonymous viewers may still watch the public feed
  });

  io.on('connection', (socket: Socket) => {
    socket.join('feed');
    const u = socket.data.user as { id: string; role: Role } | undefined;
    if (u) {
      socket.join(`user:${u.id}`);
      if (ROLE_RANK[u.role] >= ROLE_RANK.moderator) socket.join('staff');
      const n = (connections.get(u.id) ?? 0) + 1;
      connections.set(u.id, n);
      if (n === 1) void broadcastPresence(u.id, true);
      void joinOwnAnonRooms(socket, u.id);
      // Their app is connected again → messages waiting for them are delivered (senders' ticks turn double)
      void import('../services/message.service.js').then((m) => m.markAllDelivered(u.id)).catch(() => {});
    }

    // Live comments for a post. Community posts are checked first, so private-community comments never reach outsiders.
    socket.on('post:watch', async (postId: unknown) => {
      if (typeof postId !== 'string' || !/^[0-9a-f-]{36}$/i.test(postId)) return;
      try {
        const { canWatchPost } = await import('../services/community.service.js'); // lazy: avoids an import cycle
        if (await canWatchPost(postId, await socketViewer(socket))) socket.join(`post:${postId}`);
      } catch { /* best-effort */ }
    });
    // Live posts for a community page — members only for private / invite-only communities
    socket.on('community:watch', async (communityId: unknown) => {
      if (typeof communityId !== 'string' || !/^[0-9a-f-]{36}$/i.test(communityId)) return;
      try {
        const { canWatchCommunity } = await import('../services/community.service.js');
        if (await canWatchCommunity(communityId, await socketViewer(socket))) socket.join(`community:${communityId}`);
      } catch { /* best-effort */ }
    });
    socket.on('community:unwatch', (communityId: unknown) => {
      if (typeof communityId === 'string') socket.leave(`community:${communityId}`);
    });
    socket.on('post:unwatch', (postId: unknown) => {
      if (typeof postId === 'string') socket.leave(`post:${postId}`);
    });

    // On screen and in use, or in the background / idle (see isUsingApp). Never shown to anyone.
    socket.on('app:active', (active: unknown) => { socket.data.active = active === true; });

    // Which phone this is (its push token): while it's connected, messages reach it here instead of as a push
    socket.on('app:device', (token: unknown) => { if (typeof token === 'string' && isPushToken(token)) socket.data.device = token; });

    // Typing indicator — relayed only to other participants of that conversation
    socket.on('dm:typing', async (p: unknown) => {
      if (!u || !p || typeof p !== 'object') return;
      const { conversationId, typing } = p as { conversationId?: unknown; typing?: unknown };
      if (typeof conversationId !== 'string' || !/^[0-9a-f-]{36}$/i.test(conversationId)) return;
      if (!(await isMember(conversationId, u.id))) return;
      for (const id of await participantIds(conversationId)) {
        if (id !== u.id) io?.to(`user:${id}`).emit('dm:typing', { conversationId, userId: u.id, typing: !!typing });
      }
    });

    if (u) registerCallHandlers(socket, u.id);
    // Still ringing for this person (they opened the app from the call notification) → show it on this connection
    if (u) {
      for (const c of calls.values()) if (c.calleeId === u.id && !c.acceptedAt && c.incoming) socket.emit('call:incoming', c.incoming);
    }
    if (u) registerGroupCallHandlers(socket, u.id);
    if (u) rebindGroupCalls(u.id, socket.id); // reconnected mid-call: keep the seat, on the new connection

    broadcastStaffPresence();
    socket.on('disconnect', async () => {
      broadcastStaffPresence();
      if (!u) return;
      // A dropped connection (flaky network, the host recycling sockets) must not end a call whose audio/video is still
      // flowing peer-to-peer. Give the person a short grace period to reconnect before hanging up for them.
      const leftSocket = socket.id;
      setTimeout(() => {
        if (connections.has(u.id) && !socketStillInGroupCall(u.id, leftSocket)) return; // came back
        leaveGroupCallsOnSocket(u.id, leftSocket);
      }, CALL_RECONNECT_GRACE_MS).unref();
      const n = (connections.get(u.id) ?? 1) - 1;
      if (n > 0) return void connections.set(u.id, n);
      connections.delete(u.id);
      // last tab gone → hang up, unless they reconnect within the grace period
      setTimeout(() => { if (!connections.has(u.id)) endCallsFor(u.id, 'ended'); }, CALL_RECONNECT_GRACE_MS).unref();
      await query('UPDATE users SET last_active_at = now() WHERE id = $1', [u.id]).catch(() => {});
      void broadcastPresence(u.id, false);
    });
  });

  logger.info('Socket.io realtime ready');
  return io;
}

let presenceTimer: NodeJS.Timeout | null = null;
function broadcastStaffPresence() {
  if (presenceTimer) return;
  presenceTimer = setTimeout(() => {
    presenceTimer = null;
    if (!io) return;
    emit.staff('presence', { online: io.engine.clientsCount });
  }, 1000);
}

/**
 * The signed-in user behind a socket, in the AuthUser shape the access checks expect.
 * Re-read from the database on each check so role/permission/ban changes apply immediately.
 */
async function socketViewer(socket: Socket): Promise<import('../types/index.js').AuthUser | undefined> {
  const u = socket.data.user as { id: string } | undefined;
  if (!u) return undefined;
  const row = await one<any>('SELECT id, role, username, is_verified, email_verified, mfa_enabled, created_at, permissions, is_banned FROM users WHERE id = $1', [u.id]);
  if (!row || row.is_banned) return undefined;
  const { effectivePermissions } = await import('./permissions.js');
  return {
    id: row.id, sessionId: '', role: row.role, username: row.username, isVerified: !!row.is_verified, emailVerified: !!row.email_verified, mfaEnabled: !!row.mfa_enabled,
    createdAt: row.created_at, permissions: effectivePermissions(row.role, row.permissions),
  };
}

export function onlineCount() {
  return io?.engine.clientsCount ?? 0;
}

export const emit = {
  feed: (event: string, payload: unknown) => io?.to('feed').emit(event, payload),
  post: (postId: string, event: string, payload: unknown) => io?.to(`post:${postId}`).emit(event, payload),
  community: (communityId: string, event: string, payload: unknown) => io?.to(`community:${communityId}`).emit(event, payload),
  user: (userId: string, event: string, payload: unknown) => io?.to(`user:${userId}`).emit(event, payload),
  users: (userIds: string[], event: string, payload: unknown) => {
    if (io && userIds.length) io.to(userIds.map((id) => `user:${id}`)).emit(event, payload);
  },
  staff: (event: string, payload: unknown) => io?.to('staff').emit(event, payload),
  all: (event: string, payload: unknown) => io?.emit(event, payload),
  /** Live alerts for the hidden author of an anonymous post (room membership is in memory only). */
  anonPost: (postId: string, event: string, payload: unknown) => io?.to(`anonpost:${postId}`).emit(event, payload),
  /** Live alerts for the hidden writer of an anonymous comment (same idea). */
  anonComment: (commentId: string, event: string, payload: unknown) => io?.to(`anoncomment:${commentId}`).emit(event, payload),
  /**
   * Session ended (ban, role change, revoke, delete): tell the user's tabs, then drop their sockets so
   * nothing keeps the old identity/role — e.g. a demoted moderator staying in the staff room.
   */
  revoke: (userId: string, payload: unknown) => {
    io?.to(`user:${userId}`).emit('session:revoked', payload);
    setTimeout(() => io?.in(`user:${userId}`).disconnectSockets(true), 500).unref();
  },
};

/** Same, for an anonymous comment they just wrote: they hear about replies without a stored link. */
export function joinAnonCommentRoom(userId: string, commentId: string) {
  io?.in(`user:${userId}`).socketsJoin(`anoncomment:${commentId}`);
}

/** Put a user's open tabs in the room of an anonymous post they just created (ownership already known). */
export function joinAnonPostRoom(userId: string, postId: string) {
  io?.in(`user:${userId}`).socketsJoin(`anonpost:${postId}`);
}

/**
 * On connect: find the signed-in user's recent anonymous posts and comments by recomputing their HMACs
 * and join their rooms. Nothing is written anywhere — it lives only as long as the socket.
 */
async function joinOwnAnonRooms(socket: Socket, userId: string) {
  try {
    const { rows } = await query<{ id: string }>(
      `SELECT id FROM posts WHERE visibility = 'anonymous' AND deleted_at IS NULL AND created_at > now() - interval '180 days'
        ORDER BY created_at DESC LIMIT 3000`,
    );
    const { rows: comments } = await query<{ id: string }>(
      `SELECT id FROM comments WHERE is_anonymous AND created_at > now() - interval '180 days' ORDER BY created_at DESC LIMIT 3000`,
    );
    if (!rows.length && !comments.length) return;
    const { identityService } = await import('../services/identity.service.js'); // lazy: avoids an import cycle
    const mine = await identityService.ownedBy(rows.map((r) => r.id), userId);
    for (const id of mine) socket.join(`anonpost:${id}`);
    for (const id of await identityService.ownedComments(comments.map((r) => r.id), userId)) socket.join(`anoncomment:${id}`);
  } catch {
    /* live anon alerts are best-effort; the notifications list still shows everything */
  }
}


// ═══════════════════════════════════════════════════════════════
// 1:1 voice/video calls — WebRTC signalling relay.
// Media flows peer-to-peer; the server only relays SDP/ICE between the two
// participants of a call and writes the call record into the chat.
// ═══════════════════════════════════════════════════════════════
interface Call {
  id: string;
  conversationId: string;
  callerId: string;
  calleeId: string;
  kind: 'audio' | 'video';
  acceptedAt?: number;
  timer?: NodeJS.Timeout;
  /** The call:incoming payload — re-sent when the callee's app connects (opened from the ringing push). */
  incoming?: Record<string, unknown>;
  /** Lets the callee's phone decline from the notification without opening the app (only their devices get it). */
  declineKey: string;
}
const calls = new Map<string, Call>();
const RING_TIMEOUT_MS = 45_000;

const inCall = (userId: string) =>
  [...calls.values()].some((c) => c.callerId === userId || c.calleeId === userId) || inGroupCall(userId);
/** On an iPhone the ring can only be replaced, not taken back: by "Missed call", or quietly by "Call ended". */
const ringOverOnIphone = (c: { id: string; kind: 'audio' | 'video' }, reason: 'missed' | 'ended', name: string, missed: string) =>
  reason === 'missed'
    ? { kind: 'service' as const, title: 'Missed call', body: missed, collapseId: c.id }
    : { kind: 'call' as const, title: name, body: `${c.kind === 'video' ? 'Video' : 'Voice'} call ended`, collapseId: c.id, quiet: true };

/** Tell the callee's phones to stop ringing; `missed` also leaves a "Missed call" notification. */
function pushRingOver(c: Call, reason: 'missed' | 'ended') {
  const name = (c.incoming?.from as { displayName?: string } | undefined)?.displayName ?? 'Someone';
  void pushToUser(c.calleeId, {
    data: { type: 'call_end', callId: c.id, conversationId: c.conversationId, kind: c.kind, reason, name },
    ttl: reason === 'missed' ? 24 * 3600 : 60, // a phone that was off still learns about the call it missed
    visible: ringOverOnIphone(c, reason, name, `${name} tried to ${c.kind === 'video' ? 'video ' : ''}call you`),
  });
}

/** Decline from the phone's call notification: no session there, just this call's own key. */
export function declineCall(callId: string, key: string): boolean {
  const c = calls.get(callId);
  if (!c || c.acceptedAt || c.declineKey !== key) return false;
  void finishCall(c, 'declined');
  return true;
}
const peerOf = (c: Call, userId: string) => (c.callerId === userId ? c.calleeId : c.callerId);
const isParty = (c: Call | undefined, userId: string): c is Call => !!c && (c.callerId === userId || c.calleeId === userId);

async function finishCall(c: Call, status: 'ended' | 'missed' | 'declined' | 'busy') {
  if (!calls.has(c.id)) return;
  calls.delete(c.id);
  if (c.timer) clearTimeout(c.timer);
  const duration = c.acceptedAt ? Math.round((Date.now() - c.acceptedAt) / 1000) : 0;
  const final = status === 'ended' && !c.acceptedAt ? 'missed' : status;
  emit.users([c.callerId, c.calleeId], 'call:ended', { callId: c.id, reason: final, duration });
  if (c.incoming && !c.acceptedAt) pushRingOver(c, final === 'missed' ? 'missed' : 'ended');
  try {
    const { messageService } = await import('../services/message.service.js');
    await messageService.recordCall(c.conversationId, c.callerId, { kind: c.kind, status: final, duration });
  } catch (err) {
    logger.error({ err }, 'failed to record call');
  }
}

function endCallsFor(userId: string, status: 'ended') {
  for (const c of calls.values()) {
    if (!isParty(c, userId)) continue;
    // A call still ringing FOR this person keeps ringing: their phone may reconnect in a moment (the ring timeout ends it)
    if (c.calleeId === userId && !c.acceptedAt) continue;
    void finishCall(c, status);
  }
}

function registerCallHandlers(socket: Socket, userId: string) {
  socket.on('call:invite', async (p: unknown, ack?: (r: unknown) => void) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    try {
      const { conversationId, kind } = (p ?? {}) as { conversationId?: string; kind?: string };
      if (typeof conversationId !== 'string' || !/^[0-9a-f-]{36}$/i.test(conversationId)) return reply({ error: 'Invalid conversation' });
      const callKind = kind === 'video' ? 'video' : 'audio';
      const { messageService } = await import('../services/message.service.js');
      const peer = await messageService.callPeer(conversationId, userId);
      if (inCall(userId)) return reply({ error: "You're already in a call" });

      const call: Call = { id: randomUUID(), conversationId, callerId: userId, calleeId: peer, kind: callKind, declineKey: randomUUID() };
      calls.set(call.id, call);
      if (inCall(peer) && [...calls.values()].filter((c) => isParty(c, peer)).length > 1) {
        reply({ callId: call.id });
        return void finishCall(call, 'busy');
      }
      // Not connected right now (phone asleep, app in the background, network switching)? Keep ringing anyway: the
      // push below rings the phone, and every new connection gets the calls still ringing for that person (see the
      // connection handler). Only the ring timeout turns it into a missed call.
      const me = await one<{ username: string; display_name: string; avatar_url: string | null }>('SELECT username, display_name, avatar_url FROM users WHERE id = $1', [userId]);
      call.timer = setTimeout(() => void finishCall(call, 'missed'), RING_TIMEOUT_MS);
      call.incoming = {
        callId: call.id, conversationId, kind: callKind,
        from: { id: userId, username: me?.username, displayName: me?.display_name, avatarUrl: me?.avatar_url },
      };
      emit.user(peer, 'call:incoming', call.incoming);
      // Ring the phone too: the app may be in the background, closed, or the screen off. While it's on screen the app
      // ignores this and rings in-app from the socket event above.
      const name = me?.display_name ?? 'MinyMask';
      void pushToUser(peer, {
        data: { type: 'call', callId: call.id, conversationId, kind: callKind, name, avatarUrl: me?.avatar_url ?? '', declineKey: call.declineKey },
        ttl: Math.round(RING_TIMEOUT_MS / 1000),
        visible: { title: name, body: callKind === 'video' ? 'Incoming video call' : 'Incoming voice call', kind: 'call', categoryId: 'incoming_call', collapseId: call.id },
      });
      reply({ callId: call.id });
    } catch (err) {
      reply({ error: err instanceof Error ? err.message : 'Call failed' });
    }
  });

  // The app came back on screen (or was opened from the ringing notification) on a socket that never dropped:
  // re-send any call still ringing for this person so the in-app banner shows again.
  socket.on('call:resync', () => {
    for (const c of calls.values()) if (c.calleeId === userId && !c.acceptedAt && c.incoming) socket.emit('call:incoming', c.incoming);
  });

  socket.on('call:accept', (p: unknown) => {
    const c = calls.get(String((p as { callId?: string })?.callId));
    if (!isParty(c, userId) || c.calleeId !== userId || c.acceptedAt) return;
    c.acceptedAt = Date.now();
    if (c.timer) clearTimeout(c.timer);
    emit.user(c.callerId, 'call:accepted', { callId: c.id });
    emit.user(c.calleeId, 'call:handled', { callId: c.id, by: socket.id }); // stop ringing on the callee's other tabs
    pushRingOver(c, 'ended'); // … and phones
  });

  socket.on('call:reject', (p: unknown) => {
    const c = calls.get(String((p as { callId?: string })?.callId));
    if (isParty(c, userId) && c.calleeId === userId && !c.acceptedAt) void finishCall(c, 'declined');
  });

  socket.on('call:end', (p: unknown) => {
    const c = calls.get(String((p as { callId?: string })?.callId));
    if (isParty(c, userId)) void finishCall(c, 'ended');
  });

  // SDP offers/answers, ICE candidates, and in-call state (mute/camera/upgrade)
  socket.on('call:signal', (p: unknown) => {
    const { callId, data } = (p ?? {}) as { callId?: string; data?: unknown };
    const c = calls.get(String(callId));
    if (!isParty(c, userId) || !data || JSON.stringify(data).length > 64_000) return;
    emit.user(peerOf(c, userId), 'call:signal', { callId: c.id, data });
  });
}


// ═══════════════════════════════════════════════════════════════
// Group voice/video calls — mesh WebRTC (every participant connects to every other one).
// The server keeps who is in which call and relays SDP/ICE between two named participants.
// Group calls are ALWAYS joined as yourself: every participant's name and photo is shown to the others
// (even in groups where people may send anonymous messages).
// ═══════════════════════════════════════════════════════════════
interface GroupCall {
  id: string;
  conversationId: string;
  kind: 'audio' | 'video';
  startedBy: string;
  participants: Map<string, string>; // userId → socket id of the tab in the call
  everJoined: number; // people who joined (incl. the starter), for the call log
  startedAt: number;
  connectedAt?: number; // when a second person joined
  ringTimer?: NodeJS.Timeout;
  title: string;
  ringing: Set<string>; // members whose phones were rung and who haven't answered
}
const groupCalls = new Map<string, GroupCall>();
const groupCallByConversation = new Map<string, string>();
export const MAX_GROUP_CALL = 8;

function inGroupCall(userId: string) {
  for (const g of groupCalls.values()) if (g.participants.has(userId)) return true;
  return false;
}

async function profiles(ids: string[]) {
  if (!ids.length) return [];
  const { rows } = await query<{ id: string; username: string; display_name: string; avatar_url: string | null }>(
    'SELECT id, username, display_name, avatar_url FROM users WHERE id = ANY($1::uuid[])',
    [ids],
  );
  return rows.map((r) => ({ id: r.id, username: r.username, displayName: r.display_name, avatarUrl: r.avatar_url }));
}

async function groupMembers(conversationId: string, userId: string) {
  const { messageService } = await import('../services/message.service.js');
  return messageService.groupCallMembers(conversationId, userId);
}

/** Tell every member of the group whether a call is running (drives the "Join call" banner). */
async function broadcastGroupCallState(conversationId: string) {
  const { rows } = await query<{ user_id: string }>('SELECT user_id FROM conversation_participants WHERE conversation_id = $1', [conversationId]);
  const callId = groupCallByConversation.get(conversationId);
  const g = callId ? groupCalls.get(callId) : undefined;
  emit.users(rows.map((r) => r.user_id), 'gcall:state', g
    ? { conversationId, callId: g.id, kind: g.kind, participants: await profiles([...g.participants.keys()]) }
    : { conversationId, callId: null });
}

/** Stop the group ring on these members' phones. */
function pushGroupRingOver(g: GroupCall, userIds: string[], reason: 'missed' | 'ended') {
  for (const id of userIds) g.ringing.delete(id);
  void pushToUsers(userIds, {
    data: { type: 'call_end', callId: g.id, conversationId: g.conversationId, kind: g.kind, reason, name: g.title, group: true },
    ttl: reason === 'missed' ? 24 * 3600 : 60,
    visible: ringOverOnIphone(g, reason, g.title, g.title),
  });
}

async function endGroupCall(g: GroupCall) {
  if (!groupCalls.has(g.id)) return;
  groupCalls.delete(g.id);
  groupCallByConversation.delete(g.conversationId);
  if (g.ringTimer) clearTimeout(g.ringTimer);
  // Only while their phones can still be ringing; afterwards the ring has stopped by itself
  if (Date.now() - g.startedAt < RING_TIMEOUT_MS + 5000) pushGroupRingOver(g, [...g.ringing], g.connectedAt ? 'ended' : 'missed');
  const ids = [...g.participants.keys()];
  g.participants.clear();
  if (ids.length) emit.users(ids, 'gcall:ended', { callId: g.id });
  await broadcastGroupCallState(g.conversationId).catch(() => {});
  try {
    const { messageService } = await import('../services/message.service.js');
    await messageService.recordCall(g.conversationId, g.startedBy, {
      kind: g.kind,
      status: g.connectedAt ? 'ended' : 'missed',
      duration: g.connectedAt ? Math.round((Date.now() - g.connectedAt) / 1000) : 0,
      group: true,
      participants: g.everJoined,
    });
  } catch (err) {
    logger.error({ err }, 'failed to record group call');
  }
}

async function leaveGroupCall(g: GroupCall, userId: string) {
  if (!g.participants.delete(userId)) return;
  emit.users([...g.participants.keys()], 'gcall:peer-left', { callId: g.id, userId });
  if (g.participants.size === 0) return void endGroupCall(g);
  await broadcastGroupCallState(g.conversationId).catch(() => {});
}

function leaveGroupCallsOnSocket(userId: string, socketId: string) {
  for (const g of groupCalls.values()) if (g.participants.get(userId) === socketId) void leaveGroupCall(g, userId);
}

function registerGroupCallHandlers(socket: Socket, userId: string) {
  const validId = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v);

  // Is a call running in this group? (on opening the chat)
  socket.on('gcall:status', async (p: unknown, ack?: (r: unknown) => void) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    try {
      const conversationId = (p as { conversationId?: unknown })?.conversationId;
      if (!validId(conversationId)) return reply({ callId: null });
      await groupMembers(conversationId, userId);
      const g = groupCalls.get(groupCallByConversation.get(conversationId) ?? '');
      reply(g ? { callId: g.id, kind: g.kind, participants: await profiles([...g.participants.keys()]) } : { callId: null });
    } catch {
      reply({ callId: null });
    }
  });

  /** Start a call in a group — or join the one already running there. Others are rung. */
  socket.on('gcall:start', async (p: unknown, ack?: (r: unknown) => void) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    try {
      const { conversationId, kind } = (p ?? {}) as { conversationId?: unknown; kind?: unknown };
      if (!validId(conversationId)) return reply({ error: 'Invalid conversation' });
      const members = await groupMembers(conversationId, userId);
      if (inCall(userId)) return reply({ error: "You're already in a call" });

      const existing = groupCalls.get(groupCallByConversation.get(conversationId) ?? '');
      if (existing) return reply(await joinCall(existing));

      const g: GroupCall = {
        id: randomUUID(), conversationId, kind: kind === 'video' ? 'video' : 'audio', startedBy: userId,
        participants: new Map([[userId, socket.id]]), everJoined: 1, startedAt: Date.now(), title: 'Group call', ringing: new Set(),
      };
      groupCalls.set(g.id, g);
      groupCallByConversation.set(conversationId, g.id);
      // Nobody joined within the ring time → missed
      g.ringTimer = setTimeout(() => { if (!g.connectedAt) void endGroupCall(g); }, RING_TIMEOUT_MS);

      const [me] = await profiles([userId]);
      const conv = await one<{ title: string | null }>('SELECT title FROM conversations WHERE id = $1', [conversationId]);
      emit.users(members.filter((id) => id !== userId && isOnline(id)), 'gcall:ring', {
        callId: g.id, conversationId, kind: g.kind, title: conv?.title ?? null, from: me,
      });
      g.title = conv?.title || 'Group call';
      g.ringing = new Set(members.filter((id) => id !== userId && !g.participants.has(id)));
      void pushToUsers([...g.ringing], {
        data: { type: 'call', callId: g.id, conversationId, kind: g.kind, name: g.title, avatarUrl: me?.avatarUrl ?? '', group: true },
        ttl: Math.round(RING_TIMEOUT_MS / 1000),
        visible: { kind: 'call', title: g.title, body: `${me?.displayName ?? 'Someone'} started a ${g.kind === 'video' ? 'video' : 'voice'} call`, categoryId: 'incoming_call', collapseId: g.id },
      });
      await broadcastGroupCallState(conversationId);
      reply({ callId: g.id, conversationId, kind: g.kind, participants: [] });
    } catch (err) {
      reply({ error: err instanceof Error ? err.message : 'Call failed' });
    }
  });

  async function joinCall(g: GroupCall) {
    await groupMembers(g.conversationId, userId); // still a member?
    if (g.participants.has(userId)) return { callId: g.id, conversationId: g.conversationId, kind: g.kind, participants: await profiles([...g.participants.keys()].filter((id) => id !== userId)) };
    if (inCall(userId)) return { error: "You're already in a call" };
    if (g.participants.size >= MAX_GROUP_CALL) return { error: `Group calls are limited to ${MAX_GROUP_CALL} people` };
    const others = [...g.participants.keys()];
    g.participants.set(userId, socket.id);
    g.everJoined += 1;
    if (!g.connectedAt) { g.connectedAt = Date.now(); if (g.ringTimer) clearTimeout(g.ringTimer); }
    const [me] = await profiles([userId]);
    // Everyone already inside expects an offer from the newcomer
    emit.users(others, 'gcall:peer-joined', { callId: g.id, user: me });
    emit.user(userId, 'gcall:handled', { callId: g.id, by: socket.id }); // stop ringing on my other tabs
    if (g.ringing.has(userId)) pushGroupRingOver(g, [userId], 'ended'); // … and phones
    await broadcastGroupCallState(g.conversationId);
    return { callId: g.id, conversationId: g.conversationId, kind: g.kind, participants: await profiles(others) };
  }

  socket.on('gcall:join', async (p: unknown, ack?: (r: unknown) => void) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    try {
      const g = groupCalls.get(String((p as { callId?: unknown })?.callId));
      if (!g) return reply({ error: 'This call has ended' });
      reply(await joinCall(g));
    } catch (err) {
      reply({ error: err instanceof Error ? err.message : "Couldn't join the call" });
    }
  });

  socket.on('gcall:decline', (p: unknown) => {
    const callId = String((p as { callId?: unknown })?.callId);
    emit.user(userId, 'gcall:handled', { callId, by: socket.id });
    const g = groupCalls.get(callId);
    if (g?.ringing.has(userId)) pushGroupRingOver(g, [userId], 'ended');
  });

  socket.on('gcall:leave', (p: unknown) => {
    const g = groupCalls.get(String((p as { callId?: unknown })?.callId));
    if (g) void leaveGroupCall(g, userId);
  });

  // SDP / ICE between two participants of the same call, plus mute/camera state
  socket.on('gcall:signal', (p: unknown) => {
    const { callId, to, data } = (p ?? {}) as { callId?: unknown; to?: unknown; data?: unknown };
    const g = groupCalls.get(String(callId));
    if (!g || typeof to !== 'string' || !g.participants.has(userId) || !g.participants.has(to) || to === userId) return;
    if (!data || JSON.stringify(data).length > 64_000) return;
    emit.user(to, 'gcall:signal', { callId: g.id, from: userId, data });
  });
}


// ── reconnect grace for calls ──
const CALL_RECONNECT_GRACE_MS = 20_000;

/** True when the user's seat in a group call is still tied to this (now closed) socket. */
function socketStillInGroupCall(userId: string, socketId: string) {
  for (const g of groupCalls.values()) if (g.participants.get(userId) === socketId) return true;
  return false;
}

/** A participant who reconnected keeps their place; the seat now points at the new socket. */
function rebindGroupCalls(userId: string, socketId: string) {
  for (const g of groupCalls.values()) {
    const seat = g.participants.get(userId);
    // Only take over a seat whose connection is gone (a reconnect) — not one held by another open tab
    if (seat && seat !== socketId && !io?.sockets.sockets.has(seat)) g.participants.set(userId, socketId);
  }
}
