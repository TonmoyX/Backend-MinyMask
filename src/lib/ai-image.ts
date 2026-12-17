// ═══════════════════════════════════════════════════════════════
// Pictures made by the AI assistant — Cloudflare Workers AI.
//  • Only the finished picture description is sent: nothing about who asked for it.
//  • The description has already passed planPicture() (ai-chat.ts), which refuses sexual, hateful, deceptive and
//    real-person pictures; the provider's own filter comes on top.
// ═══════════════════════════════════════════════════════════════
import { env } from '../config/env.js';
import { recordAiUse } from './ai-limits.js';
import { AI_MAINTENANCE, restModel, type PictureShape } from './ai-chat.js';
import { logger } from './logger.js';

const accountId = env.CLOUDFLARE_AI_ACCOUNT_ID || env.R2_ACCOUNT_ID;

/** Thrown when the provider's own safety filter refused the description. */
export const AI_PICTURE_BLOCKED = 'AI_PICTURE_BLOCKED';

// Sizes are whole multiples of 64 and stay within four 512×512 tiles, which is what the provider charges by
const SIZES: Record<PictureShape, { w: number; h: number }> = {
  square: { w: 1024, h: 1024 },
  portrait: { w: 768, h: 1024 },
  landscape: { w: 1024, h: 768 },
};

/** Makes one picture. Returns the raw file (its type is read from the bytes by the caller). */
export async function createPicture(prompt: string, shape: PictureShape, model: string, signal?: AbortSignal): Promise<Buffer> {
  const { w, h } = SIZES[shape];
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${model}`;
  const headers: Record<string, string> = { Authorization: `Bearer ${env.CLOUDFLARE_AI_API_TOKEN}` };
  let body: BodyInit;
  if (model.includes('/flux-2-')) {
    // FLUX.2 takes a multipart form
    const form = new FormData();
    form.append('prompt', prompt);
    form.append('width', String(w));
    form.append('height', String(h));
    body = form;
  } else {
    headers['Content-Type'] = 'application/json';
    // FLUX.1 schnell has no size option (always square)
    body = JSON.stringify(model.endsWith('/flux-1-schnell') ? { prompt: prompt.slice(0, 2048), steps: 4 } : { prompt: prompt.slice(0, 2048), width: w, height: h });
  }
  const limit = AbortSignal.timeout(90_000);
  let res: Response;
  try {
    res = await fetch(url, { method: 'POST', headers, body, signal: signal ? AbortSignal.any([signal, limit]) : limit });
  } catch (err) {
    if (signal?.aborted) throw err;
    restModel(model, 503, null);
    throw new Error(AI_MAINTENANCE);
  }
  recordAiUse(model, res, true);
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    if (/nsfw|flagged|safety/i.test(detail)) throw new Error(AI_PICTURE_BLOCKED);
    logger.warn({ status: res.status, model, detail: detail.slice(0, 300) }, 'Workers AI request failed');
    if (res.status === 429 || res.status >= 500) {
      // 429 is usually the daily free allowance: look again every 10 minutes instead of on every request
      restModel(model, res.status, res.headers.get('retry-after') ?? '600');
      throw new Error(AI_MAINTENANCE);
    }
    throw new Error('AI_FAILED');
  }
  // Newer models answer with JSON holding a base64 picture, older ones with the picture itself
  if ((res.headers.get('content-type') ?? '').startsWith('image/')) return Buffer.from(await res.arrayBuffer());
  const json = (await res.json()) as { result?: { image?: string }; image?: string };
  const image = json.result?.image ?? json.image;
  if (!image) throw new Error('AI_FAILED');
  return Buffer.from(image.replace(/^data:[^,]+,/, ''), 'base64');
}
