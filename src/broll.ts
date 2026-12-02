/**
 * B-roll reel maker: cuts 1-8 footage clips (Google Drive, Dropbox or direct links) into one
 * 9:16 reel and lays hook text on top, the way text-on-B-roll reels are made by hand in
 * Instagram or CapCut. Text is drawn in Chromium (real fonts, emoji, wrapping) as transparent
 * PNGs; ffmpeg does the cutting, cropping and overlay, so a 9 s reel renders in seconds.
 *
 * Music is normally attached by Instagram itself at publish time (audio_search + music_id),
 * so the reel is rendered with a silent track unless a music link is passed.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { config } from "./config.js";
import { newId, db, save } from "./store.js";
import { readBytes, isUrl, directUrl } from "./media.js";
import { run, duration, queueRender, publishRendered, type RenderJob } from "./reel.js";

export interface BrollClip {
  source: string;
  start?: number; // seconds into the clip to start from
  seconds?: number; // how long to use it for
}

export interface BrollSpec {
  clips: BrollClip[];
  seconds?: number; // total length; default 9
  hook: string; // on-screen text
  lines?: string[]; // optional follow-up texts shown one after another after the hook
  keyword?: string; // comment keyword shown as a pill for the last seconds
  textStyle?: "sticker" | "box" | "shadow" | "accent";
  position?: "auto" | "top" | "middle" | "bottom"; // auto = top unless that covers a face
  accent?: string;
  font?: string;
  handle?: string; // shown small under the text when set
  music?: string; // audio link mixed in (leave empty when attaching Instagram music at publish)
  musicVolume?: number;
  keepClipAudio?: boolean; // keep the first clip's own sound
  darken?: number; // 0-0.5, dims footage so text reads; default depends on style
  grade?: boolean; // gentle warm grade so phone, stock and AI clips match (studio rule); default true
}

// Miindtraa x NQH palette (video studio STYLE.md): Warm White over footage, Near Black text,
// bright yellow keywords only over footage or dark boxes, Heritage Gold keywords on light cards,
// Lotus Rose for the call-to-action pill.
const WARM_WHITE = "#FFFDFC";
const NEAR_BLACK = "#211B18";
const YELLOW = "#FFD700";
const HERITAGE_GOLD = "#A77A2E";
const LOTUS_ROSE = "#D94F78";

const W = 1080;
const H = 1920;
const FPS = 30;
const TOP_SAFE = 300; // studio safe zone: nothing readable in the top 250 px
const BOTTOM_SAFE = H - 420; // ...or the bottom 420 px
const PILL_TOP = 1230;

/** A stable key per clip so we can tell when the same footage is reused. */
export function clipKey(source: string) {
  const drive = source.match(/drive\.google\.com\/(?:file\/d\/|open\?id=|uc\?(?:.*&)?id=)([\w-]{10,})/)?.[1];
  if (drive) return `drive:${drive}`;
  return crypto.createHash("sha1").update(source.split("?")[0]).digest("hex").slice(0, 16);
}

export function clipUsage(source: string) {
  return db().brollUsage[clipKey(source)] || { count: 0 };
}

export function markClipsUsed(sources: string[], renderId: string) {
  const u = db().brollUsage;
  for (const s of sources) {
    const k = clipKey(s);
    const cur = u[k] || { count: 0, source: s };
    u[k] = { ...cur, source: s, count: cur.count + 1, lastUsed: new Date().toISOString(), lastRender: renderId };
  }
  save();
}

/** Speaker tags in the B-roll library. Set by a person who knows who is on camera, never guessed from faces. */
export const SPEAKER_TAGS = ["amaey", "pankaj", "duo"] as const;

/**
 * Who is on camera in a clip, from its library tags: "amaey", "pankaj", "duo", "none" (no face is
 * the main subject: scenery, hands, feet) or "unknown" (a face, but nobody has said whose).
 */
export function clipSpeaker(source: string): string {
  const entry = ((db() as any).brollLibrary || {})[clipKey(source)] as { tags?: string[]; faces?: boolean } | undefined;
  const tags = entry?.tags || [];
  for (const t of SPEAKER_TAGS) if (tags.includes(t)) return t;
  if (entry && entry.faces === false) return "none";
  return "unknown";
}

/**
 * Picks `n` clips from a pool, least used first, skipping any in `avoid`. Keeps pool order on ties.
 * One person per reel: hooks are first-person ("I'm in my 30s and still..."), so a reel never cuts
 * from Amaey to Pankaj. All picked clips share one speaker, plus any no-face clips. A face clip with
 * no speaker tag is treated as its own person, so it is never paired with another face clip.
 * Returns fewer than `n` clips rather than mixing people.
 */
export function pickClips(pool: string[], n: number, avoid: Set<string> = new Set()) {
  const uniq = [...new Map(pool.map((s) => [clipKey(s), s])).values()];
  const ranked = uniq
    .map((s, i) => ({ s, i, used: clipUsage(s).count, avoided: avoid.has(clipKey(s)) ? 1 : 0 }))
    .sort((a, b) => a.avoided - b.avoided || a.used - b.used || a.i - b.i);
  const person = (s: string) => {
    const sp = clipSpeaker(s);
    return sp === "unknown" ? `unknown:${clipKey(s)}` : sp;
  };
  const out: string[] = [];
  let who: string | undefined; // the one person in this reel, once a face clip is picked
  for (const x of ranked) {
    if (out.length >= n) break;
    const p = person(x.s);
    if (p === "none") {
      out.push(x.s);
      continue;
    }
    if (who === undefined) who = p;
    if (p === who) out.push(x.s);
  }
  return out;
}

/** Face clips in a pool that nobody has tagged with a speaker yet. */
export function untaggedFaceClips(pool: string[]) {
  return [...new Set(pool)].filter((s) => clipSpeaker(s) === "unknown");
}

function esc(s: string) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Escapes text and turns **word** into a highlighted keyword. */
function markup(s: string) {
  return esc(s).replace(/\*\*(.+?)\*\*/g, '<b class="k">$1</b>');
}

function fontSize(text: string) {
  const n = text.length;
  if (n <= 28) return 84;
  if (n <= 55) return 72;
  if (n <= 90) return 62;
  if (n <= 140) return 54;
  return 46;
}

function overlayHtml(s: BrollSpec) {
  const font = s.font || "Inter";
  const accent = s.accent || LOTUS_ROSE;
  const fontUrl = `https://fonts.googleapis.com/css2?family=${encodeURIComponent(font)}:wght@600;700;800;900&display=block`;
  const style = s.textStyle || "sticker";
  // Safe zones (studio rule): nothing readable in the top 250 px or bottom 420 px of a 9:16 frame.
  const top = s.position === "middle" ? "50%" : s.position === "bottom" ? "auto" : `${TOP_SAFE}px`;
  const bottom = s.position === "bottom" ? "560px" : "auto";
  const shift = s.position === "middle" ? "translateY(-50%)" : "none";
  return `<!doctype html><html><head><meta charset="utf-8"><link href="${fontUrl}" rel="stylesheet"><style>
*{margin:0;padding:0;box-sizing:border-box}
html,body{width:${W}px;height:${H}px;overflow:hidden;background:transparent}
body{font-family:'${font}','Inter',system-ui,'Noto Color Emoji',sans-serif}
#t{position:absolute;left:80px;right:80px;top:${top};bottom:${bottom};transform:${shift};text-align:center}
#t .tx{font-weight:800;line-height:1.42;letter-spacing:-.01em}
.sticker .tx{display:inline-block;background:${WARM_WHITE};color:${NEAR_BLACK};padding:30px 44px 34px;border-radius:30px;box-shadow:0 14px 40px rgba(33,27,24,.28);line-height:1.22;max-width:920px}
.sticker .k,.box .k{color:${HERITAGE_GOLD}}
.box .tx span{background:${WARM_WHITE};color:${NEAR_BLACK};padding:.08em .32em;border-radius:.22em;-webkit-box-decoration-break:clone;box-decoration-break:clone}
.accent .tx span{background:${accent};color:#fff;padding:.08em .32em;border-radius:.22em;-webkit-box-decoration-break:clone;box-decoration-break:clone}
.shadow .tx{color:${WARM_WHITE};line-height:1.18;text-shadow:0 3px 6px rgba(33,27,24,.9),0 0 28px rgba(33,27,24,.7)}
.shadow .k,.accent .k{color:${YELLOW};text-shadow:0 2px 0 ${NEAR_BLACK},0 0 18px rgba(33,27,24,.8)}
.hd{margin-top:28px;font-size:34px;font-weight:700;color:#fff;opacity:.9;text-shadow:0 2px 10px rgba(0,0,0,.8)}
#p{position:absolute;left:0;right:0;top:1230px;display:none;justify-content:center}
#p div{background:${accent};color:${WARM_WHITE};font-weight:900;font-size:70px;padding:24px 52px;border-radius:120px;box-shadow:0 18px 50px rgba(0,0,0,.35);white-space:nowrap}
</style></head><body><div id="t" class="${style}"></div><div id="p"><div></div></div>
<script>
window.showText = (html, size, handle) => {
  const t = document.getElementById('t');
  t.innerHTML = '<div class="tx" style="font-size:' + size + 'px">' + html + '</div>' + (handle ? '<div class="hd">' + handle + '</div>' : '');
  t.style.display = 'block'; document.getElementById('p').style.display = 'none';
};
window.showPill = (text) => {
  document.getElementById('t').style.display = 'none';
  const p = document.getElementById('p'); p.firstChild.textContent = text; p.style.display = 'flex';
};
</script></body></html>`;
}

/** Renders each text card and the keyword pill to transparent PNGs. */
async function textCards(s: BrollSpec, texts: string[], dir: string) {
  let pw: any;
  try {
    pw = await import("playwright" as string);
  } catch {
    throw new Error("Text overlays need Playwright. Run: npm install playwright && npx playwright install chromium");
  }
  const exe = process.env.CHROMIUM_PATH;
  const browser = await pw.chromium.launch(exe ? { executablePath: exe } : {});
  try {
    const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
    await page.setContent(overlayHtml(s), { waitUntil: "networkidle" });
    await page.evaluate("document.fonts.ready");
    const out: string[] = [];
    const boxes: { top: number; height: number }[] = [];
    for (let i = 0; i < texts.length; i++) {
      // Each line of the text becomes its own highlighted strip, like Instagram's text tool.
      const style = s.textStyle || "sticker";
      const lines = texts[i].split(/\n+/).map((l) => markup(l.trim()));
      // Strip styles highlight each line on its own; the sticker is one card around all of it.
      const html = style === "box" || style === "accent" ? lines.map((l) => `<span>${l}</span>`).join("<br>") : lines.join("<br>");
      const size = fontSize(texts[i].replace(/\*\*/g, "")) - (style === "sticker" ? 6 : 0);
      await page.evaluate(([h, z, hd]: [string, number, string]) => (window as any).showText(h, z, hd), [html, size, i === 0 && s.handle ? esc(s.handle) : ""]);
      const f = path.join(dir, `text${i}.png`);
      await page.screenshot({ path: f, type: "png", omitBackground: true });
      out.push(f);
      boxes.push(await page.evaluate("(() => { const r = document.getElementById('t').getBoundingClientRect(); return { top: r.top, height: r.height }; })()"));
    }
    let pill: string | undefined;
    if (s.keyword) {
      await page.evaluate((k: string) => (window as any).showPill(k), `Comment ${s.keyword.toUpperCase()} 👇`);
      pill = path.join(dir, "pill.png");
      await page.screenshot({ path: pill, type: "png", omitBackground: true });
    }
    return { cards: out, pill, boxes };
  } finally {
    await browser.close().catch(() => undefined);
  }
}

/**
 * Footage cache. Raw phone clips are often 4K HEVC and 50-250 MB; reading them into memory and
 * decoding 4K on a small server is what stalls renders. Each clip is streamed to disk once,
 * turned into a light 1080x1920 30 fps H.264 proxy (first PROXY_SECONDS only, centre-cropped the
 * same way the render crops), and the proxy is reused by every later reel.
 */
const PROXY_SECONDS = 30;
const DOWNLOAD_TIMEOUT_MS = Number(process.env.FOOTAGE_DOWNLOAD_TIMEOUT_MS) || 6 * 60e3;

function footageDir() {
  const d = path.join(config.dataDir, "footage");
  fs.mkdirSync(d, { recursive: true });
  return d;
}

async function streamToFile(url: string, file: string, source: string) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), DOWNLOAD_TIMEOUT_MS);
  try {
    const res = await fetch(url, { redirect: "follow", signal: ctl.signal });
    if (!res.ok || !res.body) throw new Error(`Could not download ${source} (HTTP ${res.status})`);
    const ct = res.headers.get("content-type") || "";
    if (ct.includes("text/html")) {
      throw new Error(`${source} returned a web page, not a file. Make the file public ("Anyone with the link") or use a direct link.`);
    }
    const { Readable } = await import("node:stream");
    const { pipeline } = await import("node:stream/promises");
    await pipeline(Readable.fromWeb(res.body as any), fs.createWriteStream(file));
    return ct;
  } catch (e: any) {
    fs.rmSync(file, { force: true });
    if (e?.name === "AbortError") throw new Error(`Download of ${source} took longer than ${Math.round(DOWNLOAD_TIMEOUT_MS / 60e3)} min.`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** Cached, render-ready proxy of a footage link. Returns the proxy path (never deleted by a render). */
export async function footageProxy(source: string): Promise<string> {
  const key = crypto.createHash("sha1").update(source).digest("hex").slice(0, 20);
  const dir = footageDir();
  const proxy = path.join(dir, `${key}.mp4`);
  if (fs.existsSync(proxy) && fs.statSync(proxy).size > 0) return proxy;
  const raw = path.join(dir, `${key}.raw`);
  try {
    if (isUrl(source)) {
      await streamToFile(directUrl(source).url, raw, source);
    } else {
      fs.writeFileSync(raw, (await readBytes(source)).bytes);
    }
    await run(
      "ffmpeg",
      [
        "-y", "-loglevel", "error", "-t", String(PROXY_SECONDS), "-i", raw,
        "-vf", `scale=${W}:${H}:force_original_aspect_ratio=increase:flags=fast_bilinear,crop=${W}:${H},setsar=1,fps=${FPS},format=yuv420p`,
        "-map", "0:v:0", "-map", "0:a:0?",
        "-c:v", "libx264", "-preset", "ultrafast", "-crf", "20", "-threads", "2",
        "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", proxy + ".tmp.mp4",
      ],
      undefined,
      15 * 60e3,
    );
    fs.renameSync(proxy + ".tmp.mp4", proxy);
    return proxy;
  } catch (e) {
    fs.rmSync(proxy + ".tmp.mp4", { force: true });
    throw e;
  } finally {
    fs.rmSync(raw, { force: true });
  }
}

async function download(source: string, dir: string, name: string) {
  const f = await readBytes(source);
  if (isUrl(source) && !/^video\/|^audio\/|octet-stream/.test(f.mime) && !/\.(mp4|mov|m4v|webm|mp3|m4a|wav|aac)$/i.test(f.filename)) {
    throw new Error(`${source} is not a video or audio file (${f.mime}).`);
  }
  const ext = path.extname(f.filename) || ".mp4";
  const p = path.join(dir, name + ext);
  fs.writeFileSync(p, f.bytes);
  return p;
}

type Box = { x: number; y: number; w: number; h: number };

/** Faces in the part of a clip that is used, mapped into the 1080x1920 frame after the cover crop. */
async function facesInClip(file: string, start: number, secs: number): Promise<Box[]> {
  const script = path.join(process.cwd(), "scripts", "faces.py");
  if (!fs.existsSync(script)) return [];
  try {
    const out = await run("python3", [script, file, String(start), String(secs), "4"]);
    const r = JSON.parse(out.trim().split("\n").pop() || "{}");
    if (!r.w || !r.h) return [];
    const k = Math.max(W / r.w, H / r.h);
    const ox = (r.w * k - W) / 2;
    const oy = (r.h * k - H) / 2;
    return (r.faces as number[][]).map(([x, y, w, h]) => {
      // Pad for hair and chin so text does not sit on the forehead.
      const pw = w * k * 0.2;
      const ph = h * k * 0.3;
      return { x: x * k - ox - pw, y: y * k - oy - ph, w: w * k + 2 * pw, h: h * k + 2 * ph };
    });
  } catch {
    return [];
  }
}

/** Picks the card's top edge: the highest spot in the safe zone that covers the least face. */
function placeCard(height: number, faces: Box[], keepAbove: number) {
  const maxTop = Math.max(TOP_SAFE, keepAbove - height - 20);
  let best = TOP_SAFE;
  let bestHit = Infinity;
  for (let top = TOP_SAFE; top <= maxTop; top += 20) {
    const hit = faces.reduce((a, f) => {
      const ov = Math.max(0, Math.min(top + height, f.y + f.h) - Math.max(top, f.y));
      return a + ov * Math.min(f.w, W);
    }, 0);
    if (hit < bestHit - 1) {
      bestHit = hit;
      best = top;
    }
  }
  return best;
}

async function hasAudio(file: string) {
  const out = await run("ffprobe", ["-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", file]).catch(() => "");
  return out.trim().length > 0;
}

export function startBroll(spec: BrollSpec, meta: Record<string, unknown> = {}): RenderJob {
  if (!spec.clips?.length) throw new Error("Pass at least one clip.");
  if (spec.clips.length > 8) throw new Error("Use at most 8 clips.");
  if (!spec.hook?.trim()) throw new Error("Pass the hook text.");
  const job: RenderJob = {
    id: newId("broll"),
    kind: "broll",
    status: "queued",
    progress: 0,
    spec: { ...spec, ...meta } as Record<string, unknown>,
    startedAt: new Date().toISOString(),
  };
  return queueRender(job, (j) => renderBroll(j, spec));
}

async function renderBroll(job: RenderJob, s: BrollSpec) {
  const dir = path.join(config.dataDir, "renders", job.id);
  fs.mkdirSync(dir, { recursive: true });
  const persist = () => fs.writeFileSync(path.join(dir, "job.json"), JSON.stringify(job, null, 1));
  job.status = "rendering";
  persist();
  try {
    const total = Math.max(3, Math.min(s.seconds ?? 9, 90));

    // 1. Footage
    const files: string[] = [];
    for (let i = 0; i < s.clips.length; i++) {
      files.push(await footageProxy(s.clips[i].source));
      job.progress = Math.round(((i + 1) / s.clips.length) * 30);
    }
    const lens = await Promise.all(files.map(duration));
    const fixed = s.clips.reduce((a, c) => a + (c.seconds || 0), 0);
    const free = s.clips.filter((c) => !c.seconds).length;
    const share = free ? Math.max(0.8, (total - fixed) / free) : 0;
    const plan = s.clips.map((c, i) => {
      const need = c.seconds || share;
      const len = lens[i] || need;
      // Default: start a little in, where hand-held footage has settled.
      const start = c.start ?? (len > need + 1 ? Math.min((len - need) * 0.3, 4) : 0);
      return { file: files[i], need, start, loop: len < start + need };
    });

    // 2. Text cards
    const texts = [s.hook, ...(s.lines || [])].map((t) => t.trim()).filter(Boolean);
    const { cards, pill, boxes } = await textCards(s, texts, dir);
    job.progress = 40;

    // Studio rule: text never over a face. In auto mode each card moves down from the top
    // safe line until it clears the faces found in the footage (staying above the pill).
    const offsets = cards.map(() => 0);
    const facesFound: number[] = [];
    if ((s.position || "auto") === "auto") {
      let at = 0;
      const perClip: { from: number; to: number; faces: Box[] }[] = [];
      for (const p of plan) {
        const faces = await facesInClip(p.file, p.start, Math.min(p.need, 6));
        perClip.push({ from: at, to: at + p.need, faces });
        at += p.need;
      }
      const keepAbove = pill ? PILL_TOP : BOTTOM_SAFE;
      boxes.forEach((b, i) => {
        const from = texts.length === 1 ? 0 : (i * total) / texts.length;
        const to = texts.length === 1 ? total : ((i + 1) * total) / texts.length;
        const faces = perClip.filter((c) => c.to > from && c.from < to).flatMap((c) => c.faces);
        facesFound.push(faces.length);
        offsets[i] = Math.round(placeCard(b.height, faces, keepAbove) - b.top);
      });
    }
    job.progress = 45;

    // Timing: with follow-up lines the texts share the reel; otherwise the hook stays on screen.
    const pillDur = pill ? Math.min(3, total * 0.35) : 0;
    const slots =
      texts.length === 1
        ? [{ from: 0, to: total }]
        : texts.map((_, i) => {
            const span = (total - pillDur * 0.5) / texts.length;
            return { from: i * span, to: i === texts.length - 1 ? total : (i + 1) * span };
          });

    // 3. One ffmpeg pass: trim/crop each clip, join, dim, lay the cards on top.
    const style = s.textStyle || "sticker";
    const dim = s.darken ?? (style === "shadow" ? 0.12 : 0.03);
    // Studio colour match: one gentle warm grade over mixed phone, stock and AI footage.
    const grade = s.grade === false ? "" : ",colorbalance=rs=0.03:gs=0.01:bs=-0.035:rm=0.02:bm=-0.02,eq=saturation=0.94";
    const args = ["-y", "-loglevel", "error"];
    plan.forEach((p) => {
      if (p.loop) args.push("-stream_loop", "-1");
      args.push("-ss", p.start.toFixed(2), "-t", p.need.toFixed(2), "-i", p.file);
    });
    const firstCard = plan.length;
    cards.forEach((c) => args.push("-loop", "1", "-t", total.toFixed(2), "-i", c));
    const pillIdx = pill ? plan.length + cards.length : -1;
    if (pill) args.push("-loop", "1", "-t", total.toFixed(2), "-i", pill);
    let nextIn = plan.length + cards.length + (pill ? 1 : 0);
    const music = s.music ? await download(s.music, dir, "music") : undefined;
    const musicIdx = music ? nextIn++ : -1;
    if (music) args.push("-stream_loop", "-1", "-i", music);
    const clipAudio = s.keepClipAudio && (await hasAudio(plan[0].file));

    const f: string[] = [];
    plan.forEach((p, i) => {
      f.push(
        `[${i}:v]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},setsar=1,fps=${FPS},format=yuv420p,trim=duration=${p.need.toFixed(2)},setpts=PTS-STARTPTS[c${i}]`,
      );
    });
    f.push(`${plan.map((_, i) => `[c${i}]`).join("")}concat=n=${plan.length}:v=1:a=0,trim=duration=${total.toFixed(2)},eq=brightness=${(-dim).toFixed(2)}${grade}[b0]`);
    let last = "b0";
    cards.forEach((_, i) => {
      const { from, to } = slots[i];
      const fadeIn = i === 0 ? 0.01 : 0.18;
      f.push(
        `[${firstCard + i}:v]format=rgba,fade=t=in:st=${from.toFixed(2)}:d=${fadeIn}:alpha=1,fade=t=out:st=${Math.max(from, to - 0.15).toFixed(2)}:d=0.15:alpha=1[t${i}]`,
      );
      f.push(`[${last}][t${i}]overlay=0:${offsets[i]}:enable='between(t,${from.toFixed(2)},${to.toFixed(2)})'[b${i + 1}]`);
      last = `b${i + 1}`;
    });
    if (pill) {
      const st = total - pillDur;
      f.push(`[${pillIdx}:v]format=rgba,fade=t=in:st=${st.toFixed(2)}:d=0.2:alpha=1[pl]`);
      f.push(`[${last}][pl]overlay=0:0:enable='gte(t,${st.toFixed(2)})'[vout]`);
    } else {
      f.push(`[${last}]null[vout]`);
    }
    // Audio: Instagram rejects video without an audio track, so there is always one.
    let audioMap: string[];
    if (music || clipAudio) {
      const parts: string[] = [];
      if (clipAudio) {
        f.push(`[0:a]aresample=48000,apad[ca]`);
        parts.push("[ca]");
      }
      if (music) {
        f.push(`[${musicIdx}:a]aresample=48000,volume=${s.musicVolume ?? 0.7},afade=t=out:st=${Math.max(0, total - 1)}:d=1[ma]`);
        parts.push("[ma]");
      }
      f.push(parts.length > 1 ? `${parts.join("")}amix=inputs=2:duration=longest:normalize=0[aout]` : `${parts[0]}anull[aout]`);
      audioMap = ["-map", "[aout]"];
    } else {
      args.push("-f", "lavfi", "-t", total.toFixed(2), "-i", "anullsrc=r=48000:cl=stereo");
      audioMap = ["-map", `${nextIn++}:a`];
    }
    const file = path.join(dir, "reel.mp4");
    args.push(
      "-filter_complex", f.join(";"),
      "-map", "[vout]", ...audioMap,
      "-t", total.toFixed(2), "-r", String(FPS),
      "-c:v", "libx264", "-preset", process.env.RENDER_PRESET || "superfast", "-crf", "20", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-b:a", "160k", "-ar", "48000", "-movflags", "+faststart", file,
    );
    job.progress = 55;
    await run("ffmpeg", args);

    // Cover: a frame where the hook is fully on screen.
    const cover = path.join(dir, "cover.jpg");
    await run("ffmpeg", ["-y", "-loglevel", "error", "-ss", Math.min(1, total / 3).toFixed(2), "-i", file, "-frames:v", "1", "-q:v", "3", cover]);

    job.file = file;
    job.cover = cover;
    job.seconds = Math.round(total * 10) / 10;
    if (facesFound.some((n) => n > 0)) (job as any).textMovedForFaces = offsets;
    job.publicUrl = publishRendered(file, job);
    job.coverUrl = publishRendered(cover, job);
    job.status = "done";
    job.progress = 100;
    markClipsUsed(s.clips.map((c) => c.source), job.id);
    // Footage proxies stay in data/footage so the next reel with the same clip renders fast.
  } catch (e: any) {
    job.status = "failed";
    job.error = e.message;
  } finally {
    job.finishedAt = new Date().toISOString();
    persist();
  }
}
