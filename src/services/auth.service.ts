import bcrypt from 'bcryptjs';
import type { Request, Response, CookieOptions } from 'express';
import QRCode from 'qrcode';
import { one, query, tx } from '../config/db.js';
import { env, isProd } from '../config/env.js';
import { aesDecrypt, aesEncrypt, hashIp, randomToken, sha256 } from '../lib/crypto.js';
import { AppError, badRequest, conflict, forbidden, unauthorized } from '../lib/errors.js';
import { assertDeliverableEmail } from '../lib/email-check.js';
import { signAccessToken, signMfaChallenge, verifyMfaChallenge } from '../lib/jwt.js';
import { logger } from '../lib/logger.js';
import { mailTemplates, sendMail } from '../lib/mailer.js';
import { emit } from '../lib/realtime.js';
import { selfUser } from '../lib/serialize.js';
import { generateSecret, otpauthUrl, verifyTotp } from '../lib/totp.js';
import type { Role } from '../types/index.js';
import { auditService } from './audit.service.js';
import { notificationService } from './notification.service.js';
import { getSettings } from './settings.service.js';

const BCRYPT_COST = 12;
// Pre-computed hash so unknown-user logins take the same time (anti user-enumeration)
const DUMMY_HASH = bcrypt.hashSync('dummy-password-for-timing', BCRYPT_COST);
const REFRESH_PATH = '/api/v1/auth';
const GRACE_MS = 60_000;

function cookieBase(): CookieOptions {
  const sameSite = env.COOKIE_SAMESITE ?? (isProd ? 'strict' : 'lax');
  const crossSite = sameSite === 'none';
  return {
    httpOnly: true,
    // Browsers only accept SameSite=None on Secure cookies
    secure: isProd || crossSite,
    sameSite,
    // Cross-site: partitioned (CHIPS) so browsers that block third-party cookies still keep it for this site
    ...(crossSite ? { partitioned: true } : {}),
    domain: env.COOKIE_DOMAIN || undefined,
  };
}

/** Mobile app (X-Client: mobile): the tokens issued in this request are also returned in the JSON body. */
const keepForMobile = (res: Response, key: 'accessToken' | 'refreshToken', token: string) => {
  res.locals.tokens = { ...(res.locals.tokens ?? {}), [key]: token };
};

function setAccessCookie(res: Response, token: string) {
  keepForMobile(res, 'accessToken', token);
  res.cookie('ds_access', token, { ...cookieBase(), path: '/', maxAge: env.ACCESS_TOKEN_TTL_MIN * 60_000 });
}

function setRefreshCookie(res: Response, token: string) {
  keepForMobile(res, 'refreshToken', token);
  res.cookie('ds_refresh', token, { ...cookieBase(), path: REFRESH_PATH, maxAge: env.REFRESH_TOKEN_TTL_DAYS * 86_400_000 });
}

export function clearAuthCookies(res: Response) {
  res.clearCookie('ds_access', { ...cookieBase(), path: '/' });
  res.clearCookie('ds_refresh', { ...cookieBase(), path: REFRESH_PATH });
}

function deviceFingerprint(req: Request) {
  const ip = req.ip ?? '';
  const subnet = ip.includes('.') ? ip.split('.').slice(0, 3).join('.') : ip.split(':').slice(0, 4).join(':');
  return sha256(`${req.headers['user-agent'] ?? ''}|${subnet}`).slice(0, 40);
}

async function createSession(req: Request, res: Response, user: { id: string; role: Role }) {
  const refresh = randomToken(48);
  const session = await one<{ id: string }>(
    `INSERT INTO sessions (user_id, refresh_token_hash, user_agent, ip_hash, expires_at)
     VALUES ($1, $2, $3, $4, now() + ($5 || ' days')::interval) RETURNING id`,
    [user.id, sha256(refresh), (req.headers['user-agent'] ?? '').slice(0, 300), hashIp(req.ip), String(env.REFRESH_TOKEN_TTL_DAYS)],
  );
  setAccessCookie(res, signAccessToken({ sub: user.id, sid: session!.id, role: user.role }));
  setRefreshCookie(res, refresh);
  return session!.id;
}

/** Account-takeover heuristics: alert on sign-in from an unseen device/network. */
async function checkDevice(req: Request, user: { id: string; email: string; role: Role }) {
  const fp = deviceFingerprint(req);
  const existing = await query('SELECT fingerprint FROM known_devices WHERE user_id = $1', [user.id]);
  const known = existing.rows.some((r) => r.fingerprint === fp);
  await query(
    `INSERT INTO known_devices (user_id, fingerprint) VALUES ($1, $2)
     ON CONFLICT (user_id, fingerprint) DO UPDATE SET last_seen = now()`,
    [user.id, fp],
  );
  if (!known && existing.rowCount! > 0) {
    const ua = String(req.headers['user-agent'] ?? 'unknown').slice(0, 120);
    await notificationService.create({ userId: user.id, type: 'security', message: `New sign-in from ${ua}` });
    // Also by email — only while addresses are verified (otherwise it could go to someone who never signed up)
    if (getSettings().features.requireEmailVerification) {
      const t = mailTemplates.newDevice(new Date().toUTCString(), ua);
      void sendMail(user.email, t.subject, t.text, t.html);
    }
    await auditService.log({ actorId: user.id, actorRole: user.role, action: 'NEW_DEVICE_LOGIN', targetId: user.id, targetType: 'user', metadata: { ipHash: hashIp(req.ip) } });
  }
}

async function issueEmailToken(userId: string, type: 'verify' | 'reset') {
  const token = randomToken(32);
  const ttl = type === 'verify' ? '24 hours' : '1 hour';
  // Reset links replace each other (security). Verification links all stay valid for 24h: Gmail groups the emails
  // into one thread and people often click an older one — that must still work.
  if (type === 'reset') await query(`UPDATE email_tokens SET used_at = now() WHERE user_id = $1 AND type = 'reset' AND used_at IS NULL`, [userId]);
  await query(
    `INSERT INTO email_tokens (user_id, type, token_hash, expires_at) VALUES ($1, $2, $3, now() + $4::interval)`,
    [userId, type, sha256(token), ttl],
  );
  return token;
}

/** Moderators and admins can see other people's data, so their passwords still need a minimum strength. */
function assertStaffPassword(role: string | undefined, password: string) {
  if (!role || role === 'user') return;
  if (password.length < 8 || !/[a-zA-Z]/.test(password) || !/[0-9]/.test(password)) {
    throw badRequest('WEAK_PASSWORD', 'Staff accounts need a password of at least 8 characters, with a letter and a number');
  }
}

async function consumeEmailToken(token: string, type: 'verify' | 'reset') {
  const row = await one<{ id: string; user_id: string }>(
    `UPDATE email_tokens SET used_at = now()
      WHERE token_hash = $1 AND type = $2 AND used_at IS NULL AND expires_at > now()
      RETURNING id, user_id`,
    [sha256(token), type],
  );
  if (!row) throw badRequest('INVALID_TOKEN', 'This link is invalid or has expired');
  return row.user_id;
}

export async function getSelf(userId: string) {
  const row = await one('SELECT * FROM users WHERE id = $1', [userId]);
  if (!row) throw unauthorized();
  return selfUser(row, getSettings().limits.anonAccountAgeHours);
}

export const authService = {
  async signup(req: Request, res: Response, input: { username: string; email: string; password: string; displayName: string; birthDate?: string; gender?: string; website?: string }) {
    if (input.website) throw badRequest('INVALID', 'Unable to create account'); // honeypot
    if (!getSettings().features.registrationEnabled) throw forbidden('REGISTRATION_CLOSED', 'Registration is currently closed');
    // Only real inboxes: no disposable domains, and the domain must accept mail (MX). With email verification on,
    // the link proves the rest.
    await assertDeliverableEmail(input.email);

    const clash = await one<{ username_taken: boolean; email_taken: boolean }>(
      `SELECT bool_or(lower(username) = lower($1)) AS username_taken, bool_or(lower(email) = lower($2)) AS email_taken
         FROM users WHERE lower(username) = lower($1) OR lower(email) = lower($2)`,
      [input.username, input.email],
    );
    if (clash?.username_taken) throw conflict('USERNAME_TAKEN', 'That username is taken');
    if (clash?.email_taken) throw conflict('ACCOUNT_EXISTS', 'An account with these details already exists');

    const hash = await bcrypt.hash(input.password, BCRYPT_COST);
    const user = await one<{ id: string; role: Role; email: string }>(
      `INSERT INTO users (username, email, password_hash, display_name, birth_date, gender)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, role, email`,
      [input.username, input.email, hash, input.displayName, input.birthDate ?? null, input.gender ?? null],
    );

    // Verification link — only when the admin requires verified emails (Settings → "Require verified email").
    // Turned off, sign-up sends no email at all; SMTP is then only used for password resets.
    if (getSettings().features.requireEmailVerification) {
      const token = await issueEmailToken(user!.id, 'verify');
      const t = mailTemplates.verify(`${env.FRONTEND_URL}/verify-email?token=${token}`);
      void sendMail(user!.email, t.subject, t.text, t.html);
    }

    await createSession(req, res, user!);
    await query(`INSERT INTO known_devices (user_id, fingerprint) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [user!.id, deviceFingerprint(req)]);
    await auditService.log({ actorId: user!.id, actorRole: 'user', action: 'USER_SIGNUP', targetId: user!.id, targetType: 'user', metadata: { ipHash: hashIp(req.ip) } });
    emit.staff('admin:signup', { username: input.username });
    return getSelf(user!.id);
  },

  async login(req: Request, res: Response, identifier: string, password: string) {
    const user = await one(
      `SELECT * FROM users WHERE lower(email) = lower($1) OR lower(username) = lower($1) LIMIT 1`,
      [identifier],
    );
    const ok = await bcrypt.compare(password, user?.password_hash ?? DUMMY_HASH);
    if (!user || !ok) {
      if (user) await auditService.log({ actorId: user.id, action: 'LOGIN_FAILED', targetId: user.id, targetType: 'user', metadata: { ipHash: hashIp(req.ip) } });
      throw unauthorized('INVALID_CREDENTIALS', 'Incorrect email/username or password');
    }
    // Suspended accounts still sign in (password + 2FA as usual), but the session only opens the suspension page:
    // see the reason, request a review, download their posts, log out. Every other endpoint answers BANNED.
    if (user.mfa_enabled) return { mfaRequired: true as const, challenge: signMfaChallenge(user.id) };
    return this.loginResult(await this.completeLogin(req, res, user));
  },

  async loginMfa(req: Request, res: Response, challenge: string, code: string) {
    const userId = verifyMfaChallenge(challenge);
    if (!userId) throw unauthorized('MFA_EXPIRED', 'Sign-in expired, please start again');
    const user = await one('SELECT * FROM users WHERE id = $1', [userId]);
    if (!user?.mfa_enabled || !user.mfa_secret_enc) throw unauthorized();
    if (!verifyTotp(aesDecrypt(user.mfa_secret_enc, env.MFA_ENC_KEY), code)) {
      await auditService.log({ actorId: user.id, action: 'MFA_FAILED', targetId: user.id, targetType: 'user' });
      throw unauthorized('INVALID_MFA', 'Invalid authentication code');
    }
    return this.completeLogin(req, res, user);
  },

  loginResult(u: Awaited<ReturnType<typeof getSelf>> | null) {
    return u ? { mfaRequired: false as const, user: u } : { mfaRequired: false as const, user: null, suspended: true as const };
  },

  /** Returns null for a suspended account (its session is limited to the suspension page). */
  async completeLogin(req: Request, res: Response, user: any) {
    await createSession(req, res, user);
    if (user.is_banned && !(user.banned_until && new Date(user.banned_until).getTime() < Date.now())) {
      await auditService.log({ actorId: user.id, actorRole: user.role, action: 'USER_LOGIN_SUSPENDED', targetId: user.id, targetType: 'user', metadata: { ipHash: hashIp(req.ip) } });
      return null;
    }
    await query('UPDATE users SET last_login_at = now() WHERE id = $1', [user.id]);
    await checkDevice(req, user).catch((err) => logger.error({ err }, 'device check failed'));
    await auditService.log({ actorId: user.id, actorRole: user.role, action: 'USER_LOGIN', targetId: user.id, targetType: 'user', metadata: { ipHash: hashIp(req.ip) } });
    return getSelf(user.id);
  },

  /** Rotating refresh tokens with a short grace window for concurrent tabs. */
  async refresh(req: Request, res: Response) {
    // Browser: HttpOnly cookie · mobile app: refresh token in the body
    const token = (req.cookies?.ds_refresh as string | undefined) ?? (typeof req.body?.refreshToken === 'string' ? req.body.refreshToken : undefined);
    if (!token) throw unauthorized('NO_REFRESH', 'Not signed in');
    const hash = sha256(token);

    const s = await one(
      `SELECT s.*, u.role, u.is_banned FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.refresh_token_hash = $1 OR s.prev_token_hash = $1 LIMIT 1`,
      [hash],
    );
    // Banned accounts keep a (limited) session for the suspension page, so refresh still works for them
    if (!s || s.revoked_at || new Date(s.expires_at).getTime() < Date.now()) {
      clearAuthCookies(res);
      throw unauthorized('SESSION_INVALID', 'Session expired, please sign in again');
    }

    if (s.prev_token_hash === hash) {
      // The previous token came back. Only the newest token is ever rotated, so this means the token issued last time
      // never reached the client: the response was lost (weak mobile signal, the app was put to sleep or killed
      // mid-request) — or two tabs refreshed at once. Signing people out for that was the "random logout".
      // Same device → hand out a fresh token. A *different* device presenting it → likely a stolen token: revoke.
      const sameDevice = (req.headers['user-agent'] ?? '').slice(0, 300) === (s.user_agent ?? '');
      const inGrace = s.rotated_at && Date.now() - new Date(s.rotated_at).getTime() < GRACE_MS;
      if (inGrace) {
        // Two tabs / requests at once: the other one already got the new token (browsers share it via the cookie
        // jar), so only a fresh access token here. The old token keeps working until the next rotation.
        setAccessCookie(res, signAccessToken({ sub: s.user_id, sid: s.id, role: s.role }));
        return { ok: true };
      }
      if (!sameDevice) {
        await query('UPDATE sessions SET revoked_at = now() WHERE id = $1', [s.id]);
        await auditService.log({ actorId: s.user_id, action: 'REFRESH_TOKEN_REUSE', targetId: s.id, targetType: 'session' });
        clearAuthCookies(res);
        throw unauthorized('SESSION_INVALID', 'Session revoked for security reasons');
      }
      // Same device, the new token never arrived: issue another one and keep the old token valid as "previous"
      // (so losing this response too doesn't sign them out either)
    }

    // Rotate. The session's lifetime also restarts: people who keep using the app stay signed in; only a session
    // unused for REFRESH_TOKEN_TTL_DAYS expires (it used to end a fixed number of days after sign-in, however active).
    const next = randomToken(48);
    const replayed = s.prev_token_hash === hash;
    await query(
      `UPDATE sessions SET prev_token_hash = CASE WHEN $3 THEN prev_token_hash ELSE refresh_token_hash END,
              refresh_token_hash = $2, rotated_at = now(), last_used_at = now(),
              expires_at = GREATEST(expires_at, now() + ($4 || ' days')::interval)
        WHERE id = $1`,
      [s.id, sha256(next), replayed, String(env.REFRESH_TOKEN_TTL_DAYS)],
    );
    setAccessCookie(res, signAccessToken({ sub: s.user_id, sid: s.id, role: s.role }));
    setRefreshCookie(res, next);
    return { ok: true };
  },

  async logout(req: Request, res: Response) {
    if (req.user) await query('UPDATE sessions SET revoked_at = now() WHERE id = $1', [req.user.sessionId]);
    else if (req.cookies?.ds_refresh || typeof req.body?.refreshToken === 'string') {
      await query('UPDATE sessions SET revoked_at = now() WHERE refresh_token_hash = $1', [sha256(req.cookies?.ds_refresh ?? req.body.refreshToken)]);
    }
    clearAuthCookies(res);
  },

  async verifyEmail(token: string) {
    // Look the link up even if it was used or expired, to give the right answer
    const t = await one<{ user_id: string; used_at: Date | null; expires_at: Date; email_verified: boolean }>(
      `SELECT et.user_id, et.used_at, et.expires_at, u.email_verified FROM email_tokens et JOIN users u ON u.id = et.user_id
        WHERE et.token_hash = $1 AND et.type = 'verify'`,
      [sha256(token)],
    );
    if (!t) throw badRequest('INVALID_TOKEN', "This verification link isn't valid. Tap “Resend” on the site to get a new one.");
    if (t.email_verified) return { verified: true, already: true }; // e.g. clicked a second email after verifying
    if (t.used_at || t.expires_at.getTime() < Date.now()) {
      throw badRequest('TOKEN_EXPIRED', 'This verification link has expired. Tap “Resend” on the site to get a new one.');
    }
    await query('UPDATE users SET email_verified = true WHERE id = $1' /* email only — the badge is granted by staff */, [t.user_id]);
    // Verified: retire every outstanding verification link for this account
    await query(`UPDATE email_tokens SET used_at = now() WHERE user_id = $1 AND type = 'verify' AND used_at IS NULL`, [t.user_id]);
    return { verified: true, already: false };
  },

  async resendVerification(userId: string) {
    const u = await one('SELECT email, email_verified FROM users WHERE id = $1', [userId]);
    if (!u) return { sent: false, alreadyVerified: false };
    if (u.email_verified) return { sent: false, alreadyVerified: true };
    // One email per minute — several resends in a row just bury the right one
    const last = await one<{ age: number }>(
      `SELECT extract(epoch FROM now() - max(created_at))::int AS age FROM email_tokens WHERE user_id = $1 AND type = 'verify'`,
      [userId],
    );
    if (last?.age != null && last.age < 60) {
      throw new AppError(429, 'RESEND_TOO_SOON', `We just sent it — check your inbox and Spam. You can resend in ${60 - last.age}s.`, { retryAfter: 60 - last.age });
    }
    const token = await issueEmailToken(userId, 'verify');
    const t = mailTemplates.verify(`${env.FRONTEND_URL}/verify-email?token=${token}`);
    if (!(await sendMail(u.email, t.subject, t.text, t.html))) {
      throw new AppError(503, 'EMAIL_NOT_SENT', "We couldn't send the email right now. Try again in a few minutes.");
    }
    // Show which address it went to (partly masked), so typos are easy to spot
    const [name, domain] = String(u.email).split('@');
    return { sent: true, alreadyVerified: false, to: `${name!.slice(0, 2)}${'•'.repeat(Math.max(1, name!.length - 2))}@${domain}` };
  },

  /** Always succeeds — never reveals whether an email is registered. */
  async forgotPassword(email: string) {
    const u = await one('SELECT id, email FROM users WHERE lower(email) = lower($1)', [email]);
    if (!u) return;
    const token = await issueEmailToken(u.id, 'reset');
    const t = mailTemplates.reset(`${env.FRONTEND_URL}/reset-password?token=${token}`);
    await sendMail(u.email, t.subject, t.text, t.html);
  },

  async resetPassword(token: string, password: string) {
    // Checked before the link is used up, so a refused password can be corrected on the same link
    const owner = await one<{ role: string }>(
      "SELECT u.role FROM email_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = $1 AND t.type = 'reset'",
      [sha256(token)],
    );
    assertStaffPassword(owner?.role, password);
    const userId = await consumeEmailToken(token, 'reset');
    await tx(async (c) => {
      await c.query('UPDATE users SET password_hash = $2 WHERE id = $1', [userId, await bcrypt.hash(password, BCRYPT_COST)]);
      await c.query('UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [userId]);
      await auditService.log({ actorId: userId, action: 'PASSWORD_RESET', targetId: userId, targetType: 'user' }, c);
    });
    emit.revoke(userId, {});
  },

  async changePassword(userId: string, sessionId: string, current: string, next: string) {
    const u = await one('SELECT password_hash, role FROM users WHERE id = $1', [userId]);
    if (!u || !(await bcrypt.compare(current, u.password_hash))) throw badRequest('WRONG_PASSWORD', 'Current password is incorrect');
    assertStaffPassword(u.role, next);
    await query('UPDATE users SET password_hash = $2 WHERE id = $1', [userId, await bcrypt.hash(next, BCRYPT_COST)]);
    await query('UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND id <> $2 AND revoked_at IS NULL', [userId, sessionId]);
    await auditService.log({ actorId: userId, action: 'PASSWORD_CHANGE', targetId: userId, targetType: 'user' });
  },

  async listSessions(userId: string, currentId: string) {
    const { rows } = await query(
      `SELECT id, user_agent, created_at, last_used_at, expires_at FROM sessions
        WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now() ORDER BY last_used_at DESC`,
      [userId],
    );
    return rows.map((r) => ({
      id: r.id, userAgent: r.user_agent, createdAt: r.created_at, lastUsedAt: r.last_used_at,
      expiresAt: r.expires_at, current: r.id === currentId,
    }));
  },

  async revokeSession(userId: string, sessionId: string) {
    const r = await query('UPDATE sessions SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL', [sessionId, userId]);
    if (!r.rowCount) throw new AppError(404, 'NOT_FOUND', 'Session not found');
  },

  async revokeOtherSessions(userId: string, currentId: string) {
    await query('UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND id <> $2 AND revoked_at IS NULL', [userId, currentId]);
  },

  // ── TOTP MFA ──
  async mfaSetup(userId: string) {
    const u = await one('SELECT email, mfa_enabled FROM users WHERE id = $1', [userId]);
    if (u.mfa_enabled) throw conflict('MFA_ALREADY_ENABLED', 'Two-factor auth is already enabled');
    const secret = generateSecret();
    await query('UPDATE users SET mfa_secret_enc = $2 WHERE id = $1', [userId, aesEncrypt(secret, env.MFA_ENC_KEY)]);
    const url = otpauthUrl(secret, u.email);
    return { secret, otpauthUrl: url, qrDataUrl: await QRCode.toDataURL(url, { margin: 1, width: 220 }) };
  },

  async mfaEnable(userId: string, code: string) {
    const u = await one('SELECT mfa_secret_enc, role FROM users WHERE id = $1', [userId]);
    if (!u?.mfa_secret_enc) throw badRequest('MFA_NOT_SETUP', 'Start setup first');
    if (!verifyTotp(aesDecrypt(u.mfa_secret_enc, env.MFA_ENC_KEY), code)) throw badRequest('INVALID_MFA', 'Invalid code — check your device clock');
    await query('UPDATE users SET mfa_enabled = true WHERE id = $1', [userId]);
    await auditService.log({ actorId: userId, actorRole: u.role, action: 'MFA_ENABLED', targetId: userId, targetType: 'user' });
  },

  async mfaDisable(userId: string, code: string, password: string) {
    const u = await one('SELECT mfa_secret_enc, password_hash, role FROM users WHERE id = $1', [userId]);
    if (!u?.mfa_secret_enc) throw badRequest('MFA_NOT_ENABLED', 'Two-factor auth is not enabled');
    if (!(await bcrypt.compare(password, u.password_hash))) throw badRequest('WRONG_PASSWORD', 'Password is incorrect');
    if (!verifyTotp(aesDecrypt(u.mfa_secret_enc, env.MFA_ENC_KEY), code)) throw badRequest('INVALID_MFA', 'Invalid code');
    await query('UPDATE users SET mfa_enabled = false, mfa_secret_enc = NULL WHERE id = $1', [userId]);
    await auditService.log({ actorId: userId, actorRole: u.role, action: 'MFA_DISABLED', targetId: userId, targetType: 'user' });
  },

  /** Used for step-up checks (identity lookup). */
  async verifyUserTotp(userId: string, code: string | undefined): Promise<boolean> {
    if (!code) return false;
    const u = await one('SELECT mfa_secret_enc, mfa_enabled FROM users WHERE id = $1', [userId]);
    if (!u?.mfa_enabled || !u.mfa_secret_enc) return false;
    return verifyTotp(aesDecrypt(u.mfa_secret_enc, env.MFA_ENC_KEY), code);
  },
};
