/**
 * Competitor research and content analysis, using only Meta's official API plus local tools.
 *
 * What Meta allows for other accounts (public Business/Creator accounts via Business Discovery):
 * profile, followers, and every post with caption, likes, comments, views (reels), timestamp,
 * permalink, and the media file unless it carries licensed music. Other accounts' reach, saves,
 * watch time and stories are private to them. We measure the next best thing ourselves: how fast
 * their views and comments grow, by sampling every few hours.
 */
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { config, ROOT } from "./config.js";
import { graphAll, graphGet, GraphError } from "./graph.js";
import { igAccount, listAccounts } from "./accounts.js";
import { hookOf, insightsSafe } from "./instagram.js";
import { readBytes } from "./media.js";
import { newId } from "./store.js";
import { hookPattern, powerWords } from "./hooks.js";
import { lowInteraction } from "./signals.js";

// ---------- small helpers ----------

const median = (xs: number[]) => {
  const a = xs.filter((x) => Number.isFinite(x)).sort((p, q) => p - q);
  if (!a.length) return null;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
};
const round = (x: number | null | undefined, d = 1) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10 ** d) / 10 ** d);
const pct = (a: number, b: number) => (b ? round((a / b) * 100, 2) : null);
const CTA_KEYWORD = /\bcomment\s+["'“]?([A-Za-z0-9]{2,20})["'”]?/i;
const fmt = (m: any) => (m.media_product_type === "REELS" ? "reel" : m.media_type === "CAROUSEL_ALBUM" ? "carousel" : m.media_product_type === "STORY" ? "story" : "image");

function exec(cmd: string, args: string[], opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}) {
  return new Promise<{ out: string; err: string }>((resolve, reject) => {
    const p = spawn(cmd, args, { env: opts.env || process.env });
    let out = "";
    let err = "";
    const t = opts.timeoutMs ? setTimeout(() => p.kill("SIGKILL"), opts.timeoutMs) : undefined;
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err = (err + d).slice(-200000)));
    p.on("error", (e) => reject(new Error(`${cmd} not available: ${e.message}`)));
    p.on("close", (code) => {
      if (t) clearTimeout(t);
      code === 0 ? resolve({ out, err }) : reject(new Error(`${cmd} failed (${code}): ${err.slice(-600)}`));
    });
  });
}

// ---------- Business Discovery with field fallback and paging ----------

const MEDIA_FIELDS = ["id", "caption", "media_type", "media_product_type", "like_count", "comments_count", "view_count", "permalink", "timestamp", "media_url", "thumbnail_url", "children{media_type,media_url}"];
const PROFILE_FIELDS = "username,name,biography,website,followers_count,follows_count,media_count,profile_picture_url";
const dropped = new Set<string>(); // fields Meta rejected once; skip them afterwards

export async function discover(account: string | undefined, username: string, posts: number) {
  const acc = await igAccount(account);
  const u = username.replace(/^@/, "").trim().toLowerCase();
  const media: any[] = [];
  let profile: any;
  let after: string | undefined;
  for (let page = 0; page < 6 && media.length < posts; page++) {
    const fields = MEDIA_FIELDS.filter((f) => !dropped.has(f.split("{")[0])).join(",");
    const edge = `media${after ? `.after(${after})` : ""}.limit(${Math.min(50, posts - media.length)}){${fields}}`;
    let r: any;
    try {
      r = await graphGet(acc.igId, { fields: `business_discovery.username(${u}){${PROFILE_FIELDS},${edge}}` }, acc.pageToken);
    } catch (e) {
      const bad = e instanceof GraphError ? e.message.match(/nonexist\w* field \((\w+)\)|field (\w+) (?:is not|does not)/i) : null;
      const f = bad?.[1] || bad?.[2];
      if (f && MEDIA_FIELDS.some((x) => x.startsWith(f)) && !dropped.has(f)) {
        dropped.add(f);
        page--;
        continue;
      }
      if (e instanceof GraphError && (e.code === 110 || /cannot be found|does not exist|not a business/i.test(e.message))) {
        throw new Error(`@${u} is not a public Business or Creator account (or the username is wrong). Personal and private accounts cannot be read through Meta's API.`);
      }
      throw e;
    }
    const bd = r.business_discovery;
    profile ??= bd;
    media.push(...(bd.media?.data || []));
    after = bd.media?.paging?.cursors?.after;
    if (!after || !bd.media?.paging?.next) break;
  }
  if (profile) delete profile.media;
  return { acc, profile, media: media.slice(0, posts) };
}

// ---------- Competitor tracking (our own time series of their public numbers) ----------

interface Sample { at: string; likes?: number; comments?: number; views?: number }
interface TMedia { id: string; permalink: string; format: string; timestamp: string; hook: string; caption: string; cta?: string; hashtags: string[]; mentions: string[]; samples: Sample[] }
interface Tracked { username: string; self?: boolean; notes?: string; addedAt: string; lastRun?: string; error?: string; profile: { at: string; followers: number; following?: number; posts?: number }[]; media: Record<string, TMedia> }

const TFILE = path.join(config.dataDir, "competitors.json");
let tcache: Record<string, Tracked> | null = null;
const tdb = () => (tcache ??= fs.existsSync(TFILE) ? JSON.parse(fs.readFileSync(TFILE, "utf8")) : {}) as Record<string, Tracked>;
const tsave = () => {
  fs.writeFileSync(TFILE + ".tmp", JSON.stringify(tdb()));
  fs.renameSync(TFILE + ".tmp", TFILE);
};

export async function trackAdd(account: string | undefined, usernames: string[], notes?: string) {
  const d = tdb();
  const acc = await igAccount(account);
  const added: string[] = [];
  // Track ourselves the same way, so comparisons are like for like.
  const self = acc.igUsername?.toLowerCase();
  for (const raw of [...usernames, ...(self && !d[self] ? [self] : [])]) {
    const u = raw.replace(/^@/, "").trim().toLowerCase();
    if (!u || d[u]) continue;
    d[u] = { username: u, self: u === self, notes, addedAt: new Date().toISOString(), profile: [], media: {} };
    added.push(u);
  }
  tsave();
  const results = [];
  for (const u of added) results.push(await snapshot(account, u).then(() => ({ u, ok: true }), (e) => ({ u, error: e.message })));
  return { tracking: Object.keys(d), added: results };
}

export function trackRemove(usernames: string[]) {
  const d = tdb();
  for (const raw of usernames) delete d[raw.replace(/^@/, "").toLowerCase()];
  tsave();
  return { tracking: Object.keys(d) };
}

export function trackList() {
  return Object.values(tdb()).map((t) => ({
    username: `@${t.username}`,
    self: !!t.self,
    since: t.addedAt,
    lastChecked: t.lastRun,
    followers: t.profile.at(-1)?.followers,
    postsKnown: Object.keys(t.media).length,
    error: t.error,
    notes: t.notes,
  }));
}

async function snapshot(account: string | undefined, username: string) {
  const d = tdb();
  const t = d[username];
  if (!t) return;
  try {
    const { profile, media } = await discover(account, username, 30);
    const now = new Date().toISOString();
    const lastP = t.profile.at(-1);
    if (!lastP || Date.parse(now) - Date.parse(lastP.at) > 50 * 60e3) {
      t.profile.push({ at: now, followers: profile.followers_count, following: profile.follows_count, posts: profile.media_count });
    }
    for (const m of media) {
      const cap = m.caption || "";
      const tm = (t.media[m.id] ??= {
        id: m.id,
        permalink: m.permalink,
        format: fmt(m),
        timestamp: m.timestamp,
        hook: hookOf(cap),
        caption: cap.slice(0, 800),
        cta: cap.match(CTA_KEYWORD)?.[1]?.toUpperCase(),
        hashtags: (cap.match(/#[\p{L}\p{N}_]+/gu) || []).map((h: string) => h.toLowerCase()),
        mentions: (cap.match(/@[\w.]+/g) || []).map((h: string) => h.toLowerCase()),
        samples: [],
      });
      const last = tm.samples.at(-1);
      if (!last || Date.parse(now) - Date.parse(last.at) > 50 * 60e3) tm.samples.push({ at: now, likes: m.like_count, comments: m.comments_count, views: m.view_count });
      // Keep dense samples for the first week of a post's life, then one a day.
      const born = Date.parse(tm.timestamp);
      tm.samples = tm.samples.filter((s, i, arr) => {
        if (Date.parse(s.at) - born < 7 * 864e5 || i === arr.length - 1) return true;
        const next = arr[i + 1];
        return !next || next.at.slice(0, 10) !== s.at.slice(0, 10);
      });
    }
    for (const [id, tm] of Object.entries(t.media)) if (Date.now() - Date.parse(tm.timestamp) > 180 * 864e5) delete t.media[id];
    t.lastRun = now;
    t.error = undefined;
  } catch (e: any) {
    t.error = e.message;
    t.lastRun = new Date().toISOString();
  }
  tsave();
}

let lastTracking = 0;
export async function runTracking(force = false, only?: string[]) {
  const hours = Number(process.env.COMPETITOR_INTERVAL_HOURS || 4);
  if (!force && Date.now() - lastTracking < hours * 3600e3) return null;
  lastTracking = Date.now();
  const names = only?.length ? only.map((u) => u.replace(/^@/, "").toLowerCase()) : Object.keys(tdb());
  for (const u of names) await snapshot(undefined, u);
  return names.length;
}

function valueAt(samples: Sample[], born: number, hours: number, key: "views" | "likes" | "comments") {
  const target = born + hours * 3600e3;
  const pts = samples.filter((s) => s[key] != null).map((s) => ({ t: Date.parse(s.at), v: s[key] as number }));
  const before = [...pts].reverse().find((p) => p.t <= target);
  const after = pts.find((p) => p.t >= target);
  if (before && after && after.t !== before.t) return Math.round(before.v + ((after.v - before.v) * (target - before.t)) / (after.t - before.t));
  const near = pts.find((p) => Math.abs(p.t - target) < 6 * 3600e3);
  return near ? near.v : null;
}

function accountStats(t: Tracked, days: number, tz: string) {
  const since = Date.now() - days * 864e5;
  const posts = Object.values(t.media).filter((m) => Date.parse(m.timestamp) >= since);
  const followers = t.profile.at(-1)?.followers ?? 0;
  const latest = (m: TMedia): Sample => m.samples.at(-1) || { at: "" };
  const rows = posts.map((m) => {
    const s: Sample = latest(m);
    const born = Date.parse(m.timestamp);
    const eng = (s.likes || 0) + (s.comments || 0);
    return {
      account: `@${t.username}`,
      date: m.timestamp,
      format: m.format,
      hook: m.hook,
      cta: m.cta,
      views: s.views ?? null,
      likes: s.likes ?? null,
      comments: s.comments ?? null,
      engagementRatePct: pct(eng, followers),
      viewsPerFollowerPct: s.views != null ? pct(s.views, followers) : null,
      views24h: valueAt(m.samples, born, 24, "views"),
      views72h: valueAt(m.samples, born, 72, "views"),
      comments24h: valueAt(m.samples, born, 24, "comments"),
      caution: lowInteraction(s),
      permalink: m.permalink,
      score: s.views ?? eng, // views when Meta shows them, else engagement
    };
  });
  const medScore = median(rows.map((r) => r.score)) || 0;
  for (const r of rows as any[]) r.vsTheirMedian = medScore ? round(r.score / medScore, 2) : null;
  const inWindow = t.profile.filter((p) => Date.parse(p.at) >= since);
  const first = inWindow[0] || t.profile[0];
  const last = t.profile.at(-1);
  const spanDays = first && last ? (Date.parse(last.at) - Date.parse(first.at)) / 864e5 : 0;
  const dayF = new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone: tz });
  const hourF = new Intl.DateTimeFormat("en-US", { hour: "numeric", hourCycle: "h23", timeZone: tz });
  const tally = (f: (r: any) => string) => Object.entries(rows.reduce((a: any, r) => ((a[f(r)] = (a[f(r)] || 0) + 1), a), {})).sort((a: any, b: any) => b[1] - a[1]);
  const tags = new Map<string, number>();
  for (const m of posts) for (const h of m.hashtags) tags.set(h, (tags.get(h) || 0) + 1);
  const ctas = new Map<string, number>();
  for (const m of posts) if (m.cta) ctas.set(m.cta, (ctas.get(m.cta) || 0) + 1);
  const reels = rows.filter((r) => r.format === "reel");
  return {
    account: `@${t.username}`,
    self: !!t.self,
    followers,
    followerChange: first && last ? last.followers - first.followers : null,
    followerGrowthPerWeek: spanDays >= 1 && first && last ? round(((last.followers - first.followers) / spanDays) * 7, 0) : null,
    trackedDays: round(spanDays, 1),
    posts: rows.length,
    postsPerWeek: round((rows.length / days) * 7),
    formatMix: Object.fromEntries(tally((r) => r.format)),
    postingDays: tally((r) => dayF.format(new Date(r.date))).slice(0, 3),
    postingHours: tally((r) => hourF.format(new Date(r.date))).slice(0, 3),
    medianReelViews: round(median(reels.map((r) => r.views as number)), 0),
    medianReelViews24h: round(median(reels.map((r) => r.views24h as number)), 0),
    medianViewsPerFollowerPct: round(median(reels.map((r) => r.viewsPerFollowerPct as number)), 2),
    medianEngagementRatePct: round(median(rows.map((r) => r.engagementRatePct as number)), 2),
    medianComments: round(median(rows.map((r) => r.comments as number)), 0),
    captionsWithCommentCtaPct: pct(rows.filter((r) => r.cta).length, rows.length),
    ctaKeywords: [...ctas.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8),
    topHashtags: [...tags.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10),
    collabsPct: pct(posts.filter((m) => m.mentions.length).length, posts.length),
    breakouts: rows.filter((r: any) => (r.vsTheirMedian || 0) >= 3).sort((a, b) => b.score - a.score),
    top: [...rows].sort((a, b) => b.score - a.score).slice(0, 8),
    all: rows,
    lastChecked: t.lastRun,
    error: t.error,
  };
}

export function competitorReport(usernames: string[] | undefined, days: number, tz: string) {
  const d = tdb();
  const names = usernames?.length ? usernames.map((u) => u.replace(/^@/, "").toLowerCase()) : Object.keys(d);
  const stats = names.filter((n) => d[n]).map((n) => accountStats(d[n], days, tz));
  const missing = names.filter((n) => !d[n]);
  const board = stats
    .map((s) => ({
      account: s.account + (s.self ? " (you)" : ""),
      followers: s.followers,
      growthPerWeek: s.followerGrowthPerWeek,
      postsPerWeek: s.postsPerWeek,
      medianReelViews: s.medianReelViews,
      medianReelViews24h: s.medianReelViews24h,
      viewsPerFollowerPct: s.medianViewsPerFollowerPct,
      engagementRatePct: s.medianEngagementRatePct,
      commentCtaPct: s.captionsWithCommentCtaPct,
    }))
    .sort((a, b) => (b.viewsPerFollowerPct ?? b.engagementRatePct ?? 0) - (a.viewsPerFollowerPct ?? a.engagementRatePct ?? 0));
  return {
    windowDays: days,
    timezone: tz,
    note: "Views, likes and comments are public counts. Reach, saves and watch time of other accounts are private to them; views24h is measured by this connector from its own checks.",
    leaderboard: board,
    accounts: stats.map(({ all, ...rest }) => rest),
    notTracked: missing.length ? missing.map((m) => `@${m}`) : undefined,
  };
}

export function hookBank(days: number, limit: number, includeSelf: boolean, format?: string) {
  const all = Object.values(tdb())
    .filter((t) => includeSelf || !t.self)
    .flatMap((t) => {
      const st = accountStats(t, days, "UTC");
      return st.top.concat(st.breakouts);
    })
    .filter((r, i, arr) => arr.findIndex((x) => x.permalink === r.permalink) === i)
    .filter((r) => !format || r.format === format)
    .sort((a: any, b: any) => (b.vsTheirMedian || 0) - (a.vsTheirMedian || 0));
  return all.slice(0, limit).map((r: any) => ({ hook: r.hook, pattern: hookPattern(r.hook), powerWords: powerWords(r.hook), account: r.account, format: r.format, vsTheirMedian: r.vsTheirMedian, views: r.views, comments: r.comments, cta: r.cta, caution: r.caution, permalink: r.permalink, date: r.date.slice(0, 10) }));
}

// ---------- Viral radar: what is breaking out across every tracked account right now ----------

function hookShape(h: string) {
  const t = (h || "").trim();
  return {
    words: t.split(/\s+/).filter(Boolean).length,
    number: /^\s*\d|\b\d+\b/.test(t),
    question: /\?/.test(t),
    firstPerson: /^(i|i'm|i've|my|me)\b/i.test(t) || /^["“']?i\b/i.test(t),
    you: /\byou(r)?\b/i.test(t),
    quote: /^["“']/.test(t),
    ctaFirst: /^(comment|save|dm|follow|share|tag)\b/i.test(t),
  };
}

export function viralRadar(opts: { days: number; minMultiple: number; limit: number; includeSelf: boolean; tz: string }) {
  const now = Date.now();
  const since = now - opts.days * 864e5;
  const hits: any[] = [];
  for (const t of Object.values(tdb())) {
    if (t.self && !opts.includeSelf) continue;
    // Baseline over at least 30 days so one good week does not lower the bar.
    const st: any = accountStats(t, Math.max(30, opts.days), opts.tz);
    const med24 = st.medianReelViews24h as number | null;
    for (const r of st.all as any[]) {
      const born = Date.parse(r.date);
      if (born < since) continue;
      const ageH = Math.round((now - born) / 3600e3);
      const velocity = med24 && r.views24h ? round(r.views24h / med24, 2) : null;
      const rising = ageH <= 72 && ((velocity ?? 0) >= 2 || ((r.vsTheirMedian ?? 0) >= 2 && ageH <= 48));
      const smallAccountOutlier = (r.viewsPerFollowerPct ?? 0) >= 100;
      if ((r.vsTheirMedian ?? 0) < opts.minMultiple && !rising && !smallAccountOutlier) continue;
      const signals = [
        (r.vsTheirMedian ?? 0) >= opts.minMultiple ? `${r.vsTheirMedian}x their usual` : null,
        rising ? (velocity ? `rising fast: ${velocity}x their usual first-24h views` : "rising fast in its first 2 days") : null,
        smallAccountOutlier ? `views ${r.viewsPerFollowerPct}% of their followers (reached far beyond their audience)` : null,
      ].filter(Boolean);
      hits.push({ ...r, followers: st.followers, ageHours: ageH, velocityVs24hMedian: velocity, signals, pattern: hookPattern(r.hook), powerWords: powerWords(r.hook), shape: hookShape(r.hook) });
    }
  }
  hits.sort((a, b) => (b.vsTheirMedian ?? 0) - (a.vsTheirMedian ?? 0) || Date.parse(b.date) - Date.parse(a.date));
  const top = hits.slice(0, opts.limit);
  const n = top.length || 1;
  const share = (k: keyof ReturnType<typeof hookShape>) => Math.round((top.filter((h) => h.shape[k]).length / n) * 100);
  const ctas = new Map<string, number>();
  for (const h of top) if (h.cta) ctas.set(h.cta, (ctas.get(h.cta) || 0) + 1);
  const formats = new Map<string, number>();
  for (const h of top) formats.set(h.format, (formats.get(h.format) || 0) + 1);
  const count = (xs: string[]) => {
    const m = new Map<string, number>();
    for (const x of xs) m.set(x, (m.get(x) || 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  };
  return {
    windowDays: opts.days,
    accountsScanned: Object.values(tdb()).filter((t) => opts.includeSelf || !t.self).length,
    hits: top.map(({ shape, score, ...h }) => h),
    patterns: top.length
      ? {
          formatMix: Object.fromEntries(formats),
          avgHookWords: Math.round(top.reduce((s, h) => s + h.shape.words, 0) / n),
          hooksFirstPersonPct: share("firstPerson"),
          hooksSayYouPct: share("you"),
          hooksWithNumberPct: share("number"),
          hooksAsQuestionPct: share("question"),
          hooksOpeningWithQuotePct: share("quote"),
          hooksOpeningWithCtaPct: share("ctaFirst"),
          commentKeywords: [...ctas.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8),
          hookPatternMix: count(top.map((h) => h.pattern)),
          topPowerWords: count(top.flatMap((h) => h.powerWords)).slice(0, 12),
        }
      : null,
    next:
      "For the top reels, run analyze_post (username + permalink) to see the first 3 seconds, pacing and script. Turn each into a Miindtraa version: keep the pattern, clause order and any number (ours, and real), swap only the charged words for our own. Never copy their words or footage. Then hook_score each option.",
    note: "Built from this server's own checks every few hours. Other accounts' reach, saves and watch time are private to them. A hit with a caution has many views and almost no likes or comments, which is how paid reach usually looks: do not model it before watching it.",
  };
}

// ---------- Niche discovery: find new accounts worth tracking ----------

export async function nicheDiscover(account: string | undefined, opts: { seeds: string[]; max: number; autoTrackTop: number; days: number }) {
  const d = tdb();
  const tracked = new Set(Object.keys(d));
  const since = Date.now() - opts.days * 864e5;
  const freq = new Map<string, { n: number; from: Set<string> }>();
  for (const t of Object.values(d)) {
    for (const m of Object.values(t.media)) {
      if (Date.parse(m.timestamp) < since) continue;
      for (const raw of m.mentions) {
        const u = raw.replace(/^@/, "").replace(/\.+$/, "").toLowerCase();
        if (!u || tracked.has(u) || u.length < 3) continue;
        const f = freq.get(u) || { n: 0, from: new Set<string>() };
        f.n++;
        f.from.add(`@${t.username}`);
        freq.set(u, f);
      }
    }
  }
  for (const s of opts.seeds) {
    const u = s.replace(/^@/, "").trim().toLowerCase();
    if (u && !tracked.has(u)) freq.set(u, { n: (freq.get(u)?.n || 0) + 100, from: new Set(["you"]) });
  }
  const candidates = [...freq.entries()].sort((a, b) => b[1].n - a[1].n).slice(0, opts.max);
  const found: any[] = [];
  const skipped: any[] = [];
  for (const [u, f] of candidates) {
    try {
      const { profile, media } = await discover(account, u, 24);
      const followers = profile.followers_count || 0;
      const reels = media.filter((m: any) => fmt(m) === "reel");
      const scores = media.map((m: any) => m.view_count ?? (m.like_count || 0) + (m.comments_count || 0));
      const med = median(scores) || 0;
      const outliers = media.filter((m: any, i: number) => med && scores[i] >= med * 3);
      const days = media.length > 1 ? (Date.parse(media[0].timestamp) - Date.parse(media[media.length - 1].timestamp)) / 864e5 : 0;
      found.push({
        account: `@${profile.username}`,
        name: profile.name,
        bio: (profile.biography || "").slice(0, 160),
        followers,
        mentionedBy: [...f.from],
        postsPerWeek: days > 0 ? round((media.length / days) * 7) : null,
        reelSharePct: pct(reels.length, media.length),
        medianReelViews: round(median(reels.map((m: any) => m.view_count).filter((v: any) => v != null)), 0),
        medianViewsPerFollowerPct: round(median(reels.map((m: any) => (m.view_count != null && followers ? (m.view_count / followers) * 100 : null)).filter((v: any): v is number => v != null)), 1),
        outlierPosts: outliers.length,
        bestHook: hookOf([...media].sort((a: any, b: any) => (b.view_count ?? b.like_count ?? 0) - (a.view_count ?? a.like_count ?? 0))[0]?.caption || ""),
      });
    } catch (e: any) {
      skipped.push({ account: `@${u}`, reason: /Business or Creator/.test(e.message) ? "personal, private or not found" : e.message.slice(0, 120) });
    }
  }
  // Rank by how far their reels travel beyond their own followers, then by outliers.
  found.sort((a, b) => (b.medianViewsPerFollowerPct ?? 0) - (a.medianViewsPerFollowerPct ?? 0) || b.outlierPosts - a.outlierPosts);
  let tracking: any;
  if (opts.autoTrackTop > 0 && found.length) {
    tracking = await trackAdd(account, found.slice(0, opts.autoTrackTop).map((f) => f.account), "Added by niche_discover");
  }
  return {
    candidates: found,
    skipped,
    addedToTracking: tracking?.added,
    how: "Candidates come from accounts your tracked peers mention or collaborate with, plus any seeds you pass. Ranked by median reel views as a share of their followers (reach beyond their audience).",
  };
}

// ---------- Browse any public account's posts live ----------

export async function competitorPosts(account: string | undefined, username: string, opts: { limit: number; sort: string; format?: string }) {
  const { profile, media } = await discover(account, username, Math.min(100, Math.max(opts.limit, 30)));
  const followers = profile.followers_count || 0;
  let rows = media.map((m: any, i: number) => ({
    index: i,
    id: m.id,
    date: m.timestamp,
    format: fmt(m),
    hook: hookOf(m.caption),
    caption: (m.caption || "").slice(0, 600),
    views: m.view_count ?? null,
    likes: m.like_count ?? null,
    comments: m.comments_count,
    engagementRatePct: pct((m.like_count || 0) + (m.comments_count || 0), followers),
    cta: (m.caption || "").match(CTA_KEYWORD)?.[1]?.toUpperCase(),
    slides: m.children?.data?.length,
    videoAvailable: !!m.media_url && m.media_type === "VIDEO",
    permalink: m.permalink,
  }));
  if (opts.format) rows = rows.filter((r) => r.format === opts.format);
  if (opts.sort === "views") rows.sort((a, b) => (b.views ?? -1) - (a.views ?? -1));
  if (opts.sort === "engagement") rows.sort((a, b) => (b.engagementRatePct ?? 0) - (a.engagementRatePct ?? 0));
  if (opts.sort === "comments") rows.sort((a, b) => (b.comments ?? 0) - (a.comments ?? 0));
  return {
    profile: { username: profile.username, name: profile.name, bio: profile.biography, website: profile.website, followers, following: profile.follows_count, totalPosts: profile.media_count },
    posts: rows.slice(0, opts.limit),
  };
}

// ---------- Analyse a video: hook frames, cuts, transcript ----------

let sttChain: Promise<unknown> = Promise.resolve();

async function transcribe(file: string) {
  const script = path.join(ROOT, "scripts", "transcribe.py");
  const modelDir = process.env.WHISPER_MODEL_DIR || path.join(config.dataDir, "models");
  const model = process.env.WHISPER_MODEL || "small";
  const job = sttChain.then(() =>
    exec(process.env.PYTHON || "python3", ["-I", script, file, model, modelDir], {
      env: { ...process.env, HF_HUB_DISABLE_XET: "1", HF_HUB_DISABLE_TELEMETRY: "1" },
      timeoutMs: 15 * 60e3,
    }),
  );
  sttChain = job.catch(() => undefined);
  const { out } = await job;
  return JSON.parse(out.trim().split("\n").pop() || "{}");
}

export async function analyzeVideo(source: string, opts: { transcript: boolean; frames: number; context?: unknown }) {
  const id = newId("analysis");
  const dir = path.join(config.dataDir, "analysis", id);
  fs.mkdirSync(dir, { recursive: true });
  try {
    const f = await readBytes(source);
    const file = path.join(dir, "input" + (path.extname(f.filename) || ".mp4"));
    fs.writeFileSync(file, f.bytes);
    const probe = JSON.parse((await exec("ffprobe", ["-v", "error", "-show_entries", "format=duration:stream=codec_type,width,height", "-of", "json", file])).out);
    const duration = Number(probe.format?.duration) || 0;
    const hasAudio = (probe.streams || []).some((s: any) => s.codec_type === "audio");
    const v = (probe.streams || []).find((s: any) => s.codec_type === "video");
    const isImage = !duration || duration < 0.2;

    // Shot changes give the pacing: how often the picture cuts.
    let cuts: number[] = [];
    if (!isImage) {
      const { err } = await exec("ffmpeg", ["-hide_banner", "-i", file, "-an", "-vf", "select='gt(scene,0.3)',showinfo", "-f", "null", "-"], { timeoutMs: 180000 });
      cuts = [...err.matchAll(/pts_time:([\d.]+)/g)].map((m) => Number(m[1])).filter((t) => t > 0.05);
    }

    // Frames: the first 3 seconds (the hook) in detail, then the main shots.
    const times = isImage ? [0] : [0, 0.5, 1, 2, 3].filter((t) => t < duration);
    const rest = cuts.filter((c) => c > 3.2);
    const extra = Math.max(0, opts.frames - times.length);
    const step = rest.length > extra ? rest.length / extra : 1;
    for (let i = 0; i < extra && i * step < rest.length; i++) times.push(rest[Math.floor(i * step)] + 0.15);
    if (!isImage && duration > 4 && times.length < opts.frames) times.push(Math.max(0, duration - 0.6));
    const frames: { t: number; file: string }[] = [];
    for (const t of [...new Set(times.map((x) => round(x, 2)!))].sort((a, b) => a - b)) {
      const out = path.join(dir, `frame-${String(t).replace(".", "_")}.jpg`);
      await exec("ffmpeg", ["-v", "error", "-y", "-ss", String(t), "-i", file, "-frames:v", "1", "-vf", "scale=360:-2", "-q:v", "5", out]);
      if (fs.existsSync(out)) frames.push({ t, file: out });
    }

    let transcript: any = { skipped: !opts.transcript ? "not requested" : !hasAudio ? "no audio" : undefined };
    if (opts.transcript && hasAudio) {
      try {
        transcript = await transcribe(file);
      } catch (e: any) {
        transcript = { error: `Transcription unavailable: ${e.message.slice(0, 300)}` };
      }
    }
    const segs: any[] = transcript.segments || [];
    const words = segs.reduce((n, s) => n + s.text.split(/\s+/).filter(Boolean).length, 0);
    const spoken = segs.length ? segs[segs.length - 1].end - segs[0].start : 0;
    const metrics = {
      durationSec: round(duration, 1),
      size: v ? `${v.width}x${v.height}` : undefined,
      vertical: v ? v.height > v.width : undefined,
      cuts: cuts.length,
      avgShotSec: round(duration / (cuts.length + 1), 2),
      cutsInFirst3Sec: cuts.filter((c) => c <= 3).length,
      firstWordsAtSec: segs[0]?.start ?? null,
      words,
      wordsPerSecond: spoken ? round(words / spoken, 2) : null,
      language: transcript.language,
      hasVoice: segs.length > 0,
    };
    const hook = segs.filter((s) => s.start < 3.2).map((s) => s.text).join(" ") || null;
    return {
      result: {
        analysisId: id,
        context: opts.context,
        metrics,
        spokenHook: hook,
        cutTimes: cuts.map((c) => round(c, 2)),
        transcript: segs,
        transcriptNote: transcript.error || transcript.skipped,
        frames: frames.map((f) => ({ t: f.t })),
        howToRead:
          "Frames are attached in time order (0s, 0.5s, 1s, 2s, 3s, then main shots). Read on-screen text and what moves in the first 3 seconds, the spoken hook, pacing (cuts, words per second), the structure of the script, and the CTA. Model the format, never copy the words.",
      },
      frames,
    };
  } finally {
    for (const f of fs.readdirSync(dir)) if (f.startsWith("input")) fs.rmSync(path.join(dir, f), { force: true });
  }
}

export async function resolvePost(account: string | undefined, username: string, post: string) {
  const { profile, media } = await discover(account, username, 60);
  let m: any;
  const p = post.trim().toLowerCase();
  if (/^\d+$/.test(p)) m = media[Number(p)];
  else if (p === "top" || p === "top_views") m = [...media].sort((a, b) => (b.view_count ?? b.like_count ?? 0) - (a.view_count ?? a.like_count ?? 0))[0];
  else m = media.find((x: any) => x.id === post || (x.permalink || "").toLowerCase().includes(p.replace(/^https?:\/\/(www\.)?instagram\.com/, "").replace(/\/$/, "")));
  if (!m) throw new Error(`Could not find that post among @${profile.username}'s last ${media.length} posts. Pass its link, its index (0 = newest) or "top".`);
  return { profile, m };
}

// ---------- Our own stories: insights vanish after 24 h, so capture them hourly ----------

const SFILE = path.join(config.dataDir, "stories.json");
let scache: Record<string, any> | null = null;
const sdb = () => (scache ??= fs.existsSync(SFILE) ? JSON.parse(fs.readFileSync(SFILE, "utf8")) : {}) as Record<string, any>;
const ssave = () => fs.writeFileSync(SFILE, JSON.stringify(sdb()));
let lastStories = 0;

export async function captureStories(force = false) {
  if (!force && Date.now() - lastStories < 55 * 60e3) return null;
  lastStories = Date.now();
  let captured = 0;
  for (const acc of (await listAccounts()).filter((a) => a.igId)) {
    let stories: any[] = [];
    try {
      stories = await graphAll(`${acc.igId}/stories`, { fields: "id,media_type,permalink,timestamp,caption", limit: 50 }, 100, acc.pageToken);
    } catch {
      continue;
    }
    for (const s of stories) {
      const ins = await insightsSafe(s.id, ["reach", "views", "replies", "shares", "total_interactions", "follows", "profile_visits"], {}, acc.pageToken);
      let nav: Record<string, number> = {};
      try {
        const r = await graphGet(`${s.id}/insights`, { metric: "navigation", breakdown: "story_navigation_action_type" }, acc.pageToken);
        for (const res of r.data?.[0]?.total_value?.breakdowns?.[0]?.results || []) nav[res.dimension_values[0]] = res.value;
      } catch {
        /* breakdown not always available */
      }
      sdb()[s.id] = { account: acc.igUsername, id: s.id, type: s.media_type, permalink: s.permalink, posted: s.timestamp, capturedAt: new Date().toISOString(), metrics: ins.metrics, navigation: nav };
      captured++;
    }
  }
  for (const [id, s] of Object.entries(sdb())) if (Date.now() - Date.parse(s.posted) > 400 * 864e5) delete sdb()[id];
  ssave();
  return captured;
}

export function storyReport(days: number, tz: string) {
  const since = Date.now() - days * 864e5;
  const list = Object.values(sdb())
    .filter((s: any) => Date.parse(s.posted) >= since)
    .sort((a: any, b: any) => Date.parse(a.posted) - Date.parse(b.posted));
  const dayF = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
  const byDay = new Map<string, any[]>();
  for (const s of list) {
    const k = dayF.format(new Date(s.posted));
    if (!byDay.has(k)) byDay.set(k, []);
    byDay.get(k)!.push(s);
  }
  const rows = list.map((s: any) => {
    const views = s.metrics.views ?? s.metrics.reach ?? 0;
    const n = s.navigation || {};
    return {
      posted: s.posted,
      type: s.type,
      reach: s.metrics.reach,
      views: s.metrics.views,
      replies: s.metrics.replies,
      shares: s.metrics.shares,
      profileVisits: s.metrics.profile_visits,
      follows: s.metrics.follows,
      tapForwardPct: pct(n.tap_forward || 0, views),
      tapBackPct: pct(n.tap_back || 0, views),
      exitPct: pct(n.tap_exit || 0, views),
      swipeAwayPct: pct(n.swipe_forward || 0, views),
      permalink: s.permalink,
    };
  });
  const sequences = [...byDay.entries()].map(([day, ss]) => {
    const first = ss[0].metrics.reach || 0;
    const last = ss[ss.length - 1].metrics.reach || 0;
    return { day, stories: ss.length, firstReach: first, lastReach: last, keptPct: pct(last, first), replies: ss.reduce((a, s) => a + (s.metrics.replies || 0), 0) };
  });
  return {
    days,
    storiesCaptured: rows.length,
    note: rows.length ? undefined : "No stories captured yet. The server saves story insights every hour while stories are live; post a story and check back.",
    medianReach: median(rows.map((r) => r.reach as number)),
    medianExitPct: round(median(rows.map((r) => r.exitPct as number)), 1),
    sequences,
    stories: rows,
  };
}
