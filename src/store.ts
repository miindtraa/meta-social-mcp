import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { config } from "./config.js";

export type Platform = "instagram" | "facebook";

export interface BrandProfile {
  business?: string;
  offer?: string;
  audience?: string;
  voice?: string;
  colors?: string[];
  fonts?: string[];
  rules?: string[];
  ctaKeywords?: string[];
  hashtags?: string[];
  links?: Record<string, string>;
  notes?: string;
  // Which keywords really answer: comment keywords live on every post, DM-only keywords,
  // posts with their own comment automation, and words that mean a retired offer.
  keywordRegistry?: {
    commentAllPosts?: string[];
    dmKeywords?: string[];
    automatedPostIds?: string[];
    retiredTerms?: string[];
    updatedAt?: string;
  };
  updatedAt?: string;
}

export interface MediaItem {
  source: string; // URL, local path, Google Drive or Dropbox link
  kind?: "image" | "video";
  altText?: string;
}

export interface PostSpec {
  platform: Platform;
  account: string; // IG user id or Page id
  type: "image" | "carousel" | "reel" | "story" | "text" | "link" | "photos" | "video";
  media: MediaItem[];
  caption?: string;
  link?: string;
  firstComment?: string;
  options?: Record<string, unknown>;
  alsoFacebook?: boolean;
}

export interface Draft {
  id: string;
  title?: string;
  spec: PostSpec;
  notes?: string;
  status: "draft" | "approved" | "scheduled" | "published" | "failed";
  createdAt: string;
  updatedAt: string;
  result?: unknown;
}

export interface ScheduledPost {
  id: string;
  draftId?: string;
  spec: PostSpec;
  runAt: string;
  status: "scheduled" | "running" | "published" | "failed" | "cancelled";
  attempts: number;
  lastError?: string;
  result?: unknown;
  createdAt: string;
}

export interface PendingContainer {
  id: string; // container id
  igUserId: string;
  spec: PostSpec;
  scheduleId?: string;
  draftId?: string;
  createdAt: string;
}

export interface AutoReplyRule {
  id: string;
  name: string;
  platform: Platform;
  account: string;
  keywords: string[];
  matchMode: "contains" | "exact" | "any";
  mediaIds: string[];
  publicReplies: string[];
  dmMessage?: string;
  dmButtonUrl?: string;
  dmButtonTitle?: string;
  enabled: boolean;
  createdAt: string;
  stats: { matched: number; replied: number; dmSent: number; errors: number };
}

export interface Lead {
  id: string;
  ruleId: string;
  ruleName: string;
  platform: Platform;
  account: string;
  commentId: string;
  username: string;
  userId?: string;
  text: string;
  mediaId: string;
  permalink?: string;
  publicReplied: boolean;
  dmSent: boolean;
  error?: string;
  at: string;
}

export interface TrialVariant {
  label: string; // A, B, C...
  hook: string;
  lines?: string[];
  clips: string[];
  musicId?: string;
  musicTitle?: string;
  renderId: string;
  draftId?: string;
  scheduleId?: string;
  mediaId?: string;
  permalink?: string;
  error?: string;
}

export interface TrialBatch {
  id: string;
  name: string;
  account: string; // IG user id
  caption: string;
  firstComment?: string;
  keyword?: string;
  graduation: "MANUAL" | "SS_PERFORMANCE";
  variants: TrialVariant[];
  status: "rendering" | "ready" | "scheduled" | "posted" | "reported";
  createdAt: string;
  notes?: string;
}

interface Data {
  brands: Record<string, BrandProfile>;
  drafts: Draft[];
  schedule: ScheduledPost[];
  pending: PendingContainer[];
  rules: AutoReplyRule[];
  handled: Record<string, string>;
  leads: Lead[];
  activity: { at: string; kind: string; detail: string }[];
  brollUsage: Record<string, { count: number; source?: string; lastUsed?: string; lastRender?: string }>;
  trials: TrialBatch[];
}

const FILE = path.join(config.dataDir, "store.json");

function empty(): Data {
  return { brands: {}, drafts: [], schedule: [], pending: [], rules: [], handled: {}, leads: [], activity: [], brollUsage: {}, trials: [] };
}

let cache: Data | null = null;

export function db(): Data {
  if (cache) return cache;
  if (fs.existsSync(FILE)) {
    cache = { ...empty(), ...JSON.parse(fs.readFileSync(FILE, "utf8")) };
  } else {
    cache = empty();
  }
  return cache!;
}

export function save() {
  const d = db();
  // keep the store small: forget handled comments after 45 days, cap logs
  const cutoff = Date.now() - 45 * 864e5;
  for (const [k, v] of Object.entries(d.handled)) if (Date.parse(v) < cutoff) delete d.handled[k];
  if (d.activity.length > 500) d.activity = d.activity.slice(-500);
  const tmp = FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(d, null, 1));
  fs.renameSync(tmp, FILE);
}

export function logActivity(kind: string, detail: string) {
  db().activity.push({ at: new Date().toISOString(), kind, detail });
  save();
}

export const newId = (prefix: string) => `${prefix}_${crypto.randomBytes(5).toString("hex")}`;
export const nowIso = () => new Date().toISOString();
