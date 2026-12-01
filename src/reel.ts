/**
 * Reel renderer: animated 9:16 MP4s rendered frame by frame in Chromium (Playwright) and
 * encoded with ffmpeg. No paid renderer, no per-reel credits.
 *
 * Built around what the winners on @jayantcreates.ai had in common (see Ootto's MIT "virality"
 * skill): something already moving on frame 0, words landing one at a time in sync, big
 * high-contrast text that reads on mute, a result-first promise, and one clear CTA.
 */
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { config } from "./config.js";
import { newId } from "./store.js";
import { readBytes, isUrl, directUrl } from "./media.js";

export interface ReelBeat {
  text?: string; // **word** marks an accent word
  kind?: "hook" | "point" | "list" | "stat" | "cta" | "quote";
  seconds?: number;
  items?: string[]; // list beats
  number?: number; // stat beats: counter climbs to this
  prefix?: string;
  suffix?: string;
  image?: string; // optional picture shown in the beat
  keyword?: string; // cta beats: the comment keyword shown in the pill
}

export interface ReelSpec {
  beats: ReelBeat[];
  style?: "bold" | "dark" | "clean";
  background?: string; // colour
  text?: string;
  accent?: string;
  font?: string;
  handle?: string;
  logos?: string[]; // up to 3 logos shown joined on frame 0 of the hook
  backgroundImage?: string;
  backgroundVideo?: string;
  music?: string;
  voiceover?: string;
  musicVolume?: number;
}

const W = 1080;
const H = 1920;
const FPS = 30;

// ---------- helpers ----------

// One stuck ffmpeg must never freeze the one-at-a-time render queue: every step gets a deadline.
const STEP_TIMEOUT_MS = Number(process.env.RENDER_STEP_TIMEOUT_MS) || 10 * 60e3;

export function run(cmd: string, args: string[], input?: (stdin: NodeJS.WritableStream) => Promise<void>, timeoutMs = STEP_TIMEOUT_MS) {
  return new Promise<string>((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      p.kill("SIGKILL");
      reject(new Error(`${cmd} timed out after ${Math.round(timeoutMs / 1000)} s`));
    }, timeoutMs);
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err = (err + d).slice(-4000)));
    p.on("error", (e) => {
      clearTimeout(timer);
      reject(new Error(`${cmd} not available: ${e.message}`));
    });
    p.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`${cmd} failed (${code}): ${err.slice(-800)}`));
    });
    if (input) input(p.stdin).then(() => p.stdin.end(), (e) => { p.kill(); reject(e); });
    else p.stdin.end();
  });
}

export async function duration(file: string) {
  const out = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file]);
  return Number(out.trim()) || 0;
}

async function toLocalFile(source: string, dir: string, name: string) {
  const f = await readBytes(source);
  const ext = path.extname(f.filename) || ".bin";
  const p = path.join(dir, name + ext);
  fs.writeFileSync(p, f.bytes);
  return p;
}

async function toDataUri(source: string) {
  if (source.startsWith("data:")) return source;
  const f = await readBytes(isUrl(source) ? directUrl(source).url : source);
  return `data:${f.mime || "image/png"};base64,${f.bytes.toString("base64")}`;
}

// Marks every word between ** and ** as accent, including multi-word spans.
function parseWords(s = "") {
  const out: { w: string; accent: boolean }[] = [];
  let on = false;
  for (const raw of s.split(/\s+/).filter(Boolean)) {
    const starts = raw.startsWith("**");
    const ends = /\*\*[.,!?:;]*$/.test(raw) && (raw.length > 2 || !starts);
    if (starts) on = true;
    out.push({ w: raw.replace(/\*\*/g, ""), accent: on });
    if (ends) on = false;
  }
  return out;
}

function defaultSeconds(b: ReelBeat) {
  const n = parseWords(b.text).length;
  switch (b.kind) {
    case "hook":
      return Math.max(2.4, n * 0.32 + 1.0);
    case "list":
      return 1.4 + (b.items?.length || 0) * 0.9;
    case "stat":
      return 2.8;
    case "cta":
      return 3.2;
    default:
      return Math.max(2.4, n * 0.3 + 1.1);
  }
}

// ---------- the animated page ----------

function pageHtml(data: unknown, s: ReelSpec, transparent: boolean) {
  const style = s.style || "bold";
  const dark = style === "dark";
  const bg = s.background || (dark ? "#0E0E12" : "#F7F3EE");
  const fg = s.text || (dark ? "#FFFFFF" : "#141414");
  const accent = s.accent || "#E4572E";
  const font = s.font || "Inter";
  const fontUrl = `https://fonts.googleapis.com/css2?family=${encodeURIComponent(font)}:wght@500;700;800;900&display=block`;
  return `<!doctype html><html><head><meta charset="utf-8">
<link href="${fontUrl}" rel="stylesheet">
<style>
*{margin:0;padding:0;box-sizing:border-box}
html,body{width:${W}px;height:${H}px;overflow:hidden}
body{background:${transparent ? "transparent" : bg};color:${fg};font-family:'${font}','Inter',system-ui,'Noto Color Emoji',sans-serif;position:relative}
#bgimg{position:absolute;inset:0;background-size:cover;background-position:center;transform-origin:center}
#dim{position:absolute;inset:0;background:rgba(0,0,0,.45)}
#grad{position:absolute;inset:0;background:radial-gradient(1200px 900px at 20% 10%, ${accent}22, transparent 60%),radial-gradient(900px 900px at 90% 90%, ${accent}18, transparent 60%)}
#bar{position:absolute;left:0;top:0;height:12px;background:${accent};width:0}
#handle{position:absolute;left:90px;top:150px;font-size:34px;font-weight:700;opacity:.75;letter-spacing:.01em}
.beat{position:absolute;left:90px;right:150px;top:380px;bottom:560px;display:flex;flex-direction:column;justify-content:center;gap:44px;opacity:0}
.words{display:flex;flex-wrap:wrap;gap:0 .28em;font-weight:800;letter-spacing:-.02em;line-height:1.08}
.hook .words{font-size:128px;font-weight:900}
.point .words,.quote .words{font-size:96px}
.list .words,.stat .words{font-size:76px}
.cta .words{font-size:104px;font-weight:900}
.w{position:relative;display:inline-block;opacity:0;will-change:transform}
.w.a{color:${style === "clean" ? accent : "#FFFFFF"}}
.w.a .hl{position:absolute;left:-.1em;right:-.1em;top:.04em;bottom:-.04em;background:${accent};opacity:${style === "clean" ? 0 : 1};z-index:-1;transform-origin:left;transform:scaleX(0);border-radius:.14em}
.w{z-index:0}
${dark ? `.w.a .hl{box-shadow:0 0 40px ${accent}}` : ""}
.items{display:flex;flex-direction:column;gap:30px}
.item{display:flex;gap:28px;align-items:center;font-size:66px;font-weight:800;opacity:0}
.tick{flex:none;width:74px;height:74px;border-radius:50%;background:${accent};color:#fff;display:flex;align-items:center;justify-content:center;font-size:42px;font-weight:900}
.num{font-size:300px;font-weight:900;letter-spacing:-.04em;color:${accent};line-height:1}
.pill{align-self:flex-start;white-space:nowrap;background:${accent};color:#fff;font-size:84px;font-weight:900;padding:26px 54px;border-radius:120px;box-shadow:0 20px 60px ${accent}66}
.arrow{font-size:120px;line-height:1}
.pic{width:100%;max-height:640px;object-fit:cover;border-radius:36px;box-shadow:0 30px 80px rgba(0,0,0,.25);opacity:0}
#logos{position:absolute;left:0;right:0;top:420px;display:flex;justify-content:center;align-items:center;gap:0;opacity:1}
#logos img{width:230px;height:230px;object-fit:contain;background:#fff;border-radius:52px;padding:30px;box-shadow:0 24px 70px rgba(0,0,0,.18)}
#logos .link{height:14px;width:0;background:${accent};border-radius:8px;margin:0 18px;box-shadow:0 0 30px ${accent}}
.hasLogos .beat.hook{top:760px}
.onmedia{color:#fff}
.onmedia .words,.onmedia .item,.onmedia #handle{text-shadow:0 4px 28px rgba(0,0,0,.7)}
#scrim{position:absolute;inset:0;background:linear-gradient(180deg,rgba(0,0,0,.45),rgba(0,0,0,.25) 45%,rgba(0,0,0,.55))}
</style></head><body>
${transparent ? '<div id="scrim"></div>' : `<div id="bgimg"></div>${s.backgroundImage ? '<div id="dim"></div>' : '<div id="grad"></div>'}`}
<div id="bar"></div><div id="handle"></div><div id="logos"></div><div id="stage"></div>
<script>
const D = ${JSON.stringify(data)};
if (${transparent} || D.bgImage) document.body.classList.add('onmedia');
const clamp = x => Math.max(0, Math.min(1, x));
const ease = x => 1 - Math.pow(1 - x, 3);
const back = x => { const c1 = 1.70158, c3 = c1 + 1; return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2); };
const stage = document.getElementById('stage');
document.getElementById('handle').textContent = D.handle || '';
if (D.bgImage) { const b = document.getElementById('bgimg'); b.style.backgroundImage = 'url(' + D.bgImage + ')'; }
if (D.logos.length) {
  document.body.classList.add('hasLogos');
  const L = document.getElementById('logos');
  D.logos.forEach((src, i) => {
    if (i) { const l = document.createElement('div'); l.className = 'link'; L.appendChild(l); }
    const im = document.createElement('img'); im.onerror = () => { im.style.display = 'none'; L.querySelectorAll('.link').forEach(l => l.style.display = 'none'); }; im.src = src; L.appendChild(im);
  });
}
const els = D.beats.map((b, bi) => {
  const el = document.createElement('div'); el.className = 'beat ' + b.kind; stage.appendChild(el);
  if (b.image) { const im = document.createElement('img'); im.className = 'pic'; im.src = b.image; el.appendChild(im); }
  let num = null;
  if (b.kind === 'stat') { num = document.createElement('div'); num.className = 'num'; el.appendChild(num); }
  const wrap = document.createElement('div'); wrap.className = 'words'; el.appendChild(wrap);
  const ws = b.words.map(x => { const s = document.createElement('span'); s.className = 'w' + (x.accent ? ' a' : ''); s.textContent = x.w;
    if (x.accent) { const h = document.createElement('i'); h.className = 'hl'; s.appendChild(h); } wrap.appendChild(s); return s; });
  let items = [];
  if (b.items && b.items.length) { const box = document.createElement('div'); box.className = 'items'; el.appendChild(box);
    items = b.items.map((t, j) => { const it = document.createElement('div'); it.className = 'item'; it.innerHTML = '<span class="tick">' + (j + 1) + '</span><span></span>'; it.lastChild.textContent = t; box.appendChild(it); return it; }); }
  let pill = null, arrow = null;
  if (b.kind === 'cta' && b.keyword) { pill = document.createElement('div'); pill.className = 'pill'; pill.textContent = b.keyword; el.appendChild(pill);
    arrow = document.createElement('div'); arrow.className = 'arrow'; arrow.textContent = '\\u{1F447}'; el.appendChild(arrow); }
  return { el, ws, items, num, pill, arrow, pic: el.querySelector('.pic') };
});
window.seek = (t) => {
  document.getElementById('bar').style.width = (100 * clamp(t / D.total)) + '%';
  const bgi = document.getElementById('bgimg'); if (bgi) bgi.style.transform = 'scale(' + (1 + 0.1 * t / D.total) + ')';
  if (D.logos.length) {
    const hook = D.beats[0]; const p = clamp((t + 0.2) / 0.45); const out = clamp((t - hook.start - hook.dur) / 0.3);
    const L = document.getElementById('logos'); L.style.opacity = 1 - out;
    L.querySelectorAll('img').forEach((im, i) => { const q = clamp((t + 0.2 - i * 0.12) / 0.4); im.style.transform = 'scale(' + (0.5 + 0.5 * back(q)) + ') rotate(' + ((1 - ease(q)) * (i ? 12 : -12)) + 'deg)'; im.style.opacity = clamp(q * 2); });
    L.querySelectorAll('.link').forEach(l => { l.style.width = (140 * ease(clamp((t - 0.15) / 0.5))) + 'px'; });
  }
  D.beats.forEach((b, i) => {
    const e = els[i]; const local = t - b.start;
    const on = local >= -0.05 && local < b.dur + 0.3;
    if (!on) { e.el.style.opacity = 0; return; }
    const out = clamp((local - b.dur) / 0.3); const inn = i === 0 ? 1 : clamp((local + 0.05) / 0.2);
    e.el.style.opacity = Math.min(inn, 1 - out);
    e.el.style.transform = 'translateY(' + (-60 * ease(out)) + 'px)';
    const lead = i === 0 ? 0.14 : 0;  // frame 0 is never still
    e.ws.forEach((w, k) => { const p = clamp((local + lead - b.t0 - k * b.wi) / 0.22);
      w.style.opacity = clamp(p * 3); w.style.transform = 'translateY(' + ((1 - ease(p)) * 34) + 'px) scale(' + (1.35 - 0.35 * back(p)) + ')';
      const h = w.querySelector('.hl'); if (h) h.style.transform = 'scaleX(' + ease(clamp((local + lead - b.t0 - k * b.wi - 0.16) / 0.25)) + ')'; });
    if (e.num) { const p = ease(clamp((local - 0.15) / 1.3)); const v = b.number * p;
      e.num.textContent = (b.prefix || '') + (Number.isInteger(b.number) ? Math.round(v).toLocaleString('en-IN') : v.toFixed(1)) + (b.suffix || ''); e.num.style.transform = 'scale(' + (0.85 + 0.15 * back(clamp(local / 0.4))) + ')'; }
    e.items.forEach((it, j) => { const p = clamp((local - b.t0 - b.words.length * b.wi - 0.2 - j * b.ii) / 0.3);
      it.style.opacity = p; it.style.transform = 'translateX(' + (-70 * (1 - ease(p))) + 'px)'; });
    if (e.pill) { const p = clamp((local - b.words.length * b.wi - 0.1) / 0.3); e.pill.style.opacity = p; e.pill.style.transform = 'scale(' + ((0.6 + 0.4 * back(p)) * (1 + 0.035 * Math.sin(local * 6))) + ')'; }
    if (e.arrow) { e.arrow.style.opacity = clamp((local - 0.5) / 0.3); e.arrow.style.transform = 'translateY(' + (14 * Math.sin(local * 8)) + 'px)'; }
    if (e.pic) { const p = clamp(local / 0.4); e.pic.style.opacity = p; e.pic.style.transform = 'scale(' + (0.9 + 0.1 * ease(p)) + ')'; }
  });
};
window.seek(0);
</script></body></html>`;
}

// ---------- jobs ----------

export interface RenderJob {
  id: string;
  status: "queued" | "rendering" | "done" | "failed";
  progress: number;
  spec: ReelSpec | Record<string, unknown>;
  kind?: "reel" | "broll";
  file?: string;
  cover?: string;
  preview?: string;
  publicUrl?: string;
  coverUrl?: string;
  seconds?: number;
  error?: string;
  startedAt: string;
  finishedAt?: string;
}

const jobs = new Map<string, RenderJob>();
let chain: Promise<unknown> = Promise.resolve(); // one render at a time, small servers stay healthy

export function getJob(id: string) {
  const j = jobs.get(id);
  if (j) return j;
  const meta = path.join(config.dataDir, "renders", id, "job.json");
  return fs.existsSync(meta) ? (JSON.parse(fs.readFileSync(meta, "utf8")) as RenderJob) : undefined;
}

export function startReel(spec: ReelSpec): RenderJob {
  if (!spec.beats?.length) throw new Error("Add at least one beat.");
  const job: RenderJob = { id: newId("reel"), status: "queued", progress: 0, spec, startedAt: new Date().toISOString() };
  return queueRender(job, renderReel);
}

/** Puts any render on the shared one-at-a-time queue, so getJob / waitForJob / render_status see it. */
export function queueRender(job: RenderJob, fn: (job: RenderJob) => Promise<void>) {
  jobs.set(job.id, job);
  chain = chain.then(() => fn(job)).catch(() => undefined);
  return job;
}

export function publishRendered(file: string, job: RenderJob) {
  return publish(file, job);
}

function publish(file: string, job: RenderJob) {
  if (!config.publicBaseUrl) return undefined;
  const name = `${job.id}-${path.basename(file)}`;
  fs.copyFileSync(file, path.join(config.dataDir, "media", name));
  return `${config.publicBaseUrl}/media/${name}`;
}

async function renderReel(job: RenderJob) {
  const s = job.spec as ReelSpec;
  const dir = path.join(config.dataDir, "renders", job.id);
  fs.mkdirSync(dir, { recursive: true });
  const save = () => fs.writeFileSync(path.join(dir, "job.json"), JSON.stringify(job, null, 1));
  job.status = "rendering";
  save();
  let browser: any;
  try {
    // Audio first: a voiceover sets the pace of the whole reel.
    const voice = s.voiceover ? await toLocalFile(s.voiceover, dir, "voice") : undefined;
    const music = s.music ? await toLocalFile(s.music, dir, "music") : undefined;
    const bgVideo = s.backgroundVideo ? await toLocalFile(s.backgroundVideo, dir, "bg") : undefined;

    const beats = s.beats.slice(0, 20).map((b, i) => ({
      kind: b.kind || (i === 0 ? "hook" : i === s.beats.length - 1 && /comment|dm|link|follow|save/i.test(b.text || "") ? "cta" : "point"),
      ...b,
    }));
    let durs = beats.map((b) => b.seconds ?? defaultSeconds(b));
    const natural = durs.reduce((a, b) => a + b, 0);
    if (voice) {
      const vd = await duration(voice);
      if (vd > 1) durs = durs.map((d) => (d * (vd + 0.6)) / natural);
    }
    let t = 0;
    const timeline = beats.map((b, i) => {
      const ws = parseWords(b.text);
      const dur = durs[i];
      const keyword = b.kind === "cta" ? b.keyword || (b.text || "").match(/\b([A-Z]{3,})\b/)?.[1] : undefined;
      const wordWindow = Math.min(dur * 0.55, 0.36 * ws.length);
      const out = {
        kind: b.kind,
        words: ws,
        start: t,
        dur,
        t0: 0,
        wi: ws.length ? Math.max(0.12, wordWindow / ws.length) : 0.3,
        ii: b.items?.length ? Math.min(0.85, (dur * 0.6) / b.items.length) : 0.8,
        items: b.items,
        number: b.number ?? 0,
        prefix: b.prefix,
        suffix: b.suffix,
        keyword: keyword ? `Comment ${keyword}` : undefined,
        image: undefined as string | undefined,
        src: b.image,
      };
      t += dur;
      return out;
    });
    const total = Math.min(t, 90);
    for (const b of timeline) if (b.src) b.image = await toDataUri(b.src);
    const logos = await Promise.all((s.logos || []).slice(0, 3).map(toDataUri));
    const bgImage = s.backgroundImage && !bgVideo ? await toDataUri(s.backgroundImage) : undefined;
    const data = { beats: timeline.map(({ src, ...b }) => b), total, handle: s.handle, logos, bgImage };

    let pw: any;
    try {
      pw = await import("playwright" as string);
    } catch {
      throw new Error("Rendering needs Playwright. Run: npm install playwright && npx playwright install chromium");
    }
    const exe = process.env.CHROMIUM_PATH;
    browser = await pw.chromium.launch(exe ? { executablePath: exe } : {});
    const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
    await page.setContent(pageHtml(data, s, !!bgVideo), { waitUntil: "networkidle" });
    await page.evaluate("document.fonts.ready");

    const frames = Math.round(total * FPS);
    const silent = path.join(dir, "silent.mp4");
    const shotType = bgVideo ? "png" : "jpeg";
    const videoArgs = bgVideo
      ? [
          "-stream_loop", "-1", "-i", bgVideo,
          "-f", "image2pipe", "-framerate", String(FPS), "-i", "-",
          "-filter_complex",
          `[0:v]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},setsar=1,fps=${FPS},eq=brightness=-0.18:saturation=0.9[bg];[bg][1:v]overlay=0:0:shortest=1[v]`,
          "-map", "[v]",
        ]
      : ["-f", "image2pipe", "-framerate", String(FPS), "-i", "-"];
    await run(
      "ffmpeg",
      ["-y", "-loglevel", "error", ...videoArgs, "-frames:v", String(frames), "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-r", String(FPS), silent],
      async (stdin) => {
        for (let f = 0; f < frames; f++) {
          const sec = f / FPS;
          await page.evaluate(`window.seek(${sec})`);
          const buf: Buffer = await page.screenshot(shotType === "png" ? { type: "png", omitBackground: true } : { type: "jpeg", quality: 88 });
          if (!stdin.write(buf)) await new Promise((r) => stdin.once("drain", r));
          job.progress = Math.round((f / frames) * 90);
        }
      },
    );

    // Cover = the hook, fully built; preview = mid-reel.
    const cover = path.join(dir, "cover.jpg");
    await page.evaluate(`window.seek(${Math.min(timeline[0].dur * 0.8, total - 0.1)})`);
    await page.screenshot({ path: cover, type: "jpeg", quality: 90 });
    await browser.close();
    browser = undefined;

    // Audio: voice at full volume, music underneath (fades out), or a silent track Instagram accepts.
    const file = path.join(dir, "reel.mp4");
    const mv = s.musicVolume ?? (voice ? 0.12 : 0.6);
    const inputs = ["-i", silent];
    const filters: string[] = [];
    let n = 1;
    let mix = "";
    if (voice) { inputs.push("-i", voice); filters.push(`[${n}:a]aresample=48000,apad[va]`); mix += "[va]"; n++; }
    if (music) {
      inputs.push("-stream_loop", "-1", "-i", music);
      filters.push(`[${n}:a]aresample=48000,volume=${mv},afade=t=out:st=${Math.max(0, total - 1.2)}:d=1.2[ma]`);
      mix += "[ma]";
      n++;
    }
    const args = ["-y", "-loglevel", "error", ...inputs];
    if (mix) {
      const count = mix.split("][").length;
      const fc = [...filters, count > 1 ? `${mix}amix=inputs=${count}:duration=longest:normalize=0[a]` : `${mix}anull[a]`].join(";");
      args.push("-filter_complex", fc, "-map", "0:v", "-map", "[a]");
    } else {
      args.push("-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-map", "0:v", "-map", "1:a");
    }
    args.push("-t", total.toFixed(2), "-c:v", "copy", "-c:a", "aac", "-b:a", "160k", "-ar", "48000", "-movflags", "+faststart", file);
    await run("ffmpeg", args);
    fs.rmSync(silent, { force: true });

    job.file = file;
    job.cover = cover;
    job.seconds = Math.round(total * 10) / 10;
    job.publicUrl = publish(file, job);
    job.coverUrl = publish(cover, job);
    job.status = "done";
    job.progress = 100;
  } catch (e: any) {
    job.status = "failed";
    job.error = e.message;
  } finally {
    if (browser) await browser.close().catch(() => undefined);
    job.finishedAt = new Date().toISOString();
    save();
  }
}

export async function waitForJob(id: string, maxSec: number) {
  const end = Date.now() + maxSec * 1000;
  while (Date.now() < end) {
    const j = getJob(id);
    if (!j || j.status === "done" || j.status === "failed") return j;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return getJob(id);
}
