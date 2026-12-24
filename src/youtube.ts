// YouTube: sign-in, uploads that survive restarts, and everything the YouTube Data and Analytics APIs allow.
// Cards, end screens and pinned comments have no API. Those become "Studio tasks" that Claude does in Chrome.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { config } from "./config.js";
import { directUrl, isUrl, readBytes } from "./media.js";
import { logActivity, newId, nowIso } from "./store.js";

const exec = promisify(execFile);
const strip = (s: string) => s.replace(/\/$/, "");
const API = strip(process.env.YT_API_HOST || "https://www.googleapis.com");
const ANALYTICS = strip(process.env.YT_ANALYTICS_HOST || "https://youtubeanalytics.googleapis.com");
const TOKEN_URL = process.env.YT_TOKEN_URL || "https://oauth2.googleapis.com/token";
const AUTH_URL = process.env.YT_AUTH_URL || "https://accounts.google.com/o/oauth2/v2/auth";
export const SCOPES = [
  "https://www.googleapis.com/auth/youtube.force-ssl",
  "https://www.googleapis.com/auth/yt-analytics.readonly",
];

// ---------- files ----------

const AUTH_FILE = path.join(config.dataDir, "youtube-auth.json");
const STATE_FILE = path.join(config.dataDir, "youtube.json");
const WORK_DIR = path.join(config.dataDir, "youtube");

interface Auth {
  clientId?: string;
  clientSecret?: string;
  desktop?: boolean;
  refreshToken?: string;
  accessToken?: string;
  expiresAt?: number;
  channel?: { id: string; title: string; handle?: string };
  connectedAt?: string;
}

export interface CardPlan {
  at: string;
  type: "video" | "playlist" | "channel" | "link";
  target: string;
  teaser?: string;
  message?: string;
}

export interface StudioTask {
  id: string;
  videoId: string;
  videoTitle: string;
  kind: "cards" | "end_screen" | "pin_comment" | "related_video";
  plan: unknown;
  url: string;
  notBefore?: string;
  status: "todo" | "done" | "skipped";
  note?: string;
  createdAt: string;
  doneAt?: string;
}

type StepName = "thumbnail" | "playlists" | "captions" | "comment";
interface Step {
  done: boolean;
  attempts: number;
  nextTry?: number;
  error?: string;
  gaveUp?: boolean;
}

export interface PublishInput {
  source: string;
  title: string;
  description: string;
  tags: string[];
  categoryId: string;
  language: string;
  visibility: "private" | "unlisted" | "public" | "scheduled";
  publishAt?: string;
  thumbnail?: string;
  playlists: string[];
  captions: { language: string; name?: string; srt?: string; source?: string }[];
  firstComment?: string;
  madeForKids: boolean;
  syntheticMedia: boolean;
  paidPromotion: boolean;
  notifySubscribers: boolean;
  cards: CardPlan[];
  endScreen?: { start?: string; elements: { type: string; target?: string }[]; note?: string };
  relatedVideo?: string;
}

export interface Job {
  id: string;
  input: PublishInput;
  status: "queued" | "downloading" | "uploading" | "finishing" | "done" | "failed" | "cancelled";
  file?: string;
  size?: number;
  mime?: string;
  width?: number;
  height?: number;
  duration?: number;
  isShort?: boolean;
  session?: string;
  sent?: number;
  videoId?: string;
  steps: Partial<Record<StepName, Step>>;
  playlistsDone: string[];
  captionsDone: string[];
  commentId?: string;
  attempts: number;
  nextTry?: number;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

interface State {
  jobs: Job[];
  tasks: StudioTask[];
  synthetic: Record<string, boolean>; // videos.list never returns this flag, so remember what we set
}

function readJson<T>(file: string, fallback: T): T {
  return fs.existsSync(file) ? { ...fallback, ...JSON.parse(fs.readFileSync(file, "utf8")) } : fallback;
}

function writeJson(file: string, data: unknown) {
  fs.writeFileSync(file + ".tmp", JSON.stringify(data, null, 1), { mode: 0o600 });
  fs.renameSync(file + ".tmp", file);
}

let authCache: Auth | null = null;
const auth = () => (authCache ??= readJson<Auth>(AUTH_FILE, {}));
const saveAuth = () => writeJson(AUTH_FILE, auth());

let stateCache: State | null = null;
const state = () => (stateCache ??= readJson<State>(STATE_FILE, { jobs: [], tasks: [], synthetic: {} }));
function saveState() {
  const s = state();
  const active = (j: Job) => !["done", "failed", "cancelled"].includes(j.status);
  if (s.jobs.length > 300) s.jobs = [...s.jobs.filter(active), ...s.jobs.filter((j) => !active(j)).slice(-250)];
  writeJson(STATE_FILE, s);
}

// ---------- sign-in ----------

const pendingStates = new Map<string, number>();
const DESKTOP_REDIRECT = "http://127.0.0.1";
const redirectUri = () => (auth().desktop ? DESKTOP_REDIRECT : `${config.publicBaseUrl}/youtube/callback`);

export function saveClient(clientId: string, clientSecret: string, desktop: boolean) {
  if (!/\.apps\.googleusercontent\.com$/.test(clientId)) throw new Error("The client ID should end in .apps.googleusercontent.com");
  if (!clientSecret) throw new Error("The client secret is missing.");
  Object.assign(auth(), { clientId, clientSecret, desktop });
  saveAuth();
}

export function authUrl() {
  const a = auth();
  if (!a.clientId) throw new Error("Save the Google client ID and secret first.");
  for (const [k, exp] of pendingStates) if (exp < Date.now()) pendingStates.delete(k);
  const st = crypto.randomBytes(24).toString("hex");
  pendingStates.set(st, Date.now() + 15 * 60e3);
  const q = new URLSearchParams({
    client_id: a.clientId,
    redirect_uri: redirectUri(),
    response_type: "code",
    scope: SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent select_account",
    state: st,
  });
  return `${AUTH_URL}?${q}`;
}

async function tokenCall(params: Record<string, string>) {
  const a = auth();
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    body: new URLSearchParams({ client_id: a.clientId || "", client_secret: a.clientSecret || "", ...params }),
    signal: AbortSignal.timeout(30e3),
  });
  const j: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (j.error === "invalid_grant") {
      throw new Error("Google no longer accepts the YouTube sign-in. Open the YouTube setup page and connect again. If this happens every 7 days, the Google app is still in Testing: press Publish app on its Audience page.");
    }
    throw new Error(`Google sign-in failed: ${j.error_description || j.error || `HTTP ${res.status}`}`);
  }
  return j;
}

export async function finishAuth(code: string, st: string) {
  const exp = pendingStates.get(st);
  pendingStates.delete(st);
  if (!exp || exp < Date.now()) throw new Error("This sign-in link has expired. Go back to the setup page and press Connect again.");
  const j = await tokenCall({ grant_type: "authorization_code", code, redirect_uri: redirectUri() });
  if (!j.refresh_token && !auth().refreshToken) throw new Error("Google did not return a long-lived sign-in. Press Connect again and accept every permission.");
  const granted = String(j.scope || "").split(" ");
  const missing = SCOPES.filter((s) => j.scope && !granted.includes(s));
  if (missing.length) throw new Error("Some permissions were left unticked. Press Connect again and tick every box.");
  const a = auth();
  a.refreshToken = j.refresh_token || a.refreshToken;
  a.accessToken = j.access_token;
  a.expiresAt = Date.now() + (j.expires_in || 3600) * 1000;
  const ch = (await yt("GET", "channels", { part: "snippet", mine: true })).items?.[0];
  if (!ch) throw new Error("That Google account has no YouTube channel. Connect again and choose the Miindtraa channel.");
  a.channel = { id: ch.id, title: ch.snippet.title, handle: ch.snippet.customUrl };
  a.connectedAt = nowIso();
  saveAuth();
  logActivity("youtube_connected", `${a.channel.title} (${a.channel.id})`);
  return a.channel;
}

let refreshing: Promise<string> | null = null;
async function accessToken(force = false): Promise<string> {
  const a = auth();
  if (!force && a.accessToken && (a.expiresAt || 0) > Date.now() + 120e3) return a.accessToken;
  if (!a.refreshToken) throw new Error("YouTube is not connected yet. Call youtube_status for the setup steps.");
  refreshing ??= (async () => {
    const j = await tokenCall({ grant_type: "refresh_token", refresh_token: a.refreshToken! });
    a.accessToken = j.access_token;
    a.expiresAt = Date.now() + (j.expires_in || 3600) * 1000;
    saveAuth();
    return a.accessToken!;
  })().finally(() => (refreshing = null));
  return refreshing;
}

export const isConnected = () => !!auth().refreshToken;
export const hasClient = () => !!auth().clientId;
export const channelInfo = () => auth().channel;

// ---------- API ----------

export class YouTubeError extends Error {
  constructor(message: string, public status: number, public reason?: string) {
    super(message);
  }
}

const HINTS: Record<string, string> = {
  quotaExceeded: "Today's free YouTube API allowance is used up. It resets at midnight Pacific time (12:30 or 1:30 PM IST).",
  uploadLimitExceeded: "YouTube's own daily upload limit for this channel is reached. Try again in 24 hours.",
  forbidden: "Custom thumbnails and videos over 15 minutes need a phone-verified channel (youtube.com/verify).",
  invalidPublishAt: "A video can only be scheduled while it is private and has never been public.",
  commentsDisabled: "Comments are turned off on this video.",
};

async function toError(res: Response) {
  const text = await res.text().catch(() => "");
  let msg = text.slice(0, 300);
  let reason: string | undefined;
  try {
    const e = JSON.parse(text).error;
    msg = e.message || msg;
    reason = e.errors?.[0]?.reason;
  } catch {
    /* not JSON */
  }
  const hint = reason && HINTS[reason];
  return new YouTubeError(`YouTube error ${res.status}${reason ? ` (${reason})` : ""}: ${msg.replace(/<[^>]+>/g, "")}${hint ? ` ${hint}` : ""}`, res.status, reason);
}

async function authed(url: string, init: RequestInit = {}, timeoutMs = 60e3): Promise<Response> {
  const go = async (force: boolean) =>
    fetch(url, {
      ...init,
      headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${await accessToken(force)}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
  const res = await go(false);
  return res.status === 401 ? go(true) : res;
}

type Query = Record<string, string | number | boolean | undefined>;
const qs = (q: Query) =>
  new URLSearchParams(Object.entries(q).filter(([, v]) => v !== undefined && v !== "").map(([k, v]) => [k, String(v)])).toString();

export async function yt(method: string, resource: string, query: Query = {}, body?: unknown): Promise<any> {
  const res = await authed(`${API}/youtube/v3/${resource}?${qs(query)}`, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw await toError(res);
  const text = await res.text();
  return text ? JSON.parse(text) : { ok: true };
}

async function ytAll(resource: string, query: Query, max: number) {
  const out: any[] = [];
  let pageToken: string | undefined;
  do {
    const j = await yt("GET", resource, { maxResults: Math.min(50, max - out.length), ...query, pageToken });
    out.push(...(j.items || []));
    pageToken = j.nextPageToken;
  } while (pageToken && out.length < max);
  return out;
}

// ---------- checks before anything is uploaded ----------

export function seconds(t: string): number {
  const p = t.trim().split(":").map(Number);
  if (!p.length || p.length > 3 || p.some((n) => !Number.isFinite(n) || n < 0)) throw new Error(`"${t}" is not a time like 2:30`);
  return p.reduce((a, n) => a * 60 + n, 0);
}

export function chapters(description: string) {
  return description
    .split(/\r?\n/)
    .map((l) => l.match(/^\s*((?:\d{1,2}:)?\d{1,2}:\d{2})\s+[-–|:]?\s*(\S.*)$/))
    .filter((m): m is RegExpMatchArray => !!m)
    .map((m) => ({ at: seconds(m[1]), time: m[1], title: m[2] }));
}

/** Errors stop the upload. Warnings are shown to the user. */
export function review(p: Partial<PublishInput>) {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (p.title !== undefined) {
    const n = [...p.title].length;
    if (!p.title.trim()) errors.push("The title is empty.");
    if (n > 100) errors.push(`The title is ${n} characters; YouTube allows 100.`);
    else if (n > 70) warnings.push(`The title is ${n} characters and will be cut off in many places. Aim for 60 or less.`);
    if (/[<>]/.test(p.title)) errors.push("The title cannot contain < or >.");
  }
  if (p.description !== undefined) {
    if (Math.max([...p.description].length, Buffer.byteLength(p.description)) > 5000) errors.push("The description is over YouTube's 5,000 limit (Hindi text counts up to 3 per letter).");
    if (/[<>]/.test(p.description)) errors.push("The description cannot contain < or >.");
    const c = chapters(p.description);
    if (c.length) {
      if (c[0].at !== 0) warnings.push("Chapters only work if the first one starts at 0:00.");
      if (c.length < 3) warnings.push("YouTube needs at least 3 chapters to show them.");
      if (c.some((x, i) => i && x.at - c[i - 1].at < 10)) warnings.push("Each chapter must be at least 10 seconds long and in order.");
    }
  }
  // YouTube counts commas between tags, and quotes around tags that contain spaces.
  const tagLen = (p.tags || []).reduce((n, t) => n + t.length + (/\s/.test(t) ? 2 : 0), 0) + Math.max(0, (p.tags?.length || 0) - 1);
  if (tagLen > 500) errors.push(`Tags add up to ${tagLen} characters; YouTube allows 500.`);
  if (p.visibility === "scheduled") {
    if (!p.publishAt) errors.push("A scheduled video needs publish_at.");
  } else if (p.publishAt) errors.push('publish_at only works with visibility "scheduled".');
  if (p.publishAt) {
    if (!/(Z|[+-]\d{2}:?\d{2})$/.test(p.publishAt) || Number.isNaN(Date.parse(p.publishAt))) errors.push("publish_at needs a timezone, for example 2026-12-20T18:00:00+05:30.");
    else if (Date.parse(p.publishAt) < Date.now() + 5 * 60e3) errors.push("publish_at must be at least 5 minutes from now.");
  }
  if ((p.cards?.length || 0) > 5) errors.push("YouTube allows at most 5 cards on a video.");
  for (const c of p.cards || []) {
    try {
      seconds(c.at);
    } catch (e: any) {
      errors.push(e.message);
    }
  }
  if ((p.endScreen?.elements.length || 0) > 4) errors.push("YouTube allows at most 4 end screen elements.");
  return { errors, warnings };
}

// ---------- jobs ----------

export function createJob(input: PublishInput): Job {
  const { errors } = review(input);
  if (errors.length) throw new Error(errors.join(" "));
  if (!isConnected()) throw new Error("YouTube is not connected yet. Call youtube_status for the setup steps.");
  const twin = state().jobs.find((j) => j.input.source === input.source && !["failed", "cancelled"].includes(j.status));
  if (twin) {
    throw new Error(`This video file was already sent as job ${twin.id}${twin.videoId ? ` (https://youtu.be/${twin.videoId})` : ""}. Use youtube_video_update to change it, or cancel that job first.`);
  }
  const steps: Job["steps"] = {};
  const step = (): Step => ({ done: false, attempts: 0 });
  if (input.thumbnail) steps.thumbnail = step();
  if (input.playlists.length) steps.playlists = step();
  if (input.captions.length) steps.captions = step();
  if (input.firstComment) steps.comment = step();
  const job: Job = {
    id: newId("yt"), input, status: "queued", steps, playlistsDone: [], captionsDone: [],
    attempts: 0, createdAt: nowIso(), updatedAt: nowIso(),
  };
  state().jobs.push(job);
  saveState();
  kick();
  return job;
}

export const getJob = (id: string) => state().jobs.find((j) => j.id === id);
export const listJobs = (limit: number) => state().jobs.slice(-limit).reverse();

export function jobView(j: Job) {
  return {
    jobId: j.id,
    title: j.input.title,
    status: j.status,
    uploadedPct: j.size && j.sent !== undefined ? Math.floor((j.sent / j.size) * 100) : undefined,
    video: j.videoId ? `https://youtu.be/${j.videoId}` : undefined,
    videoId: j.videoId,
    visibility: j.input.visibility,
    publishAt: j.input.publishAt,
    isShort: j.isShort,
    steps: Object.fromEntries(
      Object.entries(j.steps).map(([k, s]) => [k, s!.done ? "done" : s!.gaveUp ? `failed: ${s!.error}` : s!.error ? `retrying: ${s!.error}` : "waiting"]),
    ),
    studioTasks: j.videoId ? state().tasks.filter((t) => t.videoId === j.videoId && t.status === "todo").map((t) => t.kind) : undefined,
    error: j.error,
  };
}

export function changeJob(id: string, action: "retry" | "cancel") {
  const j = getJob(id);
  if (!j) throw new Error(`No job ${id}.`);
  if (action === "cancel") {
    if (j.videoId) throw new Error("The video is already on YouTube. Make it private with youtube_video_update instead.");
    j.status = "cancelled";
    cleanup(j);
  } else {
    j.error = undefined;
    j.attempts = 0;
    j.nextTry = undefined;
    for (const s of Object.values(j.steps)) if (!s!.done) Object.assign(s!, { attempts: 0, nextTry: undefined, gaveUp: false, error: undefined });
    j.status = j.videoId ? "finishing" : "queued";
  }
  touch(j);
  kick();
  return j;
}

function touch(j: Job) {
  j.updatedAt = nowIso();
  saveState();
}

function cleanup(j: Job) {
  if (j.file) fs.rmSync(j.file, { force: true });
  j.file = undefined;
}

// ---------- files sent straight to the server ----------

const INBOX = path.join(config.dataDir, "youtube-inbox");
const MAX_FILE = Number(process.env.YT_MAX_FILE_BYTES || 8e9);

export async function receiveFile(req: NodeJS.ReadableStream & { headers: Record<string, any> }, name: string) {
  fs.mkdirSync(INBOX, { recursive: true });
  // Forget files nobody used within 3 days.
  for (const f of fs.readdirSync(INBOX)) {
    const p = path.join(INBOX, f);
    if (Date.now() - fs.statSync(p).mtimeMs > 3 * 864e5) fs.rmSync(p, { force: true });
  }
  const ext = (path.extname(name).toLowerCase().match(/^\.[a-z0-9]{2,5}$/) || [".mp4"])[0];
  const size = Number(req.headers["content-length"] || 0);
  if (size > MAX_FILE) throw new Error(`The file is over ${(MAX_FILE / 1e9).toFixed(0)} GB.`);
  const free = fs.statfsSync(INBOX);
  if (size && free.bavail * free.bsize < size * 2 + 1e9) throw new Error("The server has too little free disk for this file.");
  const file = path.join(INBOX, `${crypto.randomBytes(12).toString("hex")}${ext}`);
  let got = 0;
  const counter = new (await import("node:stream")).Transform({
    transform(chunk, _e, cb) {
      got += chunk.length;
      cb(got > MAX_FILE ? new Error("The file is too big.") : null, chunk);
    },
  });
  try {
    await pipeline(req, counter, fs.createWriteStream(file, { mode: 0o600 }));
    if (size && got !== size) throw new Error("The file arrived incomplete. Send it again.");
  } catch (e) {
    fs.rmSync(file, { force: true });
    throw e;
  }
  return { source: file, bytes: got, next: "Pass source to youtube_publish. The server deletes it after the upload, or after 3 days if unused." };
}

async function download(j: Job) {
  j.status = "downloading";
  touch(j);
  fs.mkdirSync(WORK_DIR, { recursive: true });
  const src = j.input.source;
  if (!isUrl(src)) {
    const p = path.resolve(src);
    if (config.transport === "http" && !p.startsWith(config.dataDir + path.sep)) throw new Error("Use a link (Google Drive, Dropbox, Descript export), not a file path.");
    if (!fs.existsSync(p)) throw new Error(`File not found: ${p}`);
    j.file = path.join(WORK_DIR, j.id);
    // A file sent to the inbox is moved, not copied, so a big video does not take twice the disk.
    if (p.startsWith(INBOX + path.sep)) fs.renameSync(p, j.file);
    else fs.copyFileSync(p, j.file);
  } else {
    const res = await fetch(directUrl(src).url, { redirect: "follow" });
    if (!res.ok || !res.body) throw new Error(`Could not download the video (HTTP ${res.status}). Check the link is shared with "Anyone with the link".`);
    if ((res.headers.get("content-type") || "").includes("text/html")) {
      throw new Error('The link opened a web page, not a video. In Google Drive, set sharing to "Anyone with the link".');
    }
    const size = Number(res.headers.get("content-length") || 0);
    const free = fs.statfsSync(WORK_DIR);
    if (size && free.bavail * free.bsize < size + 1e9) throw new Error(`The server has too little free disk for this ${(size / 1e9).toFixed(1)} GB video.`);
    j.file = path.join(WORK_DIR, j.id);
    await pipeline(Readable.fromWeb(res.body as any), fs.createWriteStream(j.file));
    if (size && !res.headers.get("content-encoding") && fs.statSync(j.file).size !== size) throw new Error("The download was cut short.");
  }
  j.size = fs.statSync(j.file).size;
  try {
    const { stdout } = await exec("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height:stream_side_data=rotation:format=duration", "-of", "json", j.file]);
    const info = JSON.parse(stdout);
    const v = info.streams?.[0];
    if (!v) throw new Error("no video track");
    const turned = Math.abs(Number(v.side_data_list?.find((d: any) => d.rotation !== undefined)?.rotation || 0)) % 180 === 90;
    [j.width, j.height] = turned ? [v.height, v.width] : [v.width, v.height];
    j.duration = Number(info.format?.duration || 0);
    j.isShort = j.height! >= j.width! && j.duration! <= 180;
  } catch (e: any) {
    if (e.code !== "ENOENT") throw new Error(`This file does not look like a working video (${String(e.message).split("\n")[0]}).`);
  }
  const late = j.duration ? j.input.cards.find((c) => seconds(c.at) >= j.duration!) : undefined;
  if (late) throw new Error(`The card at ${late.at} is after the video ends.`);
  touch(j);
}

async function openSession(j: Job) {
  const p = j.input;
  const body: any = {
    snippet: {
      title: p.title, description: p.description, tags: p.tags, categoryId: p.categoryId,
      defaultLanguage: p.language, defaultAudioLanguage: p.language,
    },
    status: {
      // Always explicit: YouTube now makes API uploads public when this is left out.
      privacyStatus: p.visibility === "scheduled" ? "private" : p.visibility,
      ...(p.visibility === "scheduled" ? { publishAt: new Date(p.publishAt!).toISOString() } : {}),
      selfDeclaredMadeForKids: p.madeForKids,
      containsSyntheticMedia: p.syntheticMedia,
      embeddable: true,
      publicStatsViewable: true,
      license: "youtube",
    },
    ...(p.paidPromotion ? { paidProductPlacementDetails: { hasPaidProductPlacement: true } } : {}),
  };
  const part = Object.keys(body).join(",");
  const res = await authed(`${API}/upload/youtube/v3/videos?${qs({ uploadType: "resumable", part, notifySubscribers: p.notifySubscribers })}`, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=UTF-8", "X-Upload-Content-Length": String(j.size), "X-Upload-Content-Type": "video/*" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await toError(res);
  const loc = res.headers.get("location");
  if (!loc) throw new Error("YouTube did not open an upload session.");
  j.session = loc;
  j.sent = 0;
  touch(j);
}

const CHUNK = Number(process.env.YT_CHUNK_BYTES || 16 * 1024 * 1024); // must be a multiple of 256 KB

const nextByte = (res: Response) => {
  const m = res.headers.get("range")?.match(/(\d+)$/);
  return m ? Number(m[1]) + 1 : 0;
};

async function upload(j: Job) {
  j.status = "uploading";
  let finished: any;
  if (j.session) {
    // After a restart, ask YouTube how much arrived. This also catches an upload that completed just before a crash.
    const res = await authed(j.session, { method: "PUT", headers: { "Content-Range": `bytes */${j.size}` }, redirect: "manual" });
    if (res.status === 308) j.sent = nextByte(res);
    else if (res.ok) finished = await res.json();
    else if (res.status === 404 || res.status === 410) j.session = undefined;
    else throw await toError(res);
  }
  if (!j.session) await openSession(j);
  touch(j);
  const fd = fs.openSync(j.file!, "r");
  try {
    while (!finished) {
      if ((j.status as string) === "cancelled") return;
      const start = j.sent!;
      const buf = Buffer.alloc(Math.min(CHUNK, j.size! - start));
      fs.readSync(fd, buf, 0, buf.length, start);
      const res = await authed(
        j.session!,
        { method: "PUT", headers: { "Content-Range": `bytes ${start}-${start + buf.length - 1}/${j.size}` }, body: buf, redirect: "manual" },
        15 * 60e3,
      );
      if (res.status === 308) j.sent = nextByte(res);
      else if (res.ok) finished = await res.json();
      else throw await toError(res);
      j.attempts = 0;
      touch(j);
    }
  } finally {
    fs.closeSync(fd);
  }
  j.sent = j.size;
  j.videoId = finished.id;
  j.status = "finishing";
  if (j.input.syntheticMedia) state().synthetic[finished.id] = true;
  cleanup(j);
  addStudioTasks(j);
  touch(j);
  logActivity("youtube_uploaded", `${j.input.title}: https://youtu.be/${j.videoId} (${j.input.visibility})`);
}

class NotYet extends Error {}

async function liveStatus(videoId: string) {
  const v = (await yt("GET", "videos", { part: "status,processingDetails", id: videoId })).items?.[0];
  if (!v) throw new Error("The video is no longer on the channel.");
  return v;
}

const stepFns: Record<StepName, (j: Job) => Promise<void>> = {
  async thumbnail(j) {
    if (j.isShort) {
      const v = await liveStatus(j.videoId!);
      if (v.processingDetails?.processingStatus === "processing") throw new NotYet("YouTube is still processing the Short");
    }
    await setThumbnail(j.videoId!, j.input.thumbnail!);
  },
  async playlists(j) {
    for (const ref of j.input.playlists) {
      if (j.playlistsDone.includes(ref)) continue;
      await addToPlaylist(await findPlaylist(ref), j.videoId!);
      j.playlistsDone.push(ref);
      touch(j);
    }
  },
  async captions(j) {
    for (const [i, c] of j.input.captions.entries()) {
      const key = `${i}:${c.language}`;
      if (j.captionsDone.includes(key)) continue;
      await uploadCaptions(j.videoId!, c);
      j.captionsDone.push(key);
      touch(j);
    }
  },
  async comment(j) {
    // Comments only work once the video is visible.
    if (j.input.visibility === "scheduled" && Date.parse(j.input.publishAt!) > Date.now()) throw new NotYet("waiting for the video to go live");
    const v = await liveStatus(j.videoId!);
    if (v.status.privacyStatus === "private") throw new NotYet("waiting for the video to go live");
    const r = await yt("POST", "commentThreads", { part: "snippet" }, {
      snippet: { videoId: j.videoId, topLevelComment: { snippet: { textOriginal: j.input.firstComment } } },
    });
    j.commentId = r.id;
    addTask(j, "pin_comment", { comment: j.input.firstComment, commentId: r.id }, `https://www.youtube.com/watch?v=${j.videoId}&lc=${r.id}`);
  },
};

async function finishSteps(j: Job) {
  for (const [name, s] of Object.entries(j.steps) as [StepName, Step][]) {
    if (s.done || s.gaveUp || (s.nextTry || 0) > Date.now()) continue;
    try {
      await stepFns[name](j);
      Object.assign(s, { done: true, error: undefined });
    } catch (e: any) {
      s.error = e.message;
      if (e instanceof NotYet) s.nextTry = Date.now() + 2 * 60e3;
      else {
        s.attempts++;
        // A refused request will be refused again; only retry faults that can clear up.
        const permanent = e instanceof YouTubeError && e.status >= 400 && e.status < 500 && ![404, 409, 429].includes(e.status) && e.reason !== "quotaExceeded";
        if (permanent || s.attempts >= 8) {
          s.gaveUp = true;
          logActivity("youtube_error", `${j.input.title}: ${name} failed: ${e.message}`);
        } else s.nextTry = Date.now() + (e.reason === "quotaExceeded" ? 3600e3 : Math.min(30, 2 ** s.attempts) * 60e3);
      }
    }
    touch(j);
  }
  const all = Object.values(j.steps) as Step[];
  if (all.every((s) => s.done || s.gaveUp)) {
    j.status = "done";
    const bad = Object.entries(j.steps).filter(([, s]) => s!.gaveUp).map(([k]) => k);
    if (bad.length) j.error = `The video is up, but these did not work: ${bad.join(", ")}`;
    touch(j);
  }
}

async function work(j: Job) {
  try {
    if (j.status === "finishing") return await finishSteps(j);
    if (!j.file || !fs.existsSync(j.file) || j.size === undefined || j.status === "downloading") await download(j);
    if ((j.status as string) === "cancelled") return cleanup(j);
    await upload(j);
    if ((j.status as string) === "finishing") await finishSteps(j);
  } catch (e: any) {
    if ((j.status as string) === "cancelled") return;
    j.error = e.message;
    j.attempts++;
    const permanent =
      e instanceof YouTubeError ? e.status >= 400 && e.status < 500 && ![408, 409, 429].includes(e.status) && !["quotaExceeded", "uploadLimitExceeded"].includes(e.reason || "") : !(e.name === "TypeError" || e.name === "TimeoutError" || /cut short|terminated|ECONN/i.test(e.message));
    if (permanent || j.attempts >= 8) {
      j.status = "failed";
      cleanup(j);
      logActivity("youtube_error", `${j.input.title}: ${e.message}`);
    } else {
      if (j.status === "downloading") j.status = "queued";
      j.nextTry = Date.now() + (e.reason ? 3600e3 : Math.min(30, 2 ** j.attempts) * 60e3);
    }
    touch(j);
  }
}

let working = false;
let again = false;
async function tick() {
  if (!isConnected()) return;
  if (working) {
    again = true;
    return;
  }
  working = true;
  try {
    for (const j of [...state().jobs]) {
      if (["done", "failed", "cancelled"].includes(j.status) || (j.nextTry || 0) > Date.now()) continue;
      await work(j);
    }
  } finally {
    working = false;
    if (again) {
      again = false;
      kick();
    }
  }
}

const kick = () => void setTimeout(() => void tick().catch(() => undefined), 50).unref?.();

/** Runs apart from the Instagram autopilot, so a long upload never delays a scheduled reel. */
export function startYouTube(log: (m: string) => void) {
  setInterval(() => void tick().catch((e) => log(`youtube error: ${e.message}`)), Number(process.env.YT_TICK_MS || 30e3)).unref?.();
  kick();
}

// ---------- Studio tasks (cards, end screens, pinning) ----------

function addTask(j: Job, kind: StudioTask["kind"], plan: unknown, url: string) {
  state().tasks.push({
    id: newId("studio"), videoId: j.videoId!, videoTitle: j.input.title, kind, plan, url, status: "todo", createdAt: nowIso(),
  });
}

function addStudioTasks(j: Job) {
  const edit = `https://studio.youtube.com/video/${j.videoId}/edit`;
  if (j.input.cards.length && !j.isShort) addTask(j, "cards", j.input.cards, edit);
  if (j.input.endScreen && !j.isShort && (j.duration === undefined || j.duration >= 25)) addTask(j, "end_screen", j.input.endScreen, edit);
  if (j.input.relatedVideo && j.isShort) addTask(j, "related_video", { video: j.input.relatedVideo }, edit);
}

export const studioTasks = (all: boolean) => state().tasks.filter((t) => all || t.status === "todo");

export function markStudioTask(id: string, status: "done" | "skipped" | "todo", note?: string) {
  const t = state().tasks.find((x) => x.id === id);
  if (!t) throw new Error(`No Studio task ${id}.`);
  Object.assign(t, { status, note, doneAt: status === "todo" ? undefined : nowIso() });
  saveState();
  return t;
}

export function planStudioTask(videoId: string, title: string, kind: StudioTask["kind"], plan: unknown) {
  const t: StudioTask = {
    id: newId("studio"), videoId, videoTitle: title, kind, plan, status: "todo", createdAt: nowIso(),
    url: kind === "pin_comment" ? `https://www.youtube.com/watch?v=${videoId}` : `https://studio.youtube.com/video/${videoId}/edit`,
  };
  state().tasks.push(t);
  saveState();
  return t;
}

// ---------- videos ----------

const n = (v: unknown) => (v === undefined ? undefined : Number(v));
const videoView = (v: any) => ({
  id: v.id,
  title: v.snippet?.title,
  link: `https://youtu.be/${v.id}`,
  publishedAt: v.snippet?.publishedAt,
  visibility: v.status?.publishAt ? "scheduled" : v.status?.privacyStatus,
  publishAt: v.status?.publishAt,
  duration: v.contentDetails?.duration,
  views: n(v.statistics?.viewCount),
  likes: n(v.statistics?.likeCount),
  comments: n(v.statistics?.commentCount),
});

export async function listVideos(limit: number) {
  const ch = (await yt("GET", "channels", { part: "contentDetails", mine: true })).items?.[0];
  const items = await ytAll("playlistItems", { part: "contentDetails", playlistId: ch.contentDetails.relatedPlaylists.uploads }, limit);
  const out: any[] = [];
  for (let i = 0; i < items.length; i += 50) {
    const id = items.slice(i, i + 50).map((x) => x.contentDetails.videoId).join(",");
    out.push(...(await yt("GET", "videos", { part: "snippet,status,contentDetails,statistics", id })).items);
  }
  return out.map(videoView);
}

export async function getVideo(id: string) {
  const v = (await yt("GET", "videos", { part: "snippet,status,contentDetails,statistics,processingDetails,localizations", id })).items?.[0];
  if (!v) throw new Error(`No video ${id} on YouTube.`);
  return {
    ...videoView(v),
    description: v.snippet.description,
    tags: v.snippet.tags || [],
    categoryId: v.snippet.categoryId,
    language: v.snippet.defaultLanguage,
    madeForKids: v.status.madeForKids,
    processing: v.processingDetails?.processingStatus,
    localizations: v.localizations,
    chapters: chapters(v.snippet.description).map((c) => `${c.time} ${c.title}`),
    studioTasks: state().tasks.filter((t) => t.videoId === id && t.status === "todo"),
  };
}

export interface VideoChange {
  title?: string;
  description?: string;
  tags?: string[];
  categoryId?: string;
  language?: string;
  visibility?: PublishInput["visibility"];
  publishAt?: string;
  madeForKids?: boolean;
  syntheticMedia?: boolean;
  localizations?: Record<string, { title: string; description: string }>;
}

/** YouTube wipes any field left out of an update, so read everything first and send it back with the changes. */
export async function updateVideo(id: string, c: VideoChange) {
  const { errors, warnings } = review({ ...c });
  if (errors.length) throw new Error(errors.join(" "));
  const v = (await yt("GET", "videos", { part: "snippet,status,localizations", id })).items?.[0];
  if (!v) throw new Error(`No video ${id} on YouTube.`);
  const body: any = { id };
  if (c.title !== undefined || c.description !== undefined || c.tags || c.categoryId || c.language) {
    const s = v.snippet;
    body.snippet = {
      title: c.title ?? s.title, description: c.description ?? s.description, tags: c.tags ?? s.tags ?? [], categoryId: c.categoryId ?? s.categoryId,
      defaultLanguage: c.language ?? s.defaultLanguage, defaultAudioLanguage: c.language ?? s.defaultAudioLanguage,
    };
  }
  if (c.visibility || c.madeForKids !== undefined || c.syntheticMedia !== undefined) {
    const s = v.status;
    const vis = c.visibility ?? (s.publishAt ? "scheduled" : s.privacyStatus);
    const synthetic = c.syntheticMedia ?? state().synthetic[id];
    body.status = {
      privacyStatus: vis === "scheduled" ? "private" : vis,
      ...(vis === "scheduled" ? { publishAt: new Date(c.publishAt ?? s.publishAt).toISOString() } : {}),
      embeddable: s.embeddable ?? true, publicStatsViewable: s.publicStatsViewable ?? true, license: s.license || "youtube",
      selfDeclaredMadeForKids: c.madeForKids ?? s.selfDeclaredMadeForKids ?? false,
      ...(synthetic !== undefined ? { containsSyntheticMedia: synthetic } : {}),
    };
  }
  if (c.localizations) {
    if (!(body.snippet?.defaultLanguage ?? v.snippet.defaultLanguage)) throw new Error("Set language as well: translations need the video's main language.");
    body.localizations = { ...v.localizations, ...c.localizations };
  }
  const part = Object.keys(body).filter((k) => k !== "id").join(",");
  if (!part) throw new Error("Nothing to change.");
  await yt("PUT", "videos", { part }, body);
  if (c.syntheticMedia !== undefined) state().synthetic[id] = c.syntheticMedia;
  // Keep a waiting first comment in step with the new publish time.
  const job = state().jobs.find((j) => j.videoId === id);
  if (job && c.visibility) Object.assign(job.input, { visibility: c.visibility, publishAt: c.publishAt });
  saveState();
  logActivity("youtube_updated", `${id}: ${part}`);
  return { updated: part.split(","), before: { title: v.snippet.title, description: v.snippet.description, tags: v.snippet.tags }, warnings, now: await getVideo(id) };
}

export async function setThumbnail(videoId: string, source: string) {
  let { bytes } = await readBytes(source);
  const jpg = bytes[0] === 0xff && bytes[1] === 0xd8;
  const png = bytes[0] === 0x89 && bytes[1] === 0x50;
  if (!jpg && !png) {
    fs.mkdirSync(WORK_DIR, { recursive: true });
    const a = path.join(WORK_DIR, newId("thumb"));
    const b = `${a}.jpg`;
    try {
      fs.writeFileSync(a, bytes);
      await exec("ffmpeg", ["-v", "error", "-y", "-i", a, "-frames:v", "1", "-q:v", "2", b]);
      bytes = fs.readFileSync(b);
    } catch {
      throw new Error("The thumbnail is not a picture YouTube accepts. Use a JPG or PNG, 1280x720 or larger.");
    } finally {
      fs.rmSync(a, { force: true });
      fs.rmSync(b, { force: true });
    }
  }
  const res = await authed(`${API}/upload/youtube/v3/thumbnails/set?${qs({ videoId, uploadType: "media" })}`, {
    method: "POST",
    headers: { "Content-Type": png ? "image/png" : "image/jpeg" },
    body: new Uint8Array(bytes),
  }, 5 * 60e3);
  if (!res.ok) throw await toError(res);
  return { videoId, thumbnail: "set" };
}

// ---------- playlists ----------

export async function listPlaylists() {
  const items = await ytAll("playlists", { part: "snippet,status,contentDetails", mine: true }, 500);
  return items.map((p) => ({ id: p.id, title: p.snippet.title, description: p.snippet.description, visibility: p.status.privacyStatus, videos: p.contentDetails.itemCount }));
}

export async function findPlaylist(ref: string): Promise<string> {
  const id = ref.match(/[?&]list=([\w-]+)/)?.[1] || ref;
  const all = await listPlaylists();
  const hit = all.filter((p) => p.id === id || p.title.trim().toLowerCase() === ref.trim().toLowerCase());
  if (hit.length > 1) throw new YouTubeError(`Two playlists are called "${ref}". Use the playlist id.`, 400);
  if (!hit.length) throw new YouTubeError(`No playlist called "${ref}". Make it first with youtube_playlist_save.`, 400);
  return hit[0].id;
}

export async function savePlaylist(a: { playlist?: string; title?: string; description?: string; visibility?: string }) {
  if (!a.playlist) {
    if (!a.title) throw new Error("A new playlist needs a title.");
    const same = (await listPlaylists()).find((p) => p.title.toLowerCase() === a.title!.toLowerCase());
    if (same) throw new Error(`A playlist called "${same.title}" already exists (${same.id}).`);
    const p = await yt("POST", "playlists", { part: "snippet,status" }, {
      snippet: { title: a.title, description: a.description || "" }, status: { privacyStatus: a.visibility || "public" },
    });
    return { id: p.id, title: a.title, link: `https://www.youtube.com/playlist?list=${p.id}` };
  }
  const id = await findPlaylist(a.playlist);
  const p = (await yt("GET", "playlists", { part: "snippet,status", id })).items[0];
  await yt("PUT", "playlists", { part: "snippet,status" }, {
    id,
    snippet: { title: a.title ?? p.snippet.title, description: a.description ?? p.snippet.description, defaultLanguage: p.snippet.defaultLanguage },
    status: { privacyStatus: a.visibility ?? p.status.privacyStatus },
  });
  return { id, updated: true, link: `https://www.youtube.com/playlist?list=${id}` };
}

const playlistItems = (playlistId: string, videoId?: string) => ytAll("playlistItems", { part: "snippet", playlistId, videoId }, 500);

export async function addToPlaylist(playlistId: string, videoId: string, position?: number) {
  if ((await playlistItems(playlistId, videoId)).length) return { playlistId, videoId, already: true };
  await yt("POST", "playlistItems", { part: "snippet" }, { snippet: { playlistId, position, resourceId: { kind: "youtube#video", videoId } } });
  return { playlistId, videoId, added: true };
}

export async function editPlaylist(ref: string, action: "list" | "add" | "remove" | "move", videoIds: string[], position?: number) {
  const id = await findPlaylist(ref);
  if (action === "list") {
    return (await playlistItems(id)).map((i) => ({ position: i.snippet.position, videoId: i.snippet.resourceId.videoId, title: i.snippet.title }));
  }
  if (!videoIds.length) throw new Error("Say which videos (video_ids).");
  const out: unknown[] = [];
  for (const [k, videoId] of videoIds.entries()) {
    const pos = position === undefined ? undefined : position + k;
    if (action === "add") {
      out.push(await addToPlaylist(id, videoId, pos));
      continue;
    }
    const found = await playlistItems(id, videoId);
    if (!found.length) {
      out.push({ videoId, notInPlaylist: true });
      continue;
    }
    if (action === "remove") {
      for (const i of found) await yt("DELETE", "playlistItems", { id: i.id });
      out.push({ videoId, removed: true });
    } else {
      if (pos === undefined) throw new Error("move needs a position (0 is first).");
      await yt("PUT", "playlistItems", { part: "snippet" }, { id: found[0].id, snippet: { playlistId: id, position: pos, resourceId: found[0].snippet.resourceId } });
      out.push({ videoId, position: pos });
    }
  }
  return out;
}

// ---------- captions ----------

export async function uploadCaptions(videoId: string, c: { language: string; name?: string; srt?: string; source?: string }) {
  const text = c.srt ?? (c.source ? (await readBytes(c.source)).bytes.toString("utf8") : "");
  if (!/\d{1,2}:\d{2}[:.,]\d{2,3}.*-->/.test(text)) throw new YouTubeError("The captions need to be SRT or VTT text with timings.", 400);
  const same = ((await yt("GET", "captions", { part: "snippet", videoId })).items || []).find(
    (t: any) => t.snippet.trackKind !== "asr" && t.snippet.language === c.language && (t.snippet.name || "") === (c.name || ""),
  );
  const meta = same ? { id: same.id, snippet: { isDraft: false } } : { snippet: { videoId, language: c.language, name: c.name || "", isDraft: false } };
  const edge = `msm${crypto.randomBytes(12).toString("hex")}`;
  const body = `--${edge}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${edge}\r\nContent-Type: application/octet-stream\r\n\r\n${text}\r\n--${edge}--\r\n`;
  const res = await authed(`${API}/upload/youtube/v3/captions?${qs({ uploadType: "multipart", part: "snippet" })}`, {
    method: same ? "PUT" : "POST",
    headers: { "Content-Type": `multipart/related; boundary=${edge}` },
    body,
  });
  if (!res.ok) throw await toError(res);
  return { videoId, language: c.language, replaced: !!same };
}

export async function listCaptions(videoId: string) {
  const j = await yt("GET", "captions", { part: "snippet", videoId });
  return (j.items || []).map((t: any) => ({ id: t.id, language: t.snippet.language, name: t.snippet.name, automatic: t.snippet.trackKind === "asr", status: t.snippet.status }));
}

export async function downloadCaptions(videoId: string, language?: string) {
  const tracks = await listCaptions(videoId);
  const pick = tracks.find((t: any) => !t.automatic && (!language || t.language === language)) || tracks.find((t: any) => !language || t.language === language);
  if (!pick) return { tracks, note: "No captions yet. YouTube usually makes automatic ones within an hour of upload." };
  const res = await authed(`${API}/youtube/v3/captions/${encodeURIComponent(pick.id)}?tfmt=srt`);
  if (!res.ok) throw await toError(res);
  return { track: pick, srt: await res.text() };
}

// ---------- comments ----------

export async function listComments(a: { videoId?: string; status: "published" | "heldForReview" | "likelySpam"; unansweredOnly: boolean; limit: number }) {
  const me = channelInfo()?.id;
  const where = a.videoId ? { videoId: a.videoId } : { allThreadsRelatedToChannelId: me };
  const items = await ytAll("commentThreads", { part: "snippet,replies", order: "time", textFormat: "plainText", moderationStatus: a.status, ...where }, a.limit);
  return items
    .map((t) => {
      const c = t.snippet.topLevelComment;
      const replies = (t.replies?.comments || []).map((r: any) => ({ from: r.snippet.authorDisplayName, text: r.snippet.textOriginal ?? r.snippet.textDisplay, ours: r.snippet.authorChannelId?.value === me }));
      return {
        id: c.id, videoId: t.snippet.videoId, from: c.snippet.authorDisplayName, text: c.snippet.textOriginal ?? c.snippet.textDisplay,
        at: c.snippet.publishedAt, likes: c.snippet.likeCount, ours: c.snippet.authorChannelId?.value === me, answered: replies.some((r: any) => r.ours), replies,
      };
    })
    .filter((c) => !a.unansweredOnly || (!c.ours && !c.answered));
}

export const replyComment = (parentId: string, text: string) =>
  yt("POST", "comments", { part: "snippet" }, { snippet: { parentId, textOriginal: text } }).then((r) => ({ id: r.id, replied: true }));

export async function moderateComments(ids: string[], status: "published" | "heldForReview" | "rejected") {
  await yt("POST", "comments/setModerationStatus", { id: ids.join(","), moderationStatus: status });
  return { ids, status };
}

// ---------- analytics ----------

const CORE = "views,estimatedMinutesWatched,averageViewDuration,averageViewPercentage,subscribersGained,subscribersLost,likes,comments,shares";
export const REPORTS = {
  overview: { metrics: CORE },
  daily: { metrics: "views,estimatedMinutesWatched,subscribersGained", dimensions: "day", sort: "day" },
  top_videos: { metrics: "views,estimatedMinutesWatched,averageViewPercentage,subscribersGained", dimensions: "video", sort: "-views", maxResults: 25 },
  shorts_vs_long: { metrics: "views,estimatedMinutesWatched,averageViewPercentage", dimensions: "creatorContentType" },
  traffic_sources: { metrics: "views,estimatedMinutesWatched", dimensions: "insightTrafficSourceType", sort: "-views" },
  search_terms: { metrics: "views", dimensions: "insightTrafficSourceDetail", filters: "insightTrafficSourceType==YT_SEARCH", sort: "-views", maxResults: 25 },
  countries: { metrics: "views,estimatedMinutesWatched", dimensions: "country", sort: "-views", maxResults: 25 },
  audience: { metrics: "viewerPercentage", dimensions: "ageGroup,gender" },
  retention: { metrics: "audienceWatchRatio,relativeRetentionPerformance", dimensions: "elapsedVideoTimeRatio" },
} as Record<string, Query>;

export async function analytics(a: { report: string; days: number; videoId?: string }) {
  const spec = REPORTS[a.report];
  if (a.report === "retention" && !a.videoId) throw new Error("The retention report needs a video_id.");
  const day = (back: number) => new Date(Date.now() - back * 864e5).toISOString().slice(0, 10);
  const filters = [spec.filters, a.videoId && `video==${a.videoId}`].filter(Boolean).join(";");
  const startDate = day(a.days);
  const endDate = day(0);
  const res = await authed(`${ANALYTICS}/v2/reports?${qs({ ids: "channel==MINE", startDate, endDate, ...spec, filters })}`);
  if (!res.ok) throw await toError(res);
  const j: any = await res.json();
  const cols = j.columnHeaders.map((c: any) => c.name);
  const rows: any[] = (j.rows || []).map((r: any[]) => Object.fromEntries(r.map((v, i) => [cols[i], v])));
  if (a.report === "top_videos" && rows.length) {
    const names = (await yt("GET", "videos", { part: "snippet", id: rows.map((r) => r.video).join(",") })).items || [];
    for (const r of rows) r.title = names.find((v: any) => v.id === r.video)?.snippet.title;
  }
  return { report: a.report, from: startDate, to: endDate, rows, note: "YouTube's numbers run about 2 to 3 days behind." };
}

export async function status() {
  const a = auth();
  if (!a.refreshToken) {
    return {
      connected: false,
      next: `Open the YouTube setup page in a browser. Its address is the Miindtraa Social connector URL with "/mcp/" changed to "/youtube/setup/". The page walks through the Google sign-in. Never ask the user to paste the client secret in chat.`,
      redirectUriForGoogle: config.publicBaseUrl ? `${config.publicBaseUrl}/youtube/callback` : undefined,
    };
  }
  const ch = (await yt("GET", "channels", { part: "snippet,statistics,status", mine: true })).items?.[0];
  const jobs = state().jobs.filter((j) => !["done", "failed", "cancelled"].includes(j.status));
  return {
    connected: true,
    channel: ch?.snippet.title,
    handle: ch?.snippet.customUrl,
    channelId: ch?.id,
    subscribers: n(ch?.statistics?.subscriberCount),
    videos: n(ch?.statistics?.videoCount),
    longUploads: ch?.status?.longUploadsStatus,
    activeJobs: jobs.map(jobView),
    studioTasksWaiting: state().tasks.filter((t) => t.status === "todo").length,
  };
}
