/**
 * B-roll library: see many clips at once (contact sheets from Drive thumbnails), tag them by mood
 * and topic, and pick footage by tag for B-roll reels and trial batches.
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { db, save } from "./store.js";
import { clipKey, clipUsage } from "./broll.js";
import { readBytes } from "./media.js";
import { run } from "./reel.js";

export interface LibraryClip {
  source: string;
  tags: string[];
  note?: string;
  skip?: boolean; // never use (blurry, private moment, off-brand)
  faces?: boolean;
  taggedAt: string;
}

function lib() {
  const d = db() as any;
  d.brollLibrary ||= {};
  return d.brollLibrary as Record<string, LibraryClip>;
}

function driveId(url: string) {
  return url.match(/drive\.google\.com\/(?:file\/d\/|open\?id=|uc\?(?:.*&)?id=)([\w-]{10,})/)?.[1];
}

/** One still per clip: Drive's own thumbnail when it has one, else a frame from the video. */
async function still(source: string, dir: string, i: number): Promise<string | undefined> {
  const id = driveId(source);
  if (id) {
    try {
      const res = await fetch(`https://drive.google.com/thumbnail?id=${id}&sz=w400`, { redirect: "follow" });
      const ct = res.headers.get("content-type") || "";
      if (res.ok && ct.startsWith("image/")) {
        const p = path.join(dir, `t${i}.jpg`);
        fs.writeFileSync(p, Buffer.from(await res.arrayBuffer()));
        return p;
      }
    } catch {
      /* fall back to the video */
    }
  }
  try {
    const f = await readBytes(source);
    const v = path.join(dir, `v${i}${path.extname(f.filename) || ".mp4"}`);
    fs.writeFileSync(v, f.bytes);
    const p = path.join(dir, `t${i}.jpg`);
    await run("ffmpeg", ["-y", "-loglevel", "error", "-ss", "1", "-i", v, "-frames:v", "1", "-vf", "scale=400:-2", p]);
    fs.rmSync(v, { force: true });
    return fs.existsSync(p) ? p : undefined;
  } catch {
    return undefined;
  }
}

/** A numbered grid of stills, so many clips can be judged in one look. */
export async function contactSheet(clips: string[], columns = 6) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheet-"));
  try {
    const stills: (string | undefined)[] = [];
    const queue = clips.map((c, i) => ({ c, i }));
    // A few at a time: thumbnails are small, but fallbacks download whole videos.
    await Promise.all(
      Array.from({ length: 6 }, async () => {
        for (let job = queue.shift(); job; job = queue.shift()) stills[job.i] = await still(job.c, dir, job.i);
      }),
    );
    const tiles = clips
      .map((c, i) => {
        const s = stills[i];
        const img = s ? `<img src="data:image/jpeg;base64,${fs.readFileSync(s).toString("base64")}">` : `<div class="none">no preview</div>`;
        const t = lib()[clipKey(c)];
        const tag = t ? (t.skip ? "SKIP" : t.tags.slice(0, 3).join(", ")) : "";
        const used = clipUsage(c).count;
        return `<div class="tile">${img}<div class="n">${i + 1}</div>${tag || used ? `<div class="tag">${tag}${used ? ` · used ${used}` : ""}</div>` : ""}</div>`;
      })
      .join("");
    const html = `<!doctype html><html><head><style>
body{margin:0;background:#211B18;font-family:Inter,system-ui,sans-serif}
.grid{display:grid;grid-template-columns:repeat(${columns},200px);gap:6px;padding:6px}
.tile{position:relative;width:200px;height:300px;background:#4A403A;overflow:hidden;border-radius:6px}
.tile img{width:100%;height:100%;object-fit:cover}
.none{color:#FCF8F1;padding:20px;font-size:14px}
.n{position:absolute;left:6px;top:6px;background:#FFD700;color:#211B18;font-weight:900;font-size:22px;padding:2px 10px;border-radius:14px}
.tag{position:absolute;left:0;right:0;bottom:0;background:rgba(33,27,24,.8);color:#FCF8F1;font-size:12px;padding:4px 6px}
</style></head><body><div class="grid">${tiles}</div></body></html>`;
    const pw: any = await import("playwright" as string);
    const exe = process.env.CHROMIUM_PATH;
    const browser = await pw.chromium.launch(exe ? { executablePath: exe } : {});
    try {
      const rows = Math.ceil(clips.length / columns);
      const page = await browser.newPage({ viewport: { width: columns * 206 + 6, height: rows * 306 + 6 } });
      await page.setContent(html, { waitUntil: "load" });
      const png = await page.screenshot({ type: "jpeg", quality: 70, fullPage: true });
      return { image: Buffer.from(png).toString("base64"), missing: clips.filter((_, i) => !stills[i]) };
    } finally {
      await browser.close().catch(() => undefined);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function tagClips(items: { clip: string; tags?: string[]; note?: string; skip?: boolean; faces?: boolean }[]) {
  const l = lib();
  for (const it of items) {
    const k = clipKey(it.clip);
    const cur = l[k];
    l[k] = {
      source: it.clip,
      tags: (it.tags ?? cur?.tags ?? []).map((t) => t.toLowerCase().trim()).filter(Boolean),
      note: it.note ?? cur?.note,
      skip: it.skip ?? cur?.skip,
      faces: it.faces ?? cur?.faces,
      taggedAt: new Date().toISOString(),
    };
  }
  save();
  return { tagged: items.length, libraryClips: Object.keys(l).length };
}

export function listLibrary(tags?: string[], includeSkipped = false, limit = 200) {
  const want = (tags || []).map((t) => t.toLowerCase());
  const all = Object.values(lib())
    .filter((c) => includeSkipped || !c.skip)
    .filter((c) => !want.length || c.tags.some((t) => want.includes(t)))
    .map((c) => ({ ...c, used: clipUsage(c.source).count }))
    .sort((a, b) => a.used - b.used);
  const tagCounts: Record<string, number> = {};
  for (const c of Object.values(lib())) if (!c.skip) for (const t of c.tags) tagCounts[t] = (tagCounts[t] || 0) + 1;
  return { total: all.length, tagCounts, clips: all.slice(0, limit) };
}

/** Clip links for a set of tags, least used first. */
export function poolByTags(tags: string[]) {
  return listLibrary(tags, false, 1000).clips.map((c) => c.source);
}
