// The one-time YouTube sign-in page. It sits behind the same private secret as the connector URL.
import express from "express";
import { config } from "./config.js";
import * as yt from "./youtube.js";

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(title: string, body: string) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>
body{font:16px/1.55 system-ui,sans-serif;max-width:640px;margin:0 auto;padding:28px 18px 60px;color:#26201c;background:#fbf8f3}h1{font-size:1.5rem}h2{font-size:1.1rem;margin-top:2rem}
li{margin:.5rem 0}code{background:#efe8dd;padding:2px 6px;border-radius:5px;word-break:break-all}label{display:block;margin:14px 0 4px;font-weight:600}
input[type=text],input[type=password]{width:100%;box-sizing:border-box;padding:11px;border:1px solid #b9ac9a;border-radius:8px;font:inherit;background:#fff}
button{margin-top:18px;padding:12px 20px;border:0;border-radius:8px;background:#7a3b1d;color:#fff;font:inherit;font-weight:600;cursor:pointer}.box{padding:14px 16px;border-radius:10px;background:#efe8dd}.bad{background:#f7ddd6}
</style></head><body><h1>${esc(title)}</h1>${body}</body></html>`;
}

export function youtubeRoutes(app: express.Express, safeEqual: (a: string, b: string) => boolean, log: (m: string) => void) {
  const form = express.urlencoded({ extended: false, limit: "20kb" });
  app.use("/youtube", (_req, res, next) => {
    res.set({
      "Referrer-Policy": "no-referrer", // the page address holds the secret
      "Cache-Control": "no-store",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    });
    next();
  });
  const guard: express.RequestHandler = (req, res, next) => {
    if (!safeEqual(String(req.params.secret || ""), config.pathSecret)) return void res.status(404).end();
    next();
  };
  const problem = (res: express.Response, e: any) => res.status(400).send(page("That did not work", `<p class="box bad">${esc(e.message)}</p>`));

  app.get("/youtube/setup/:secret", guard, (req, res) => {
    const here = `/youtube/setup/${encodeURIComponent(String(req.params.secret))}`;
    const ch = yt.channelInfo();
    const callback = `${config.publicBaseUrl}/youtube/callback`;
    res.send(
      page(
        "Connect YouTube",
        `${yt.isConnected() && ch ? `<p class="box">Connected to <b>${esc(ch.title)}</b> ${esc(ch.handle || "")}. You only need this page again to change channel.</p>` : ""}
<h2>1. Make a Google key (once, about 10 minutes)</h2><ol>
<li>At <code>console.cloud.google.com</code> make a project called Miindtraa YouTube.</li>
<li>In APIs &amp; Services, Library, turn on <b>YouTube Data API v3</b> and <b>YouTube Analytics API</b>.</li>
<li>Open Google Auth Platform. Set the app name and your email, choose <b>External</b>, then on the Audience page press <b>Publish app</b>. If you skip that, Google signs you out every 7 days.</li>
<li>On the Clients page create a client of type <b>Web application</b>. Under Authorised redirect URIs add:<br><code>${esc(callback)}</code></li>
<li>Copy the client ID and client secret into the boxes below.</li></ol>
<h2>2. Save it and sign in</h2>
<form method="post" action="${here}"><label for="i">Client ID</label><input id="i" name="client_id" type="text" autocomplete="off" required>
<label for="s">Client secret</label><input id="s" name="client_secret" type="password" autocomplete="off" required>
<label style="font-weight:400"><input type="checkbox" name="desktop" value="1"> Google refused the redirect address, so I made a <b>Desktop app</b> client instead</label>
<button>Save and connect YouTube</button></form>
<p>Google will warn that it has not verified the app. That is normal for your own private app: press Advanced, then continue. Tick every permission, and choose the Miindtraa channel.</p>
${yt.hasClient() ? `<form method="post" action="${here}/again"><button>Sign in again with the saved key</button></form>` : ""}
<h2>Only for the Desktop app option</h2><p>After you approve, the browser shows a page that cannot load. Copy its full address and paste it here.</p>
<form method="post" action="${here}/finish"><label for="u">Address</label><input id="u" name="url" type="text" autocomplete="off" required><button>Finish</button></form>`,
      ),
    );
  });

  app.post("/youtube/setup/:secret", guard, form, (req, res) => {
    try {
      yt.saveClient(String(req.body.client_id || "").trim(), String(req.body.client_secret || "").trim(), !!req.body.desktop);
      res.redirect(303, yt.authUrl());
    } catch (e) {
      problem(res, e);
    }
  });

  app.post("/youtube/setup/:secret/again", guard, (_req, res) => {
    try {
      res.redirect(303, yt.authUrl());
    } catch (e) {
      problem(res, e);
    }
  });

  const finish = async (res: express.Response, q: URLSearchParams) => {
    try {
      if (q.get("error")) throw new Error(`Google said: ${q.get("error")}`);
      const ch = await yt.finishAuth(q.get("code") || "", q.get("state") || "");
      log(`youtube connected: ${ch.title}`);
      res.send(page("YouTube is connected", `<p class="box">Channel: <b>${esc(ch.title)}</b> ${esc(ch.handle || "")}</p><p>You can close this page and go back to Claude.</p>`));
    } catch (e) {
      problem(res, e);
    }
  };

  // Claude sends a finished video from the user's computer here, then passes the returned path to youtube_publish.
  app.put("/youtube/file/:secret", guard, async (req, res) => {
    try {
      res.json(await yt.receiveFile(req, String(req.query.name || "video.mp4")));
    } catch (e: any) {
      res.status(400).json({ error: e.message });
    }
  });

  // Google sends the browser here. The single-use state value proves the sign-in began on the private page.
  app.get("/youtube/callback", (req, res) => finish(res, new URL(req.originalUrl, "http://x").searchParams));
  app.post("/youtube/setup/:secret/finish", guard, form, (req, res) => {
    let q: URLSearchParams;
    try {
      q = new URL(String(req.body.url || "").trim()).searchParams;
    } catch {
      return void problem(res, new Error("Paste the full address, starting with http."));
    }
    return finish(res, q);
  });
}
