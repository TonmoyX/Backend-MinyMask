// ═══════════════════════════════════════════════════════════════
// What is left of the AI providers' limits, for the admin panel.
//  • Groq counts requests per model and says with every answer how many are left. They come back one by one over the
//    day (100 a day = one every 14.4 minutes), not all at once at midnight.
//  • Cloudflare has one daily allowance for all its models, in "neurons", starting again at 00:00 UTC. It says what
//    each answer cost but not what is left, so we add up what this server used.
// Counts only: nothing about who asked or what was written.
// ═══════════════════════════════════════════════════════════════
import { query } from '../config/db.js';
import { logger } from './logger.js';

export const isCloudflareModel = (model: string) => model.startsWith('@cf/');
const CF_FREE_NEURONS = 10_000; // a day, Workers AI free allowance
const CF_PICTURE_NEURONS = 105; // one 1024 px picture, for answers that don't state their cost
const DAY_MS = 24 * 60 * 60_000;

const num = (v: string | null) => (v !== null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);

/** Remember one provider answer. Never waits and never throws: the AI must not depend on this. */
export function recordAiUse(model: string, res: Response, picture = false) {
  const refused = res.status === 429;
  if (!res.ok && !refused) return; // outages and bad requests don't use the limit
  const cf = isCloudflareModel(model);
  const neurons = cf && res.ok ? (num(res.headers.get('cf-ai-neurons')) ?? (picture ? CF_PICTURE_NEURONS : 0)) : 0;
  const limit = cf ? null : num(res.headers.get('x-ratelimit-limit-requests'));
  const left = cf ? null : num(res.headers.get('x-ratelimit-remaining-requests'));
  query(
    `INSERT INTO ai_model_usage (day, model, requests, refused, neurons, day_limit, remaining, seen_at, refused_at)
     VALUES ((now() AT TIME ZONE 'utc')::date, $1, $2, $3, $4, $5, $6, CASE WHEN $6::int IS NOT NULL THEN now() END, CASE WHEN $3 > 0 THEN now() END)
     ON CONFLICT (day, model) DO UPDATE SET
       requests = ai_model_usage.requests + EXCLUDED.requests,
       refused = ai_model_usage.refused + EXCLUDED.refused,
       neurons = ai_model_usage.neurons + EXCLUDED.neurons,
       day_limit = coalesce(EXCLUDED.day_limit, ai_model_usage.day_limit),
       remaining = coalesce(EXCLUDED.remaining, ai_model_usage.remaining),
       seen_at = coalesce(EXCLUDED.seen_at, ai_model_usage.seen_at),
       refused_at = coalesce(EXCLUDED.refused_at, ai_model_usage.refused_at)`,
    [model, refused ? 0 : 1, refused ? 1 : 0, neurons, limit, left],
  ).catch((err) => logger.warn({ reason: (err as Error)?.message }, 'AI limits: could not be recorded'));
}

/** The cost of a streamed Cloudflare answer, which is only known when it ends. */
export function recordAiNeurons(model: string, neurons: number) {
  if (!isCloudflareModel(model) || !(neurons > 0)) return;
  query(`UPDATE ai_model_usage SET neurons = neurons + $2 WHERE model = $1 AND day = (now() AT TIME ZONE 'utc')::date`, [model, neurons])
    .catch((err) => logger.warn({ reason: (err as Error)?.message }, 'AI limits: could not be recorded'));
}

type Use = { model: string; uses: string[] };
type Row = { model: string; requests: number; refused: number; neurons: string; day_limit: number | null; remaining: number | null; seen_at: Date | null; refused_at: Date | null; today: boolean };

/** `models`: what each model is used for right now (from the settings). Models no longer in use aren't listed. */
export async function aiLimits(models: Use[], pausedFor: (model: string) => number) {
  // Newest row per model: what Groq said yesterday evening still tells how much is left now
  const { rows } = await query<Row>(
    `SELECT DISTINCT ON (model) *, day = (now() AT TIME ZONE 'utc')::date AS today
       FROM ai_model_usage WHERE day >= (now() AT TIME ZONE 'utc')::date - 1 ORDER BY model, day DESC`,
  );
  const of = (model: string) => rows.find((r) => r.model === model);
  const today = (model: string) => { const r = of(model); return r?.today ? r : undefined; };
  const common = ({ model, uses }: Use) => ({
    model, uses, requests: today(model)?.requests ?? 0, refused: today(model)?.refused ?? 0, restingSeconds: Math.ceil(pausedFor(model) / 1000),
  });

  const groq = models.filter((m) => !isCloudflareModel(m.model)).map((m) => {
    const r = of(m.model);
    const limit = r?.day_limit ?? null;
    let left: number | null = null;
    if (r?.seen_at && limit && r.remaining !== null) {
      left = Math.min(limit, r.remaining + Math.floor((Date.now() - r.seen_at.getTime()) / (DAY_MS / limit)));
    }
    return { ...common(m), limit, left, oneBackEveryMinutes: limit ? Math.round((24 * 60 / limit) * 10) / 10 : null };
  });

  // Models switched off today still used the shared allowance, so the total counts every Cloudflare row
  const cfRows = rows.filter((r) => r.today && isCloudflareModel(r.model));
  const used = Math.round(cfRows.reduce((n, r) => n + Number(r.neurons), 0));
  const refusedToday = cfRows.some((r) => r.refused > 0 && pausedFor(r.model) > 0);
  const tomorrow = new Date();
  tomorrow.setUTCHours(24, 0, 0, 0);
  return {
    groq,
    cloudflare: {
      limit: CF_FREE_NEURONS, used, left: refusedToday ? 0 : Math.max(0, CF_FREE_NEURONS - used), resetsAt: tomorrow.toISOString(),
      models: models.filter((m) => isCloudflareModel(m.model)).map((m) => {
        const r = today(m.model);
        return { ...common(m), neurons: Math.round(Number(r?.neurons ?? 0)), perRequest: r?.requests ? Math.round((Number(r.neurons) / r.requests) * 10) / 10 : null };
      }),
    },
  };
}
