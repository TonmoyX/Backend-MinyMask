import cookieParser from 'cookie-parser';
import cors from 'cors';
import express from 'express';
import path from 'node:path';
import helmet from 'helmet';
import { corsOrigins, env, isProd } from './config/env.js';
import { UPLOAD_DIR } from './lib/storage.js';
import { hasRelay, turnServers } from './lib/turn.js';
import { attachUser } from './middleware/auth.middleware.js';
import { errorHandler, notFoundHandler } from './middleware/error.middleware.js';
import { globalLimiter } from './middleware/rateLimit.middleware.js';
import { honeypot, maintenanceGuard, originGuard, realClientIp } from './middleware/security.middleware.js';
import { adminRoutes, moderationRoutes } from './routes/admin.routes.js';
import authRoutes from './routes/auth.routes.js';
import { accountRoutes } from './routes/account.routes.js';
import { aiRoutes } from './routes/ai.routes.js';
import { callRoutes, commentRoutes, feedRoutes, mediaRoutes, notificationRoutes, settingsRoutes, userRoutes } from './routes/misc.routes.js';
import { storyRoutes } from './routes/story.routes.js';
import { adminFeedbackRoutes, feedbackRoutes } from './routes/feedback.routes.js';
import postRoutes from './routes/post.routes.js';
import { blockRoutes, conversationRoutes, messageRoutes } from './routes/message.routes.js';
import { friendRoutes } from './routes/friend.routes.js';
import { enginePage, pingDb } from './routes/engine.routes.js';
import { communityRoutes } from './routes/community.routes.js';
import { creatorRoutes, paymentRoutes, paymentWebhook, walletRoutes } from './routes/money.routes.js';
import { adRoutes, businessRoutes } from './routes/ads.routes.js';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  if (env.TRUST_PROXY) app.set('trust proxy', env.TRUST_PROXY);
  app.use(realClientIp); // before anything that keys on the address (honeypot, rate limits, session IP hashes)

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          'default-src': ["'none'"],
          'img-src': ["'self'", 'data:'],
          'media-src': ["'self'"],
          'frame-ancestors': ["'none'"],
        },
      },
      crossOriginResourcePolicy: { policy: 'same-site' },
      hsts: isProd ? { maxAge: 31536000, includeSubDomains: true } : false,
      frameguard: { action: 'deny' },
      noSniff: true,
      referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    }),
  );

  // CORS — whitelist only, credentials for HttpOnly cookies
  app.use(
    cors({
      origin: (origin, cb) => cb(null, !origin || corsOrigins.includes(origin)),
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Client'], // X-Client: mobile app (token auth)
      exposedHeaders: ['X-Auth-Expired'],
      maxAge: 600,
    }),
  );

  app.use(honeypot);

  // Local media (only used when R2 isn't configured). Served inert: no scripts, no sniffing.
  app.use(
    '/uploads',
    (_req, res, next) => {
      res.set({
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'public, max-age=31536000, immutable',
      });
      next();
    },
    express.static(UPLOAD_DIR, { dotfiles: 'deny', index: false, fallthrough: false }),
  );

  // Brand icons (MinyMask logo)
  const publicDir = path.resolve(process.cwd(), 'public');
  const iconHeaders = { 'Cross-Origin-Resource-Policy': 'cross-origin', 'Cache-Control': 'public, max-age=86400' };
  app.get('/favicon.ico', (_req, res) => res.set(iconHeaders).sendFile(path.join(publicDir, 'favicon.ico')));
  app.get('/icon.png', (_req, res) => res.set(iconHeaders).sendFile(path.join(publicDir, 'icon.png')));

  app.get('/', enginePage);
  // Liveness: always 200 while the process runs (safe as Render's health check — a database outage must not make
  // Render restart or block deploys), with the database state included for anyone reading it.
  app.get('/health', async (_req, res) => {
    const db = await pingDb();
    res.set('Cache-Control', 'no-store').json({ ok: true, db: db.ok ? 'ok' : 'down', dbMs: db.ms, time: new Date().toISOString() });
  });
  // Readiness for uptime monitors (UptimeRobot etc.): 503 when the database doesn't answer, so they alert on it.
  app.get('/health/db', async (_req, res) => {
    const db = await pingDb();
    res.set('Cache-Control', 'no-store').status(db.ok ? 200 : 503).json({ ok: db.ok, db: db.ok ? 'ok' : 'down', dbMs: db.ms, time: new Date().toISOString() });
  });

  // Do calls have a relay? (calls: "relay" | "direct-only"). Says nothing about the keys themselves.
  app.get('/health/calls', async (_req, res) => {
    const relay = hasRelay(await turnServers());
    res.set('Cache-Control', 'no-store').status(relay ? 200 : 503).json({ ok: relay, calls: relay ? 'relay' : 'direct-only', configured: !!(env.CLOUDFLARE_TURN_KEY_ID && env.CLOUDFLARE_TURN_API_TOKEN) || !!env.TURN_URLS });
  });

  // Payment provider webhooks: raw body (signature checks), no cookies, no Origin header — must come before express.json
  app.post('/api/v1/payments/webhooks/:provider', express.raw({ type: '*/*', limit: '256kb' }), paymentWebhook);

  app.use(cookieParser());
  app.use(express.json({ limit: '100kb' }));
  app.use(originGuard);
  app.use(globalLimiter);
  app.use(attachUser);
  app.use(maintenanceGuard);

  const api = express.Router();
  api.use('/auth', authRoutes);
  api.use('/account', accountRoutes);
  api.use('/posts', postRoutes);
  api.use('/feed', feedRoutes);
  api.use('/users', userRoutes);
  api.use('/comments', commentRoutes);
  api.use('/notifications', notificationRoutes);
  api.use('/media', mediaRoutes);
  api.use('/settings', settingsRoutes);
  api.use('/ai', aiRoutes);
  api.use('/conversations', conversationRoutes);
  api.use('/messages', messageRoutes);
  api.use('/blocks', blockRoutes);
  api.use('/friends', friendRoutes);
  api.use('/calls', callRoutes);
  api.use('/feedback', feedbackRoutes);
  api.use('/admin/feedback', adminFeedbackRoutes);
  api.use('/stories', storyRoutes);
  api.use('/communities', communityRoutes);
  api.use('/creators', creatorRoutes);
  api.use('/wallet', walletRoutes);
  api.use('/payments', paymentRoutes);
  api.use('/business', businessRoutes);
  api.use('/ads', adRoutes);
  api.use('/moderation', moderationRoutes);
  api.use('/admin', adminRoutes);
  app.use('/api/v1', api);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
