import dns from "node:dns/promises";
import net from "node:net";
import { graphAll, graphGet } from "./graph.js";
import { igAccount } from "./accounts.js";
import { igCompetitor, igPerformanceReport, mapLimit } from "./instagram.js";
import { db } from "./store.js";

// ---------- Brand from website (Ootto's "add your website" onboarding) ----------

function isPrivate(ip: string) {
  if (net.isIPv6(ip)) return ip === "::1" || /^f[cd]/i.test(ip) || /^fe80/i.test(ip);
  const [a, b] = ip.split(".").map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

async function safeFetch(url: string) {
  const u = new URL(url);
  if (!/^https?:$/.test(u.protocol)) throw new Error("Only http(s) links.");
  const { address } = await dns.lookup(u.hostname);
  if (isPrivate(address) && !process.env.ALLOW_PRIVATE_FETCH) throw new Error("That address is not public.");
  const res = await fetch(u, { redirect: "follow", headers: { "User-Agent": "Mozilla/5.0 (compatible; brand-reader)" }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`${url} answered HTTP ${res.status}`);
  return { html: (await res.text()).slice(0, 2_000_000), finalUrl: res.url };
}

const strip = (html: string) =>
  html
    .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>|<\/(p|div|li|h[1-6]|section|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#39;|&rsquo;/g, "'")
    .replace(/&quot;|&ldquo;|&rdquo;/g, '"')
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();

const meta = (html: string, name: string) =>
  html.match(new RegExp(`<meta[^>]+(?:name|property)=["']${name}["'][^>]+content=["']([^"']*)`, "i"))?.[1] ||
  html.match(new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:name|property)=["']${name}["']`, "i"))?.[1];

export async function brandFromWebsite(url: string, maxPages: number) {
  const start = url.startsWith("http") ? url : `https://${url}`;
  const home = await safeFetch(start);
  const origin = new URL(home.finalUrl).origin;
  const wanted = /about|story|founder|service|program|course|offer|pricing|price|work|faq|testimonial|review|contact/i;
  const links = [...home.html.matchAll(/href=["']([^"'#]+)["']/gi)]
    .map((m) => {
      try {
        return new URL(m[1], origin).toString();
      } catch {
        return "";
      }
    })
    .filter((l) => l.startsWith(origin) && wanted.test(l) && !/\.(jpg|png|pdf|webp|svg)$/i.test(l));
  const unique = [...new Set(links)].slice(0, Math.max(0, maxPages - 1));
  const pages = [{ url: home.finalUrl, html: home.html }];
  await mapLimit(unique, 3, async (l) => {
    try {
      const p = await safeFetch(l);
      pages.push({ url: l, html: p.html });
    } catch {
      /* skip pages that fail */
    }
  });
  const allHtml = pages.map((p) => p.html).join("\n");
  const hex = [...allHtml.matchAll(/#([0-9a-f]{6})\b/gi)].map((m) => `#${m[1].toUpperCase()}`);
  const counts = new Map<string, number>();
  for (const h of hex) if (!["#FFFFFF", "#000000"].includes(h)) counts.set(h, (counts.get(h) || 0) + 1);
  const colors = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([c]) => c);
  const themeColor = meta(home.html, "theme-color");
  const fonts = [...new Set([...allHtml.matchAll(/fonts\.googleapis\.com\/css2?\?family=([^&"':]+)/gi)].map((m) => decodeURIComponent(m[1]).replace(/\+/g, " ")))];
  const social = [...new Set([...allHtml.matchAll(/https?:\/\/(?:www\.)?(instagram|facebook|youtube|linkedin|tiktok|x|twitter)\.com\/[^"'\s<>]+/gi)].map((m) => m[0]))].slice(0, 12);
  return {
    site: origin,
    title: home.html.match(/<title[^>]*>([^<]*)/i)?.[1]?.trim(),
    description: meta(home.html, "description") || meta(home.html, "og:description"),
    colors: themeColor ? [themeColor, ...colors.filter((c) => c !== themeColor.toUpperCase())] : colors,
    fonts,
    social,
    pages: pages.map((p) => ({ url: p.url, text: strip(p.html).slice(0, 6000) })),
    next: "Summarise what they sell, who it is for, the voice, proof points and claims to avoid, show the user, then save it with brand_profile_set.",
  };
}

// ---------- Growth audit (Ootto's emailed audit, but live and with your real numbers) ----------

// Keep one row per hook (the best-performing posting), so reposts do not count twice.
function uniqueByHook(rows: any[]) {
  const seen = new Map<string, any>();
  for (const r of rows) {
    const k = (r.hook || r.id).toLowerCase().replace(/\s+/g, " ").trim().slice(0, 80);
    const prev = seen.get(k);
    if (!prev || r.views > prev.views) seen.set(k, r);
  }
  return [...seen.values()].sort((a, b) => b.views - a.views);
}

const CTA_RE = /\b(comment|dm me|link in bio|save this|share this|follow for|book|register|join)\b/i;

export async function growthAudit(account: string | undefined, competitors: string[], posts: number, timezone: string) {
  const acc = await igAccount(account);
  const profile = await graphGet(acc.igId, { fields: "username,name,biography,website,followers_count,follows_count,media_count" }, acc.pageToken);
  const report: any = await igPerformanceReport(account, posts, timezone);
  const media = await graphAll(`${acc.igId}/media`, { fields: "caption,timestamp,media_product_type", limit: 50 }, 60, acc.pageToken);
  const sixtyDays = media.filter((m: any) => Date.now() - Date.parse(m.timestamp) < 60 * 864e5);
  const postsPerWeek = Math.round((sixtyDays.length / (60 / 7)) * 10) / 10;
  const ctaRate = media.length ? Math.round((media.filter((m: any) => CTA_RE.test(m.caption || "")).length / media.length) * 100) : 0;
  const reelShare = media.length ? Math.round((media.filter((m: any) => m.media_product_type === "REELS").length / media.length) * 100) : 0;
  const lastPostDays = media[0] ? Math.round((Date.now() - Date.parse(media[0].timestamp)) / 864e5) : null;

  const hookStats = (rows: any[]) => ({
    count: rows.length,
    avgHookWords: rows.length ? Math.round(rows.reduce((s, r) => s + (r.hook || "").split(/\s+/).filter(Boolean).length, 0) / rows.length) : 0,
    withNumber: rows.filter((r) => /\d/.test(r.hook || "")).length,
    asQuestion: rows.filter((r) => /\?/.test(r.hook || "")).length,
    sayYou: rows.filter((r) => /\byou(r)?\b/i.test(r.hook || "")).length,
  });

  const comp: Record<string, unknown> = {};
  const compRates: number[] = [];
  for (const c of competitors.slice(0, 5)) {
    try {
      const r: any = await igCompetitor(account, c, 30);
      comp[c] = { followers: r.profile.followers, postsPerWeek: r.postsPerWeek, formatMix: r.formatMix, medianEngagementRatePct: r.medianEngagementRatePct, topHooks: r.topPosts.slice(0, 5).map((p: any) => p.hook) };
      if (r.postsPerWeek) compRates.push(r.postsPerWeek);
    } catch (e: any) {
      comp[c] = { error: e.message };
    }
  }

  const findings: string[] = [];
  const reps = report.repeatedPosts || [];
  if (reps.length) {
    const spread = reps.filter((r: any) => r.views.length > 1).map((r: any) => {
      const v = r.views.map((x: any) => x.views);
      return Math.max(...v) / Math.max(1, Math.min(...v));
    });
    const maxSpread = spread.length ? Math.round(Math.max(...spread)) : 0;
    findings.push(`${reps.length} videos were posted more than once; the same video's views varied up to ${maxSpread}x between postings. Hooks are judged once (best posting) in this audit.`);
  }
  const bio = profile.biography || "";
  if (!profile.website) findings.push("No link on the profile: viewers who want more have nowhere to go.");
  if (!CTA_RE.test(bio) && !/👇|⬇|link/i.test(bio)) findings.push("The bio has no call to action. Say what to do next (comment a word, tap the link, book).");
  if (lastPostDays !== null && lastPostDays > 7) findings.push(`Last post was ${lastPostDays} days ago. Reach drops when an account goes quiet.`);
  const compMedian = compRates.sort((a, b) => a - b)[Math.floor(compRates.length / 2)];
  if (compMedian && postsPerWeek < compMedian) findings.push(`You post ${postsPerWeek}/week; the accounts you compared post about ${compMedian}/week.`);
  if (ctaRate < 40) findings.push(`Only ${ctaRate}% of captions ask for an action. Give every post one clear ask (a comment keyword works best: it also feeds the DM rules).`);
  if (reelShare < 50) findings.push(`Reels are ${reelShare}% of your posts. Reels are where new people find you.`);
  const fmts = Object.entries(report.byFormat || {}).sort((a: any, b: any) => b[1].medianViews - a[1].medianViews);
  if (fmts.length > 1) findings.push(`Best format by median views: ${fmts[0][0]} (${(fmts[0][1] as any).medianViews}) vs ${fmts[fmts.length - 1][0]} (${(fmts[fmts.length - 1][1] as any).medianViews}).`);
  const solidDay = (report.bestDays || []).find((d: any) => d.posts >= 3);
  const solidHour = (report.bestHours || []).find((h: any) => h.posts >= 3);
  if (solidDay && solidHour) findings.push(`Your posts do best on ${solidDay.slot} around ${solidHour.slot}:00 (${timezone}), counting only slots with 3+ posts. schedule_post with run_at "best" uses this.`);
  if (report.medianSaveRatePct < 1) findings.push(`Median save rate is ${report.medianSaveRatePct}%. Lists, steps and checklists get saved; make more of them.`);

  return {
    account: `@${profile.username}`,
    profile: { followers: profile.followers_count, posts: profile.media_count, bio, website: profile.website },
    cadence: { postsPerWeekLast60Days: postsPerWeek, lastPostDaysAgo: lastPostDays, reelSharePct: reelShare, captionsWithCtaPct: ctaRate },
    performance: {
      medianViews: report.medianViews,
      medianReach: report.medianReach,
      medianSaveRatePct: report.medianSaveRatePct,
      medianShareRatePct: report.medianShareRatePct,
      byFormat: report.byFormat,
      bestDays: (report.bestDays || []).filter((d: any) => d.posts >= 3).slice(0, 3),
      bestHours: (report.bestHours || []).filter((h: any) => h.posts >= 3).slice(0, 3),
    },
    hooks: {
      winners: hookStats(uniqueByHook(report.winners)),
      flops: hookStats(uniqueByHook(report.flops)),
      winnerHooks: uniqueByHook(report.winners).slice(0, 8).map((w: any) => ({ hook: w.hook, views: w.views, format: w.format, permalink: w.permalink })),
      flopHooks: uniqueByHook(report.flops).slice(0, 5).map((w: any) => ({ hook: w.hook, views: w.views, permalink: w.permalink })),
      repeatedPosts: report.repeatedPosts,
    },
    competitors: comp,
    findings,
    next: "Turn this into: what works, what holds the account back, and the first 3 reels to make (use render_reel).",
  };
}

// ---------- Best time to post ----------

function tzOffsetMs(date: Date, tz: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
      .formatToParts(date)
      .map((p) => [p.type, p.value]),
  );
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour % 24, +parts.minute, +parts.second);
  return asUtc - date.getTime();
}

function zoned(y: number, m: number, d: number, h: number, tz: string) {
  const guess = new Date(Date.UTC(y, m, d, h));
  return new Date(guess.getTime() - tzOffsetMs(guess, tz));
}

const cache = new Map<string, { at: number; days: string[]; hours: number[] }>();

export async function bestSlot(account: string | undefined, accountKey: string, tz: string) {
  let c = cache.get(accountKey);
  if (!c || Date.now() - c.at > 6 * 3600e3) {
    let days: string[] = [];
    let hours: number[] = [];
    try {
      const r: any = await igPerformanceReport(account, 40, tz);
      // Prefer slots backed by 3+ posts; with little data fall back to 2+.
      const solid = (rows: any[], n: number) => {
        const three = rows.filter((x: any) => x.posts >= 3);
        return (three.length ? three : rows.filter((x: any) => x.posts >= 2)).slice(0, n);
      };
      days = solid(r.bestDays || [], 3).map((d: any) => d.slot);
      hours = solid(r.bestHours || [], 2).map((h: any) => Number(h.slot) % 24);
    } catch {
      /* fall back to sensible defaults */
    }
    if (!hours.length) hours = [19];
    c = { at: Date.now(), days, hours };
    cache.set(accountKey, c);
  }
  const taken = db()
    .schedule.filter((s) => s.status === "scheduled" && s.spec.account === accountKey)
    .map((s) => Date.parse(s.runAt));
  const dayName = new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone: tz });
  const ymd = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
  const earliest = Date.now() + 30 * 60e3;
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < 14; i++) {
      const day = new Date(Date.now() + i * 864e5);
      if (pass === 0 && c.days.length && !c.days.includes(dayName.format(day))) continue;
      const [y, m, d] = ymd.format(day).split("-").map(Number);
      for (const h of c.hours) {
        const slot = zoned(y, m - 1, d, h, tz);
        if (slot.getTime() < earliest) continue;
        if (taken.some((t) => Math.abs(t - slot.getTime()) < 3 * 3600e3)) continue;
        return { at: slot, reason: `${dayName.format(slot)} ${h}:00 ${tz}, from your best days ${c.days.join(", ") || "(not enough data)"} and hours ${c.hours.join(", ")}` };
      }
    }
  }
  return { at: new Date(earliest), reason: "No free best slot in the next 2 weeks; using the next available time." };
}
