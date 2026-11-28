import { config } from "./config.js";
import { graphAll, graphGet, graphPost } from "./graph.js";
import { igAccount, resolveAccount } from "./accounts.js";
import { finishPublish, igPublish, waitForContainer, IG_COMMENT_FIELDS } from "./instagram.js";
import { fbPublish, FB_COMMENT_FIELDS } from "./facebook.js";
import { runTracking, captureStories } from "./research.js";
import { db, save, newId, nowIso, logActivity, type AutoReplyRule, type Lead, type PostSpec } from "./store.js";

export async function publishSpec(spec: PostSpec, ctx: { scheduleId?: string; draftId?: string } = {}) {
  if (spec.platform === "facebook") return fbPublish(spec);
  return igPublish(spec, ctx);
}

function markDraft(draftId: string | undefined, status: "published" | "failed" | "scheduled", result?: unknown) {
  if (!draftId) return;
  const d = db().drafts.find((x) => x.id === draftId);
  if (d) {
    d.status = status;
    d.result = result;
    d.updatedAt = nowIso();
  }
}

// ---------- Scheduler ----------

export async function runScheduler() {
  const due = db().schedule.filter((s) => s.status === "scheduled" && Date.parse(s.runAt) <= Date.now());
  const report: unknown[] = [];
  for (const job of due) {
    job.status = "running";
    job.attempts++;
    save();
    try {
      const result: any = await publishSpec(job.spec, { scheduleId: job.id, draftId: job.draftId });
      job.result = result;
      job.status = result.status === "processing" ? "running" : "published";
      if (job.status === "published") markDraft(job.draftId, "published", result);
      report.push({ id: job.id, ...result });
    } catch (e: any) {
      job.lastError = e.message;
      if (job.attempts < 3) {
        job.status = "scheduled";
        job.runAt = new Date(Date.now() + 5 * 60e3).toISOString();
      } else {
        job.status = "failed";
        markDraft(job.draftId, "failed", e.message);
      }
      logActivity("schedule_error", `${job.id}: ${e.message}`);
      report.push({ id: job.id, error: e.message, willRetry: job.status === "scheduled" });
    }
    save();
  }
  return report;
}

export async function runPending() {
  const d = db();
  const report: unknown[] = [];
  for (const p of [...d.pending]) {
    const drop = () => (d.pending = d.pending.filter((x) => x.id !== p.id));
    const job = p.scheduleId ? d.schedule.find((s) => s.id === p.scheduleId) : undefined;
    try {
      const acc = await igAccount(p.spec.account);
      if (Date.now() - Date.parse(p.createdAt) > 23 * 3600e3) throw new Error("Container expired before it finished processing.");
      const state = await waitForContainer(p.id, acc.pageToken, 5);
      if (state === "IN_PROGRESS") continue;
      const result = await finishPublish(acc, p.id, p.spec);
      drop();
      if (job) {
        job.status = "published";
        job.result = result;
      }
      markDraft(p.draftId, "published", result);
      report.push(result);
    } catch (e: any) {
      drop();
      if (job) {
        job.status = "failed";
        job.lastError = e.message;
      }
      markDraft(p.draftId, "failed", e.message);
      logActivity("publish_error", `${p.id}: ${e.message}`);
      report.push({ containerId: p.id, error: e.message });
    }
    save();
  }
  return report;
}

// ---------- Comment-to-DM lead loop ----------

const norm = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();

export function ruleMatches(rule: AutoReplyRule, text: string) {
  if (rule.matchMode === "any") return true;
  const t = norm(text || "");
  return rule.keywords.some((k) => {
    const kw = norm(k);
    if (!kw) return false;
    if (rule.matchMode === "exact") return t === kw;
    return ` ${t} `.includes(` ${kw} `);
  });
}

function fill(tpl: string, vars: Record<string, string | undefined>) {
  return tpl.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? "").replace(/@\s/g, "").trim();
}

const pick = <T>(arr: T[]) => arr[Math.floor(Math.random() * arr.length)];

interface CommentRef {
  id: string;
  text: string;
  username: string;
  userId?: string;
  at: string;
  mediaId: string;
  permalink?: string;
}

async function recentIgComments(rule: AutoReplyRule, mediaCache: Map<string, any[]>): Promise<CommentRef[]> {
  const acc = await igAccount(rule.account);
  let media: any[];
  if (rule.mediaIds.length) media = rule.mediaIds.map((id) => ({ id }));
  else {
    const key = `ig:${acc.igId}`;
    if (!mediaCache.has(key)) {
      const list = await graphAll(`${acc.igId}/media`, { fields: "id,permalink,timestamp,comments_count", limit: 15 }, 15, acc.pageToken);
      mediaCache.set(key, list.filter((m: any) => Date.now() - Date.parse(m.timestamp) < 30 * 864e5));
    }
    media = mediaCache.get(key)!;
  }
  const out: CommentRef[] = [];
  for (const m of media) {
    if (m.comments_count === 0) continue;
    const comments = await graphAll(`${m.id}/comments`, { fields: IG_COMMENT_FIELDS, limit: 50 }, 300, acc.pageToken);
    for (const c of comments) {
      if (c.username?.toLowerCase() === acc.igUsername?.toLowerCase()) continue;
      out.push({ id: c.id, text: c.text, username: c.username, userId: c.from?.id, at: c.timestamp, mediaId: m.id, permalink: m.permalink });
    }
  }
  return out;
}

async function recentFbComments(rule: AutoReplyRule, mediaCache: Map<string, any[]>): Promise<CommentRef[]> {
  const acc = await resolveAccount(rule.account);
  let posts: any[];
  if (rule.mediaIds.length) posts = rule.mediaIds.map((id) => ({ id }));
  else {
    const key = `fb:${acc.pageId}`;
    if (!mediaCache.has(key)) {
      const list = await graphAll(`${acc.pageId}/published_posts`, { fields: "id,permalink_url,created_time", limit: 15 }, 15, acc.pageToken);
      mediaCache.set(key, list.filter((p: any) => Date.now() - Date.parse(p.created_time) < 30 * 864e5));
    }
    posts = mediaCache.get(key)!;
  }
  const out: CommentRef[] = [];
  for (const p of posts) {
    const comments = await graphAll(`${p.id}/comments`, { fields: FB_COMMENT_FIELDS, limit: 50, filter: "toplevel" }, 300, acc.pageToken);
    for (const c of comments) {
      if (c.from?.id === acc.pageId) continue;
      out.push({ id: c.id, text: c.message, username: c.from?.name || "", userId: c.from?.id, at: c.created_time, mediaId: p.id, permalink: p.permalink_url });
    }
  }
  return out;
}

export async function runAutoReplies(opts: { dryRun?: boolean; ruleId?: string } = {}) {
  const d = db();
  const rules = d.rules.filter((r) => r.enabled && (!opts.ruleId || r.id === opts.ruleId));
  const mediaCache = new Map<string, any[]>();
  const actions: unknown[] = [];
  const errors: string[] = [];
  // Group rules by platform+account so each comment is handled by the first matching rule only.
  const groups = new Map<string, AutoReplyRule[]>();
  for (const r of rules) {
    const k = `${r.platform}:${r.account}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(r);
  }
  for (const group of groups.values()) {
    const comments = new Map<string, { c: CommentRef; rules: AutoReplyRule[] }>();
    for (const rule of group) {
      try {
        const list = rule.platform === "facebook" ? await recentFbComments(rule, mediaCache) : await recentIgComments(rule, mediaCache);
        for (const c of list) {
          if (!comments.has(c.id)) comments.set(c.id, { c, rules: [] });
          comments.get(c.id)!.rules.push(rule);
        }
      } catch (e: any) {
        errors.push(`${rule.name}: ${e.message}`);
      }
    }
    for (const { c, rules: candidates } of comments.values()) {
      if (d.handled[c.id]) continue;
      const rule = candidates.find(
        (r) => Date.parse(c.at) >= Date.parse(r.createdAt) && (!r.mediaIds.length || r.mediaIds.includes(c.mediaId)) && ruleMatches(r, c.text),
      );
      if (!rule) continue;
      const dmAllowed = Date.now() - Date.parse(c.at) < 7 * 864e5;
      const vars = { username: c.username ? (rule.platform === "instagram" ? `@${c.username}` : c.username.split(" ")[0]) : "", name: c.username };
      const publicReply = rule.publicReplies.length ? fill(pick(rule.publicReplies), vars) : undefined;
      const dm = rule.dmMessage && dmAllowed ? fill(rule.dmMessage, { ...vars, username: c.username }) : undefined;
      if (opts.dryRun) {
        actions.push({ rule: rule.name, comment: c.text, from: c.username, publicReply, dm, dmSkipped: rule.dmMessage && !dmAllowed ? "older than 7 days" : undefined });
        continue;
      }
      const lead: Lead = {
        id: newId("lead"),
        ruleId: rule.id,
        ruleName: rule.name,
        platform: rule.platform,
        account: rule.account,
        commentId: c.id,
        username: c.username,
        userId: c.userId,
        text: c.text,
        mediaId: c.mediaId,
        permalink: c.permalink,
        publicReplied: false,
        dmSent: false,
        at: nowIso(),
      };
      rule.stats.matched++;
      const acc = await resolveAccount(rule.account, rule.platform === "instagram");
      const errs: string[] = [];
      if (publicReply) {
        try {
          await graphPost(rule.platform === "instagram" ? `${c.id}/replies` : `${c.id}/comments`, { message: publicReply }, acc.pageToken);
          lead.publicReplied = true;
          rule.stats.replied++;
        } catch (e: any) {
          errs.push(`reply: ${e.message}`);
        }
      }
      if (dm) {
        try {
          await graphPost(`${acc.pageId}/messages`, { recipient: { comment_id: c.id }, message: { text: dm } }, acc.pageToken);
          lead.dmSent = true;
          rule.stats.dmSent++;
        } catch (e: any) {
          errs.push(`dm: ${e.message}`);
        }
      }
      if (errs.length) {
        lead.error = errs.join("; ");
        rule.stats.errors++;
      }
      d.handled[c.id] = nowIso();
      d.leads.push(lead);
      save();
      actions.push({ rule: rule.name, from: c.username, comment: c.text, publicReplied: lead.publicReplied, dmSent: lead.dmSent, error: lead.error });
    }
  }
  if (!opts.dryRun && actions.length) logActivity("autoreply", `${actions.length} comment(s) handled`);
  return { dryRun: !!opts.dryRun, rulesChecked: rules.length, actions, errors };
}

// ---------- Background loop ----------

let busy = false;
let lastAuto = 0;

export function startAutopilot(log: (msg: string) => void) {
  if (!config.autopilot || !config.accessToken) return;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const s = await runScheduler();
      const p = await runPending();
      if (s.length || p.length) log(`scheduler: ${JSON.stringify([...s, ...p])}`);
      // Competitor snapshots (every few hours) and our own story insights (hourly, before they vanish).
      const tracked = await runTracking().catch((e) => log(`tracking error: ${e.message}`));
      if (tracked) log(`competitors: checked ${tracked} account(s)`);
      await captureStories().catch(() => undefined);
      if (Date.now() - lastAuto >= config.autopilotIntervalMin * 60e3 && db().rules.some((r) => r.enabled)) {
        lastAuto = Date.now();
        const r = await runAutoReplies();
        if (r.actions.length || r.errors.length) log(`autoreply: ${r.actions.length} handled, ${r.errors.length} errors`);
      }
    } catch (e: any) {
      log(`autopilot error: ${e.message}`);
    } finally {
      busy = false;
    }
  };
  setInterval(tick, 60e3).unref?.();
  setTimeout(tick, 5e3).unref?.();
  log(`autopilot on: scheduler every 1 min, comment rules every ${config.autopilotIntervalMin} min`);
}

export async function tokenStatus() {
  const t = config.accessToken;
  const dbg = await graphGet("debug_token", { input_token: t }, t).catch((e) => ({ error: e.message }));
  const data = (dbg as any).data || dbg;
  return {
    type: data.type,
    app: data.application,
    valid: data.is_valid,
    expires: data.expires_at === 0 ? "never" : data.expires_at ? new Date(data.expires_at * 1000).toISOString() : undefined,
    dataAccessExpires: data.data_access_expires_at ? new Date(data.data_access_expires_at * 1000).toISOString() : undefined,
    scopes: data.scopes,
    error: (dbg as any).error,
  };
}
