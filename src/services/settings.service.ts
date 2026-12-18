import { z } from 'zod';
import { query } from '../config/db.js';
import { env } from '../config/env.js';
import { aiChatEnabled, aiPicturesConfigured } from '../lib/ai-chat.js';
import { emit } from '../lib/realtime.js';

const httpsLink = z.string().url().refine((u) => u.startsWith('https://'), 'Use an https:// link');

/** Admin-controlled settings. Every key here can be changed live from the admin panel. */
export const settingsSchema = z.object({
  site: z.object({
    name: z.string().min(1).max(40),
    tagline: z.string().max(120),
    description: z.string().max(400),
    logoUrl: z.string().url().nullable(),
    footerText: z.string().max(200),
    announcement: z.object({
      enabled: z.boolean(),
      text: z.string().max(280),
      variant: z.enum(['info', 'success', 'warning', 'danger']),
      link: z.string().url().nullable(),
    }),
  }),
  features: z.object({
    registrationEnabled: z.boolean(),
    anonymousPostingEnabled: z.boolean(),
    commentsEnabled: z.boolean(),
    mediaUploadsEnabled: z.boolean(),
    messagingEnabled: z.boolean(),
    videoUploadsEnabled: z.boolean(),
    voicePostsEnabled: z.boolean(), // record a voice note into a post, with your name or anonymously
    requireEmailVerification: z.boolean(),
    maintenanceMode: z.boolean(),
    maintenanceMessage: z.string().max(400),
  }),
  limits: z.object({
    maxPostLength: z.number().int().min(50).max(5000),
    maxCommentLength: z.number().int().min(20).max(500),
    maxMediaPerPost: z.number().int().min(0).max(10),
    maxImageMb: z.number().int().min(1).max(50),
    maxVideoMb: z.number().int().min(1).max(500),
    anonAccountAgeHours: z.number().int().min(0).max(24 * 30),
    globalRequestsPer15Min: z.number().int().min(20).max(10_000),
    postsPerHour: z.number().int().min(1).max(500),
    anonPostsPerHour: z.number().int().min(1).max(500),
    commentsPerHour: z.number().int().min(1).max(1000),
    messagesPerMinute: z.number().int().min(1).max(600),
    maxFriends: z.number().int().min(1).max(100_000), // per account
  }),
  moderation: z.object({
    bannedWords: z.array(z.string().min(1).max(60)).max(500),
    autoHideReportThreshold: z.number().int().min(0).max(1000), // 0 = disabled
    duplicateWindowMinutes: z.number().int().min(0).max(24 * 60),
    similarityThreshold: z.number().min(0.5).max(1),
    requireMfaForIdentityLookup: z.boolean(),
  }),
  /** AI assistant (MinyMask AI). Also needs GROQ_API_KEY on the server — without it the assistant stays off whatever is set here. */
  ai: z.object({
    enabled: z.boolean(), // master switch for chat + every AI tool below
    perDay: z.number().int().min(0).max(1000), // AI requests per person per day (chat messages, anonymity checks)
    imagesEnabled: z.boolean(), // attach pictures to chat messages
    maxImagesPerMessage: z.number().int().min(1).max(4),
    voiceEnabled: z.boolean(), // speak instead of typing (speech → text)
    anonCheckEnabled: z.boolean(), // "could this reveal who you are?" check on anonymous drafts
    chatModel: z.string().trim().min(1).max(80),
    visionModel: z.string().trim().min(1).max(80), // used for messages with pictures
    maxReplyTokens: z.number().int().min(200).max(8000),
    webSearchEnabled: z.boolean(), // look things up on the web when a question needs it
    imageCreateEnabled: z.boolean(), // make pictures (also needs CLOUDFLARE_AI_API_TOKEN on the server)
    imagesPerDay: z.number().int().min(0).max(200), // pictures the AI makes per person per day
    imageModel: z.string().trim().min(1).max(80), // Cloudflare Workers AI model id
    autoReplyEnabled: z.boolean(), // people may let the AI answer their 1:1 chats while they're away (each person opts in)
    autoReplyWaitSeconds: z.number().int().min(10).max(1800), // how long the person gets to answer first
    autoRepliesPerDay: z.number().int().min(0).max(500), // AI replies per person per day, over all their chats
  }),
  /** Android app (APK, not on the Play Store): the app compares its own build number with these and offers the update. */
  app: z.object({
    latestVersionCode: z.number().int().min(0).max(1_000_000), // 0 = no update published
    latestVersionName: z.string().max(20),
    minVersionCode: z.number().int().min(0).max(1_000_000), // below this the app must update (0 = never forced)
    apkUrl: httpsLink.nullable(), // the update inside the app downloads this
    releaseNotes: z.string().max(1000),
    // "Get the Android app" card on the website
    installUrl: httpsLink.nullable(), // what the card gives new people; null = same as apkUrl (no link at all = no card)
    showOnLogin: z.boolean(), // log-in page
    showOnFeed: z.boolean(), // left of the feed, under the filter
    showOnMenu: z.boolean(), // phone Menu page (profile icon), under the profile card
    installTitle: z.string().trim().max(40),
    installText: z.string().trim().max(120),
  }),
  /** iPhone app: the same for iOS. Apple only lets people install from the App Store or TestFlight, so the links go there. */
  appIos: z.object({
    latestBuild: z.number().int().min(0).max(1_000_000), // 0 = no update published
    latestVersionName: z.string().max(20),
    minBuild: z.number().int().min(0).max(1_000_000), // below this the app must update (0 = never forced)
    updateUrl: httpsLink.nullable(), // "Update" in the app opens this
    releaseNotes: z.string().max(1000),
    installUrl: httpsLink.nullable(), // the website's card; null = same as updateUrl (no link at all = no card)
    showOnLogin: z.boolean(),
    showOnFeed: z.boolean(),
    showOnMenu: z.boolean(),
    installTitle: z.string().trim().max(40),
    installText: z.string().trim().max(120),
  }),
});

export type Settings = z.infer<typeof settingsSchema>;
export type SettingsSection = keyof Settings;

export const DEFAULT_SETTINGS: Settings = {
  site: {
    name: 'MinyMask',
    tagline: 'Be yourself. Or be no one.',
    description: 'A dual-mode social platform: post with your identity, or speak freely and anonymously — with zero-leakage privacy.',
    logoUrl: null,
    footerText: '© MinyMask. Privacy by design.',
    announcement: { enabled: false, text: '', variant: 'info', link: null },
  },
  features: {
    registrationEnabled: true,
    anonymousPostingEnabled: true,
    commentsEnabled: true,
    mediaUploadsEnabled: true,
    messagingEnabled: true,
    videoUploadsEnabled: true,
    voicePostsEnabled: true,
    requireEmailVerification: true,
    maintenanceMode: false,
    maintenanceMessage: 'We are performing scheduled maintenance. Back shortly!',
  },
  limits: {
    maxPostLength: 2000,
    maxCommentLength: 500,
    maxMediaPerPost: 4,
    maxImageMb: 10,
    maxVideoMb: 100,
    anonAccountAgeHours: 24,
    globalRequestsPer15Min: 300,
    postsPerHour: 20,
    anonPostsPerHour: 5,
    commentsPerHour: 50,
    messagesPerMinute: 30,
    maxFriends: 5000, // same as Facebook
  },
  moderation: {
    bannedWords: [],
    autoHideReportThreshold: 5,
    duplicateWindowMinutes: 60,
    similarityThreshold: 0.92,
    requireMfaForIdentityLookup: true,
  },
  ai: {
    enabled: true,
    perDay: env.AI_CHAT_PER_DAY,
    imagesEnabled: true,
    maxImagesPerMessage: 4,
    voiceEnabled: true,
    anonCheckEnabled: true,
    chatModel: env.AI_CHAT_MODEL,
    visionModel: env.AI_VISION_MODEL,
    maxReplyTokens: 1500,
    webSearchEnabled: true,
    imageCreateEnabled: true,
    imagesPerDay: 5,
    imageModel: env.AI_IMAGE_MODEL,
    autoReplyEnabled: true,
    autoReplyWaitSeconds: 60,
    autoRepliesPerDay: 30,
  },
  app: {
    latestVersionCode: 0, latestVersionName: '', minVersionCode: 0, apkUrl: null, releaseNotes: '', installUrl: null,
    showOnLogin: true, showOnFeed: true, showOnMenu: true, installTitle: 'Get the Android app', installText: 'Be no one. Anonymous posts and group chats, private AI, messages and calls.',
  },
  appIos: {
    latestBuild: 0, latestVersionName: '', minBuild: 0, updateUrl: null, releaseNotes: '', installUrl: null,
    showOnLogin: true, showOnFeed: true, showOnMenu: true, installTitle: 'Get the iPhone app', installText: 'Be no one. Anonymous posts and group chats, private AI, messages and calls.',
  },
};

let cache: Settings = structuredClone(DEFAULT_SETTINGS);

export async function loadSettings(): Promise<Settings> {
  const { rows } = await query<{ key: SettingsSection; value: any }>('SELECT key, value FROM settings');
  const next = structuredClone(DEFAULT_SETTINGS) as any;
  for (const r of rows) {
    if (r.key in next) next[r.key] = deepMerge(next[r.key], r.value);
  }
  cache = next;
  return cache;
}

export const getSettings = (): Settings => cache;

export function publicSettings() {
  const s = cache;
  return {
    site: s.site,
    features: s.features,
    limits: {
      maxPostLength: s.limits.maxPostLength,
      maxCommentLength: s.limits.maxCommentLength,
      maxFriends: s.limits.maxFriends,
      maxMediaPerPost: s.limits.maxMediaPerPost,
      maxImageMb: s.limits.maxImageMb,
      maxVideoMb: s.limits.maxVideoMb,
      anonAccountAgeHours: s.limits.anonAccountAgeHours,
    },
    // What the apps need to show the AI screens (models and other admin-only values stay private)
    ai: {
      enabled: aiChatEnabled && s.ai.enabled,
      perDay: s.ai.perDay,
      images: s.ai.imagesEnabled,
      maxImages: s.ai.maxImagesPerMessage,
      voice: s.ai.voiceEnabled,
      anonCheck: s.ai.anonCheckEnabled,
      search: s.ai.webSearchEnabled,
      autoReply: aiChatEnabled && s.ai.enabled && s.ai.autoReplyEnabled && s.ai.autoRepliesPerDay > 0,
      createImages: aiPicturesConfigured && s.ai.imageCreateEnabled && s.ai.imagesPerDay > 0,
    },
    app: s.app,
    appIos: s.appIos,
  };
}

export async function updateSettings(patch: Partial<Record<SettingsSection, unknown>>, actorId: string) {
  const merged = structuredClone(cache) as any;
  for (const [k, v] of Object.entries(patch)) {
    if (k in merged && v && typeof v === 'object') merged[k] = deepMerge(merged[k], v);
  }
  const valid = settingsSchema.parse(merged);
  for (const key of Object.keys(patch) as SettingsSection[]) {
    if (!(key in valid)) continue;
    await query(
      `INSERT INTO settings (key, value, updated_by, updated_at) VALUES ($1, $2, $3, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [key, JSON.stringify(valid[key]), actorId],
    );
  }
  cache = valid;
  emit.all('settings:update', publicSettings()); // frontend updates live
  return cache;
}

function deepMerge(base: any, over: any): any {
  if (Array.isArray(over) || typeof over !== 'object' || over === null) return over;
  const out: any = { ...base };
  for (const [k, v] of Object.entries(over)) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && base?.[k] && typeof base[k] === 'object'
      ? deepMerge(base[k], v)
      : v;
  }
  return out;
}
