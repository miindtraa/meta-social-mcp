import { config } from "./config.js";
import { graphAll, graphDelete, graphGet, graphPost, ruploadBytes, sleep, GraphError } from "./graph.js";
import { igAccount, resolveAccount, type Account } from "./accounts.js";
import { detectKind, publicImageUrl, videoInput } from "./media.js";
import { db, save, nowIso, logActivity, type PostSpec } from "./store.js";
import { fbPublish } from "./facebook.js";
import { skipBands, skipVerdict } from "./signals.js";

export const MEDIA_FIELDS =
  "id,caption,media_type,media_product_type,permalink,timestamp,like_count,comments_count,thumbnail_url,media_url";

export async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return out;
}

export const hookOf = (caption?: string) => (caption || "").split("\n")[0].slice(0, 140);

function median(nums: number[]) {
  const a = nums.filter((n) => Number.isFinite(n)).sort((x, y) => x - y);
  if (!a.length) return 0;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

// ---------- Validation ----------

export function validateCaption(caption?: string) {
  if (!caption) return;
  if (caption.length > 2200) throw new Error(`Caption is ${caption.length} characters; Instagram allows 2,200.`);
  const tags = caption.match(/#[\p{L}\p{N}_]+/gu) || [];
  if (tags.length > 30) throw new Error(`Caption has ${tags.length} hashtags; Instagram allows 30.`);
  const mentions = caption.match(/@[\w.]+/g) || [];
  if (mentions.length > 20) throw new Error(`Caption has ${mentions.length} @mentions; Instagram allows 20.`);
}

// ---------- Publishing ----------

type Opt = {
  shareToFeed?: boolean;
  coverUrl?: string;
  thumbOffsetMs?: number;
  audioName?: string;
  collaborators?: string[];
  locationId?: string;
  userTags?: { username: string; x?: number; y?: number }[];
  aiGenerated?: boolean;
  trialReel?: "MANUAL" | "SS_PERFORMANCE";
  musicId?: string;
  musicVolume?: number;
  videoVolume?: number;
  extra?: Record<string, unknown>;
};

async function containerStatus(id: string, token: string) {
  const r = await graphGet(id, { fields: "status_code,status" }, token);
  return { code: r.status_code as string, detail: r.status as string | undefined };
}

export async function waitForContainer(id: string, token: string, timeoutSec: number) {
  const start = Date.now();
  let delay = 3000;
  while (true) {
    const s = await containerStatus(id, token);
    if (s.code === "FINISHED" || s.code === "PUBLISHED") return s.code;
    if (s.code === "ERROR" || s.code === "EXPIRED") {
      throw new Error(`Instagram could not process the media (${s.code}): ${s.detail || "no detail"}`);
    }
    if ((Date.now() - start) / 1000 > timeoutSec) return "IN_PROGRESS";
    await sleep(delay);
    delay = Math.min(delay + 2000, 10000);
  }
}

async function createVideoContainer(acc: Account & { igId: string }, params: Record<string, unknown>, source: string) {
  const v = await videoInput(source);
  if (v.url) {
    return (await graphPost(`${acc.igId}/media`, { ...params, video_url: v.url }, acc.pageToken)).id as string;
  }
  const r = await graphPost(`${acc.igId}/media`, { ...params, upload_type: "resumable" }, acc.pageToken);
  const uri = r.uri || `https://rupload.facebook.com/ig-api-upload/${config.graphVersion}/${r.id}`; // Meta returns uri
  await ruploadBytes(uri, v.bytes!, acc.pageToken);
  return r.id as string;
}

function commonParams(spec: PostSpec, o: Opt, kind: "feed" | "reel" | "story") {
  const p: Record<string, unknown> = {};
  if (spec.caption && kind !== "story") p.caption = spec.caption;
  if (o.collaborators?.length) p.collaborators = o.collaborators.map((c) => c.replace(/^@/, ""));
  if (o.locationId && kind !== "story") p.location_id = o.locationId;
  if (o.aiGenerated && kind !== "story") p.is_ai_generated = true;
  if (o.userTags?.length) {
    p.user_tags = o.userTags.map((t) =>
      kind === "feed" ? { username: t.username.replace(/^@/, ""), x: t.x ?? 0.5, y: t.y ?? 0.5 } : { username: t.username.replace(/^@/, "") },
    );
  }
  return p;
}

export type PublishResult =
  | { status: "published"; platform: "instagram"; mediaId: string; permalink?: string; firstCommentId?: string; facebook?: unknown; trialCheck?: { ok?: boolean; held?: string[]; note: string }; musicCheck?: { ok?: boolean; note: string } }
  | { status: "processing"; platform: "instagram"; containerId: string; note: string };

export async function igPublish(spec: PostSpec, ctx: { scheduleId?: string; draftId?: string } = {}): Promise<PublishResult> {
  const acc = await igAccount(spec.account);
  const o = (spec.options || {}) as Opt;
  validateCaption(spec.caption);
  if (!spec.media?.length) throw new Error("At least one media item is required for Instagram.");
  let containerId: string;

  if (spec.type === "image") {
    const url = await publicImageUrl(spec.media[0].source, acc);
    const p = { ...commonParams(spec, o, "feed"), image_url: url, alt_text: spec.media[0].altText, ...o.extra };
    containerId = (await graphPost(`${acc.igId}/media`, p, acc.pageToken)).id;
  } else if (spec.type === "reel") {
    const p: Record<string, unknown> = {
      ...commonParams(spec, o, "reel"),
      media_type: "REELS",
      // Trial reels: leave share_to_feed out. When it is sent, Instagram accepts trial_params
      // without an error but posts the reel to the grid as a normal reel (seen 1 Dec 2026).
      share_to_feed: o.trialReel ? undefined : (o.shareToFeed ?? true),
      cover_url: o.coverUrl ? await publicImageUrl(o.coverUrl, acc) : undefined,
      thumb_offset: o.thumbOffsetMs,
      audio_name: o.audioName,
      trial_params: o.trialReel ? { graduation_strategy: o.trialReel } : undefined,
      audio_configuration: o.musicId
        ? {
            audio_id: o.musicId,
            ...(o.musicVolume ? { audio_volume: Math.round(o.musicVolume) } : {}),
            ...(o.videoVolume ? { video_volume: Math.round(o.videoVolume) } : {}),
          }
        : undefined,
      ...o.extra,
    };
    containerId = await createVideoContainer(acc, p, spec.media[0].source);
  } else if (spec.type === "story") {
    const item = spec.media[0];
    const kind = await detectKind(item);
    const p = { ...commonParams(spec, o, "story"), media_type: "STORIES", ...o.extra };
    if (kind === "video") containerId = await createVideoContainer(acc, p, item.source);
    else containerId = (await graphPost(`${acc.igId}/media`, { ...p, image_url: await publicImageUrl(item.source, acc) }, acc.pageToken)).id;
  } else if (spec.type === "carousel") {
    if (spec.media.length < 2 || spec.media.length > 10) throw new Error("A carousel needs 2 to 10 items.");
    const children: string[] = [];
    for (const item of spec.media) {
      const kind = await detectKind(item);
      if (kind === "video") {
        children.push(await createVideoContainer(acc, { media_type: "VIDEO", is_carousel_item: true }, item.source));
      } else {
        const url = await publicImageUrl(item.source, acc);
        const r = await graphPost(
          `${acc.igId}/media`,
          { image_url: url, is_carousel_item: true, alt_text: item.altText },
          acc.pageToken,
        );
        children.push(r.id);
      }
    }
    for (const c of children) {
      const s = await waitForContainer(c, acc.pageToken, config.publishWaitSec);
      if (s !== "FINISHED") throw new Error("A carousel video is still processing. Try again in a few minutes.");
    }
    const p = { ...commonParams(spec, o, "feed"), media_type: "CAROUSEL", children: children.join(","), ...o.extra };
    delete (p as any).user_tags; // tags go on the children, not the parent
    containerId = (await graphPost(`${acc.igId}/media`, p, acc.pageToken)).id;
  } else {
    throw new Error(`Instagram does not support post type "${spec.type}". Use image, carousel, reel or story.`);
  }

  const state = await waitForContainer(containerId, acc.pageToken, config.publishWaitSec);
  if (state === "IN_PROGRESS") {
    db().pending.push({ id: containerId, igUserId: acc.igId, spec, scheduleId: ctx.scheduleId, draftId: ctx.draftId, createdAt: nowIso() });
    save();
    return {
      status: "processing",
      platform: "instagram",
      containerId,
      note: "Instagram is still processing the video. It will publish automatically within a few minutes (or run publish_queue_run).",
    };
  }
  return finishPublish(acc, containerId, spec);
}

export async function finishPublish(acc: Account & { igId: string }, containerId: string, spec: PostSpec): Promise<PublishResult> {
  const pub = await graphPost(`${acc.igId}/media_publish`, { creation_id: containerId }, acc.pageToken);
  const mediaId = pub.id as string;
  let permalink: string | undefined;
  try {
    permalink = (await graphGet(mediaId, { fields: "permalink" }, acc.pageToken)).permalink;
  } catch {
    /* permalink is a nice-to-have */
  }
  let firstCommentId: string | undefined;
  if (spec.firstComment && spec.type !== "story") {
    try {
      firstCommentId = (await graphPost(`${mediaId}/comments`, { message: spec.firstComment }, acc.pageToken)).id;
    } catch {
      /* do not fail the publish over the first comment */
    }
  }
  let facebook: unknown;
  if (spec.alsoFacebook) {
    try {
      const fbType = spec.type === "reel" ? "reel" : spec.type === "image" || spec.type === "carousel" ? "photos" : null;
      if (fbType) {
        const media = fbType === "photos" ? [] : spec.media;
        if (fbType === "photos") for (const m of spec.media) if ((await detectKind(m)) === "image") media.push(m);
        facebook = await fbPublish({ ...spec, platform: "facebook", account: acc.pageId, type: fbType, media });
      } else facebook = { skipped: "Stories are not cross-posted." };
    } catch (e: any) {
      facebook = { error: e.message };
    }
  }
  logActivity("publish", `instagram ${spec.type} ${mediaId} ${permalink || ""}`);
  const trialCheck = await checkTrialReel(acc, mediaId, spec);
  const musicCheck = await checkMusic(acc, mediaId, spec);
  return {
    status: "published",
    platform: "instagram",
    mediaId,
    permalink,
    firstCommentId,
    facebook,
    ...(trialCheck ? { trialCheck } : {}),
    ...(musicCheck ? { musicCheck } : {}),
  };
}

/**
 * When a reel was sent with Instagram music, read media_audio_type back. MUSIC means the track
 * was attached; ORIGINAL_SOUND means Instagram dropped it (the reel plays silent if the render
 * had no audio). Logged loudly so the daily run can report it.
 */
async function checkMusic(acc: Account & { igId: string }, mediaId: string, spec: PostSpec) {
  const o = (spec.options || {}) as Opt;
  if (spec.type !== "reel" || !o.musicId) return undefined;
  let type: string | undefined;
  try {
    type = (await graphGet(mediaId, { fields: "media_audio_type" }, acc.pageToken)).media_audio_type;
  } catch {
    return { ok: undefined, note: "Could not read back the reel's audio type. Check the music in the app." };
  }
  if (!type || type === "MUSIC") return { ok: true, note: `Instagram reports audio type ${type || "unknown"}.` };
  logActivity("music_missing", `instagram reel ${mediaId}: music ${o.musicId} was not attached (audio type ${type}).`);
  return { ok: false, note: `Instagram did not attach the music (audio type ${type}).` };
}

/**
 * After a trial reel publishes, read it back. A real trial reel is not shared to followers'
 * feed. If Instagram put it out as a normal reel, log it loudly and hold every other
 * scheduled trial reel so the rest of the batch cannot land on the grid too.
 */
async function checkTrialReel(acc: Account & { igId: string }, mediaId: string, spec: PostSpec) {
  const o = (spec.options || {}) as Opt;
  if (spec.type !== "reel" || !o.trialReel) return undefined;
  let shared: boolean | undefined;
  try {
    shared = (await graphGet(mediaId, { fields: "is_shared_to_feed" }, acc.pageToken)).is_shared_to_feed;
  } catch {
    return { ok: undefined, note: "Could not read the reel back to confirm it went out as a trial. Check it in the app." };
  }
  if (shared !== true) return { ok: true, note: "Instagram reports the reel is not shared to feed (trial)." };
  const held: string[] = [];
  for (const s of db().schedule) {
    const so = (s.spec.options || {}) as Opt;
    if (s.status === "scheduled" && s.spec.platform === "instagram" && so.trialReel) {
      s.status = "cancelled";
      s.lastError = `Held: trial reel ${mediaId} went out as a normal reel. Fix before re-scheduling.`;
      held.push(s.id);
    }
  }
  save();
  logActivity(
    "trial_failed",
    `instagram reel ${mediaId} was published as a NORMAL reel, not a trial. Held ${held.length} scheduled trial reel(s): ${held.join(", ") || "none"}`,
  );
  return { ok: false, held, note: "Instagram published this as a normal reel, not a trial. Other scheduled trial reels were held." };
}

export async function igPublishingLimit(account?: string) {
  const acc = await igAccount(account);
  const r = await graphGet(`${acc.igId}/content_publishing_limit`, { fields: "config,quota_usage" }, acc.pageToken);
  return r.data?.[0] || r;
}

// ---------- Instagram music (Audio API) ----------

/**
 * Searches Instagram's music and original sounds that Meta has cleared for third-party use.
 * Without a query it returns what is trending. Needs Facebook Login tokens (System User works).
 */
export async function igAudioSearch(account: string | undefined, query: string | undefined, type: "music" | "original_sound", limit: number) {
  const acc = await igAccount(account);
  const r = await graphGet("ig_audio", { audio_type: type, user_id: acc.igId, ...(query ? { search_query: query } : {}) }, acc.pageToken);
  return ((r.audio || r.data || []) as any[]).slice(0, limit).map((a) => ({
    music_id: a.audio_id || a.id,
    title: a.title,
    artist: a.display_artist,
    seconds: a.duration_in_ms ? Math.round(a.duration_in_ms / 1000) : undefined,
    type: a.audio_type,
    preview: a.download_url,
  }));
}

// ---------- Reading media ----------

export async function igListMedia(account: string | undefined, limit: number) {
  const acc = await igAccount(account);
  return graphAll(`${acc.igId}/media`, { fields: MEDIA_FIELDS, limit: Math.min(limit, 50) }, limit, acc.pageToken);
}

// ---------- Insights ----------

function flattenInsights(data: any[]) {
  const out: Record<string, unknown> = {};
  for (const m of data || []) {
    if (m.total_value) {
      out[m.name] = m.total_value.breakdowns ? m.total_value : m.total_value.value;
    } else if (Array.isArray(m.values)) {
      out[m.name] = m.values.length === 1 ? m.values[0].value : m.values.map((v: any) => ({ end: v.end_time, value: v.value }));
    }
  }
  return out;
}

// Asks for all metrics at once; if Meta rejects one, asks for each separately so the rest still come back.
export async function insightsSafe(path: string, metrics: string[], params: Record<string, unknown>, token: string) {
  try {
    const r = await graphGet(`${path}/insights`, { metric: metrics.join(","), ...params }, token);
    return { metrics: flattenInsights(r.data), unavailable: {} as Record<string, string> };
  } catch (e) {
    if (metrics.length === 1) return { metrics: {}, unavailable: { [metrics[0]]: (e as Error).message } };
    const metricsOut: Record<string, unknown> = {};
    const unavailable: Record<string, string> = {};
    await mapLimit(metrics, 4, async (m) => {
      try {
        const r = await graphGet(`${path}/insights`, { metric: m, ...params }, token);
        Object.assign(metricsOut, flattenInsights(r.data));
      } catch (err) {
        unavailable[m] = (err as Error).message;
      }
    });
    return { metrics: metricsOut, unavailable };
  }
}

export function defaultMediaMetrics(media: { media_type?: string; media_product_type?: string }) {
  if (media.media_product_type === "STORY") return ["views", "reach", "replies", "shares", "total_interactions", "navigation", "follows", "profile_visits"];
  if (media.media_product_type === "REELS")
    return ["views", "reach", "likes", "comments", "shares", "saved", "total_interactions", "ig_reels_avg_watch_time", "ig_reels_video_view_total_time", "reels_skip_rate"];
  return ["views", "reach", "likes", "comments", "shares", "saved", "total_interactions", "profile_visits", "follows"];
}

export async function igMediaInsights(account: string | undefined, mediaId: string, metrics?: string[]) {
  const acc = await igAccount(account);
  const media = await graphGet(mediaId, { fields: MEDIA_FIELDS }, acc.pageToken);
  const res = await insightsSafe(mediaId, metrics?.length ? metrics : defaultMediaMetrics(media), {}, acc.pageToken);
  return { media: { ...media, hook: hookOf(media.caption) }, ...res };
}

export const DEFAULT_ACCOUNT_METRICS = [
  "reach",
  "views",
  "accounts_engaged",
  "total_interactions",
  "likes",
  "comments",
  "shares",
  "saves",
  "replies",
  "follows_and_unfollows",
  "profile_links_taps",
];

export async function igAccountInsights(
  account: string | undefined,
  opts: { metrics?: string[]; days?: number; since?: string; until?: string; breakdown?: string; demographics?: boolean; timeframe?: string },
) {
  const acc = await igAccount(account);
  const profile = await graphGet(acc.igId, { fields: "username,name,followers_count,follows_count,media_count,biography,website" }, acc.pageToken);
  if (opts.demographics) {
    const tf = opts.timeframe || "this_month";
    const out: Record<string, unknown> = {};
    for (const metric of ["follower_demographics", "engaged_audience_demographics"]) {
      for (const breakdown of ["age", "gender", "country", "city"]) {
        try {
          const r = await graphGet(
            `${acc.igId}/insights`,
            { metric, period: "lifetime", timeframe: tf, metric_type: "total_value", breakdown },
            acc.pageToken,
          );
          out[`${metric}.${breakdown}`] = r.data?.[0]?.total_value?.breakdowns?.[0]?.results?.map((x: any) => ({
            key: x.dimension_values?.join("/"),
            value: x.value,
          }));
        } catch (e) {
          out[`${metric}.${breakdown}`] = { unavailable: (e as Error).message };
        }
      }
    }
    return { profile, demographics: out };
  }
  const until = opts.until ? Math.floor(Date.parse(opts.until) / 1000) : Math.floor(Date.now() / 1000);
  const since = opts.since ? Math.floor(Date.parse(opts.since) / 1000) : until - (opts.days || 7) * 86400;
  const metrics = opts.metrics?.length ? opts.metrics : DEFAULT_ACCOUNT_METRICS;
  const params: Record<string, unknown> = { period: "day", metric_type: "total_value", since, until };
  if (opts.breakdown) params.breakdown = opts.breakdown;
  const res = await insightsSafe(acc.igId, metrics, params, acc.pageToken);
  // follower_count is only available as a daily series
  let followerGrowth: unknown;
  try {
    const f = await graphGet(`${acc.igId}/insights`, { metric: "follower_count", period: "day", since: Math.max(since, until - 29 * 86400), until }, acc.pageToken);
    followerGrowth = flattenInsights(f.data).follower_count;
  } catch {
    /* only for accounts with 100+ followers */
  }
  return {
    profile,
    window: { since: new Date(since * 1000).toISOString(), until: new Date(until * 1000).toISOString() },
    ...res,
    newFollowersPerDay: followerGrowth,
  };
}

// ---------- Performance report: own winners and flops ----------

export async function igPerformanceReport(account: string | undefined, count: number, timezone: string) {
  const acc = await igAccount(account);
  const media = (await graphAll(`${acc.igId}/media`, { fields: `${MEDIA_FIELDS},is_shared_to_feed`, limit: 50 }, count, acc.pageToken)).filter(
    (m) => m.media_product_type !== "STORY",
  );
  const rows = await mapLimit(media, 5, async (m: any) => {
    const metrics =
      m.media_product_type === "REELS"
        ? ["views", "reach", "saved", "shares", "total_interactions", "ig_reels_avg_watch_time", "reels_skip_rate"]
        : ["views", "reach", "saved", "shares", "total_interactions"];
    const r = await insightsSafe(m.id, metrics, {}, acc.pageToken);
    const v = r.metrics as Record<string, number>;
    return {
      id: m.id,
      date: m.timestamp,
      format: m.media_product_type === "REELS" ? "reel" : m.media_type === "CAROUSEL_ALBUM" ? "carousel" : "image",
      hook: hookOf(m.caption),
      permalink: m.permalink,
      views: v.views ?? 0,
      reach: v.reach ?? 0,
      likes: m.like_count ?? 0,
      comments: m.comments_count ?? 0,
      saves: v.saved ?? 0,
      shares: v.shares ?? 0,
      avgWatchSec: v.ig_reels_avg_watch_time ? Math.round(v.ig_reels_avg_watch_time / 100) / 10 : undefined,
      skipRatePct: v.reels_skip_rate != null ? Number(v.reels_skip_rate) : undefined,
      skipVerdict: skipVerdict(v.reels_skip_rate),
      // Reels kept off the grid are trial reels (or were removed from it): judge them apart.
      lane: m.media_product_type !== "REELS" ? undefined : m.is_shared_to_feed === false ? "off-grid (trial)" : "grid",
      saveRate: v.reach ? Math.round(((v.saved ?? 0) / v.reach) * 10000) / 100 : 0,
      shareRate: v.reach ? Math.round(((v.shares ?? 0) / v.reach) * 10000) / 100 : 0,
    };
  });
  const medViews = median(rows.map((r) => r.views));
  for (const r of rows as any[]) {
    r.vsMedian = medViews ? Math.round((r.views / medViews) * 100) / 100 : null;
    r.label = !medViews ? "n/a" : r.views >= medViews * 1.5 ? "winner" : r.views <= medViews * 0.5 ? "flop" : "normal";
  }
  const byFormat: Record<string, { posts: number; medianViews: number }> = {};
  for (const f of ["reel", "carousel", "image"]) {
    const fr = rows.filter((r) => r.format === f);
    if (fr.length) byFormat[f] = { posts: fr.length, medianViews: median(fr.map((r) => r.views)) };
  }
  const byLane: Record<string, { posts: number; medianViews: number; medianSkipRatePct: number | null; under200Views: number }> = {};
  for (const lane of ["grid", "off-grid (trial)"]) {
    const lr = rows.filter((r) => r.lane === lane);
    const skips = lr.map((r) => r.skipRatePct).filter((x): x is number => x != null);
    if (lr.length)
      byLane[lane] = {
        posts: lr.length,
        medianViews: median(lr.map((r) => r.views)),
        medianSkipRatePct: skips.length ? median(skips) : null,
        under200Views: lr.filter((r) => r.views < 200).length,
      };
  }
  const dayFmt = new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone: timezone });
  const hourFmt = new Intl.DateTimeFormat("en-US", { hour: "numeric", hour12: false, timeZone: timezone });
  const byDay: Record<string, number[]> = {};
  const byHour: Record<string, number[]> = {};
  for (const r of rows) {
    const d = new Date(r.date);
    (byDay[dayFmt.format(d)] ||= []).push(r.views);
    (byHour[hourFmt.format(d)] ||= []).push(r.views);
  }
  const summarize = (o: Record<string, number[]>) =>
    Object.entries(o)
      .map(([k, v]) => ({ slot: k, posts: v.length, medianViews: median(v) }))
      .sort((a, b) => b.medianViews - a.medianViews);
  return {
    account: `@${acc.igUsername}`,
    postsAnalysed: rows.length,
    medianViews: medViews,
    medianReach: median(rows.map((r) => r.reach)),
    medianSaveRatePct: median(rows.map((r) => r.saveRate)),
    medianShareRatePct: median(rows.map((r) => r.shareRate)),
    byFormat,
    byLane,
    skipRateBands: skipBands(rows),
    bestDays: summarize(byDay),
    bestHours: summarize(byHour).slice(0, 6),
    timezone,
    // The same video is often posted more than once. Group repeats so one idea is judged once.
    repeatedPosts: Object.values(
      rows.reduce((g: Record<string, any[]>, r: any) => {
        const k = (r.hook || "").toLowerCase().replace(/\s+/g, " ").trim().slice(0, 80);
        if (k) (g[k] ||= []).push(r);
        return g;
      }, {}),
    )
      .filter((g: any[]) => g.length > 1)
      .map((g: any[]) => ({
        hook: g[0].hook,
        times: g.length,
        views: g.map((r) => ({ date: r.date, views: r.views, permalink: r.permalink })),
        bestViews: Math.max(...g.map((r) => r.views)),
      }))
      .sort((a, b) => b.bestViews - a.bestViews),
    winners: rows.filter((r: any) => r.label === "winner").sort((a, b) => b.views - a.views),
    flops: rows.filter((r: any) => r.label === "flop").sort((a, b) => a.views - b.views),
    allPosts: rows,
  };
}

// ---------- Research: competitors + hashtags ----------

export async function igCompetitor(account: string | undefined, username: string, count: number) {
  const acc = await igAccount(account);
  const u = username.replace(/^@/, "").trim();
  const n = Math.min(Math.max(count, 1), 50);
  const build = (withViews: boolean) =>
    `business_discovery.username(${u}){username,name,biography,website,followers_count,follows_count,media_count,profile_picture_url,` +
    `media.limit(${n}){id,caption,media_type,media_product_type,like_count,comments_count,permalink,timestamp${withViews ? ",view_count" : ""}}}`;
  let r: any;
  try {
    r = await graphGet(acc.igId, { fields: build(true) }, acc.pageToken);
  } catch (e) {
    if (e instanceof GraphError && /view_count/.test(e.message)) r = await graphGet(acc.igId, { fields: build(false) }, acc.pageToken);
    else throw e;
  }
  const bd = r.business_discovery;
  const followers = bd.followers_count || 0;
  const posts = (bd.media?.data || []).map((m: any) => {
    const eng = (m.like_count || 0) + (m.comments_count || 0);
    return {
      date: m.timestamp,
      format: m.media_product_type === "REELS" ? "reel" : m.media_type === "CAROUSEL_ALBUM" ? "carousel" : "image",
      hook: hookOf(m.caption),
      likes: m.like_count,
      comments: m.comments_count,
      views: m.view_count,
      engagementRatePct: followers ? Math.round((eng / followers) * 10000) / 100 : null,
      permalink: m.permalink,
      caption: m.caption,
    };
  });
  const dates = posts.map((p: any) => Date.parse(p.date)).sort();
  const spanWeeks = dates.length > 1 ? (dates[dates.length - 1] - dates[0]) / (7 * 864e5) : 0;
  const medEng = median(posts.map((p: any) => (p.likes || 0) + (p.comments || 0)));
  const top = [...posts].sort((a: any, b: any) => (b.likes || 0) + (b.comments || 0) - ((a.likes || 0) + (a.comments || 0)));
  const formatMix: Record<string, number> = {};
  for (const p of posts) formatMix[p.format] = (formatMix[p.format] || 0) + 1;
  return {
    profile: {
      username: bd.username,
      name: bd.name,
      bio: bd.biography,
      website: bd.website,
      followers,
      following: bd.follows_count,
      totalPosts: bd.media_count,
    },
    postsPerWeek: spanWeeks ? Math.round((posts.length / spanWeeks) * 10) / 10 : null,
    formatMix,
    medianEngagementPerPost: medEng,
    medianEngagementRatePct: followers ? Math.round((medEng / followers) * 10000) / 100 : null,
    topPosts: top.slice(0, 10).map((p: any) => ({ ...p, outperformance: medEng ? Math.round((((p.likes || 0) + (p.comments || 0)) / medEng) * 10) / 10 : null })),
    allPosts: posts.map(({ caption, ...rest }: any) => rest),
  };
}

export async function igHashtag(account: string | undefined, tag: string, edge: "top_media" | "recent_media", limit: number) {
  const acc = await igAccount(account);
  const q = tag.replace(/^#/, "").trim();
  const s = await graphGet("ig_hashtag_search", { user_id: acc.igId, q }, acc.pageToken);
  const id = s.data?.[0]?.id;
  if (!id) throw new Error(`Hashtag #${q} not found.`);
  const media = await graphAll(
    `${id}/${edge}`,
    { user_id: acc.igId, fields: "id,caption,media_type,permalink,like_count,comments_count,timestamp", limit: 50 },
    limit,
    acc.pageToken,
  );
  return {
    hashtag: q,
    hashtagId: id,
    edge,
    note: "Instagram allows 30 unique hashtag lookups per account per rolling 7 days.",
    posts: media
      .map((m: any) => ({ ...m, hook: hookOf(m.caption), engagement: (m.like_count || 0) + (m.comments_count || 0) }))
      .sort((a: any, b: any) => b.engagement - a.engagement),
  };
}

export async function igMentions(account: string | undefined, limit: number) {
  const acc = await igAccount(account);
  return graphAll(
    `${acc.igId}/tags`,
    { fields: "id,caption,media_type,permalink,timestamp,username,like_count,comments_count", limit: 50 },
    limit,
    acc.pageToken,
  );
}

// ---------- Comments ----------

export const IG_COMMENT_FIELDS = "id,text,username,timestamp,like_count,from{id,username},replies{id,text,username,timestamp}";

export async function igComments(account: string | undefined, mediaId: string, limit: number) {
  const acc = await igAccount(account);
  return graphAll(`${mediaId}/comments`, { fields: IG_COMMENT_FIELDS, limit: 50 }, limit, acc.pageToken);
}

export async function igInbox(account: string | undefined, posts: number, onlyUnanswered: boolean) {
  const acc = await igAccount(account);
  const media = await graphAll(`${acc.igId}/media`, { fields: "id,caption,permalink,timestamp,comments_count", limit: posts }, posts, acc.pageToken);
  const me = acc.igUsername?.toLowerCase();
  const out: any[] = [];
  await mapLimit(
    media.filter((m: any) => m.comments_count > 0),
    4,
    async (m: any) => {
      const comments = await graphAll(`${m.id}/comments`, { fields: IG_COMMENT_FIELDS, limit: 50 }, 200, acc.pageToken);
      for (const c of comments) {
        if (c.username?.toLowerCase() === me) continue;
        const answered = (c.replies?.data || []).some((r: any) => r.username?.toLowerCase() === me);
        if (onlyUnanswered && answered) continue;
        out.push({
          commentId: c.id,
          username: c.username,
          userId: c.from?.id,
          text: c.text,
          at: c.timestamp,
          answered,
          post: { id: m.id, hook: hookOf(m.caption), permalink: m.permalink },
          dmStillPossible: Date.now() - Date.parse(c.timestamp) < 7 * 864e5,
        });
      }
    },
  );
  return out.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

export async function igReply(account: string | undefined, commentId: string, message: string) {
  const acc = await igAccount(account);
  return graphPost(`${commentId}/replies`, { message }, acc.pageToken);
}

export async function igModerate(account: string | undefined, commentId: string, action: "hide" | "unhide" | "delete") {
  const acc = await igAccount(account);
  if (action === "delete") return graphDelete(commentId, {}, acc.pageToken);
  return graphPost(commentId, { hide: action === "hide" }, acc.pageToken);
}

export async function igToggleComments(account: string | undefined, mediaId: string, enabled: boolean) {
  const acc = await igAccount(account);
  return graphPost(mediaId, { comment_enabled: enabled }, acc.pageToken);
}

// ---------- DMs (Instagram + Messenger share the Page messaging API) ----------

export async function privateReply(account: string | undefined, commentId: string, text: string) {
  const acc = await resolveAccount(account);
  return graphPost(
    `${acc.pageId}/messages`,
    { recipient: { comment_id: commentId }, message: { text } },
    acc.pageToken,
  );
}

// Meta answers "Please reduce the amount of data you're asking for" (code 1) when a busy inbox
// is requested with nested messages. Ask for small pages first and fall back step by step.
function isTooMuchData(e: unknown) {
  const g = e as GraphError;
  return g instanceof GraphError && (g.code === 1 || /reduce the amount of data/i.test(g.message));
}

// Under Standard Access Meta filters out threads with people who have no role on the app and
// times out on a busy inbox (code -2 / subcode 2534084, or code 1 on every page size).
function inboxNeedsAdvancedAccess(e: unknown) {
  const g = e as GraphError;
  return g instanceof GraphError && (g.subcode === 2534084 || /no role on app/i.test(g.message));
}

const IG_INBOX_LIMIT =
  "Instagram DM inbox is not readable yet: Meta only returns threads with app admins until instagram_manage_messages has Advanced Access (App Review). Automated DMs keep running through SuperProfile. Messenger inbox works: use platform \"messenger\".";

export async function conversations(account: string | undefined, platform: "instagram" | "messenger", limit: number) {
  const acc = await resolveAccount(account, platform === "instagram");
  const attempts = [
    { fields: "id,updated_time,participants,unread_count,messages.limit(1){id,message,from,created_time}", limit: Math.min(limit, 10) },
    { fields: "id,updated_time,participants,messages.limit(1){id,message,from,created_time}", limit: 5 },
    { fields: "id,updated_time,participants", limit: 5 },
  ];
  let list: any[] = [];
  let lastErr: unknown;
  for (const a of attempts) {
    try {
      list = await graphAll(`${acc.pageId}/conversations`, { platform, fields: a.fields, limit: a.limit }, limit, acc.pageToken);
      lastErr = undefined;
      break;
    } catch (e) {
      lastErr = e;
      if (inboxNeedsAdvancedAccess(e)) break;
      if (!isTooMuchData(e)) throw e;
    }
  }
  if (lastErr) {
    if (platform === "instagram" && (inboxNeedsAdvancedAccess(lastErr) || isTooMuchData(lastErr)))
      throw new GraphError(IG_INBOX_LIMIT, 400, (lastErr as GraphError).code, 2534084);
    throw lastErr;
  }
  // Last fallback had no messages: fetch the latest message per conversation separately.
  await mapLimit(
    list.filter((c: any) => !c.messages),
    3,
    async (c: any) => {
      try {
        const r = await graphGet(c.id, { fields: "messages.limit(1){id,message,from,created_time}" }, acc.pageToken);
        c.messages = r.messages;
      } catch {
        /* leave without a preview */
      }
    },
  );
  const selfIds = new Set([acc.pageId, acc.igId].filter(Boolean));
  return list.map((c: any) => {
    const other = (c.participants?.data || []).find((p: any) => !selfIds.has(p.id));
    const last = c.messages?.data?.[0];
    const lastFromThem = last && !selfIds.has(last.from?.id);
    return {
      conversationId: c.id,
      with: other ? { id: other.id, username: other.username, name: other.name } : undefined,
      updated: c.updated_time,
      unread: c.unread_count,
      lastMessage: last?.message,
      lastFrom: last ? (lastFromThem ? "them" : "you") : undefined,
      replyWindowOpen: lastFromThem ? Date.now() - Date.parse(last.created_time) < 24 * 3600e3 : undefined,
    };
  });
}

export async function conversationMessages(account: string | undefined, conversationId: string, limit: number) {
  const acc = await resolveAccount(account);
  const want = Math.min(limit, 100);
  for (const n of [want, Math.min(want, 25), Math.min(want, 10)]) {
    try {
      const r = await graphGet(
        conversationId,
        { fields: `messages.limit(${n}){id,message,from,to,created_time,attachments}` },
        acc.pageToken,
      );
      return r.messages?.data || [];
    } catch (e) {
      if (!isTooMuchData(e) || n <= 10) throw e;
    }
  }
  return [];
}

export async function sendDm(
  account: string | undefined,
  platform: "instagram" | "messenger",
  recipientId: string,
  text: string,
  humanAgent: boolean,
) {
  const acc = await resolveAccount(account, platform === "instagram");
  const params: Record<string, unknown> = { recipient: { id: recipientId }, message: { text } };
  if (humanAgent) {
    params.messaging_type = "MESSAGE_TAG";
    params.tag = "HUMAN_AGENT";
  } else params.messaging_type = "RESPONSE";
  return graphPost(`${acc.pageId}/messages`, params, acc.pageToken);
}
