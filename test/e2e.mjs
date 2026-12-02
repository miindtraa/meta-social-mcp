// End-to-end test: drives the real MCP server over stdio against the mock Graph API.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { startMock } from "./mock-graph.mjs";

// A test reel: three coloured shots (two cuts) with spoken audio when espeak-ng is available.
import { execFileSync } from "node:child_process";
const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), "msm-files-"));
process.env.MOCK_FILES_DIR = filesDir;
const wav = path.join(filesDir, "voice.wav");
let hasSpeech = false;
try {
  execFileSync("espeak-ng", ["-s", "150", "-w", wav, "Your body remembers what your mind forgot. Comment guide for the free scan."]);
  hasSpeech = true;
} catch {
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=f=300:d=6", wav]);
}
execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=540x960:d=2", "-f", "lavfi", "-i", "color=c=blue:s=540x960:d=2", "-f", "lavfi", "-i", "color=c=green:s=540x960:d=2",
  "-i", wav, "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]", "-map", "[v]", "-map", "3:a", "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", path.join(filesDir, "reel.mp4")]);
for (const [name, src] of [["clip1.mp4", "testsrc2=s=1280x720:d=4"], ["clip2.mp4", "mandelbrot=s=480x854"], ["clip3.mp4", "smptebars=s=640x640:d=3"], ["clip4.mp4", "rgbtestsrc=s=720x1280:d=3"]])
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", src, "-t", "4", "-c:v", "libx264", "-pix_fmt", "yuv420p", path.join(filesDir, name)]);
const canTranscribe = hasSpeech && !!process.env.WHISPER_MODEL_DIR;

const mock = await startMock();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "msm-"));
const png = path.join(tmp, "post.png");
fs.writeFileSync(png, Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000201ad5b1d850000000049454e44ae426082", "hex"));
const mp4 = path.join(tmp, "reel.mp4");
fs.writeFileSync(mp4, Buffer.alloc(4096, 7));

const transport = new StdioClientTransport({
  command: "node",
  args: [path.resolve("dist/index.js")],
  env: {
    ...process.env,
    META_GRAPH_HOST: mock.base,
    META_ACCESS_TOKEN: "test-token",
    DATA_DIR: path.join(tmp, "data"),
    AUTOPILOT_ENABLED: "false",
    PUBLISH_WAIT_SEC: "20",
    TIMEZONE: "Asia/Kolkata",
    ALLOW_PRIVATE_FETCH: "1",
  },
  stderr: "pipe",
});
const client = new Client({ name: "e2e", version: "1" });
await client.connect(transport);

let passed = 0;
async function call(name, args = {}) {
  const r = await client.callTool({ name, arguments: args });
  const text = r.content.find((c) => c.type === "text")?.text;
  if (r.isError) throw new Error(`${name} failed: ${text}`);
  return { json: JSON.parse(text), raw: r };
}
async function test(label, fn) {
  // SKIP_RENDER=1 skips tests that need Playwright/Chromium (for machines without a browser).
  if (process.env.SKIP_RENDER && /render|analyze_post|analyze_video|story_report/i.test(label)) {
    console.log(`skip ${label}`);
    return;
  }
  await fn();
  passed++;
  console.log(`ok  ${label}`);
}
const callsTo = (re, method = "POST") => mock.calls.filter((c) => c.method === method && re.test(c.path));

await test("lists tools", async () => {
  const { tools } = await client.listTools();
  console.log(`    ${tools.length} tools`);
  assert.ok(tools.length >= 35);
});

await test("discovers accounts", async () => {
  const { json } = await call("meta_accounts");
  assert.equal(json[0].instagram, "@miindtraa");
});

await test("token status", async () => {
  const { json } = await call("meta_token_status");
  assert.equal(json.token.expires, "never");
  assert.equal(json.instagramPublishingLimit.quota_usage, 2);
});

await test("publish image from a LOCAL file (rehosted via Page photo) + first comment", async () => {
  const { json } = await call("ig_publish", { type: "image", media: [{ source: png, alt_text: "alt" }], caption: "Hello #nqh", first_comment: "Link in bio" });
  assert.equal(json.status, "published");
  const create = callsTo(/IG1\/media$/).at(-1);
  assert.equal(create.body.image_url, "https://scontent.fbcdn.net/fake.jpg");
  assert.equal(create.body.alt_text, "alt");
  assert.ok(json.firstCommentId);
});

await test("publish REEL from local mp4 via resumable upload + cross-post to Facebook", async () => {
  const before = mock.calls.length;
  const { json } = await call("ig_publish", {
    type: "reel", media: [mp4], caption: "Reel", also_facebook: true, collaborators: ["@friend"], ai_generated: true, trial_reel: "MANUAL",
  });
  assert.equal(json.status, "published");
  const create = mock.calls.slice(before).find((c) => /IG1\/media$/.test(c.path));
  assert.equal(create.body.upload_type, "resumable");
  assert.equal(create.body.collaborators, '["friend"]');
  assert.equal(create.body.is_ai_generated, "true");
  assert.equal(create.body.trial_params, '{"graduation_strategy":"MANUAL"}');
  assert.equal(create.body.share_to_feed, undefined, "trial reels must not send share_to_feed");
  const uploads = mock.calls.slice(before).filter((c) => c.path.startsWith("/rupload/"));
  assert.equal(uploads.length, 2, "IG + FB uploads");
  assert.equal(json.facebook.platform, "facebook");
});

await test("public PNG URL is converted to JPEG via the Page (Instagram rejects PNG)", async () => {
  const before = mock.calls.length;
  await call("ig_publish", { type: "image", media: [`${mock.base}/files/a.png`], caption: "png" });
  const recent = mock.calls.slice(before);
  assert.ok(recent.some((c) => c.method === "POST" && /PAGE1\/photos$/.test(c.path)));
  assert.equal(recent.find((c) => /IG1\/media$/.test(c.path)).body.image_url, "https://scontent.fbcdn.net/fake.jpg");
});

await test("carousel from URLs creates children then parent", async () => {
  const before = mock.calls.length;
  const { json } = await call("ig_publish", { type: "carousel", media: ["https://x.com/a.jpg", "https://x.com/b.mp4"], caption: "Swipe" });
  assert.equal(json.status, "published");
  const creates = mock.calls.slice(before).filter((c) => /IG1\/media$/.test(c.path));
  assert.equal(creates.length, 3);
  assert.equal(creates[1].body.video_url, "https://x.com/b.mp4");
  assert.equal(creates[2].body.media_type, "CAROUSEL");
});

await test("caption validation rejects 31 hashtags", async () => {
  const r = await client.callTool({ name: "ig_publish", arguments: { type: "image", media: ["https://x.com/a.jpg"], caption: Array.from({ length: 31 }, (_, i) => `#t${i}`).join(" ") } });
  assert.ok(r.isError);
});

await test("competitor research retries without view_count and ranks posts", async () => {
  const { json } = await call("ig_competitor_research", { usernames: ["@rival"], posts: 10 });
  assert.equal(json["@rival"].topPosts[0].hook, "Hook one");
  assert.equal(json["@rival"].postsPerWeek, 0.5 * 2 * 1.5);
});

await test("post insights falls back per metric when one is rejected", async () => {
  const { json } = await call("post_insights", { id: "M100" });
  assert.ok(json.metrics.views);
  assert.ok(json.unavailable.reels_skip_rate);
});

await test("performance report labels winners/flops", async () => {
  const { json } = await call("ig_performance_report", { posts: 10 });
  assert.equal(json.postsAnalysed, 2);
  assert.ok(json.bestDays.length);
});

await test("brand profile merge", async () => {
  await call("brand_profile_set", { voice: "warm, clinical", colors: ["#F7F3EE"] });
  const { json } = await call("brand_profile_set", { offer: "D1 ₹499" });
  assert.equal(json.voice, "warm, clinical");
  assert.equal(json.offer, "D1 ₹499");
});

let ruleId;
await test("comment-to-DM rule: dry run sends nothing", async () => {
  const { json: rule } = await call("autoreply_rule_create", {
    name: "Guide",
    keywords: ["guide"],
    public_replies: ["Sent it to your DMs {username}!"],
    dm_message: "Hi {username}, here it is: https://example.com/guide",
  });
  ruleId = rule.id;
  const before = mock.calls.length;
  const { json } = await call("autoreply_run_now", { dry_run: true });
  assert.equal(json.actions.length, 1, "only alice matches; bob has no keyword; own comment skipped");
  assert.equal(json.actions[0].publicReply, "Sent it to your DMs @alice!");
  assert.equal(mock.calls.slice(before).filter((c) => c.method === "POST").length, 0);
});

await test("comment-to-DM rule: live run replies + private DM once, never twice", async () => {
  const { json } = await call("autoreply_run_now", { dry_run: false });
  assert.equal(json.actions.length, 1);
  assert.ok(json.actions[0].dmSent && json.actions[0].publicReplied);
  const dm = callsTo(/PAGE1\/messages$/).at(-1);
  assert.equal(dm.body.recipient, '{"comment_id":"cm1"}');
  assert.match(dm.body.message, /Hi alice, here it is/);
  const { json: again } = await call("autoreply_run_now", { dry_run: false });
  assert.equal(again.actions.length, 0);
  const { json: leads } = await call("leads_list", { export_csv: true });
  assert.equal(leads.count, 1);
  assert.ok(fs.existsSync(leads.file));
});

await test("draft -> schedule -> queue publishes it", async () => {
  const { json: d } = await call("draft_save", { type: "image", media: ["https://x.com/s.jpg"], caption: "Scheduled one", title: "Test" });
  const { json: s } = await call("schedule_post", { draft_id: d.id, run_at: new Date(Date.now() + 1000).toISOString() });
  await new Promise((r) => setTimeout(r, 1200));
  const { json: q } = await call("publish_queue_run");
  assert.equal(q.scheduled[0].status, "published");
  const { json: list } = await call("schedule_list", { include_done: true });
  assert.equal(list.find((x) => x.id === s.scheduled).status, "published");
  const { json: dd } = await call("draft_list", { draft_id: d.id });
  assert.equal(dd.status, "published");
});

await test("dm_conversations survives Meta's 'reduce the amount of data' error", async () => {
  const { json } = await call("dm_conversations", { limit: 20 });
  assert.equal(json[0].with.username, "seeker_a");
  assert.equal(json[0].lastFrom, "them");
  assert.equal(json[0].replyWindowOpen, true);
});

await test("dm_conversations explains the Standard Access inbox limit", async () => {
  await fetch(`${mock.base}/__mock/ig-inbox-standard?on=1`, { method: "POST" });
  try {
    const r = await client.callTool({ name: "dm_conversations", arguments: { limit: 20 } });
    const text = r.content.find((c) => c.type === "text")?.text || "";
    assert.equal(r.isError, true);
    assert.match(text, /Advanced Access/);
    assert.match(text, /SuperProfile/);
  } finally {
    await fetch(`${mock.base}/__mock/ig-inbox-standard?on=0`, { method: "POST" });
  }
});

await test("tool output never carries an access token", async () => {
  const r = await client.callTool({ name: "meta_graph_request", arguments: { path: "TOKENPAGE" } });
  const text = r.content.find((c) => c.type === "text")?.text || "";
  assert.match(text, /access_token=REDACTED/);
  assert.doesNotMatch(text, /access_token=(?!REDACTED)/);
});

await test("render carousel to JPEG with Playwright", async () => {
  const { json, raw } = await call("render_carousel", {
    slides: [{ kicker: "NQH", title: "3 signs your body is **holding stress**", body: "Swipe to see them" }, { title: "Sign 1", body: "Shallow breath" }],
    handle: "@miindtraa",
    font: "Inter",
  });
  assert.equal(json.files.length, 2);
  assert.ok(raw.content.some((c) => c.type === "image" && c.mimeType === "image/jpeg"));
  const head = fs.readFileSync(json.files[0]).subarray(0, 2);
  assert.ok(head[0] === 0xff && head[1] === 0xd8, "slides are real JPEGs");
});

await test("brand_from_website reads pages, colours, fonts, socials", async () => {
  const { json } = await call("brand_from_website", { url: `${mock.base}/site` });
  assert.equal(json.title, "Miindtraa | NQH");
  assert.equal(json.colors[0], "#C2410C");
  assert.ok(json.fonts.includes("Playfair Display"));
  assert.equal(json.pages.length, 2);
  assert.ok(json.social.some((x) => x.includes("instagram.com/miindtraa")));
});

await test("growth_audit returns findings and competitor comparison", async () => {
  const { json } = await call("growth_audit", { competitors: ["@rival"], posts: 10 });
  assert.ok(json.findings.length >= 2);
  assert.ok(json.competitors["@rival"].topHooks.length);
  assert.ok(json.cadence.postsPerWeekLast60Days >= 0);
});

await test("profile_audit reads the grid, keyword health and app-only steps", async () => {
  await call("brand_profile_set", { comment_keywords_all_posts: ["MORNING"], dm_keywords: ["TRIBE"], retired_terms: ["Readiness Score"] });
  const { json } = await call("profile_audit", { tiles: 9 });
  assert.equal(json.grid.tilesChecked, 2);
  assert.ok(json.tiles[0].position === 1 && typeof json.tiles[0].views === "number");
  assert.ok(json.appOnly.some((s) => /Highlights/.test(s)));
  const { json: brand } = await call("brand_profile_get", {});
  assert.deepEqual(brand.keywordRegistry.commentAllPosts, ["MORNING"]);
});

await test("schedule_post with run_at 'best' books a sensible local time", async () => {
  const { json } = await call("schedule_post", { run_at: "best", type: "image", media: ["https://x.com/b.jpg"], caption: "best" });
  const ist = (d) => new Intl.DateTimeFormat("en-US", { hour: "numeric", hourCycle: "h23", timeZone: "Asia/Kolkata" }).format(d);
  // both mock posts were published at this hour of day, so it is the best hour in the data
  assert.equal(ist(new Date(json.runAt)), ist(new Date()));
  assert.match(json.why, /Asia\/Kolkata/);
  assert.ok(Date.parse(json.runAt) > Date.now());
  const { json: second } = await call("schedule_post", { run_at: "best", type: "image", media: ["https://x.com/c.jpg"], caption: "best 2" });
  assert.notEqual(second.runAt, json.runAt, "does not double-book a slot");
});

await test("render_reel makes a real MP4 with a cover preview", async () => {
  const r = await client.callTool({ name: "render_reel", arguments: {
    beats: [{ kind: "hook", text: "Your body **remembers**" }, { kind: "cta", text: "Want the **guide?**", keyword: "GUIDE", seconds: 1.5 }],
    style: "dark", logos: [`${mock.base}/files/a.png`], wait_seconds: 110,
  } });
  const info = JSON.parse(r.content[0].text);
  assert.equal(info.status, "done", info.error);
  assert.ok(fs.statSync(info.file).size > 10000);
  assert.ok(r.content.some((c) => c.type === "image"));
  const st = await call("render_status", { render_id: info.renderId, wait_seconds: 0 });
  assert.equal(st.json.status, "done");
  const pub = await call("ig_publish", { type: "reel", media: [info.file], cover: info.cover, caption: "rendered" });
  assert.equal(pub.json.status, "published");
});

await test("competitor_track adds a peer and tracks you too", async () => {
  const { json } = await call("competitor_track", { action: "add", usernames: ["@peer"] });
  assert.deepEqual(json.tracking.sort(), ["miindtraa", "peer"]);
  const { json: list } = await call("competitor_track", { action: "list" });
  assert.equal(list.find((x) => x.username === "@peer").followers, 20000);
  const bad = await client.callTool({ name: "competitor_posts", arguments: { username: "ghost" } });
  assert.ok(bad.isError && /public Business or Creator/.test(bad.content[0].text));
});

await test("competitor_report: leaderboard, views in first 24h, CTA keywords, hashtags", async () => {
  const { json } = await call("competitor_report", { days: 30 });
  assert.equal(json.leaderboard.length, 2);
  const peer = json.accounts.find((a) => a.account === "@peer");
  assert.equal(peer.medianReelViews24h, 50000);
  assert.deepEqual(peer.ctaKeywords[0], ["GUIDE", 1]);
  assert.equal(peer.topHashtags[0][0], "#healing");
  assert.ok(json.leaderboard.some((r) => r.account.includes("(you)")));
});

await test("hook_bank ranks other accounts' outperforming hooks", async () => {
  const { json } = await call("hook_bank", {});
  assert.ok(json.length >= 1);
  assert.ok(json.every((h) => h.account !== "@miindtraa"));
  assert.equal(json[0].hook, "Your body remembers what your mind forgot");
});

await test("viral_radar finds the breakout and summarises its pattern", async () => {
  const { json } = await call("viral_radar", { days: 14, min_multiple: 3 });
  assert.equal(json.hits[0].account, "@peer");
  assert.equal(json.hits[0].hook, "Your body remembers what your mind forgot");
  assert.ok(json.hits[0].signals.length >= 1);
  assert.deepEqual(json.patterns.commentKeywords[0], ["GUIDE", 1]);
  assert.ok(json.hits.every((h) => h.account !== "@miindtraa"), "own account excluded by default");
});

await test("niche_discover checks seeds live, skips personal accounts, can auto-track", async () => {
  const { json } = await call("niche_discover", { seeds: ["@newpeer", "ghost"], auto_track_top: 1 });
  assert.ok(json.candidates.some((c) => c.account === "@newpeer"));
  assert.ok(json.skipped.some((c) => c.account === "@ghost"));
  assert.ok(json.addedToTracking.some((a) => a.u === "newpeer" && a.ok));
  await call("competitor_track", { action: "remove", usernames: ["newpeer"] });
});

await test("hook_score marks CTA-first and medical claims down, relatable hooks up", async () => {
  const { json: bad } = await call("hook_score", { hook: "Comment GUIDE to cure your anxiety forever", caption: "Comment GUIDE" });
  const { json: good } = await call("hook_score", { hook: "\"i think i'm not disciplined enough\"", caption: "Here is why.\nComment NQH for the free guide" });
  assert.ok(good.score > bad.score, `${good.score} > ${bad.score}`);
  assert.ok(bad.reasons.some((r) => /CTA/.test(r.why)));
  assert.ok(bad.reasons.some((r) => /Compliance/.test(r.why)));
  assert.equal(good.pattern, "inner-thought");
  assert.equal(good.first3Seconds.length, 8, "reel hooks come with the first-3-seconds checklist");
});

await test("comment_mining buckets audience comments and skips our own", async () => {
  const { json } = await call("comment_mining", { posts: 5 });
  assert.equal(json.commentsRead, 4, "own reply excluded");
  assert.ok(json.praise.some((c) => c.text === "love this"));
  assert.equal(json.recurringQuestions[0].count, 2, "two 'how to join' comments grouped");
  assert.equal(json.ideas[0].from, "question");
  assert.ok(json.theirWords.some((w) => w.phrase.includes("join")), "repeated phrase kept verbatim");
});

await test("hook_audit groups our hooks by pattern and folds reposts", async () => {
  const { json } = await call("hook_audit", { posts: 20 });
  assert.ok(json.uniqueHooks >= 1);
  assert.ok(Array.isArray(json.byPattern) && json.byPattern.every((r) => r.pattern && r.n >= 1));
  assert.ok(json.sayYouFirstLine && json.curiosityWords);
});

await test("hook patterns: Miindtraa shapes first, Ootto patterns after", async () => {
  const { hookPattern, powerWords } = await import("../dist/hooks.js");
  assert.equal(hookPattern("I agree these techniques can sound weird but..."), "doubt-first");
  assert.equal(hookPattern("\"i think i'm not disciplined enough\""), "inner-thought");
  assert.equal(hookPattern("Comment TRIBE to get the free course"), "cta-first");
  assert.equal(hookPattern("💬 Comment “LIFE” and I’ll DM you a guide"), "cta-first", "leading emoji ignored");
  assert.equal(hookPattern("If you are tired of self sabotaging"), "if-you");
  assert.equal(hookPattern("Arun was taught to be a Good Child"), "story");
  assert.equal(hookPattern("5 quiet signs your body is still on alert"), "listicle");
  assert.equal(hookPattern("You're using Claude wrong"), "contrarian");
  assert.equal(hookPattern("spending never felt this easy"), "plain-statement");
  assert.ok(powerWords("Stop doing this weird mistake").includes("weird"));
});

await test("competitor_posts browses and sorts an account's posts", async () => {
  const { json } = await call("competitor_posts", { username: "peer", sort: "views", limit: 10 });
  assert.equal(json.posts[0].views, 50000);
  assert.equal(json.posts[0].videoAvailable, true);
  assert.equal(json.posts[0].cta, "GUIDE");
});

await test("analyze_post on a reel: hook frames, cuts, transcript", async () => {
  const r = await client.callTool({ name: "analyze_post", arguments: { username: "peer", post: "top", transcript: canTranscribe } });
  assert.ok(!r.isError, r.content[0].text);
  const info = JSON.parse(r.content[0].text);
  assert.equal(info.context.views, 50000);
  assert.equal(info.metrics.cuts, 2);
  assert.ok(r.content.filter((c) => c.type === "image").length >= 5);
  if (canTranscribe) assert.match(info.transcript.map((x) => x.text).join(" ").toLowerCase(), /remembers/);
  else console.log("    (transcript check skipped: set WHISPER_MODEL_DIR to run it)");
});

await test("analyze_post on a carousel returns every slide", async () => {
  const r = await client.callTool({ name: "analyze_post", arguments: { username: "peer", post: "1" } });
  assert.equal(r.content.filter((c) => c.type === "image").length, 2);
});

await test("analyze_post explains when Instagram withholds the video", async () => {
  const { json } = await call("analyze_post", { username: "peer", post: "2" });
  assert.equal(json.videoAvailable, false);
  assert.match(json.next, /analyze_video/);
});

await test("analyze_video works on any video link (e.g. a story screen recording)", async () => {
  const r = await client.callTool({ name: "analyze_video", arguments: { source: `${mock.base}/files/reel.mp4`, transcript: false, frames: 5 } });
  const info = JSON.parse(r.content[0].text);
  assert.ok(info.metrics.durationSec >= 4 && info.metrics.durationSec <= 6);
  assert.equal(info.metrics.vertical, true);
});

await test("story_report captures story insights with tap and exit rates", async () => {
  const { json } = await call("story_report", { days: 7 });
  assert.equal(json.storiesCaptured, 1);
  assert.equal(json.stories[0].exitPct, 10);
  assert.equal(json.stories[0].tapForwardPct, 30);
  assert.equal(json.sequences[0].keptPct, 100);
});

await test("audio_search finds Instagram music to attach", async () => {
  const { json } = await call("audio_search", { query: "calm piano", limit: 2 });
  assert.equal(json.length, 2);
  assert.equal(json[0].music_id, "AUD1");
  assert.equal(callsTo(/\/ig_audio$/, "GET").at(-1).query.search_query, "calm piano");
});

await test("ig_publish attaches music with audio_configuration", async () => {
  await call("ig_publish", { type: "reel", media: [mp4], caption: "With music", music_id: "AUD2", music_volume: 70, trial_reel: "SS_PERFORMANCE" });
  const create = callsTo(/\/IG1\/media$/).at(-1);
  assert.deepEqual(JSON.parse(create.body.audio_configuration), { audio_id: "AUD2", audio_volume: 70 });
  assert.equal(create.body.trial_params, '{"graduation_strategy":"SS_PERFORMANCE"}');
  assert.equal(create.body.share_to_feed, undefined);
});

await test("normal reels still send share_to_feed", async () => {
  await call("ig_publish", { type: "reel", media: [mp4], caption: "Normal reel" });
  const create = callsTo(/\/IG1\/media$/).at(-1);
  assert.equal(create.body.share_to_feed, "true");
  assert.equal(create.body.trial_params, undefined);
});

await test("render_broll_reel cuts clips into a 9:16 reel with text", async () => {
  const r = await client.callTool({ name: "render_broll_reel", arguments: {
    clips: [`${mock.base}/files/clip1.mp4`, { source: `${mock.base}/files/clip2.mp4`, start: 0.5, seconds: 2 }, `${mock.base}/files/clip3.mp4`],
    hook: "Your body remembers what your mind forgot 🥹", keyword: "reset", seconds: 7 } });
  const info = JSON.parse(r.content[0].text);
  assert.equal(info.status, "done", info.error);
  assert.equal(info.seconds, 7);
  const probe = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,width,height", "-of", "csv=p=0", info.file]).toString();
  assert.match(probe, /video,1080,1920/);
  assert.match(probe, /audio/);
  assert.ok(r.content.some((c) => c.type === "image"));
  const { json: usage } = await call("broll_usage", { clips: [`${mock.base}/files/clip1.mp4`, `${mock.base}/files/clip4.mp4`] });
  assert.equal(usage[0].count, 1);
  assert.equal(usage[1].count, 0);
});

await test("render trial_batch_create makes variants with their own hook, footage and music", async () => {
  const pool = [1, 2, 3, 4].map((i) => `${mock.base}/files/clip${i}.mp4`);
  const r = await client.callTool({ name: "trial_batch_create", arguments: {
    name: "nervous system test", caption: "Comment RESET for the free course", hooks: ["Hook A line", "Hook B line"],
    clip_pool: pool, clips_per_reel: 2, variants: 2, seconds: 5, keyword: "RESET", music_query: "calm", wait_seconds: 110 } });
  const view = JSON.parse(r.content[0].text);
  assert.equal(view.status, "ready", JSON.stringify(view));
  assert.equal(view.variants.length, 2);
  assert.deepEqual(view.variants.map((v) => v.hook), ["Hook A line", "Hook B line"]);
  assert.notEqual(view.variants[0].music, view.variants[1].music);
  assert.equal(r.content.filter((c) => c.type === "image").length, 2);
  // clip4 was never used before, so it is picked first; no clip repeats inside the batch
  const { json: drafts } = await call("draft_list", { draft_id: view.variants[0].draftId });
  assert.equal(drafts.spec.options.trialReel, "SS_PERFORMANCE");
  assert.equal(drafts.spec.options.musicId, "AUD1");

  const { json: sch } = await call("trial_batch_schedule", { batch_id: view.batchId, run_at: new Date(Date.now() + 500).toISOString(), spacing_hours: 0 });
  assert.equal(sch.scheduled.length, 2);
  await new Promise((res) => setTimeout(res, 800));
  await call("publish_queue_run");
  await call("publish_queue_run");
  const reels = callsTo(/\/IG1\/media$/).slice(-2);
  assert.ok(reels.every((c) => c.body.trial_params === '{"graduation_strategy":"SS_PERFORMANCE"}'));
  assert.deepEqual(reels.map((c) => JSON.parse(c.body.audio_configuration).audio_id), ["AUD1", "AUD2"]);

  const { json: rep } = await call("trial_report", { batch_id: view.batchId });
  assert.equal(rep.ranking.length, 2);
  assert.ok(rep.winner.variant);
  assert.equal(rep.next.length, 2);
});

console.log(`\n${passed} tests passed`);
await client.close();
mock.close();
process.exit(0);
