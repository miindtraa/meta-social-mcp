/**
 * Quality signals shared by the reports.
 *
 * Skip rate = share of plays swiped away in the first seconds. On @miindtraa's own reels (Nov-Dec 2026,
 * 88 reels) it separated winners from flops better than anything else: under 45% nearly always passed
 * 1,000 views, 55% and over almost never did.
 */
export const SKIP_KEEP = 45;
export const SKIP_DROP = 55;

const mid = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const i = Math.floor(s.length / 2);
  return s.length % 2 ? s[i] : (s[i - 1] + s[i]) / 2;
};

export function skipVerdict(skipRate?: number | null): "keep" | "rework opening" | "drop" | undefined {
  if (skipRate == null || !Number.isFinite(skipRate)) return undefined;
  if (skipRate < SKIP_KEEP) return "keep";
  return skipRate < SKIP_DROP ? "rework opening" : "drop";
}

/** Views and how often a reel passed 1,000, per skip-rate band. */
export function skipBands(rows: { skipRatePct?: number; views: number }[]) {
  const reels = rows.filter((r) => r.skipRatePct != null) as { skipRatePct: number; views: number }[];
  if (!reels.length) return undefined;
  const band = (name: string, f: (s: number) => boolean) => {
    const g = reels.filter((r) => f(r.skipRatePct));
    return { band: name, reels: g.length, medianViews: mid(g.map((r) => r.views)), over1000Views: g.filter((r) => r.views >= 1000).length };
  };
  return [
    band(`under ${SKIP_KEEP}% (keep)`, (s) => s < SKIP_KEEP),
    band(`${SKIP_KEEP} to ${SKIP_DROP}% (rework opening)`, (s) => s >= SKIP_KEEP && s < SKIP_DROP),
    band(`${SKIP_DROP}% and over (drop)`, (s) => s >= SKIP_DROP),
  ];
}

/**
 * Public counts cannot prove a post was boosted. Many views with almost no likes or comments is the
 * usual trace of paid reach, so such posts should not be used as models until a person has looked.
 */
export function lowInteraction(p: { views?: number | null; likes?: number | null; comments?: number | null }) {
  if (p.views == null || p.views < 10000) return undefined;
  const hidden = p.likes == null;
  const rate = (((p.likes || 0) + (p.comments || 0)) / p.views) * 100;
  if (rate >= (hidden ? 0.01 : 0.4)) return undefined;
  return `possibly boosted: ${Math.round(p.views).toLocaleString("en-US")} views but ${hidden ? "likes hidden and " : `${p.likes} likes, `}${p.comments ?? 0} comments`;
}
