import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import bcrypt from 'bcryptjs';
import { one, tx } from '../config/db.js';
import { badRequest, forbidden, unauthorized } from '../lib/errors.js';
import { emit } from '../lib/realtime.js';
import { requireSuspended } from '../middleware/auth.middleware.js';
import { authLimiter, reportLimiter } from '../middleware/rateLimit.middleware.js';
import { auditService } from '../services/audit.service.js';
import { clearAuthCookies } from '../services/auth.service.js';
import { commentService } from '../services/comment.service.js';
import { validate } from '../middleware/validate.middleware.js';
import { suspensionService } from '../services/suspension.service.js';
import { isPushToken, removeToken, saveToken } from '../lib/push.js';
import { DOC_MAX_BYTES, DOCUMENT_TYPES, VERIFICATION_CATEGORIES, verificationService } from '../services/verification.service.js';

// ── /account — works for suspended accounts too (their session is limited to these + logout) ──
export const accountRoutes = Router();

// Suspension page: reason, until, review status. A restored account gets { suspended: false } so the page can move on.
accountRoutes.get('/suspension', async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  if (req.user) return void res.json({ suspended: false });
  if (!req.suspended) throw unauthorized();
  res.json(await suspensionService.status(req.suspended));
});

// "Request review"
accountRoutes.post('/suspension/appeal', requireSuspended, reportLimiter, validate({ body: z.object({ message: z.string().trim().min(10).max(2000) }).strict() }), async (req, res) => {
  res.status(201).json(await suspensionService.appeal(req.suspended!, req.body.message));
});

// "Download your information" — your profile and every post you made (identity + your anonymous ones), as JSON
const selfOrSuspended = (req: Request, _res: Response, next: NextFunction) => {
  if (req.user || req.suspended) return next();
  throw unauthorized();
};
accountRoutes.get('/export', selfOrSuspended, reportLimiter, async (req, res) => {
  const userId = req.user?.id ?? req.suspended!.id;
  const data = await suspensionService.export(userId);
  res.set('Cache-Control', 'private, no-store');
  res.set('Content-Disposition', `attachment; filename="minymask-${data.account.username}-${data.exportedAt.slice(0, 10)}.json"`);
  res.json(data);
});

// "Delete account" — permanent. Needs the password (re-auth). Removes the profile, posts, comments, messages and
// sessions (database cascades, same as an admin delete). Required by the app stores for apps with sign-up.
accountRoutes.delete('/', selfOrSuspended, authLimiter, validate({ body: z.object({ password: z.string().min(1).max(200) }).strict() }), async (req, res) => {
  const userId = req.user?.id ?? req.suspended!.id;
  const u = await one<{ username: string; role: string; password_hash: string }>('SELECT username, role, password_hash FROM users WHERE id = $1', [userId]);
  if (!u) throw unauthorized();
  if (!(await bcrypt.compare(req.body.password, u.password_hash))) throw badRequest('WRONG_PASSWORD', 'Password is incorrect');
  if (u.role === 'admin') throw forbidden('ADMIN_ACCOUNT', 'Admin accounts can’t be deleted here — hand over admin first');
  await tx(async (c) => {
    await auditService.log({ actorId: null, action: 'ACCOUNT_SELF_DELETE', targetId: userId, targetType: 'user', metadata: { username: u.username } }, c);
    await commentService.eraseAnonymousOf(userId, c);
    await c.query('DELETE FROM users WHERE id = $1', [userId]);
  });
  emit.revoke(userId, { reason: 'deleted' });
  clearAuthCookies(res);
  res.json({ deleted: true });
});

// Mobile push token (Expo) — lets the server ring incoming calls while the app is in the background or closed
const pushPrefs = z.object({
  notifyPrivate: z.boolean(), notifyGroups: z.boolean(), notifyActivity: z.boolean(), preview: z.boolean(), msgSound: z.boolean(), callSound: z.boolean(),
}).partial(); // unknown ones are dropped, so a newer app can send more
const pushTokenBody = z.object({ token: z.string().max(200).refine(isPushToken, 'Invalid push token'), platform: z.enum(['android', 'ios']).optional(), prefs: pushPrefs.optional() }).strict();
accountRoutes.post('/push-tokens', validate({ body: pushTokenBody }), async (req, res) => {
  if (!req.user) throw unauthorized();
  const { token, platform, prefs } = req.body as z.infer<typeof pushTokenBody>;
  await saveToken(req.user.id, token, platform ?? 'android', prefs);
  res.status(204).end();
});
accountRoutes.delete('/push-tokens', validate({ body: pushTokenBody }), async (req, res) => {
  if (!req.user) throw unauthorized();
  await removeToken(req.user.id, (req.body as z.infer<typeof pushTokenBody>).token);
  res.status(204).end();
});

// Verification badge — status and application (staff review it in the admin panel)
accountRoutes.get('/verification', async (req, res) => {
  if (!req.user) throw unauthorized();
  res.set('Cache-Control', 'private, no-store');
  res.json(await verificationService.status(req.user.id));
});
const verificationBody = z.object({
  fullName: z.string().trim().min(2).max(100),
  category: z.enum(VERIFICATION_CATEGORIES),
  reason: z.string().trim().min(20).max(1500),
  links: z.array(z.string().trim().url().max(300)).max(5).optional(),
  documentType: z.enum(DOCUMENT_TYPES),
  documentIds: z.array(z.string().uuid()).min(1).max(2),
}).strict();
// One ID photo per call: the raw image is the body (Content-Type image/*). Stored encrypted, never in the media bucket.
accountRoutes.post('/verification/documents', reportLimiter,
  express.raw({ type: () => true, limit: DOC_MAX_BYTES + 1024 }),
  async (req, res) => {
    if (!req.user) throw unauthorized();
    res.status(201).json(await verificationService.uploadDocument(req.user.id, req.body));
  });
accountRoutes.post('/verification', reportLimiter, validate({ body: verificationBody }), async (req, res) => {
  if (!req.user) throw unauthorized();
  res.status(201).json({ request: await verificationService.apply(req.user, req.body as z.infer<typeof verificationBody>) });
});
