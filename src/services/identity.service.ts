// ═══════════════════════════════════════════════════════════════
// identity.service.ts — THE ONLY module allowed to touch anonymous_post_links and anonymous_comment_links.
// ═══════════════════════════════════════════════════════════════
import type { PoolClient } from 'pg';
import { one, query } from '../config/db.js';
import { env } from '../config/env.js';
import { aesDecrypt, aesEncrypt, hmacHex, safeEqual } from '../lib/crypto.js';
import { AppError, notFound } from '../lib/errors.js';
import { auditService } from './audit.service.js';

const CURRENT_KEY_VERSION = 1;

function keyFor(version: number): string {
  // Key rotation: add IDENTITY_ENC_KEY_V2 etc. and map versions here; re-encrypt with a migration job.
  if (version === 1) return env.IDENTITY_ENC_KEY;
  throw new Error(`Unknown identity key version ${version}`);
}

const linkHmac = (postId: string, userId: string) => hmacHex(env.IDENTITY_HMAC_KEY, `${postId}:${userId}`);
const commentHmac = (commentId: string, userId: string) => hmacHex(env.IDENTITY_HMAC_KEY, `comment:${commentId}:${userId}`);

export const identityService = {
  encryptMapping(postId: string, userId: string) {
    return {
      encryptedUserId: aesEncrypt(userId, keyFor(CURRENT_KEY_VERSION)),
      hmacKey: linkHmac(postId, userId),
      encryptionVersion: CURRENT_KEY_VERSION,
    };
  },

  /** Store the encrypted link. Must run in the same transaction as the post insert. */
  async storeLink(client: PoolClient, postId: string, userId: string) {
    const m = this.encryptMapping(postId, userId);
    await client.query(
      `INSERT INTO anonymous_post_links (post_id, encrypted_user_id, hmac_key, encryption_version) VALUES ($1,$2,$3,$4)`,
      [postId, m.encryptedUserId, m.hmacKey, m.encryptionVersion],
    );
  },

  /**
   * Ownership proof WITHOUT decryption: recompute HMAC(postId:userId) and compare.
   * Used so authors can delete their own anonymous posts. Not a lookup — it can only
   * answer "is this specific user the author?" for the requesting user themself.
   */
  async ownedBy(postIds: string[], userId: string): Promise<Set<string>> {
    if (postIds.length === 0) return new Set();
    const { rows } = await query<{ post_id: string; hmac_key: string }>(
      'SELECT post_id, hmac_key FROM anonymous_post_links WHERE post_id = ANY($1::uuid[])',
      [postIds],
    );
    return new Set(rows.filter((r) => safeEqual(r.hmac_key, linkHmac(r.post_id, userId))).map((r) => r.post_id));
  },

  /** Same as storeLink, for an anonymous comment. Must run in the same transaction as the comment insert. */
  async storeCommentLink(client: PoolClient, commentId: string, userId: string) {
    await client.query(
      `INSERT INTO anonymous_comment_links (comment_id, encrypted_user_id, hmac_key, encryption_version) VALUES ($1,$2,$3,$4)`,
      [commentId, aesEncrypt(userId, keyFor(CURRENT_KEY_VERSION)), commentHmac(commentId, userId), CURRENT_KEY_VERSION],
    );
  },

  /** Which of these anonymous comments did the requesting user write? HMAC only, like ownedBy. */
  async ownedComments(commentIds: string[], userId: string): Promise<Set<string>> {
    if (commentIds.length === 0) return new Set();
    const { rows } = await query<{ comment_id: string; hmac_key: string }>(
      'SELECT comment_id, hmac_key FROM anonymous_comment_links WHERE comment_id = ANY($1::uuid[])',
      [commentIds],
    );
    return new Set(rows.filter((r) => safeEqual(r.hmac_key, commentHmac(r.comment_id, userId))).map((r) => r.comment_id));
  },

  /** Every anonymous comment this user wrote — used only to erase them when they delete their own account. */
  async anonymousCommentIdsOf(userId: string): Promise<string[]> {
    const out: string[] = [];
    const BATCH = 5000;
    let after = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      const { rows }: { rows: { comment_id: string; hmac_key: string }[] } = await query(
        'SELECT comment_id, hmac_key FROM anonymous_comment_links WHERE comment_id > $1 ORDER BY comment_id LIMIT $2',
        [after, BATCH],
      );
      out.push(...rows.filter((r) => safeEqual(r.hmac_key, commentHmac(r.comment_id, userId))).map((r) => r.comment_id));
      if (rows.length < BATCH) return out;
      after = rows[rows.length - 1]!.comment_id;
    }
  },

  /**
   * Every anonymous post this user wrote. Anonymous posts carry no author, so this scans them in batches and keeps
   * the ones whose HMAC proves ownership. Used for the user's own data download and for admin investigations
   * (which are audit-logged by the caller).
   */
  async anonymousPostsOf(userId: string, columns: string, maxScan = 100_000): Promise<any[]> {
    const out: any[] = [];
    const BATCH = 1000;
    let cursor: { ts: Date; id: string } | null = null;
    for (let scanned = 0; scanned < maxScan; scanned += BATCH) {
      const params: unknown[] = [BATCH];
      if (cursor) params.push(cursor.ts, cursor.id);
      const rows = ((await query(
        `SELECT ${columns}, created_at AS _ts, id AS _id FROM posts WHERE visibility = 'anonymous' AND deleted_at IS NULL
           ${cursor ? 'AND (created_at, id) < ($2, $3)' : ''} ORDER BY created_at DESC, id DESC LIMIT $1`,
        params,
      )) as { rows: any[] }).rows;
      if (!rows.length) break;
      const mine: Set<string> = await identityService.ownedBy(rows.map((r: any) => r._id as string), userId);
      out.push(...rows.filter((r: any) => mine.has(r._id)));
      const last: any = rows[rows.length - 1];
      cursor = { ts: last._ts, id: last._id };
      if (rows.length < BATCH) break;
    }
    return out;
  },

  /**
   * De-anonymisation. Admin only, MFA-gated, reason required.
   * The audit entry is written BEFORE the lookup, so even a failed/aborted lookup is recorded.
   */
  async lookupPostAuthor(postId: string, actor: { id: string; role: string }, reason: string, ip: string | null) {
    return { postId, ...(await reveal('post', postId, actor, reason, ip)) };
  },

  /** The same audited lookup for an anonymous comment. */
  async lookupCommentAuthor(commentId: string, actor: { id: string; role: string }, reason: string, ip: string | null) {
    return { commentId, ...(await reveal('comment', commentId, actor, reason, ip)) };
  },
};

async function reveal(kind: 'post' | 'comment', id: string, actor: { id: string; role: string }, reason: string, ip: string | null) {
  await auditService.log({
    actorId: actor.id,
    actorRole: actor.role,
    action: 'IDENTITY_LOOKUP',
    targetId: id,
    targetType: kind,
    metadata: { reason, ipHash: ip },
  });

  const link = await one<{ encrypted_user_id: string; hmac_key: string; encryption_version: number }>(
    kind === 'post'
      ? 'SELECT encrypted_user_id, hmac_key, encryption_version FROM anonymous_post_links WHERE post_id = $1'
      : 'SELECT encrypted_user_id, hmac_key, encryption_version FROM anonymous_comment_links WHERE comment_id = $1',
    [id],
  );
  if (!link) throw notFound('Anonymous link');

  const userId = aesDecrypt(link.encrypted_user_id, keyFor(link.encryption_version));
  if (!safeEqual(link.hmac_key, kind === 'post' ? linkHmac(id, userId) : commentHmac(id, userId))) {
    await auditService.log({ actorId: actor.id, actorRole: actor.role, action: 'IDENTITY_TAMPER_DETECTED', targetId: id, targetType: kind });
    throw new AppError(500, 'TAMPERED', 'Identity link failed integrity check');
  }

  const user = await one(
    `SELECT id, username, display_name, email, role, is_banned, abuse_score, created_at FROM users WHERE id = $1`,
    [userId],
  );
  return {
    integrity: 'verified' as const,
    user: user
      ? {
          id: user.id, username: user.username, displayName: user.display_name, email: user.email,
          role: user.role, isBanned: user.is_banned, abuseScore: user.abuse_score, createdAt: user.created_at,
        }
      : null, // account deleted since posting
  };
}
