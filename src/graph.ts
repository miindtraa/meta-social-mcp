import crypto from "node:crypto";
import { config, graphBase } from "./config.js";

export class GraphError extends Error {
  constructor(
    message: string,
    public status: number,
    public code?: number,
    public subcode?: number,
    public fbtraceId?: string,
  ) {
    super(message);
  }
}

// Plain-language hints for the Meta errors people actually hit.
export function explainGraphError(e: GraphError): string {
  const c = e.code;
  if (c === 190) return "The access token is invalid or expired. Generate a new System User token (see SETUP.md step 5).";
  if (c === 10 || c === 200 || c === 3)
    return "Permission missing. Check the token has the scope this call needs, and that the Page/IG account is assigned to the System User.";
  if (c === 4 || c === 17 || c === 32 || c === 613) return "Rate limit hit. Wait a while and try again.";
  if (c === 9007 || e.subcode === 2207027) return "Media is still processing. Try again in a minute.";
  if (c === 36003) return "Aspect ratio not accepted by Instagram. Feed images need 4:5 to 1.91:1.";
  if (e.subcode === 2207026) return "Video format not accepted. Use MP4 (H.264, AAC), 3-90 s for Reels, max 1 GB.";
  if (e.subcode === 2534022) return "The 24-hour messaging window has closed (or 7 days for comment private replies).";
  if (c === 551 || e.subcode === 1545041) return "This person cannot receive messages from this account right now.";
  if (e.subcode === 2207042) return "Instagram publishing limit reached for the last 24 hours.";
  if (e.subcode === 2534084)
    return "Instagram only lists DM threads with people who have a role on the app until instagram_manage_messages has Advanced Access (App Review). SuperProfile Auto-DM keeps handling automated DMs meanwhile.";
  return "";
}

function proof(token: string) {
  if (!config.appSecret) return undefined;
  return crypto.createHmac("sha256", config.appSecret).update(token).digest("hex");
}

type Params = Record<string, unknown>;

function encodeParams(params: Params, token: string) {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    sp.set(k, typeof v === "object" ? JSON.stringify(v) : String(v));
  }
  sp.set("access_token", token);
  const p = proof(token);
  if (p) sp.set("appsecret_proof", p);
  return sp;
}

async function parse(res: Response) {
  const text = await res.text();
  let json: any;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  if (!res.ok || json?.error) {
    const err = json?.error || {};
    const msg = err.error_user_msg || err.message || `HTTP ${res.status}`;
    throw new GraphError(msg, res.status, err.code, err.error_subcode, err.fbtrace_id);
  }
  return json;
}

export async function graphGet(path: string, params: Params = {}, token = config.accessToken) {
  const url = path.startsWith("http") ? new URL(path) : new URL(`${graphBase()}/${path.replace(/^\//, "")}`);
  const sp = encodeParams(params, token);
  if (path.startsWith("http")) {
    // paging.next URLs already carry the token and query
    return parse(await fetch(url));
  }
  url.search = sp.toString();
  return parse(await fetch(url));
}

export async function graphPost(path: string, params: Params = {}, token = config.accessToken) {
  const url = `${graphBase()}/${path.replace(/^\//, "")}`;
  const body = encodeParams(params, token);
  return parse(await fetch(url, { method: "POST", body }));
}

export async function graphDelete(path: string, params: Params = {}, token = config.accessToken) {
  const url = new URL(`${graphBase()}/${path.replace(/^\//, "")}`);
  url.search = encodeParams(params, token).toString();
  return parse(await fetch(url, { method: "DELETE" }));
}

// Multipart upload for Facebook photos/videos from raw bytes.
export async function graphUpload(
  path: string,
  params: Params,
  file: { bytes: Buffer; filename: string; mime: string; field?: string },
  token = config.accessToken,
) {
  const url = `${graphBase()}/${path.replace(/^\//, "")}`;
  const form = new FormData();
  for (const [k, v] of encodeParams(params, token)) form.set(k, v);
  form.set(file.field || "source", new Blob([new Uint8Array(file.bytes)], { type: file.mime }), file.filename);
  return parse(await fetch(url, { method: "POST", body: form }));
}

// Follows paging.next until `max` items are collected.
export async function graphAll(path: string, params: Params = {}, max = 100, token = config.accessToken) {
  const out: any[] = [];
  let page = await graphGet(path, params, token);
  while (true) {
    out.push(...(page.data || []));
    if (out.length >= max || !page.paging?.next) break;
    page = await graphGet(page.paging.next, {}, token);
  }
  return out.slice(0, max);
}

// Raw upload to Meta's resumable upload host (Instagram + Facebook Reels).
export async function ruploadBytes(uri: string, bytes: Buffer, token: string, authScheme = "OAuth") {
  const res = await fetch(uri, {
    method: "POST",
    headers: {
      Authorization: `${authScheme} ${token}`,
      offset: "0",
      file_size: String(bytes.length),
      "Content-Type": "application/octet-stream",
    },
    body: new Uint8Array(bytes),
  });
  return parse(res);
}

export async function ruploadUrl(uri: string, fileUrl: string, token: string) {
  const res = await fetch(uri, {
    method: "POST",
    headers: { Authorization: `OAuth ${token}`, file_url: fileUrl },
  });
  return parse(res);
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
