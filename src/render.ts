import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import { newId } from "./store.js";

export interface Slide {
  html?: string; // full custom HTML for the slide body (overrides the template)
  kicker?: string;
  title?: string;
  body?: string;
  footer?: string;
  image?: string; // background image URL
}

export interface Theme {
  background?: string;
  text?: string;
  accent?: string;
  font?: string; // Google Font family name
  handle?: string;
}

const SIZES = { portrait: [1080, 1350], square: [1080, 1080], story: [1080, 1920] } as const;

const esc = (s = "") =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\n/g, "<br>").replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");

function slideHtml(slide: Slide, theme: Theme, i: number, total: number, w: number, h: number) {
  const bg = theme.background || "#F7F3EE";
  const fg = theme.text || "#1A1614";
  const accent = theme.accent || "#C2410C";
  const font = theme.font || "Inter";
  const fontUrl = `https://fonts.googleapis.com/css2?family=${encodeURIComponent(font)}:wght@400;600;800&display=swap`;
  const inner =
    slide.html ??
    `<div class="wrap">
      ${slide.kicker ? `<div class="kicker">${esc(slide.kicker)}</div>` : ""}
      ${slide.title ? `<h1>${esc(slide.title)}</h1>` : ""}
      ${slide.body ? `<p>${esc(slide.body)}</p>` : ""}
    </div>
    <div class="foot"><span>${esc(slide.footer || theme.handle || "")}</span><span>${i + 1}/${total}</span></div>`;
  return `<!doctype html><html><head><meta charset="utf-8">
<link href="${fontUrl}" rel="stylesheet">
<style>
*{box-sizing:border-box;margin:0;padding:0}
html,body{width:${w}px;height:${h}px}
body{background:${bg};color:${fg};font-family:'${font}',system-ui,sans-serif;position:relative;overflow:hidden;
 ${slide.image ? `background-image:linear-gradient(rgba(0,0,0,.45),rgba(0,0,0,.45)),url('${slide.image}');background-size:cover;background-position:center;color:#fff;` : ""}}
.wrap{position:absolute;inset:110px 96px 170px;display:flex;flex-direction:column;justify-content:center;gap:40px}
.kicker{font-size:34px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:${accent}}
h1{font-size:${w > 1000 ? 84 : 64}px;line-height:1.08;font-weight:800;letter-spacing:-.02em}
p{font-size:42px;line-height:1.4;font-weight:400;opacity:.9}
b{color:${accent};font-weight:800}
.foot{position:absolute;left:96px;right:96px;bottom:70px;display:flex;justify-content:space-between;font-size:30px;font-weight:600;opacity:.7}
</style></head><body>${inner}</body></html>`;
}

export async function renderCarousel(slides: Slide[], theme: Theme, size: keyof typeof SIZES) {
  let pw: any;
  try {
    pw = await import("playwright" as string);
  } catch {
    throw new Error("Rendering needs Playwright. Run: npm install playwright && npx playwright install chromium");
  }
  const [w, h] = SIZES[size];
  const id = newId("render");
  const dir = path.join(config.dataDir, "renders", id);
  fs.mkdirSync(dir, { recursive: true });
  const exe = process.env.CHROMIUM_PATH;
  const browser = await pw.chromium.launch(exe ? { executablePath: exe } : {});
  const files: string[] = [];
  try {
    const page = await browser.newPage({ viewport: { width: w, height: h }, deviceScaleFactor: 1 });
    for (let i = 0; i < slides.length; i++) {
      await page.setContent(slideHtml(slides[i], theme, i, slides.length, w, h), { waitUntil: "networkidle" });
      const file = path.join(dir, `slide-${String(i + 1).padStart(2, "0")}.jpg`);
      // Instagram only accepts JPEG
      await page.screenshot({ path: file, type: "jpeg", quality: 92 });
      files.push(file);
    }
  } finally {
    await browser.close();
  }
  const publicUrls = config.publicBaseUrl
    ? files.map((f) => {
        const name = `${id}-${path.basename(f)}`;
        fs.copyFileSync(f, path.join(config.dataDir, "media", name));
        return `${config.publicBaseUrl}/media/${name}`;
      })
    : undefined;
  return { id, dir, files, publicUrls, size: `${w}x${h}` };
}
