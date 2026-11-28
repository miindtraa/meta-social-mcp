import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Project root (one level above dist/ or src/), so paths work no matter where Claude launches us from.
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Minimal .env loader so the server runs without extra dependencies.
function loadDotEnv(file: string) {
  if (!fs.existsSync(file)) return;
  for (const raw of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

loadDotEnv(process.env.ENV_FILE || (fs.existsSync(path.resolve(process.cwd(), ".env")) ? path.resolve(process.cwd(), ".env") : path.join(ROOT, ".env")));

function bool(v: string | undefined, def: boolean) {
  if (v === undefined || v === "") return def;
  return ["1", "true", "yes", "on"].includes(v.toLowerCase());
}

export const config = {
  accessToken: process.env.META_ACCESS_TOKEN || "",
  appSecret: process.env.META_APP_SECRET || "",
  graphVersion: process.env.META_GRAPH_VERSION || "v25.0",
  graphHost: (process.env.META_GRAPH_HOST || "https://graph.facebook.com").replace(/\/$/, ""),
  defaultAccount: process.env.DEFAULT_ACCOUNT || "",
  dataDir: path.resolve(process.env.DATA_DIR || path.join(ROOT, "data")),
  transport: (process.env.MCP_TRANSPORT || "stdio") as "stdio" | "http",
  port: Number(process.env.PORT || 8787),
  pathSecret: process.env.MCP_PATH_SECRET || "",
  publicBaseUrl: (process.env.PUBLIC_BASE_URL || "").replace(/\/$/, ""),
  autopilot: bool(process.env.AUTOPILOT_ENABLED, true),
  autopilotIntervalMin: Number(process.env.AUTOPILOT_INTERVAL_MIN || 3),
  publishWaitSec: Number(process.env.PUBLISH_WAIT_SEC || 240),
};

export function graphBase() {
  return `${config.graphHost}/${config.graphVersion}`;
}

fs.mkdirSync(config.dataDir, { recursive: true });
fs.mkdirSync(path.join(config.dataDir, "media"), { recursive: true });
