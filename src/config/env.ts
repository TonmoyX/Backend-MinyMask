import { z } from 'zod';

const hex32 = z
  .string()
  .regex(/^[0-9a-fA-F]{64}$/, 'must be 32 bytes hex (64 chars) — run `npm run keys`');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().default(4000),
  DATABASE_URL: z.string().min(1),
  // Hosted Postgres (Supabase, Neon…): encrypt the connection. Their poolers use certificates Node doesn't ship, so the
  // chain isn't verified — the traffic is still encrypted. Leave false for a local database.
  DATABASE_SSL: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  // Max connections in the pool. Keep it under the host's pooler limit (Supabase free ≈ 15).
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  REDIS_URL: z.string().optional(),

  // Comma-separated list of allowed browser origins (frontend + admin)
  CORS_ORIGINS: z.string().default('http://localhost:3000,http://localhost:3001'),
  FRONTEND_URL: z.string().default('http://localhost:3000'),
  ADMIN_URL: z.string().default('http://localhost:3001'),
  PUBLIC_API_URL: z.string().default('http://localhost:4000'),
  COOKIE_DOMAIN: z.string().optional(),
  // Login cookie SameSite. Default: strict in production, lax in development.
  // Set "none" when the site/admin and the API are on different sites (e.g. separate *.onrender.com
  // subdomains) — the cookie is then Secure + Partitioned, and CSRF is still blocked by the Origin check.
  COOKIE_SAMESITE: z.enum(['strict', 'lax', 'none']).optional(),
  TRUST_PROXY: z.coerce.number().default(0),
  // Behind Cloudflare (Render puts every *.onrender.com service behind it): take the visitor's address from the
  // CF-Connecting-IP header, which Cloudflare always overwrites. Otherwise req.ip is a shared edge/proxy address and
  // every visitor coming through it shares one rate-limit bucket (and one honeypot block). Default: on in production.
  TRUST_CF_IP: z.enum(['true', 'false']).optional(),

  JWT_ACCESS_SECRET: hex32,
  JWT_REFRESH_SECRET: hex32,
  ACCESS_TOKEN_TTL_MIN: z.coerce.number().default(15),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().default(7),

  IDENTITY_ENC_KEY: hex32,
  IDENTITY_HMAC_KEY: hex32,
  AUDIT_HMAC_KEY: hex32,
  MFA_ENC_KEY: hex32,
  IP_HASH_SALT: hex32,

  // Cloudflare R2 (S3-compatible). If unset, uploads fall back to local disk.
  EXPO_PUSH_URL: z.string().url().default('https://exp.host/--/api/v2/push/send'), // tests point this at a local stand-in
  R2_ACCOUNT_ID: z.string().optional(),
  R2_ACCESS_KEY_ID: z.string().optional(),
  R2_SECRET_ACCESS_KEY: z.string().optional(),
  R2_BUCKET: z.string().optional(),
  R2_PUBLIC_URL: z.string().optional(), // e.g. https://media.dualsphere.app or https://pub-xxx.r2.dev
  // true = browsers PUT straight to R2 (needs a CORS rule on the bucket). Default: upload via the API, which stores in R2.
  R2_DIRECT_UPLOAD: z.enum(['true', 'false']).default('false'),

  // WebRTC calls: STUN is built in; add TURN for users behind strict NATs (comma-separated urls)
  TURN_URLS: z.string().optional(),
  // Cloudflare Realtime TURN (recommended): dashboard → Realtime → TURN → create key. The server turns these into
  // short-lived credentials for the browser; the key itself never leaves the server.
  CLOUDFLARE_TURN_KEY_ID: z.string().optional(),
  CLOUDFLARE_TURN_API_TOKEN: z.string().optional(),
  TURN_USERNAME: z.string().optional(),
  TURN_CREDENTIAL: z.string().optional(),

  // Email. Pick ONE: BREVO_API_KEY or RESEND_API_KEY (HTTPS — works on hosts that block SMTP ports, e.g. Render),
  // or SMTP_*. With none set, emails are only printed to the server log (development).
  BREVO_API_KEY: z.string().optional(),
  RESEND_API_KEY: z.string().optional(),
  // SMTP (optional)
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().optional(),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  MAIL_FROM: z.string().default('MinyMask <no-reply@dualsphere.app>'),

  // Seed admin
  SEED_ADMIN_EMAIL: z.string().default('admin@dualsphere.local'),
  SEED_ADMIN_USERNAME: z.string().default('admin'),
  SEED_ADMIN_PASSWORD: z.string().default('ChangeMe!2026'),
  SEED_MODERATOR_EMAIL: z.string().default('mod@dualsphere.local'),
  SEED_MODERATOR_USERNAME: z.string().default('moderator'),
  SEED_MODERATOR_PASSWORD: z.string().default('ModPass!2026'),

  // ── MinyMask Next: money (Phase 2) ──
  // Encrypts payout details + KYC numbers. If unset, a sub-key is derived from IDENTITY_ENC_KEY.
  FINANCE_ENC_KEY: hex32.optional(),
  // The whole money system runs in US dollars (amounts in cents)
  DEFAULT_CURRENCY: z.enum(['USD']).default('USD'),
  PLATFORM_FEE_BPS: z.coerce.number().int().min(0).max(5000).default(1000), // 1000 = 10%
  PAYOUT_HOLD_DAYS: z.coerce.number().int().min(0).max(90).default(7), // refund window before earnings unlock
  PAYOUT_MIN_MINOR: z.coerce.number().int().min(0).default(1_000), // $10
  PAYOUT_ADMIN_THRESHOLD_MINOR: z.coerce.number().int().min(0).default(50_000), // above $500 → admin approval
  // Local test checkout. NEVER honoured in production, whatever this says.
  PAYMENTS_TEST_MODE: z.enum(['true', 'false']).default('false'),
  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  SSLCOMMERZ_STORE_ID: z.string().optional(),
  SSLCOMMERZ_STORE_PASSWORD: z.string().optional(),
  SSLCOMMERZ_SANDBOX: z.enum(['true', 'false']).default('true'),

  // ── MinyMask Next: ads + AI (Phase 3) ──
  ADS_MIN_DAILY_BUDGET_MINOR: z.coerce.number().int().min(0).default(500), // $5
  ANTHROPIC_API_KEY: z.string().optional(),
  AI_MODEL_COPY: z.string().optional(),
  AI_JOBS_PER_DAY: z.coerce.number().int().min(0).max(1000).default(10),
  AI_MAX_VIDEO_SEC: z.coerce.number().int().min(5).max(600).default(90),
  FFMPEG_PATH: z.string().optional(),
  // ── AI assistant (chat + anonymity check), Groq free tier ──
  GROQ_API_KEY: z.string().optional(),
  AI_CHAT_MODEL: z.string().default('openai/gpt-oss-120b'),
  AI_VISION_MODEL: z.string().default('qwen/qwen3.8-27b'), // reads pictures attached to chat messages
  AI_TRANSCRIBE_MODEL: z.string().default('whisper-large-v3-turbo'), // voice input → text
  AI_TITLE_MODEL: z.string().default('openai/gpt-oss-20b'), // small, fast model that names new chats
  AI_SEARCH_MODEL: z.string().default('openai/gpt-oss-20b'), // reads the web for the chat; separate model = separate provider limit, so searches can't stop the chat
  // Pictures the AI makes: Cloudflare Workers AI. The token needs only "Workers AI" permission; the account id can be left
  // out when it's the same Cloudflare account as R2. Without a token, making pictures is off.
  CLOUDFLARE_AI_ACCOUNT_ID: z.string().trim().optional(),
  CLOUDFLARE_AI_API_TOKEN: z.string().trim().optional(),
  AI_GEMMA_MODEL: z.string().default('@cf/google/gemma-4-26b-a4b-it'), // on Cloudflare: writes "AI reply when away" (most natural Banglish) and takes over the assistant when the Groq model is used up. About 500 replies a day on the free plan, shared with pictures
  AI_IMAGE_MODEL: z.string().default('@cf/black-forest-labs/flux-2-klein-4b'), // default only — admin → Settings → AI
  AI_CHAT_PER_DAY: z.coerce.number().int().min(0).max(1000).default(20), // default only — admin → Settings → AI // per user, chat + checks together
  // Run the background worker inside the API process (handy in development; use `npm run worker` in production)
  WORKER_IN_PROCESS: z.enum(['true', 'false']).default('false'),
  // Keep-alive self-ping (Render free plan sleeps after ~15 min without requests). On by default in production
  // when a public https URL is known; KEEP_ALIVE=false turns it off.
  KEEP_ALIVE: z.enum(['true', 'false', '']).optional(),
  KEEP_ALIVE_URL: z.string().url().optional(), // defaults to RENDER_EXTERNAL_URL, then PUBLIC_API_URL
  KEEP_ALIVE_MINUTES: z.coerce.number().int().min(1).max(14).default(10),
  RENDER_EXTERNAL_URL: z.string().optional(), // set by Render itself
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error('❌ Invalid environment configuration:');
  for (const issue of parsed.error.issues) console.error(`   ${issue.path.join('.')}: ${issue.message}`);
  process.exit(1);
}

export const env = parsed.data;
export const isProd = env.NODE_ENV === 'production';
/**
 * Browser origins allowed to call the API (and open sockets). Forgiving on purpose: stray spaces, quotes and trailing
 * slashes are cleaned up, and FRONTEND_URL / ADMIN_URL are always allowed — a typo in CORS_ORIGINS on the host
 * shouldn't take the whole site down.
 */
const normalizeOrigin = (o: string) => o.trim().replace(/^['"]|['"]$/g, '').replace(/\/+$/, '').toLowerCase();
export const corsOrigins = [...new Set([...env.CORS_ORIGINS.split(','), env.FRONTEND_URL, env.ADMIN_URL].map(normalizeOrigin).filter(Boolean))];
export const r2Enabled = Boolean(
  env.R2_ACCOUNT_ID && env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY && env.R2_BUCKET && env.R2_PUBLIC_URL,
);

/** Payments test checkout: only ever outside production. */
export const paymentsTestMode = env.PAYMENTS_TEST_MODE === 'true' && env.NODE_ENV !== 'production';
