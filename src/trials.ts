/**
 * Trial reel machine: one idea becomes 2-5 B-roll variants (different hook, footage and track),
 * each saved as a draft Trial Reel. After approval they are scheduled; Instagram shows trial
 * reels to non-followers first. A few days later trial_report ranks the variants so the winner's
 * pattern feeds the next batch.
 */
import { db, save, newId, nowIso, type Draft, type PostSpec, type TrialBatch, type TrialVariant } from "./store.js";
import { startBroll, pickClips, clipKey, untaggedFaceClips, type BrollSpec } from "./broll.js";
import { getJob } from "./reel.js";
import { igAudioSearch, igMediaInsights, validateCaption } from "./instagram.js";
import { bestSlot } from "./growth.js";
import { skipVerdict, SKIP_KEEP, SKIP_DROP } from "./signals.js";

export interface TrialBatchInput {
  name?: string;
  account: string; // IG user id
  accountRef?: string;
  caption: string;
  firstComment?: string;
  hooks: string[];
  lines?: string[];
  clipPool: string[];
  clipsPerReel: number;
  variants: number;
  seconds: number;
  keyword?: string;
  textStyle?: BrollSpec["textStyle"];
  position?: BrollSpec["position"];
  accent?: string;
  font?: string;
  musicIds?: string[];
  musicQuery?: string;
  graduation: "MANUAL" | "SS_PERFORMANCE";
  notes?: string;
}

const LABELS = "ABCDE";

export async function createTrialBatch(a: TrialBatchInput) {
  validateCaption(a.caption);
  if (!a.hooks.length) throw new Error("Pass at least one hook.");
  if (!a.clipPool.length) throw new Error("No footage: pass clip_pool links, or clip_tags that match tagged clips (broll_library).");
  const n = Math.max(1, Math.min(a.variants, 5));

  // Tracks: given ids, or search once and give each variant a different one.
  let tracks: { id: string; title?: string }[] = (a.musicIds || []).map((id) => ({ id }));
  let musicNote: string | undefined;
  if (!tracks.length && a.musicQuery) {
    try {
      const found = await igAudioSearch(a.accountRef, a.musicQuery, "music", 10);
      tracks = found.filter((t) => t.music_id).map((t) => ({ id: String(t.music_id), title: [t.title, t.artist].filter(Boolean).join(" - ") }));
      if (!tracks.length) musicNote = `No Instagram music found for "${a.musicQuery}"; variants have no music.`;
    } catch (e: any) {
      musicNote = `Music search failed (${e.message}); variants have no music.`;
    }
  }

  const batch: TrialBatch = {
    id: newId("trial"),
    name: a.name || a.hooks[0].slice(0, 60),
    account: a.account,
    caption: a.caption,
    firstComment: a.firstComment,
    keyword: a.keyword,
    graduation: a.graduation,
    variants: [],
    status: "rendering",
    createdAt: nowIso(),
    notes: a.notes,
  };

  // Footage: each variant gets its own clips, least used first, no repeats inside the batch while the pool lasts.
  const usedInBatch = new Set<string>();
  const per = Math.max(1, Math.min(a.clipsPerReel, 6));
  for (let i = 0; i < n; i++) {
    const clips = pickClips(a.clipPool, per, usedInBatch);
    clips.forEach((c) => usedInBatch.add(clipKey(c)));
    const hook = a.hooks[i % a.hooks.length];
    const track = tracks.length ? tracks[i % tracks.length] : undefined;
    const job = startBroll(
      {
        clips: clips.map((source) => ({ source })),
        seconds: a.seconds,
        hook,
        lines: a.lines,
        keyword: a.keyword,
        textStyle: a.textStyle,
        position: a.position,
        accent: a.accent,
        font: a.font,
      },
      { trialBatch: batch.id, variant: LABELS[i] },
    );
    batch.variants.push({ label: LABELS[i], hook, lines: a.lines, clips, musicId: track?.id, musicTitle: track?.title, renderId: job.id });
  }
  db().trials.push(batch);
  save();
  const untagged = untaggedFaceClips(a.clipPool);
  const footageNote = untagged.length
    ? `${untagged.length} clip(s) in the pool show a face but have no speaker tag (amaey, pankaj or duo). Each was kept alone so people never mix inside a reel; tag them with broll_tag for better 2-clip reels.`
    : undefined;
  return { batch, musicNote, footageNote };
}

function draftFor(batch: TrialBatch, v: TrialVariant, file: string, cover?: string): Draft {
  const spec: PostSpec = {
    platform: "instagram",
    account: batch.account,
    type: "reel",
    media: [{ source: file, kind: "video" }],
    caption: batch.caption,
    firstComment: batch.firstComment,
    options: { trialReel: batch.graduation, musicId: v.musicId, coverUrl: cover },
  };
  return {
    id: newId("draft"),
    title: `Trial ${batch.name} - ${v.label}`,
    spec,
    notes: `Trial batch ${batch.id}, variant ${v.label}. Hook: ${v.hook}${v.musicTitle ? ` | Music: ${v.musicTitle}` : ""}`,
    status: "draft",
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
}

/** Turns finished renders into drafts. Safe to call repeatedly. */
export function refreshBatch(batch: TrialBatch) {
  let changed = false;
  for (const v of batch.variants) {
    if (v.draftId || v.error) continue;
    const j = getJob(v.renderId);
    if (!j) {
      v.error = "Render lost (server restarted mid-render). Make a new batch.";
      changed = true;
    } else if (j.status === "failed") {
      v.error = j.error || "Render failed";
      changed = true;
    } else if (j.status === "done" && j.file) {
      const d = draftFor(batch, v, j.file, j.cover);
      db().drafts.push(d);
      v.draftId = d.id;
      changed = true;
    }
  }
  if (batch.status === "rendering" && batch.variants.every((v) => v.draftId || v.error)) {
    batch.status = "ready";
    changed = true;
  }
  // Pick up results of scheduled variants.
  for (const v of batch.variants) {
    if (!v.scheduleId || v.mediaId) continue;
    const s = db().schedule.find((x) => x.id === v.scheduleId);
    const r: any = s?.result;
    if (s?.status === "published" && r?.mediaId) {
      v.mediaId = r.mediaId;
      v.permalink = r.permalink;
      changed = true;
    } else if (s?.status === "failed") {
      v.error = s.lastError || "Publishing failed";
      changed = true;
    }
  }
  if (batch.status === "scheduled" && batch.variants.filter((v) => v.scheduleId).every((v) => v.mediaId || v.error)) {
    batch.status = "posted";
    changed = true;
  }
  if (changed) save();
  return batch;
}

export function findBatch(id?: string) {
  const all = db().trials;
  const b = id ? all.find((x) => x.id === id) : all[all.length - 1];
  if (!b) throw new Error(id ? "Trial batch not found." : "No trial batches yet. Make one with trial_batch_create.");
  return refreshBatch(b);
}

export function batchView(b: TrialBatch) {
  return {
    batchId: b.id,
    name: b.name,
    status: b.status,
    graduation: b.graduation,
    caption: b.caption,
    keyword: b.keyword,
    variants: b.variants.map((v) => {
      const j = getJob(v.renderId);
      return {
        variant: v.label,
        hook: v.hook,
        music: v.musicTitle || v.musicId || "none",
        clips: v.clips.length,
        render: j ? `${j.status}${j.status === "rendering" ? ` ${j.progress}%` : ""}` : "missing",
        video: j?.publicUrl || j?.file,
        cover: j?.coverUrl || j?.cover,
        draftId: v.draftId,
        scheduleId: v.scheduleId,
        permalink: v.permalink,
        error: v.error,
      };
    }),
  };
}

export async function scheduleBatch(b: TrialBatch, runAt: string, spacingHours: number | undefined, only?: string[]) {
  refreshBatch(b);
  const tz = process.env.TIMEZONE || "UTC";
  const out: unknown[] = [];
  let prev: number | undefined;
  for (const v of b.variants) {
    if (only?.length && !only.map((x) => x.toUpperCase()).includes(v.label)) continue;
    if (!v.draftId || v.scheduleId || v.error) continue;
    const draft = db().drafts.find((x) => x.id === v.draftId);
    if (!draft) continue;
    let at: number;
    let why: string | undefined;
    const mode = runAt.trim().toLowerCase();
    if (prev !== undefined && spacingHours) {
      at = prev + spacingHours * 3600e3;
    } else if (mode === "now") {
      at = Date.now() + 60e3;
    } else if (mode === "best") {
      const slot = await bestSlot(b.account, b.account, tz);
      at = slot.at.getTime();
      why = slot.reason;
    } else {
      at = Date.parse(runAt);
      if (!Number.isFinite(at)) throw new Error("run_at must be an ISO date-time, 'best' or 'now'.");
      if (at < Date.now() - 60e3) throw new Error("run_at is in the past.");
    }
    prev = at;
    const job = { id: newId("sched"), draftId: draft.id, spec: draft.spec, runAt: new Date(at).toISOString(), status: "scheduled" as const, attempts: 0, createdAt: nowIso() };
    db().schedule.push(job);
    draft.status = "scheduled";
    v.scheduleId = job.id;
    save(); // so the next 'best' slot sees this one as taken
    out.push({
      variant: v.label,
      scheduleId: job.id,
      runAtLocal: new Date(at).toLocaleString("en-IN", { timeZone: tz, dateStyle: "medium", timeStyle: "short" }),
      why,
    });
  }
  if (out.length) b.status = "scheduled";
  save();
  return out;
}

export async function trialReport(b: TrialBatch, accountRef?: string) {
  refreshBatch(b);
  const rows: any[] = [];
  for (const v of b.variants) {
    if (!v.mediaId) {
      rows.push({ variant: v.label, hook: v.hook, status: v.error ? `error: ${v.error}` : v.scheduleId ? "not posted yet" : "not scheduled" });
      continue;
    }
    const ins: any = await igMediaInsights(accountRef, v.mediaId).catch((e) => ({ error: e.message }));
    const m = ins.metrics || {};
    const views = Number(m.views || 0);
    const reach = Number(m.reach || 0);
    const shares = Number(m.shares || 0);
    const saves = Number(m.saved || 0);
    const comments = Number(m.comments || 0);
    const likes = Number(m.likes || 0);
    const posted = ins.media?.timestamp;
    rows.push({
      variant: v.label,
      hook: v.hook,
      music: v.musicTitle || v.musicId || "none",
      permalink: v.permalink,
      hoursLive: posted ? Math.round((Date.now() - Date.parse(posted)) / 3600e3) : undefined,
      views,
      reach,
      likes,
      comments,
      shares,
      saves,
      avgWatchSec: m.ig_reels_avg_watch_time ? Math.round(Number(m.ig_reels_avg_watch_time) / 100) / 10 : undefined,
      skipRate: m.reels_skip_rate,
      skipVerdict: skipVerdict(m.reels_skip_rate),
      // Shares and saves say more about reach on Instagram than likes, so they weigh more.
      score: Math.round(views + 25 * shares + 20 * saves + 8 * comments + 2 * likes),
      error: ins.error,
    });
  }
  const live = rows.filter((r) => typeof r.score === "number").sort((x, y) => y.score - x.score);
  const winner = live[0];
  const youngest = Math.min(...live.map((r) => r.hoursLive ?? 999));
  if (live.length === b.variants.filter((v) => v.mediaId).length && live.length && youngest >= 48) b.status = "reported";
  save();
  return {
    batchId: b.id,
    name: b.name,
    graduation: b.graduation,
    ranking: live.map((r, i) => ({ rank: i + 1, ...r })),
    notLive: rows.filter((r) => typeof r.score !== "number"),
    winner: winner ? { variant: winner.variant, hook: winner.hook, music: winner.music, permalink: winner.permalink } : undefined,
    readiness:
      !live.length
        ? "Nothing is live yet."
        : youngest < 48
          ? `Early read: the newest variant has only been live ${youngest} h. Trial reels need 48-72 h; check again later.`
          : "Ready to decide.",
    next: winner
      ? [
          b.graduation === "MANUAL"
            ? `Share variant ${winner.variant} to followers in the Instagram app (Professional dashboard > Trial reels > Share to everyone).`
            : `Variant ${winner.variant} graduates to followers automatically if Instagram judges it performed well; check it in the app.`,
          winner.skipVerdict === "drop"
            ? `No real winner: even the best variant was skipped by ${winner.skipRate}% (drop at ${SKIP_DROP}% or more, keep under ${SKIP_KEEP}%). Change the first frame, the footage and the idea; do not repeat this reel.`
            : `Next batch: keep variant ${winner.variant}'s hook pattern and music mood, test new footage and 2 new hook lines against it.`,
        ]
      : [],
  };
}
