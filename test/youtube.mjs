// YouTube tests: the real server over HTTP against a fake Google (sign-in, upload, Data API, Analytics).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "msm-yt-"));
const long = path.join(tmp, "long.mp4");
const short = path.join(tmp, "short.mp4");
execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=640x360:d=40:r=10", "-b:v", "400k", "-c:v", "libx264", "-pix_fmt", "yuv420p", long]);
execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=360x640:d=5:r=10", "-c:v", "libx264", "-pix_fmt", "yuv420p", short]);
const webp = path.join(tmp, "t.webp");
execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=orange:s=1280x720", "-frames:v", "1", webp]);

// ---------- fake Google ----------
const calls = [];
const videos = new Map();
const sessions = new Map();
const playlists = [{ id: "PL1", snippet: { title: "NQH Basics", description: "d" }, status: { privacyStatus: "public" }, contentDetails: { itemCount: 0 } }];
const items = [];
const threads = [];
let hang = false; // stop answering mid-upload, to act out a crash
let processing = 1;
let thumbFail = false;
let base;
const google = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const raw = Buffer.concat(chunks);
    const u = new URL(req.url, base);
    const p = u.pathname;
    const q = Object.fromEntries(u.searchParams);
    const type = req.headers["content-type"] || "";
    const body = type.includes("application/json") ? JSON.parse(raw.toString()) : raw;
    calls.push({ method: req.method, path: p, q, body, headers: req.headers });
    const send = (code, j, h = {}) => {
      res.writeHead(code, { "Content-Type": "application/json", ...h });
      res.end(typeof j === "string" || Buffer.isBuffer(j) ? j : JSON.stringify(j));
    };
    if (p === "/long.mp4" || p === "/short.mp4") return send(200, fs.readFileSync(path.join(tmp, p)), { "Content-Type": "video/mp4", "Content-Length": fs.statSync(path.join(tmp, p)).size });
    if (p === "/private.mp4") return send(200, "<html>Sign in</html>", { "Content-Type": "text/html" });
    if (p === "/t.webp") return send(200, fs.readFileSync(webp), { "Content-Type": "image/webp" });
    if (p === "/token") {
      const f = new URLSearchParams(raw.toString());
      if (f.get("client_secret") !== "GOCSPX-test") return send(401, { error: "invalid_client" });
      return send(200, { access_token: "ya29.live", expires_in: 3600, ...(f.get("grant_type") === "authorization_code" ? { refresh_token: "1//r", scope: "https://www.googleapis.com/auth/youtube.force-ssl https://www.googleapis.com/auth/yt-analytics.readonly" } : {}) });
    }
    if (req.headers.authorization !== "Bearer ya29.live") return send(401, { error: { message: "bad token", errors: [{ reason: "authError" }] } });

    if (p === "/upload/youtube/v3/videos" && req.method === "POST") {
      const sid = `s${sessions.size + 1}`;
      sessions.set(sid, { meta: body, size: Number(req.headers["x-upload-content-length"]), got: Buffer.alloc(0) });
      return send(200, "", { Location: `${base}/session/${sid}?upload_id=abc` });
    }
    if (p.startsWith("/session/")) {
      const s = sessions.get(p.split("/")[2]);
      const range = req.headers["content-range"];
      if (!range.startsWith("bytes */")) {
        const start = Number(range.match(/bytes (\d+)-/)[1]);
        if (hang && start > 0) return; // never answer
        assert.equal(start, s.got.length, "chunks arrive in order");
        s.got = Buffer.concat([s.got, raw]);
      }
      if (s.got.length < s.size) return send(308, "", s.got.length ? { Range: `bytes=0-${s.got.length - 1}` } : {});
      if (!s.id) {
        s.id = `vid${String(videos.size + 1).padStart(8, "0")}`;
        videos.set(s.id, { id: s.id, snippet: { ...s.meta.snippet }, status: { ...s.meta.status, embeddable: true, publicStatsViewable: true, license: "youtube" }, contentDetails: { duration: "PT40S" }, statistics: { viewCount: "5" }, processingDetails: { processingStatus: "succeeded" } });
      }
      return send(200, videos.get(s.id));
    }
    if (p === "/upload/youtube/v3/thumbnails/set") return thumbFail ? send(403, { error: { message: "no", errors: [{ reason: "forbidden" }] } }) : send(200, { items: [{}] });
    if (p === "/upload/youtube/v3/captions") return send(200, { id: "cap1" });
    const r = p.replace("/youtube/v3/", "");
    if (r === "channels") return send(200, { items: [{ id: "UCme", snippet: { title: "Miindtraa", customUrl: "@miindtraa" }, statistics: { subscriberCount: "900", videoCount: "3" }, contentDetails: { relatedPlaylists: { uploads: "UU1" } } }] });
    if (r === "videos" && req.method === "GET") {
      const list = q.id.split(",").map((i) => videos.get(i)).filter(Boolean).map((v) => ({ ...v, processingDetails: { processingStatus: processing-- > 0 ? "processing" : "succeeded" } }));
      return send(200, { items: list });
    }
    if (r === "videos" && req.method === "PUT") {
      const v = videos.get(body.id);
      for (const k of q.part.split(",")) v[k] = body[k]; // like YouTube: whatever is missing is wiped
      return send(200, v);
    }
    if (r === "playlists" && req.method === "GET") return send(200, { items: q.id ? playlists.filter((x) => x.id === q.id) : playlists });
    if (r === "playlists" && req.method === "POST") {
      const pl = { id: `PL${playlists.length + 1}`, ...body, contentDetails: { itemCount: 0 } };
      playlists.push(pl);
      return send(200, pl);
    }
    if (r === "playlistItems" && req.method === "GET") {
      if (q.playlistId === "UU1") return send(200, { items: [...videos.keys()].map((videoId) => ({ contentDetails: { videoId } })) });
      return send(200, { items: items.filter((i) => i.snippet.playlistId === q.playlistId && (!q.videoId || i.snippet.resourceId.videoId === q.videoId)) });
    }
    if (r === "playlistItems" && req.method === "POST") return items.push({ id: `I${items.length}`, ...body }), send(200, {});
    if (r === "playlistItems" && req.method === "DELETE") return items.splice(items.findIndex((i) => i.id === q.id), 1), res.writeHead(204).end();
    if (r === "captions") return send(200, { items: [{ id: "asr1", snippet: { trackKind: "asr", language: "en", name: "" } }] });
    if (r === "captions/asr1") return send(200, "1\n00:00:00,000 --> 00:00:02,000\nHello\n");
    if (r === "commentThreads" && req.method === "POST") return threads.push(body), send(200, { id: "T1" });
    if (r === "commentThreads") {
      const c = (id, who, replies = []) => ({ snippet: { videoId: "v", topLevelComment: { id, snippet: { authorDisplayName: who, textOriginal: "hi", authorChannelId: { value: who } } } }, replies: { comments: replies.map((w) => ({ snippet: { authorDisplayName: w, textOriginal: "r", authorChannelId: { value: w } } })) } });
      return send(200, { items: [c("a", "UCx"), c("b", "UCy", ["UCme"]), c("c", "UCme")] });
    }
    if (p === "/v2/reports") return send(200, { columnHeaders: [{ name: "video" }, { name: "views" }], rows: [[[...videos.keys()][0], 5]] });
    send(404, { error: { message: `no route ${req.method} ${p}` } });
  });
});
await new Promise((r) => google.listen(0, "127.0.0.1", r));
base = `http://127.0.0.1:${google.address().port}`;

// ---------- the server ----------
const SECRET = "test-secret-test-secret-test-secret";
const port = 20000 + Math.floor(Math.random() * 20000);
const site = `http://127.0.0.1:${port}`;
let proc, client;
async function start() {
  proc = spawn("node", ["dist/index.js"], {
    env: {
      ...process.env, MCP_TRANSPORT: "http", PORT: String(port), MCP_PATH_SECRET: SECRET, PUBLIC_BASE_URL: site, DATA_DIR: path.join(tmp, "data"), META_ACCESS_TOKEN: "", AUTOPILOT_ENABLED: "false",
      YT_API_HOST: base, YT_ANALYTICS_HOST: base, YT_TOKEN_URL: `${base}/token`, YT_AUTH_URL: `${base}/auth`, YT_CHUNK_BYTES: String(256 * 1024), YT_TICK_MS: "200",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  for (let i = 0; i < 100; i++) {
    if (await fetch(`${site}/health`).then((r) => r.ok, () => false)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  client = new Client({ name: "yt", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${site}/mcp/${SECRET}`)));
}
const stop = async () => {
  await client.close();
  const gone = new Promise((r) => proc.once("exit", r));
  proc.kill("SIGKILL");
  await gone;
};
async function raw(name, args = {}) {
  const r = await client.callTool({ name, arguments: args });
  return { error: !!r.isError, text: r.content[0].text };
}
async function call(name, args) {
  const r = await raw(name, args);
  if (r.error) throw new Error(`${name}: ${r.text}`);
  return JSON.parse(r.text);
}
async function until(fn, what) {
  for (let i = 0; i < 150; i++) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out: ${what}`);
}
let passed = 0;
async function test(label, fn) {
  await fn();
  passed++;
  console.log(`ok  ${label}`);
}
const DESC = "About this video\n\n0:00 Intro\n0:12 The pattern\n0:25 What to do\n\nhttps://miindtraa.com";
const full = {
  title: "Why the pattern keeps returning", description: DESC, tags: ["nqh", "nervous system"], visibility: "scheduled", publish_at: new Date(Date.now() + 864e5).toISOString(),
  playlists: ["nqh basics"], captions: [{ language: "en", srt: "1\n00:00:00,000 --> 00:00:02,000\nHello\n" }], first_comment: "Which pattern is yours?",
  cards: [{ at: "0:20", type: "video", target: "https://youtu.be/abcdefghijk" }], end_screen: { elements: [{ type: "subscribe" }, { type: "best_for_viewer" }] },
};

await start();

await test("every YouTube tool is listed with a usable schema", async () => {
  const { tools } = await client.listTools();
  const mine = tools.filter((t) => t.name.startsWith("youtube_"));
  assert.equal(mine.length, 15);
  assert.ok(mine.every((t) => t.inputSchema.type === "object"));
  assert.equal(mine.find((t) => t.name === "youtube_video_update").inputSchema.properties.video_id.type, "string");
});

await test("before sign-in: says how to connect and refuses to upload", async () => {
  assert.equal((await call("youtube_status")).connected, false);
  assert.match((await raw("youtube_publish", { source: `${base}/long.mp4`, title: "t", description: "d" })).text, /not connected/);
});

await test("setup page needs the private secret; a forged sign-in return is refused", async () => {
  assert.equal((await fetch(`${site}/youtube/setup/wrong`)).status, 404);
  const ok = await fetch(`${site}/youtube/setup/${SECRET}`);
  assert.equal(ok.headers.get("referrer-policy"), "no-referrer");
  assert.match(await ok.text(), /youtube\/callback/);
  const forged = await fetch(`${site}/youtube/callback?code=x&state=forged`);
  assert.equal(forged.status, 400);
});

await test("sign-in connects the channel, works once only, and keeps the key file private", async () => {
  const r = await fetch(`${site}/youtube/setup/${SECRET}`, { method: "POST", redirect: "manual", body: new URLSearchParams({ client_id: "1.apps.googleusercontent.com", client_secret: "GOCSPX-test" }) });
  const to = new URL(r.headers.get("location"));
  assert.equal(to.searchParams.get("access_type"), "offline");
  assert.equal(to.searchParams.get("redirect_uri"), `${site}/youtube/callback`);
  const back = `${site}/youtube/callback?code=abc&state=${to.searchParams.get("state")}`;
  assert.match(await (await fetch(back)).text(), /Miindtraa/);
  assert.equal((await fetch(back)).status, 400);
  assert.equal(fs.statSync(path.join(tmp, "data", "youtube-auth.json")).mode & 0o777, 0o600);
  assert.equal((await call("youtube_status")).channel, "Miindtraa");
});

await test("check_only finds problems and uploads nothing", async () => {
  const r = await call("youtube_publish", { ...full, source: `${base}/long.mp4`, title: "x".repeat(101), playlists: ["Nope"], publish_at: "2030-01-01T10:00:00", check_only: true });
  assert.equal(r.ready, false);
  assert.equal(r.errors.length, 3);
  const good = await call("youtube_publish", { ...full, source: `${base}/long.mp4`, check_only: true });
  assert.deepEqual([good.ready, good.warnings, good.chapters.length], [true, [], 3]);
  assert.equal(sessions.size, 0);
});

let vid, jobId;
await test("server killed mid-upload: the upload resumes and makes exactly one video", async () => {
  hang = true;
  jobId = (await call("youtube_publish", { ...full, source: `${base}/long.mp4` })).jobId;
  await until(() => [...sessions.values()][0]?.got.length > 0 && calls.filter((c) => c.path.startsWith("/session/")).length >= 2, "first chunk");
  await stop();
  hang = false;
  await start();
  const j = await until(async () => {
    const v = await call("youtube_jobs", { job_id: jobId });
    return v.videoId && v.steps.captions === "done" && v;
  }, "upload");
  vid = j.videoId;
  assert.equal(sessions.size, 1);
  assert.equal(videos.size, 1);
  assert.ok([...sessions.values()][0].got.equals(fs.readFileSync(long)), "bytes identical");
  assert.deepEqual(fs.readdirSync(path.join(tmp, "data", "youtube")), [], "working copy removed");
});

await test("scheduled video is private with a publish time, in its playlist, with Studio tasks waiting", async () => {
  const v = videos.get(vid);
  assert.equal(v.status.privacyStatus, "private");
  assert.equal(v.status.publishAt, full.publish_at);
  assert.equal(v.status.selfDeclaredMadeForKids, false);
  assert.equal(items.filter((i) => i.snippet.playlistId === "PL1" && i.snippet.resourceId.videoId === vid).length, 1);
  const j = await call("youtube_jobs", { job_id: jobId });
  assert.deepEqual(j.studioTasks, ["cards", "end_screen"]);
  assert.match(j.steps.comment, /go live/);
  assert.equal(threads.length, 0, "no comment before the video is live");
});

await test("the same file cannot be uploaded twice by accident", async () => {
  assert.match((await raw("youtube_publish", { ...full, source: `${base}/long.mp4` })).text, /already sent/);
});

await test("editing the title keeps everything else", async () => {
  const r = await call("youtube_video_update", { video_id: `https://youtu.be/${vid}`, title: "New title" });
  assert.equal(r.before.title, full.title);
  const v = videos.get(vid);
  assert.equal(v.snippet.title, "New title");
  assert.equal(v.snippet.description, DESC);
  assert.deepEqual(v.snippet.tags, full.tags);
  assert.equal(v.snippet.categoryId, "27");
});

await test("making it public keeps embedding on, then the first comment posts and asks to be pinned", async () => {
  await call("youtube_video_update", { video_id: vid, visibility: "public" });
  assert.equal(videos.get(vid).status.embeddable, true);
  assert.equal(videos.get(vid).status.publicStatsViewable, true);
  await call("youtube_jobs", { job_id: jobId, action: "retry" });
  await until(() => threads.length === 1, "comment");
  const tasks = await until(async () => {
    const t = await call("youtube_studio_tasks");
    return t.some((x) => x.kind === "pin_comment") && t;
  }, "pin task");
  for (const t of tasks) await call("youtube_studio_tasks", { action: "mark", task_id: t.id, status: "done" });
  assert.equal((await call("youtube_studio_tasks")).length, 0);
  assert.equal((await call("youtube_jobs", { job_id: jobId })).status, "done");
});

await test("Short: no cards, related video instead, thumbnail waits for processing and WebP becomes JPEG", async () => {
  processing = 0;
  const { jobId: id } = await call("youtube_publish", { source: `${base}/short.mp4`, title: "Short", description: "d", thumbnail: `${base}/t.webp`, cards: full.cards.map((c) => ({ ...c, at: "0:02" })), related_video: vid });
  const j = await until(async () => {
    const v = await call("youtube_jobs", { job_id: id });
    return v.status === "done" && v;
  }, "short");
  assert.equal(j.isShort, true);
  assert.deepEqual(j.studioTasks, ["related_video"]);
  const t = calls.findLast((c) => c.path.endsWith("thumbnails/set"));
  assert.equal(t.headers["content-type"], "image/jpeg");
  assert.equal(t.body[0], 0xff);
  assert.equal(videos.get(j.videoId).status.privacyStatus, "private", "private unless asked otherwise");
});

await test("a refused thumbnail is reported, not hidden", async () => {
  thumbFail = true;
  const { jobId: id } = await call("youtube_publish", { source: `${base}/long.mp4?v=2`, title: "Again", description: "d", thumbnail: `${base}/t.webp` });
  const j = await until(async () => {
    const v = await call("youtube_jobs", { job_id: id });
    return v.status === "done" && v;
  }, "thumb");
  assert.match(j.error, /thumbnail/);
  assert.match(j.steps.thumbnail, /phone-verified/);
});

await test("an unshared Drive-style link fails with a clear reason", async () => {
  const { jobId: id } = await call("youtube_publish", { source: `${base}/private.mp4`, title: "x", description: "d" });
  const j = await until(async () => {
    const v = await call("youtube_jobs", { job_id: id });
    return v.status === "failed" && v;
  }, "fail");
  assert.match(j.error, /Anyone with the link/);
});

await test("playlists: create, refuse a duplicate name, remove a video", async () => {
  await call("youtube_playlist_save", { title: "Practitioners" });
  assert.match((await raw("youtube_playlist_save", { title: "practitioners" })).text, /already exists/);
  await call("youtube_playlist_edit", { playlist: "Practitioners", action: "add", video_ids: [vid] });
  assert.equal((await call("youtube_playlists", { playlist: "Practitioners" })).length, 1);
  await call("youtube_playlist_edit", { playlist: "Practitioners", action: "remove", video_ids: [vid] });
  assert.equal((await call("youtube_playlists", { playlist: "Practitioners" })).length, 0);
});

await test("captions download, unanswered comments and analytics", async () => {
  assert.match((await call("youtube_captions", { video_id: vid, action: "download" })).srt, /Hello/);
  assert.deepEqual((await call("youtube_comments", { unanswered_only: true })).map((c) => c.id), ["a"]);
  const r = await call("youtube_analytics", { report: "top_videos" });
  assert.equal(r.rows[0].title, "New title");
  assert.equal((await call("youtube_videos")).length, 3);
});

await test("a file sent straight to the server uploads, and the inbox copy is gone afterwards", async () => {
  assert.equal((await fetch(`${site}/youtube/file/wrong`, { method: "PUT", body: "x" })).status, 404);
  const r = await fetch(`${site}/youtube/file/${SECRET}?name=explore.mp4`, { method: "PUT", body: fs.readFileSync(short), headers: { "Content-Type": "application/octet-stream" } });
  const sent = await r.json();
  assert.equal(sent.bytes, fs.statSync(short).size);
  const { jobId: id } = await call("youtube_publish", { source: sent.source, title: "From the laptop", description: "d" });
  const j = await until(async () => {
    const v = await call("youtube_jobs", { job_id: id });
    return v.status === "done" && v;
  }, "inbox upload");
  assert.ok(j.videoId);
  assert.equal(fs.existsSync(sent.source), false);
  assert.deepEqual(fs.readdirSync(path.join(tmp, "data", "youtube")), []);
});

await test("raw API calls cannot delete or leave YouTube's address", async () => {
  assert.ok((await raw("youtube_api_request", { method: "DELETE", resource: "videos", query: { id: vid } })).error);
  assert.ok((await raw("youtube_api_request", { resource: "../../token" })).error);
});

console.log(`\n${passed} YouTube tests passed`);
await stop();
google.closeAllConnections();
google.close();
process.exit(0);
