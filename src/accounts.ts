import { config } from "./config.js";
import { graphGet } from "./graph.js";

export interface Account {
  pageId: string;
  pageName: string;
  pageToken: string;
  igId?: string;
  igUsername?: string;
  igName?: string;
  followers?: number;
}

let cached: { at: number; list: Account[] } | null = null;

const IG_FIELDS = "instagram_business_account{id,username,name,followers_count}";

export async function listAccounts(force = false): Promise<Account[]> {
  if (!config.accessToken) throw new Error("META_ACCESS_TOKEN is not set. Follow SETUP.md to create one.");
  if (cached && !force && Date.now() - cached.at < 30 * 60e3) return cached.list;
  let list: Account[] = [];
  try {
    const res = await graphGet("me/accounts", { fields: `id,name,access_token,${IG_FIELDS}`, limit: 100 });
    list = (res.data || []).map(toAccount);
  } catch {
    list = [];
  }
  if (list.length === 0) {
    // The token may itself be a Page token.
    const me = await graphGet("me", { fields: `id,name,${IG_FIELDS}` });
    if (me.instagram_business_account || me.id) list = [toAccount({ ...me, access_token: config.accessToken })];
  }
  cached = { at: Date.now(), list };
  return list;
}

function toAccount(p: any): Account {
  const ig = p.instagram_business_account;
  return {
    pageId: p.id,
    pageName: p.name,
    pageToken: p.access_token || config.accessToken,
    igId: ig?.id,
    igUsername: ig?.username,
    igName: ig?.name,
    followers: ig?.followers_count,
  };
}

// Accepts an IG username (with or without @), IG id, Page id or Page name.
export async function resolveAccount(ref?: string, needIg = false): Promise<Account> {
  const list = await listAccounts();
  if (list.length === 0) throw new Error("No Facebook Pages are visible to this token. Assign your Page to the System User.");
  const want = (ref || config.defaultAccount || "").trim().replace(/^@/, "").toLowerCase();
  let acc: Account | undefined;
  if (want) {
    acc =
      list.find((a) => a.igId?.toLowerCase() === want || a.pageId.toLowerCase() === want) ||
      list.find((a) => a.igUsername?.toLowerCase() === want) ||
      list.find((a) => a.pageName.toLowerCase() === want) ||
      list.find((a) => a.pageName.toLowerCase().includes(want) || a.igUsername?.toLowerCase().includes(want));
    if (!acc) {
      const names = list.map((a) => (a.igUsername ? `@${a.igUsername}` : a.pageName)).join(", ");
      throw new Error(`No account matches "${ref}". Available: ${names}`);
    }
  } else {
    acc = needIg ? list.find((a) => a.igId) || list[0] : list[0];
  }
  if (needIg && !acc.igId) {
    throw new Error(`Page "${acc.pageName}" has no Instagram professional account linked. Link it in Meta Business Suite.`);
  }
  return acc;
}

export async function igAccount(ref?: string) {
  const a = await resolveAccount(ref, true);
  return { ...a, igId: a.igId! };
}
