import { graphAll, graphGet } from "./graph.js";
import { igAccount } from "./accounts.js";
import { insightsSafe, mapLimit } from "./instagram.js";
import { db, type BrandProfile } from "./store.js";

// ---------- Profile audit: the grid and highlights as a visitor sees them ----------
// A viral reel sends people to the profile. This checks what they meet there: which tiles sit on top,
// whether strong posts are buried, and whether every "comment X" / "DM us X" in a caption reaches a live automation.
// Pins, highlights, grid order edits and bio links are not in Meta's API; the audit says so and lists them as app steps.

export interface ProfileAuditOptions {
  tiles: number;
  automatedPostIds?: string[];
  commentAllPosts?: string[];
  dmKeywords?: string[];
  retiredTerms?: string[];
}

const KEYWORD_RE = /\b(comment|dm(?: us| me)?|type|reply|message us)\s*(?:the word\s*)?["“'‘]\s*([A-Za-z0-9][A-Za-z0-9 _-]{0,20}?)\s*["”'’]/gi;

export function ctaKeywordsIn(caption: string) {
  const out: { verb: "comment" | "dm"; keyword: string }[] = [];
  for (const m of caption.matchAll(KEYWORD_RE)) {
    const verb = /^comment|^reply|^type/i.test(m[1]) ? "comment" : "dm";
    out.push({ verb, keyword: m[2].trim().toUpperCase() });
  }
  const seen = new Set<string>();
  return out.filter((k) => {
    const key = `${k.verb}:${k.keyword}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function keywordStatus(
  postId: string,
  kws: { verb: "comment" | "dm"; keyword: string }[],
  reg: { automated: Set<string>; commentAll: Set<string>; dm: Set<string>; registryKnown: boolean },
) {
  if (!kws.length) return { status: "no_keyword" as const, problems: [] as string[] };
  const problems: string[] = [];
  for (const k of kws) {
    if (k.verb === "comment") {
      if (reg.automated.has(postId) || reg.commentAll.has(k.keyword)) continue;
      if (reg.dm.has(k.keyword))
        problems.push(`asks to comment ${k.keyword}, but ${k.keyword} only answers DMs and this post has no comment automation`);
      else problems.push(`asks to comment ${k.keyword}, which has no automation`);
    } else if (!reg.dm.has(k.keyword) && !reg.commentAll.has(k.keyword)) {
      problems.push(`asks to DM ${k.keyword}, which has no DM automation`);
    }
  }
  if (!reg.registryKnown) return { status: "unknown" as const, problems: [] };
  return { status: problems.length ? ("dead" as const) : ("ok" as const), problems };
}

const med = (xs: number[]) => {
  const a = xs.filter(Number.isFinite).sort((x, y) => x - y);
  if (!a.length) return 0;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
};

export async function profileAudit(account: string | undefined, opts: ProfileAuditOptions) {
  const acc = await igAccount(account);
  const brand: BrandProfile = db().brands[acc.igId!] || {};
  const reg = brand.keywordRegistry || {};
  const upper = (xs?: string[]) => new Set((xs || []).map((x) => x.trim().toUpperCase()).filter(Boolean));
  const registry = {
    automated: new Set(opts.automatedPostIds || reg.automatedPostIds || []),
    commentAll: upper(opts.commentAllPosts ?? reg.commentAllPosts),
    dm: upper(opts.dmKeywords ?? reg.dmKeywords),
    registryKnown: !!(opts.commentAllPosts || opts.dmKeywords || reg.commentAllPosts || reg.dmKeywords),
  };
  const retired = (opts.retiredTerms ?? reg.retiredTerms ?? []).filter(Boolean);

  const profile = await graphGet(
    acc.igId,
    { fields: "username,name,biography,website,followers_count,media_count" },
    acc.pageToken,
  );

  // Trial reels that never graduated are not on the grid; Meta marks them is_shared_to_feed=false.
  const fetched = await graphAll(
    `${acc.igId}/media`,
    { fields: "id,caption,media_type,media_product_type,permalink,timestamp,is_shared_to_feed", limit: 50 },
    Math.min(opts.tiles * 3, 150),
    acc.pageToken,
  );
  const grid = fetched.filter((m: any) => m.media_product_type !== "STORY" && m.is_shared_to_feed !== false).slice(0, opts.tiles);

  const rows = await mapLimit(grid, 5, async (m: any) => {
    const r = await insightsSafe(m.id, ["views", "reach", "saved", "shares"], {}, acc.pageToken);
    const v = r.metrics as Record<string, number>;
    const caption: string = m.caption || "";
    const kws = ctaKeywordsIn(caption);
    const ks = keywordStatus(m.id, kws, registry);
    const lower = caption.toLowerCase();
    return {
      position: 0,
      id: m.id,
      date: m.timestamp,
      format: m.media_product_type === "REELS" ? "reel" : m.media_type === "CAROUSEL_ALBUM" ? "carousel" : "image",
      hook: caption.split("\n")[0].slice(0, 90),
      permalink: m.permalink,
      views: v.views ?? 0,
      saves: v.saved ?? 0,
      shares: v.shares ?? 0,
      keywords: kws.map((k) => `${k.verb} ${k.keyword}`),
      keywordStatus: ks.status,
      keywordProblems: ks.problems,
      retiredTermsFound: retired.filter((t) => lower.includes(t.toLowerCase())),
    };
  });
  rows.forEach((r, i) => (r.position = i + 1));

  const medianViews = med(rows.map((r) => r.views));
  const topRow = rows.slice(0, 8);
  const topRowMedian = med(topRow.map((r) => r.views));

  const buried = rows
    .filter((r) => r.position > 12 && medianViews && r.views >= medianViews * 3)
    .sort((a, b) => b.views - a.views)
    .slice(0, 5)
    .map((r) => ({ position: r.position, views: r.views, hook: r.hook, permalink: r.permalink, why: `${Math.round(r.views / medianViews)}x the grid median, ${r.position} tiles down` }));
  const weakTop = topRow
    .filter((r) => medianViews && r.views <= medianViews * 0.5 && Date.now() - Date.parse(r.date) > 3 * 864e5)
    .map((r) => ({ position: r.position, views: r.views, hook: r.hook, permalink: r.permalink }));
  const dead = rows.filter((r) => r.keywordStatus === "dead").map((r) => ({ position: r.position, id: r.id, permalink: r.permalink, problems: r.keywordProblems }));
  const retiredHits = rows.filter((r) => r.retiredTermsFound.length).map((r) => ({ position: r.position, permalink: r.permalink, terms: r.retiredTermsFound }));

  const since = Math.floor((Date.now() - 30 * 864e5) / 1000);
  const until = Math.floor(Date.now() / 1000);
  const acct = await insightsSafe(acc.igId!, ["profile_links_taps", "views", "reach"], { period: "day", metric_type: "total_value", since, until }, acc.pageToken);
  const am = acct.metrics as Record<string, number>;

  const findings: string[] = [];
  if (am.profile_links_taps !== undefined && am.reach) {
    const per1k = Math.round((am.profile_links_taps / am.reach) * 10000) / 10;
    findings.push(`${am.profile_links_taps} bio link taps from ${am.reach} accounts reached in 30 days (${per1k} per 1,000). ${per1k < 1 ? "Visitors are not finding a next step on the profile." : ""}`.trim());
  }
  if (buried.length) findings.push(`${buried.length} strong post(s) are buried below the first 3 rows. Pin the best one or move it up in the app (Edit grid).`);
  if (weakTop.length) findings.push(`${weakTop.length} of the first 8 tiles got half the grid median or less. The top of the grid is the first thing a visitor judges.`);
  if (dead.length) findings.push(`${dead.length} grid post(s) ask for a keyword that nothing answers. Add a comment automation on each, or change the caption to a live keyword.`);
  if (!registry.registryKnown) findings.push("Keyword check skipped: save the live keywords with brand_profile_set (comment_keywords_all_posts, dm_keywords) or pass them here.");
  if (retiredHits.length) findings.push(`${retiredHits.length} grid post(s) mention retired offers or off-rule wording.`);
  if (topRowMedian && medianViews) findings.push(`First 8 tiles median ${topRowMedian} views vs grid median ${medianViews}.`);

  return {
    account: `@${acc.igUsername}`,
    profile: {
      followers: profile.followers_count,
      bio: profile.biography,
      bioLength: (profile.biography || "").length,
      website: profile.website,
    },
    last30Days: { profileLinkTaps: am.profile_links_taps, reach: am.reach, views: am.views },
    grid: { tilesChecked: rows.length, medianViews, topRowMedianViews: topRowMedian },
    findings,
    buriedWinners: buried,
    weakTopTiles: weakTop,
    deadKeywordPosts: dead,
    retiredOrOffRule: retiredHits,
    tiles: rows,
    appOnly: [
      "Pinned posts (up to 3): Meta's API cannot read or change pins; check them on the profile.",
      "Grid order: Edit grid in the Instagram app.",
      "Highlights (covers, names, stories, order): Instagram app only; the web editor can drop stories.",
      "Bio links (more than one): Edit profile in the app.",
      "Archive or hide from grid: app, or 'Remove from profile grid' on the web for reels.",
    ],
    next: "Write: what a visitor meets first, what to pin, what to fix in captions, and the app-only steps.",
  };
}
