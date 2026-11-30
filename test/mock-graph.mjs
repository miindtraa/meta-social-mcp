// A fake Meta Graph API for offline end-to-end tests. Records every call.
import express from "express";

export function startMock(port = 0, host = "127.0.0.1", publicBase = "") {
  const app = express();
  const calls = [];
  const containers = new Map(); // id -> { polls, video }
  let n = 0;
  const id = (p) => `${p}${++n}`;
  let base = "";

  app.use(express.urlencoded({ extended: true, limit: "50mb" }));
  app.use("/rupload", express.raw({ type: "*/*", limit: "50mb" }));

  app.use((req, _res, next) => {
    calls.push({ method: req.method, path: req.path, query: req.query, body: req.body, headers: req.headers });
    next();
  });

  const V = "/v25.0";
  const now = () => new Date(Date.now() + 60e3).toISOString();

  app.get(`${V}/me/accounts`, (_q, r) =>
    r.json({
      data: [
        {
          id: "PAGE1",
          name: "Miindtraa",
          access_token: "PTOKEN",
          instagram_business_account: { id: "IG1", username: "miindtraa", name: "Miindtraa", followers_count: 5000 },
        },
      ],
    }),
  );
  app.get(`${V}/debug_token`, (_q, r) =>
    r.json({ data: { type: "SYSTEM_USER", is_valid: true, expires_at: 0, scopes: ["instagram_basic", "instagram_content_publish"] } }),
  );
  app.get(`${V}/IG1/content_publishing_limit`, (_q, r) => r.json({ data: [{ quota_usage: 2, config: { quota_total: 100 } }] }));

  // A small business website for brand_from_website
  app.get("/site", (_q, r) =>
    r.type("html").send(`<html><head><title>Miindtraa | NQH</title><meta name="description" content="Neurochakra Quantum Healing for practitioners">
      <meta name="theme-color" content="#C2410C"><link href="https://fonts.googleapis.com/css2?family=Playfair+Display:wght@700&display=swap" rel="stylesheet">
      <style>.a{color:#1F3A5F}.b{color:#1F3A5F}</style></head><body><h1>Heal the pattern, not the symptom</h1>
      <a href="/site/about">About</a><a href="https://instagram.com/miindtraa">IG</a></body></html>`),
  );
  app.get("/site/about", (_q, r) => r.type("html").send("<html><body><p>Founded by Dr. Amaey Parekh and Pankaj Nikam.</p></body></html>"));

  // A public PNG somewhere on the web
  app.get("/files/a.png", (_q, r) =>
    r.type("image/png").send(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64")),
  );

  // Page photo upload (multipart) used to host local images
  app.post(`${V}/PAGE1/photos`, (_q, r) => r.json({ id: id("PH") }));
  app.get(new RegExp(`^${V}/PH\\d+$`), (_q, r) => r.json({ images: [{ width: 1080, source: "https://scontent.fbcdn.net/fake.jpg" }] }));

  // Container creation
  app.post(`${V}/IG1/media`, (q, r) => {
    const cid = id("C");
    const video = q.body.media_type === "REELS" || q.body.media_type === "VIDEO" || !!q.body.video_url || q.body.upload_type === "resumable";
    containers.set(cid, { polls: 0, video, params: q.body });
    if (q.body.media_type !== "REELS" && q.body.media_type !== "CAROUSEL" && !q.body.image_url && !q.body.video_url && q.body.upload_type !== "resumable")
      return r.status(400).json({ error: { message: "missing media", code: 100 } });
    if (q.body.upload_type === "resumable") return r.json({ id: cid, uri: `${base}/rupload/${cid}` });
    r.json({ id: cid });
  });
  app.post("/rupload/:cid", (q, r) => {
    const size = Number(q.headers.file_size);
    if (!q.headers.authorization?.startsWith("OAuth ")) return r.status(401).json({ error: { message: "no auth" } });
    if (!size || size !== q.body.length) return r.status(400).json({ error: { message: `size mismatch ${size} vs ${q.body.length}` } });
    r.json({ success: true, video_id: q.params.cid });
  });
  app.get(new RegExp(`^${V}/C\\d+$`), (q, r) => {
    const c = containers.get(q.path.split("/").pop());
    c.polls++;
    r.json({ status_code: c.video && c.polls < 2 ? "IN_PROGRESS" : "FINISHED" });
  });
  app.post(`${V}/IG1/media_publish`, (q, r) => {
    if (!containers.has(q.body.creation_id)) return r.status(400).json({ error: { message: "bad container", code: 100 } });
    r.json({ id: id("M") });
  });
  app.get(new RegExp(`^${V}/M\\d+$`), (q, r) => r.json({ id: q.path.split("/").pop(), permalink: "https://www.instagram.com/p/FAKE/", media_type: "VIDEO", media_product_type: "REELS" }));
  app.post(new RegExp(`^${V}/M\\d+/comments$`), (_q, r) => r.json({ id: id("FC") }));

  // Facebook reels
  app.post(`${V}/PAGE1/video_reels`, (q, r) => {
    if (q.body.upload_phase === "start") {
      const v = id("V");
      return r.json({ video_id: v, upload_url: `${base}/rupload/${v}` });
    }
    r.json({ success: true });
  });
  app.get(new RegExp(`^${V}/V\\d+$`), (_q, r) => r.json({ permalink_url: "https://facebook.com/reel/FAKE" }));
  app.post(`${V}/PAGE1/feed`, (_q, r) => r.json({ id: id("PAGE1_POST") }));

  // Media list + comments for the lead loop
  app.get(`${V}/IG1/media`, (_q, r) =>
    r.json({
      data: [
        {
          id: "M100",
          caption: "3 signs your nervous system is stuck\nComment GUIDE",
          media_type: "VIDEO",
          media_product_type: "REELS",
          permalink: "https://instagram.com/reel/A",
          timestamp: new Date().toISOString(),
          like_count: 50,
          comments_count: 3,
        },
        {
          id: "M101",
          caption: "Carousel post",
          media_type: "CAROUSEL_ALBUM",
          media_product_type: "FEED",
          permalink: "https://instagram.com/p/B",
          timestamp: new Date(Date.now() - 864e5).toISOString(),
          like_count: 10,
          comments_count: 0,
        },
      ],
    }),
  );
  app.get(`${V}/M100/comments`, (_q, r) =>
    r.json({
      data: [
        { id: "cm1", text: "GUIDE please!", username: "alice", timestamp: now(), from: { id: "IGSID1", username: "alice" } },
        { id: "cm2", text: "love this", username: "bob", timestamp: now(), from: { id: "IGSID2", username: "bob" } },
        { id: "cm3", text: "guide", username: "miindtraa", timestamp: now(), from: { id: "IG1", username: "miindtraa" } },
        { id: "cm4", text: "How to join?", username: "carol", timestamp: now(), from: { id: "IGSID4", username: "carol" } },
        { id: "cm5", text: "how to join this course?", username: "dan", timestamp: now(), from: { id: "IGSID5", username: "dan" } },
      ],
    }),
  );
  app.post(new RegExp(`^${V}/cm\\d+/replies$`), (_q, r) => r.json({ id: id("RP") }));
  // A busy inbox: Meta refuses nested messages on pages bigger than 5, like the real API does.
  let igInboxStandard = false;
  app.post("/__mock/ig-inbox-standard", (q, r) => {
    igInboxStandard = q.query.on === "1";
    r.json({ ok: true });
  });
  // Echoes its own URL as paging.next, token included, like the real API.
  app.get(`${V}/TOKENPAGE`, (q, r) => r.json({ data: [], paging: { next: `https://graph.facebook.com${q.originalUrl}` } }));
  app.get(`${V}/PAGE1/conversations`, (q, r) => {
    if (igInboxStandard && q.query.platform === "instagram")
      return r.status(500).json({
        error: {
          message: "Your query has timed out since you have too many conversations with users who do not have a role on app.",
          code: -2,
          error_subcode: 2534084,
        },
      });
    if (/unread_count/.test(String(q.query.fields)) || Number(q.query.limit) > 5)
      return r.status(500).json({ error: { message: "Please reduce the amount of data you're asking for, then retry your request", code: 1 } });
    const withMsgs = /messages/.test(String(q.query.fields));
    r.json({
      data: [
        {
          id: "CONV1",
          updated_time: new Date().toISOString(),
          participants: { data: [{ id: "IG1", username: "miindtraa" }, { id: "IGSID9", username: "seeker_a" }] },
          ...(withMsgs ? { messages: { data: [{ id: "m1", message: "Hi, what is NQH?", from: { id: "IGSID9" }, created_time: new Date().toISOString() }] } } : {}),
        },
      ],
    });
  });
  app.post(`${V}/PAGE1/messages`, (q, r) => r.json({ recipient_id: "IGSID1", message_id: id("MSG"), echo: q.body }));

  // Our live stories and their navigation breakdown
  app.get(`${V}/IG1/stories`, (_q, r) => r.json({ data: [{ id: "S1", media_type: "IMAGE", timestamp: new Date(Date.now() - 2 * 3600e3).toISOString(), permalink: "https://instagram.com/stories/S1" }] }));
  app.get(`${V}/S1/insights`, (q, r) => {
    if (q.query.breakdown) return r.json({ data: [{ name: "navigation", total_value: { value: 100, breakdowns: [{ results: [
      { dimension_values: ["tap_forward"], value: 60 }, { dimension_values: ["tap_back"], value: 5 }, { dimension_values: ["tap_exit"], value: 20 }, { dimension_values: ["swipe_forward"], value: 15 }] }] } }] });
    const metrics = String(q.query.metric).split(",");
    r.json({ data: metrics.map((m) => ({ name: m, values: [{ value: m === "views" ? 200 : m === "reach" ? 150 : 3 }] })) });
  });

  // Insights: reject one metric to test the per-metric fallback
  app.get(/\/insights$/, (q, r) => {
    const metrics = String(q.query.metric).split(",");
    if (metrics.includes("reels_skip_rate")) return r.status(400).json({ error: { message: "metric reels_skip_rate not supported", code: 100 } });
    r.json({ data: metrics.map((m, i) => ({ name: m, period: "lifetime", values: [{ value: 100 * (i + 1) }] })) });
  });

  // Business discovery. "rival" rejects view_count (tests the retry); others behave like current Meta.
  const ago = (h) => new Date(Date.now() - h * 3600e3).toISOString();
  app.get(`${V}/IG1`, (q, r) => {
    const f = String(q.query.fields || "");
    if (f.includes("business_discovery")) {
      const who = (f.match(/business_discovery\.username\(([^)]+)\)/) || [])[1];
      if (who === "ghost") return r.status(400).json({ error: { message: "Invalid user id", code: 110 } });
      if (who === "rival") {
        if (f.includes("view_count")) return r.status(400).json({ error: { message: "Tried accessing nonexisting field (view_count)", code: 100 } });
        return r.json({
          business_discovery: {
            username: "rival", name: "Rival", followers_count: 10000, media_count: 300,
            media: { data: [
              { id: "x1", caption: "Hook one\nmore", media_product_type: "REELS", media_type: "VIDEO", like_count: 900, comments_count: 100, timestamp: "2026-11-20T10:00:00Z", permalink: "p1" },
              { id: "x2", caption: "Hook two", media_product_type: "FEED", media_type: "CAROUSEL_ALBUM", like_count: 90, comments_count: 10, timestamp: "2026-11-13T10:00:00Z", permalink: "p2" },
              { id: "x3", caption: "Hook three", media_product_type: "REELS", media_type: "VIDEO", like_count: 200, comments_count: 20, timestamp: "2026-11-06T10:00:00Z", permalink: "p3" },
            ] },
          },
        });
      }
      return r.json({
        business_discovery: {
          username: who, name: who, biography: "Healing coach", followers_count: who === "miindtraa" ? 5000 : 20000, follows_count: 100, media_count: 120,
          media: { data: [
            { id: `${who}-r1`, caption: "Your body remembers what your mind forgot\nComment GUIDE for the scan #healing #nervoussystem", media_product_type: "REELS", media_type: "VIDEO",
              like_count: 900, comments_count: 300, view_count: 50000, timestamp: ago(23), permalink: `https://www.instagram.com/reel/${who}R1/`, media_url: `${base}/files/reel.mp4` },
            { id: `${who}-c1`, caption: "3 signs your body is stuck #healing", media_product_type: "FEED", media_type: "CAROUSEL_ALBUM", like_count: 90, comments_count: 10,
              timestamp: ago(60), permalink: `https://www.instagram.com/p/${who}C1/`, children: { data: [{ media_type: "IMAGE", media_url: `${base}/files/a.png` }, { media_type: "IMAGE", media_url: `${base}/files/a.png` }] } },
            { id: `${who}-r2`, caption: "Old hook that did ok", media_product_type: "REELS", media_type: "VIDEO", like_count: 200, comments_count: 20, view_count: 5000,
              timestamp: ago(120), permalink: `https://www.instagram.com/reel/${who}R2/` },
            { id: `${who}-r3`, caption: "Another reel", media_product_type: "REELS", media_type: "VIDEO", like_count: 150, comments_count: 15, view_count: 4000,
              timestamp: ago(200), permalink: `https://www.instagram.com/reel/${who}R3/` },
          ] },
        },
      });
    }
    r.json({ id: "IG1", username: "miindtraa", followers_count: 5000 });
  });

  // Instagram Audio API
  app.get(`${V}/ig_audio`, (q, r) => {
    if (q.query.user_id !== "IG1" || !q.query.audio_type) return r.status(400).json({ error: { message: "bad audio query", code: 100 } });
    r.json({ audio: [1, 2, 3].map((i) => ({ audio_id: `AUD${i}`, title: `${q.query.search_query || "Trending"} ${i}`, display_artist: "Artist", duration_in_ms: 120000, audio_type: q.query.audio_type })) });
  });

  // Test media files (e.g. a reel with speech) from MOCK_FILES_DIR
  app.get("/files/:name", (q, r, next) => {
    const dir = process.env.MOCK_FILES_DIR;
    if (!dir || q.params.name === "a.png") return next();
    r.sendFile(q.params.name, { root: dir }, (e) => e && next());
  });

  app.use((q, r) => r.status(404).json({ error: { message: `mock: no route ${q.method} ${q.path}`, code: 100 } }));

  return new Promise((resolve) => {
    const srv = app.listen(port, host, () => {
      base = publicBase || `http://127.0.0.1:${srv.address().port}`;
      resolve({ base, calls, close: () => srv.close() });
    });
  });
}
