// Unit checks for B-roll footage rules: one person per reel, and public video_url publishing.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "msm-speaker-"));
process.env.DATA_DIR = dataDir;
process.env.PUBLIC_BASE_URL = "https://social.example.com";

const { pickClips, clipSpeaker, untaggedFaceClips } = await import("../dist/broll.js");
const { tagClips } = await import("../dist/library.js");
const { videoInput } = await import("../dist/media.js");

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
}

const d = (id) => `https://drive.google.com/file/d/${id}/view`;
const A1 = d("AAAAAAAAAAAA1"), A2 = d("AAAAAAAAAAAA2"), P1 = d("PPPPPPPPPPPP1"), P2 = d("PPPPPPPPPPPP2");
const SEA = d("SSSSSSSSSSSS1"), U1 = d("UUUUUUUUUUUU1"), U2 = d("UUUUUUUUUUUU2");
tagClips([
  { clip: A1, tags: ["amaey", "phone"], faces: true },
  { clip: A2, tags: ["amaey", "walk"], faces: true },
  { clip: P1, tags: ["pankaj", "food"], faces: true },
  { clip: P2, tags: ["pankaj", "coffee"], faces: true },
  { clip: SEA, tags: ["sea"], faces: false },
  { clip: U1, tags: ["walk"], faces: true },
  { clip: U2, tags: ["home"], faces: true },
]);

await test("speaker comes from tags, never from faces", async () => {
  assert.equal(clipSpeaker(A1), "amaey");
  assert.equal(clipSpeaker(P1), "pankaj");
  assert.equal(clipSpeaker(SEA), "none");
  assert.equal(clipSpeaker(U1), "unknown");
  assert.equal(clipSpeaker(d("NOTINLIBRARY1")), "unknown");
  assert.deepEqual(untaggedFaceClips([A1, U1, SEA, U2]), [U1, U2]);
});

await test("a reel never mixes Amaey and Pankaj", async () => {
  // Pool order alternates people, which used to produce A1 + P1 in one reel.
  const pool = [A1, P1, A2, P2];
  const used = new Set();
  const first = pickClips(pool, 2, used);
  assert.deepEqual(first, [A1, A2]);
  first.forEach((c) => used.add(`drive:${c.match(/d\/([\w-]+)/)[1]}`));
  const second = pickClips(pool, 2, used);
  assert.deepEqual(second, [P1, P2]);
});

await test("no-face clips can join any one person", async () => {
  assert.deepEqual(pickClips([P1, A1, SEA], 2), [P1, SEA]);
  assert.deepEqual(pickClips([SEA, A1, P1], 3), [SEA, A1]);
});

await test("untagged face clips stay alone rather than mixing people", async () => {
  assert.deepEqual(pickClips([U1, U2, A1], 2), [U1]);
  assert.deepEqual(pickClips([U1, SEA, U2], 2), [U1, SEA]);
});

await test("local renders go to Instagram as a public video_url, not a resumable upload", async () => {
  const f = path.join(dataDir, "renders", "r1", "reel.mp4");
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, Buffer.from("fake mp4"));
  const v = await videoInput(f);
  assert.ok(v.url && v.url.startsWith("https://social.example.com/media/") && v.url.endsWith(".mp4"), JSON.stringify(v));
  assert.equal(v.bytes, undefined);
  const served = path.join(dataDir, "media", path.basename(v.url));
  assert.equal(fs.readFileSync(served, "utf8"), "fake mp4");
});

console.log(`\n${passed} speaker/publish tests passed`);
