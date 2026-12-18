// ═══════════════════════════════════════════════════════════════
// Ranked "for you" feed — modelled on Facebook's News Feed ranking.
//  1. Candidates: recent posts the viewer may see — their network, everyone public, and (main feed) posts from
//     communities they joined. Same visibility filters as the newest-first feed.
//  2. Signals per post (all batched, a handful of queries per feed build):
//     • relationship: you / friend / someone you follow / a community you're in
//     • affinity with the author (60 days): your likes, comments, shares and DMs with them, what they do on YOUR
//       posts (reciprocity) — minus posts of theirs you hid or reported ("see fewer posts like this")
//     • social proof: how many of your friends liked or commented on it
//     • engagement: likes, comments (×3), shares (×5), momentum (likes in the last 24 h), and engagement per view
//     • your taste: whether you tend to engage with videos, photos or text
//     • freshness: time decay, plus a boost for brand-new posts from friends you haven't seen
//     • already seen: pushed down hard so the top of the feed keeps changing
//  3. Score = relationship × engagement × quality × taste × decay × seen-penalty (+ a little randomness per visit).
//  4. Diversity: never the same person twice in a row, at most two posts per person near the top.
//  5. The ranked list is saved as a short-lived session so paging never repeats; after the ranked window, older
//     posts continue newest-first.
// Anonymous posts carry no author in the DB, so no personal signal can ever be computed about who wrote them.
// ═══════════════════════════════════════════════════════════════
import { query } from '../config/db.js';
import { encodeCursor } from '../lib/serialize.js';
import { emit } from '../lib/realtime.js';
import { identityService } from './identity.service.js';
import { type FeedOptions, feedWhere, hydratePosts, POST_COLUMNS } from './feed.service.js';

const WINDOW_DAYS = 21;          // look this far back for candidates…
const WIDE_WINDOW_DAYS = 365;    // …or further when the network is quiet
const MAX_CANDIDATES = 500;
const SESSION_HOURS = 48;        // long enough that a feed left open overnight can still be scrolled on

type Kind = 'video' | 'photo' | 'text';

interface Candidate {
  id: string; author_id: string | null; community_id: string | null; created_at: Date;
  likes_count: number; comments_count: number; shares_count: number; views_count: number;
  media: { type: string }[]; is_share: boolean; own: boolean; friend: boolean; following: boolean;
  views: number | null; last_seen_at: Date | null; likes_24h: number;
}

/** Everything about the viewer that scoring needs besides the post itself. */
export interface Signals {
  affinity: number;          // with this post's author; negative after hides / reports
  friendEngagers: number;    // the viewer's friends who liked or commented on this post
  taste: Record<Kind, number>; // ~1 = neutral; >1 = the viewer engages with this kind more than average
}

const kindOf = (c: { media: { type: string }[] | null; is_share?: boolean }): Kind =>
  c.media?.some((m) => m.type === 'video') ? 'video' : c.media?.some((m) => m.type === 'image') ? 'photo' : 'text';

/**
 * How far a post sinks once the viewer has seen it: almost out of sight at first, recovering a little over the days,
 * and further down with every extra time it was seen — so unseen posts (even older ones) come first, and when there
 * is nothing new left the seen ones take turns instead of the same video leading every visit.
 * Your own post counts as seen (you made it), whether or not the app reported it.
 */
function seenFactor(c: Candidate, now: number) {
  if (!c.views) return c.own ? 0.1 : 1;
  const agoH = c.last_seen_at ? (now - new Date(c.last_seen_at).getTime()) / 3_600_000 : 99;
  return (agoH < 2 ? 0.01 : agoH < 24 ? 0.02 : agoH < 72 ? 0.05 : 0.1) / c.views;
}

/** Score one candidate. Exported for tests. */
export function scorePost(c: Candidate, s: Signals, now = Date.now()) {
  const ageH = Math.max(0, (now - new Date(c.created_at).getTime()) / 3_600_000);

  // Relationship: you > friends > people you follow / your communities > everyone else
  let rel = 1;
  if (c.own) rel = 1.6;
  else {
    if (c.friend) rel += 2;
    if (c.following) rel += 1.2;
    if (c.community_id) rel += 0.8; // a community you joined (only those reach the main feed)
    // How much you two interact — log scale so one superfan relationship can't drown everything else
    if (s.affinity > 0) rel += Math.min(3, Math.log1p(s.affinity) * 0.9);
    // Friends of yours engaged with it ("Rafi and 2 others liked this")
    rel += Math.min(1.5, 0.7 * Math.log1p(s.friendEngagers));
  }
  // Negative feedback: you hid / reported their posts → see much less of them
  if (s.affinity < 0) rel *= Math.max(0.12, 1 + s.affinity * 0.08);

  // Engagement: comments and shares say more than likes; fresh likes show momentum
  const engagement = 1 + Math.log1p(c.likes_count + 3 * c.comments_count + 5 * c.shares_count) + 0.6 * Math.log1p(c.likes_24h);
  // Quality: engagement relative to how many people saw it (a post 50 people saw and 20 liked beats 1000 views, 25 likes)
  const quality = c.views_count >= 10
    ? 1 + Math.min(0.8, ((c.likes_count + 2 * c.comments_count + 3 * c.shares_count) / c.views_count) * 1.5)
    : 1;

  const kind = kindOf(c);
  const type = (kind === 'video' ? 1.2 : kind === 'photo' ? 1.1 : c.is_share ? 0.95 : 1) * s.taste[kind];

  // Time decay (gravity): a post loses about half its weight in its first few hours, then keeps sinking
  const decay = 1 / Math.pow(ageH + 2, 1.3);
  let score = rel * engagement * quality * type * decay;

  // New from people you're close to and you haven't seen it yet → give it a chance near the top
  if ((c.friend || c.following) && !c.views && ageH < 6) score *= 1.5;

  // Already seen: push it down hard so the top of the feed keeps changing
  score *= seenFactor(c, now);
  // Your own brand-new post shows at the top for you (like Facebook) until you've seen it a couple of times
  if (c.own && ageH < 0.5 && (c.views ?? 0) < 2) score += 1000;
  return score;
}

/**
 * Reels score — modelled on Facebook/Instagram Reels, which is a DISCOVERY surface: what's engaging and new to you
 * matters more than who posted it. Compared with the main feed: relationship counts for much less, engagement and
 * engagement-per-view count for more, freshness decays over days (not hours), reels you haven't watched get a
 * boost, ones you've watched sink hard, and there's more shuffle per visit so the order never feels fixed.
 */
export function scoreReel(c: Candidate, s: Signals, now = Date.now()) {
  const ageH = Math.max(0, (now - new Date(c.created_at).getTime()) / 3_600_000);
  let rel = 1;
  if (!c.own) {
    if (c.friend) rel += 0.6;
    if (c.following) rel += 0.5;
    if (s.affinity > 0) rel += Math.min(1.2, Math.log1p(s.affinity) * 0.4);
    rel += Math.min(1, 0.5 * Math.log1p(s.friendEngagers));
  }
  if (s.affinity < 0) rel *= Math.max(0.1, 1 + s.affinity * 0.1);

  const engagement = 1 + Math.log1p(c.likes_count + 3 * c.comments_count + 5 * c.shares_count) + 0.8 * Math.log1p(c.likes_24h);
  const quality = c.views_count >= 5
    ? 1 + Math.min(1.2, ((c.likes_count + 2 * c.comments_count + 3 * c.shares_count) / c.views_count) * 2)
    : 1.15; // new reel with few views: give it a fair chance to be discovered
  const decay = 1 / Math.pow(ageH / 24 + 1, 0.8);
  let score = rel * engagement * quality * s.taste.video * decay;

  if (!c.views && !c.own) score *= 1.6; // never watched → show it
  return score * seenFactor(c, now);
}

/** Re-order so one person never fills the top: no two in a row, max two per person in the first 30. */
export function diversify<T extends { id: string; author_id: string | null }>(sorted: T[]) {
  const pool = [...sorted];
  const out: T[] = [];
  const perAuthor = new Map<string, number>();
  const key = (x: T) => x.author_id ?? `anon:${x.id}`;
  while (pool.length) {
    const last = out.length ? key(out[out.length - 1]!) : null;
    let i = pool.findIndex((x) => key(x) !== last && (out.length >= 30 || (perAuthor.get(key(x)) ?? 0) < 2));
    if (i < 0) i = 0;
    const [x] = pool.splice(i, 1);
    out.push(x!);
    perAuthor.set(key(x!), (perAuthor.get(key(x!)) ?? 0) + 1);
  }
  return out;
}

/** Affinity between the viewer and each author over the last 60 days (positive and negative interactions). */
async function loadAffinity(viewerId: string, authors: string[]) {
  const out = new Map<string, number>();
  if (!authors.length) return out;
  const { rows } = await query<{ author_id: string; n: number }>(
    `SELECT author_id, sum(n)::float AS n FROM (
       -- you → them
       SELECT p.author_id, count(*) * 1.0 AS n FROM post_likes l JOIN posts p ON p.id = l.post_id
        WHERE l.user_id = $1 AND l.created_at > now() - interval '60 days' AND p.author_id = ANY($2::uuid[]) GROUP BY 1
       UNION ALL
       SELECT p.author_id, count(*) * 2.0 FROM comments c JOIN posts p ON p.id = c.post_id
        WHERE c.author_id = $1 AND c.created_at > now() - interval '60 days' AND p.author_id = ANY($2::uuid[]) GROUP BY 1
       UNION ALL
       SELECT o.author_id, count(*) * 3.0 FROM posts s JOIN posts o ON o.id = s.shared_post_id
        WHERE s.author_id = $1 AND s.is_share AND s.created_at > now() - interval '60 days' AND o.author_id = ANY($2::uuid[]) GROUP BY 1
       UNION ALL
       -- private messages in your 1:1 chats with them (capped so a long chat doesn't dominate)
       SELECT op.user_id, LEAST(count(*) * 0.5, 10) FROM messages m
         JOIN conversations cv ON cv.id = m.conversation_id AND NOT cv.is_group
         JOIN conversation_participants op ON op.conversation_id = cv.id AND op.user_id <> $1
        WHERE m.sender_id = $1 AND m.created_at > now() - interval '30 days' AND op.user_id = ANY($2::uuid[]) GROUP BY 1
       UNION ALL
       -- them → you (reciprocity)
       SELECT l.user_id, count(*) * 0.5 FROM post_likes l JOIN posts p ON p.id = l.post_id
        WHERE p.author_id = $1 AND l.created_at > now() - interval '60 days' AND l.user_id = ANY($2::uuid[]) GROUP BY 1
       UNION ALL
       SELECT c.author_id, count(*) * 1.0 FROM comments c JOIN posts p ON p.id = c.post_id
        WHERE p.author_id = $1 AND c.created_at > now() - interval '60 days' AND c.author_id = ANY($2::uuid[]) GROUP BY 1
       UNION ALL
       -- negative feedback: posts of theirs you hid ("see fewer posts like this") or reported
       SELECT p.author_id, count(*) * -6.0 FROM post_hides h JOIN posts p ON p.id = h.post_id
        WHERE h.user_id = $1 AND h.created_at > now() - interval '90 days' AND p.author_id = ANY($2::uuid[]) GROUP BY 1
       UNION ALL
       SELECT p.author_id, count(*) * -15.0 FROM reports r JOIN posts p ON r.target_type = 'post' AND p.id = r.target_id
        WHERE r.reporter_id = $1 AND p.author_id = ANY($2::uuid[]) GROUP BY 1
     ) x GROUP BY author_id`,
    [viewerId, authors],
  );
  for (const r of rows) out.set(r.author_id, Number(r.n));
  return out;
}

/** How many of the viewer's friends liked or commented on each post. */
async function loadFriendEngagers(viewerId: string, postIds: string[]) {
  const out = new Map<string, number>();
  if (!postIds.length) return out;
  const { rows } = await query<{ post_id: string; n: number }>(
    `SELECT x.post_id, count(DISTINCT x.user_id)::int AS n FROM (
       SELECT post_id, user_id FROM post_likes WHERE post_id = ANY($2::uuid[])
       UNION ALL
       SELECT post_id, author_id FROM comments WHERE post_id = ANY($2::uuid[]) AND author_id IS NOT NULL AND NOT is_removed
     ) x JOIN friend_edges f ON f.user_id = $1 AND f.friend_id = x.user_id
     GROUP BY x.post_id`,
    [viewerId, postIds],
  );
  for (const r of rows) out.set(r.post_id, r.n);
  return out;
}

/** The viewer's taste: which kinds of posts (video / photo / text) they like and comment on, over 60 days. */
async function loadTaste(viewerId: string): Promise<Record<Kind, number>> {
  const neutral = { video: 1, photo: 1, text: 1 };
  const { rows } = await query<{ media: { type: string }[] | null; n: number }>(
    `SELECT p.media, count(*)::int AS n FROM (
       SELECT post_id FROM post_likes WHERE user_id = $1 AND created_at > now() - interval '60 days'
       UNION ALL
       SELECT post_id FROM comments WHERE author_id = $1 AND created_at > now() - interval '60 days'
     ) i JOIN posts p ON p.id = i.post_id
     GROUP BY p.media`,
    [viewerId],
  );
  const counts = { video: 0, photo: 0, text: 0 };
  for (const r of rows) counts[kindOf({ media: r.media })] += r.n;
  const total = counts.video + counts.photo + counts.text;
  if (total < 5) return neutral; // not enough history yet — treat every kind the same
  // Share of each kind vs an even split, smoothed and clamped to 0.75 – 1.5
  const t = (k: Kind) => Math.min(1.5, Math.max(0.75, ((counts[k] + 1) / (total + 3)) * 3));
  return { video: t('video'), photo: t('photo'), text: t('text') };
}

/** `continuing`: the viewer was already scrolling and their saved ranking is gone — leave out what they've just seen. */
async function buildSession(opts: FeedOptions, continuing = false) {
  const viewer = opts.viewer;
  const load = async (days: number) => {
    const params: unknown[] = [];
    const add = (v: unknown) => { params.push(v); return `$${params.length}`; };
    const where = feedWhere(opts, add);
    if (!where) return null;
    where.push(`p.created_at > now() - ${add(`${days} days`)}::interval`);
    const v = viewer ? add(viewer.id) : null;
    const { rows } = await query<Candidate>(
      `SELECT p.id, p.author_id, p.community_id, p.created_at, p.likes_count, p.comments_count, p.shares_count, p.views_count,
              p.media, p.is_share,
              ${v ? `p.author_id = ${v}` : 'false'} AS own,
              ${v ? `EXISTS (SELECT 1 FROM friend_edges f WHERE f.user_id = ${v} AND f.friend_id = p.author_id)` : 'false'} AS friend,
              ${v ? `EXISTS (SELECT 1 FROM follows fo WHERE fo.follower_id = ${v} AND fo.followee_id = p.author_id)` : 'false'} AS following,
              ${v ? 'pv.views' : 'NULL::int'} AS views, ${v ? 'pv.last_seen_at' : 'NULL::timestamptz'} AS last_seen_at,
              (SELECT count(*) FROM post_likes l WHERE l.post_id = p.id AND l.created_at > now() - interval '24 hours')::int AS likes_24h
         FROM posts p
         LEFT JOIN users u ON u.id = p.author_id
         ${v ? `LEFT JOIN post_views pv ON pv.post_id = p.id AND pv.user_id = ${v}` : ''}
        WHERE ${where.join(' AND ')}
        ORDER BY p.created_at DESC, p.id DESC
        LIMIT ${add(MAX_CANDIDATES)}`,
      params,
    );
    return rows;
  };
  let rows = await load(WINDOW_DAYS);
  if (rows === null) return null;
  if (rows.length < 60) rows = (await load(WIDE_WINDOW_DAYS)) ?? [];

  // Viewer signals (signed-in only; visitors get the network-wide ranking)
  const authors = [...new Set(rows.map((r) => r.author_id).filter((a): a is string => !!a && a !== viewer?.id))];
  const [affinity, friendEngagers, taste] = viewer
    ? await Promise.all([loadAffinity(viewer.id, authors), loadFriendEngagers(viewer.id, rows.map((r) => r.id)), loadTaste(viewer.id)])
    : [new Map<string, number>(), new Map<string, number>(), { video: 1, photo: 1, text: 1 }];

  const now = Date.now();
  const reels = opts.media === 'video';
  const shuffle = (by: number) => 1 - by + Math.random() * 2 * by;
  const scored = rows.map((r) => {
    const sig = { affinity: r.author_id ? (affinity.get(r.author_id) ?? 0) : 0, friendEngagers: friendEngagers.get(r.id) ?? 0, taste };
    return {
      ...r,
      // Reels shuffle more per visit (±30%) than the main feed (±10%). Posts already seen shuffle the most (±60%):
      // on a quiet day, when everything has been seen, the feed still doesn't open with the same post every time
      score: (reels ? scoreReel(r, sig, now) : scorePost(r, sig, now)) * shuffle(r.views ? 0.6 : reels ? 0.3 : 0.1),
    };
  });
  scored.sort((a, b) => b.score - a.score);
  const justSeen = (r: Candidate) => !!r.last_seen_at && now - new Date(r.last_seen_at).getTime() < 2 * SESSION_HOURS * 3_600_000;
  const ordered = diversify(continuing ? scored.filter((r) => !justSeen(r)) : scored);
  const oldest = rows.at(-1);
  const { rows: s } = await query<{ id: string }>(
    'INSERT INTO feed_sessions (user_id, post_ids, floor_ts, floor_id) VALUES ($1, $2, $3, $4) RETURNING id',
    [viewer?.id ?? null, ordered.map((x) => x.id), oldest?.created_at ?? null, oldest?.id ?? null],
  );
  return { id: s[0]!.id, postIds: ordered.map((x) => x.id), floorTs: oldest?.created_at ?? null, floorId: oldest?.id ?? null };
}

/** Ranked feed page. Cursor "r.<session>.<offset>" pages the saved ranking; then a normal cursor continues older posts. */
export async function rankedFeed(opts: FeedOptions) {
  // The main "Everything" feed also mixes in posts from communities the viewer joined (Facebook groups-style)
  if ((opts.mode ?? 'all') === 'all' && !opts.media && opts.viewer) opts = { ...opts, withJoinedCommunities: true };
  const limit = opts.limit ?? 20;
  const viewer = opts.viewer;
  let session: { id: string; postIds: string[]; floorTs: Date | null; floorId: string | null } | null = null;
  let offset = 0;
  const m = /^r\.([0-9a-f-]{36})\.(\d{1,4})$/i.exec(opts.cursor ?? '');
  if (m) {
    const { rows } = await query(
      `SELECT id, post_ids, floor_ts, floor_id FROM feed_sessions
        WHERE id = $1 AND user_id IS NOT DISTINCT FROM $2 AND created_at > now() - make_interval(hours => $3)`,
      [m[1], viewer?.id ?? null, SESSION_HOURS],
    );
    if (rows[0]) {
      session = { id: rows[0].id, postIds: rows[0].post_ids, floorTs: rows[0].floor_ts, floorId: rows[0].floor_id };
      offset = Number(m[2]);
    }
  }
  if (!session) session = await buildSession(opts, !!m);
  if (!session) return { posts: [], cursor: null, hasMore: false };

  const ids = session.postIds.slice(offset, offset + limit);
  let rows: any[] = [];
  if (ids.length) {
    // Re-check every filter at read time (a post may have been removed or hidden since the ranking was made)
    const params: unknown[] = [];
    const add = (v: unknown) => { params.push(v); return `$${params.length}`; };
    const where = feedWhere(opts, add) ?? ['false'];
    where.push(`p.id = ANY(${add(ids)}::uuid[])`);
    const liked = viewer ? `EXISTS (SELECT 1 FROM post_likes l WHERE l.post_id = p.id AND l.user_id = ${add(viewer.id)})` : 'false';
    const res = await query(`SELECT ${POST_COLUMNS}, ${liked} AS liked FROM posts p LEFT JOIN users u ON u.id = p.author_id WHERE ${where.join(' AND ')}`, params);
    const byId = new Map(res.rows.map((r) => [r.id as string, r]));
    rows = ids.map((id) => byId.get(id)).filter(Boolean);
  }
  const next = offset + limit;
  let cursor: string | null = null;
  if (next < session.postIds.length) cursor = `r.${session.id}.${next}`;
  else if (session.floorTs && session.floorId) cursor = encodeCursor(session.floorTs, session.floorId); // older posts, newest first
  return { posts: await hydratePosts(rows, viewer), cursor, hasMore: !!cursor };
}

/**
 * The viewer saw these posts (counted again for ranking only after 30 minutes).
 * A person's FIRST view of a post also bumps its public views_count — never the author's own view
 * (anonymous authors are recognised with the HMAC check, nothing is stored about it).
 */
export async function markSeen(userId: string, postIds: string[]) {
  const ids = [...new Set(postIds)].slice(0, 50);
  if (!ids.length) return;
  const ownAnon = [...(await identityService.ownedBy(ids, userId))];
  const { rows } = await query<{ id: string; views_count: number; community_id: string | null }>(
    `WITH ins AS (
       INSERT INTO post_views (user_id, post_id)
       SELECT $1, p.id FROM posts p WHERE p.id = ANY($2::uuid[]) AND p.deleted_at IS NULL
       ON CONFLICT (user_id, post_id) DO UPDATE SET views = post_views.views + 1, last_seen_at = now()
         WHERE post_views.last_seen_at < now() - interval '30 minutes'
       RETURNING post_id, (xmax = 0) AS fresh
     )
     UPDATE posts p SET views_count = p.views_count + 1
       FROM ins
      WHERE ins.fresh AND p.id = ins.post_id
        AND p.author_id IS DISTINCT FROM $1 AND NOT (p.id = ANY($3::uuid[]))
        AND NOT p.is_pending
      RETURNING p.id, p.views_count, p.community_id`,
    [userId, ids, ownAnon],
  );
  for (const r of rows) {
    const payload = { id: r.id, viewsCount: r.views_count };
    if (r.community_id) emit.community(r.community_id, 'post:update', payload);
    else emit.feed('post:update', payload);
  }
}

export async function cleanupFeedSessions() {
  await query('DELETE FROM feed_sessions WHERE created_at < now() - make_interval(hours => $1)', [SESSION_HOURS]);
  await query(`DELETE FROM author_snoozes WHERE until < now()`);
}
