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
      ],
    }),
  );
  app.post(new RegExp(`^${V}/cm\\d+/replies$`), (_q, r) => r.json({ id: id("RP") }));
  app.post(`${V}/PAGE1/messages`, (q, r) => r.json({ recipient_id: "IGSID1", message_id: id("MSG"), echo: q.body }));

  // Insights: reject one metric to test the per-metric fallback
  app.get(/\/insights$/, (q, r) => {
    const metrics = String(q.query.metric).split(",");
    if (metrics.includes("reels_skip_rate")) return r.status(400).json({ error: { message: "metric reels_skip_rate not supported", code: 100 } });
    r.json({ data: metrics.map((m, i) => ({ name: m, period: "lifetime", values: [{ value: 100 * (i + 1) }] })) });
  });

  // Business discovery: first call with view_count fails, to test the retry
  app.get(`${V}/IG1`, (q, r) => {
    const f = String(q.query.fields || "");
    if (f.includes("business_discovery")) {
      if (f.includes("view_count")) return r.status(400).json({ error: { message: "Tried accessing nonexisting field (view_count)", code: 100 } });
      return r.json({
        business_discovery: {
          username: "rival",
          name: "Rival",
          followers_count: 10000,
          media_count: 300,
          media: {
            data: [
              { id: "x1", caption: "Hook one\nmore", media_product_type: "REELS", media_type: "VIDEO", like_count: 900, comments_count: 100, timestamp: "2026-11-20T10:00:00Z", permalink: "p1" },
              { id: "x2", caption: "Hook two", media_product_type: "FEED", media_type: "CAROUSEL_ALBUM", like_count: 90, comments_count: 10, timestamp: "2026-11-13T10:00:00Z", permalink: "p2" },
              { id: "x3", caption: "Hook three", media_product_type: "REELS", media_type: "VIDEO", like_count: 200, comments_count: 20, timestamp: "2026-11-06T10:00:00Z", permalink: "p3" },
            ],
          },
        },
      });
    }
    r.json({ id: "IG1", username: "miindtraa", followers_count: 5000 });
  });

  app.use((q, r) => r.status(404).json({ error: { message: `mock: no route ${q.method} ${q.path}`, code: 100 } }));

  return new Promise((resolve) => {
    const srv = app.listen(port, host, () => {
      base = publicBase || `http://127.0.0.1:${srv.address().port}`;
      resolve({ base, calls, close: () => srv.close() });
    });
  });
}
