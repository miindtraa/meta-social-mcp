import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { config } from "./config.js";
import { graphGet, graphUpload } from "./graph.js";
import type { Account } from "./accounts.js";
import type { MediaItem } from "./store.js";

const VIDEO_EXT = new Set([".mp4", ".mov", ".m4v", ".webm"]);
const IMAGE_EXT = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif"]);

const MIME: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
};

export function isUrl(s: string) {
  return /^https?:\/\//i.test(s);
}

function driveId(url: string) {
  const m = url.match(/drive\.google\.com\/(?:file\/d\/|open\?id=|uc\?(?:.*&)?id=)([\w-]{10,})/);
  return m?.[1];
}

// Converts share links to direct-download links where possible.
export function directUrl(url: string): { url: string; needsRehost: boolean } {
  const id = driveId(url);
  if (id) return { url: `https://drive.usercontent.google.com/download?id=${id}&export=download&confirm=t`, needsRehost: true };
  if (/dropbox\.com\//.test(url)) {
    const u = new URL(url);
    u.searchParams.set("dl", "1");
    return { url: u.toString(), needsRehost: true };
  }
  return { url, needsRehost: false };
}

function extOf(s: string) {
  try {
    return path.extname(isUrl(s) ? new URL(s).pathname : s).toLowerCase();
  } catch {
    return "";
  }
}

export async function detectKind(item: MediaItem): Promise<"image" | "video"> {
  if (item.kind) return item.kind;
  const ext = extOf(item.source);
  if (VIDEO_EXT.has(ext)) return "video";
  if (IMAGE_EXT.has(ext)) return "image";
  if (isUrl(item.source)) {
    try {
      const res = await fetch(directUrl(item.source).url, { method: "HEAD", redirect: "follow" });
      const ct = res.headers.get("content-type") || "";
      if (ct.startsWith("video/")) return "video";
    } catch {
      /* fall through */
    }
  }
  return "image";
}

export async function readBytes(source: string): Promise<{ bytes: Buffer; mime: string; filename: string }> {
  if (isUrl(source)) {
    const { url } = directUrl(source);
    const res = await fetch(url, { redirect: "follow" });
    if (!res.ok) throw new Error(`Could not download ${source} (HTTP ${res.status})`);
    const ct = res.headers.get("content-type") || "";
    if (ct.includes("text/html")) {
      throw new Error(`${source} returned a web page, not a file. Make the file public ("Anyone with the link") or use a direct link.`);
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    const ext = extOf(url) || (ct.startsWith("video/") ? ".mp4" : ".jpg");
    return { bytes, mime: ct || MIME[ext] || "application/octet-stream", filename: `upload${ext}` };
  }
  const p = path.resolve(source.replace(/^file:\/\//, ""));
  // On a hosted server, only files the connector itself made (e.g. rendered slides) may be read.
  if (config.transport === "http" && !p.startsWith(config.dataDir + path.sep)) {
    throw new Error("On the hosted server, use a link (Google Drive, Dropbox, Canva export) instead of a file path.");
  }
  if (!fs.existsSync(p)) throw new Error(`File not found: ${p}`);
  const ext = extOf(p);
  return { bytes: fs.readFileSync(p), mime: MIME[ext] || "application/octet-stream", filename: path.basename(p) };
}

// Saves bytes into DATA_DIR/media so the HTTP server can serve them publicly.
export function hostLocally(bytes: Buffer, ext: string): string | null {
  if (!config.publicBaseUrl) return null;
  const name = `${crypto.randomBytes(12).toString("hex")}${ext}`;
  fs.writeFileSync(path.join(config.dataDir, "media", name), bytes);
  return `${config.publicBaseUrl}/media/${name}`;
}

/**
 * Instagram fetches images from a public URL. For local files or share links we either
 * serve them from this server (PUBLIC_BASE_URL) or upload them to the Facebook Page as an
 * unpublished photo and hand Instagram that CDN URL. No third-party hosting needed.
 * Instagram only accepts JPEG. Non-JPEG images go through the Page upload, which converts them.
 */
const NON_JPEG = new Set([".png", ".webp", ".gif", ".heic", ".avif", ".bmp"]);

export async function publicImageUrl(source: string, acc: Account): Promise<string> {
  if (isUrl(source)) {
    const d = directUrl(source);
    if (!d.needsRehost && !NON_JPEG.has(extOf(d.url))) return d.url;
  }
  const file = await readBytes(source);
  const isJpeg = file.bytes[0] === 0xff && file.bytes[1] === 0xd8;
  const hosted = isJpeg ? hostLocally(file.bytes, ".jpg") : null;
  if (hosted) return hosted;
  const up = await graphUpload(
    `${acc.pageId}/photos`,
    { published: false },
    { bytes: file.bytes, filename: file.filename, mime: file.mime },
    acc.pageToken,
  );
  const photo = await graphGet(up.id, { fields: "images" }, acc.pageToken);
  const best = (photo.images || []).sort((a: any, b: any) => b.width - a.width)[0];
  if (!best?.source) throw new Error("Could not get a public URL for the uploaded image.");
  return best.source;
}

/** Video: a direct URL is passed through; anything else is uploaded as bytes. */
export async function videoInput(source: string): Promise<{ url?: string; bytes?: Buffer }> {
  if (isUrl(source)) {
    const d = directUrl(source);
    if (!d.needsRehost) return { url: d.url };
  }
  const file = await readBytes(source);
  // Prefer handing Instagram a public video_url. With upload_type=resumable Instagram accepted
  // trial_params and audio_configuration without an error but ignored both: the 1 and 2 Dec 2026
  // trial reels landed on the grid as normal reels with "Original audio". Meta documents both
  // parameters on the video_url flow. Resumable stays as the fallback when there is no public host.
  const hosted = hostLocally(file.bytes, path.extname(file.filename) || ".mp4");
  if (hosted) return { url: hosted };
  return { bytes: file.bytes };
}
