// Hook patterns: what kind of opening a hook is, so winners and flops can be compared by shape.
// Patterns and power words adapted from Ootto's MIT hook-mining skill (github.com/Ootto-AI/claude-content-skills),
// with Miindtraa's own winning shapes (inner thought, doubt-first, story) checked first.

export const HOOK_PATTERNS: [string, RegExp][] = [
  ["cta-first", /^(comment|save|dm|follow|share|tag|link in bio)\b/i],
  ["doubt-first", /^(i agree|i know (this|it)|(this|it) (might |may )?sounds? (weird|crazy|silly|too simple|strange)|sounds? (weird|crazy|silly)|you('ll| will) think)\b|\b(sounds? (weird|crazy|silly|too simple)|might sound)\b/i],
  ["inner-thought", /^["“'‘]|^(i think|i feel|i keep|i can't stop|why do i|why am i|my brain|my mind|i always|i never|i'm (so|just|not)|am i)\b/i],
  ["our-news", /^(both|our|we('ve| have| are|'re)?|i can't believe|so proud|excited|grateful|that's exactly what we)\b/i],
  ["story", /^([A-Z][a-z]+ (was|is|had|has|kept|said|came|told|sat|walked)\b|[A-Z][a-z]+'s (client|student|mother|husband)\b|(my|a|one) (client|student|patient|friend)\b|three years ago|last (week|month|year))/],
  ["result-proof", /^\bi\b.*\b(made|built|got|hit|earned|grew|went from|turned)\b|\b\d[\d,.]*(k|m|l|lakh)?\+?\s*(views|followers|clients|leads|sales|students|sessions)\b/i],
  ["time-bound", /\bin\s+\d+\s*(second|minute|hour|day|week|month|year)s?\b|\bfor\s+\d+\s*(day|week|month)s?\b/i],
  ["contrarian", /\byou'?re\s+(doing|using|making)\b.*\bwrong\b|^stop\s+\w+|\bnobody\s+tells\b|\bunpopular\b|\bbackwards\b/i],
  ["secret-gap", /\b(nobody|no one|99%|most (people|healers|coaches))\b.*\b(knows?|talks?|realiz\w*|tells?)\b|\bsecret\b|\bhidden\b|\bnever\s+told\b/i],
  ["listicle", /^\s*\d+[.)]?\s+\w+|\b(these|top)\s+\d+\b|\b\d+\s+(signs|ways|things|reasons|mistakes|steps|questions)\b/i],
  ["how-to", /^(how\s+(to|i)|this is how|here'?s how)\b/i],
  ["if-you", /^(if you('re| are)?|are you tired|tired of)\b/i],
  ["warning-fear", /^(don'?t|never|avoid|warning)\b|\b(mistakes?|killing|ruining|before you)\b/i],
  ["comparison", /\bvs\.?\b|\bversus\b|\binstead of\b|\bbetter than\b/i],
  ["question", /\?\s*$|^(what|why|how|who|when|can|do|did|is|are|should|have you)\b.*\?/i],
  ["curiosity-tease", /\bwatch (this|till)\b|\bwait (for|till)\b|\buntil\b|\bthe last one\b/i],
];

export function hookPattern(hook: string) {
  // Ignore leading emoji and symbols ("💬 Comment LIFE...") but keep quotes and digits, which carry meaning.
  const h = (hook || "").trim().replace(/^[^\p{L}\p{N}"“'‘]+/u, "");
  for (const [name, re] of HOOK_PATTERNS) if (re.test(h)) return name;
  return "plain-statement";
}

// Words that carry the charge in a hook. In a remix these are the words to swap; the structure stays.
const POWER = new Set(
  (
    "free secret hidden proven instantly instant actually literally nobody everyone crazy insane illegal hack ultimate brutal exact " +
    "stop never always worst best broken dead killing ruining genius stupid obsessed addictive unfair weird dirty banned forbidden " +
    "shocking wild real truth lie mistake fastest easiest only guilty guilt tired exhausted stuck overdrive overthinking trauma " +
    "fear scared ashamed weird simple wrong backwards"
  ).split(" "),
);
export function powerWords(hook: string) {
  return [...new Set((hook || "").toLowerCase().match(/[a-z']+/g) || [])].filter((w) => POWER.has(w)).sort();
}

// Curiosity and contrarian wording (Ootto's virality data: these hooks had a higher median on their account).
export const CURIOSITY = /\b(doesn'?t make sense|nobody|no one|99%|most people|stop|until|wrong|backwards|weird|secret|hidden|actually|the real reason|why (do|does|am|is)|what if)\b/i;

// The first-3-seconds checklist from Ootto's MIT virality skill. Text alone cannot check motion, so it is returned
// for the person editing the video to tick.
export const FIRST_3_SECONDS = [
  "Frame 0 already moves: no fade-in, black frame or still title card.",
  "Frame 0 shows something the viewer recognises at once (their problem, a real DM, a real session), not abstract art.",
  "The biggest element fills 40%+ of the frame and moves from frame 1.",
  "Something happens before 3 seconds: a number locks, a DM pops up, a card drops on the tier board.",
  "The claim lands around 1.2 to 1.6 seconds, word by word, big and high contrast.",
  "The first spoken word comes within 0.5 seconds and is the subject, not filler ('Hi guys', 'So').",
  "It works on mute.",
  "It is about the viewer's own life or practice, not about us.",
];

export function median(xs: number[]) {
  const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// Group our own posts by hook pattern and report which shape wins, with the exception count
// (method from Ootto's MIT story-audit skill: medians, not means, and say whether it is a rule or a tendency).
export function hookPatternAudit(posts: { hook: string; views: number; date?: string; permalink?: string }[]) {
  // Reposts of the same hook count once (their best copy), so a pattern is not credited three times for one video.
  const byHook = new Map<string, { hook: string; views: number; copies: number; date?: string; permalink?: string }>();
  for (const p of posts) {
    const key = (p.hook || "").trim().toLowerCase().slice(0, 80);
    if (!key) continue;
    const cur = byHook.get(key);
    if (!cur) byHook.set(key, { hook: p.hook, views: p.views || 0, copies: 1, date: p.date, permalink: p.permalink });
    else {
      cur.copies++;
      if ((p.views || 0) > cur.views) Object.assign(cur, { views: p.views || 0, date: p.date, permalink: p.permalink });
    }
  }
  const uniq = [...byHook.values()].map((h) => ({ ...h, pattern: hookPattern(h.hook) }));
  const groups = new Map<string, typeof uniq>();
  for (const h of uniq) groups.set(h.pattern, [...(groups.get(h.pattern) || []), h]);
  const rows = [...groups.entries()]
    .map(([pattern, hs]) => {
      const v = hs.map((h) => h.views);
      return {
        pattern,
        n: hs.length,
        medianViews: Math.round(median(v) || 0),
        meanViews: Math.round(v.reduce((s, x) => s + x, 0) / hs.length),
        best: [...hs].sort((a, b) => b.views - a.views)[0],
        worst: [...hs].sort((a, b) => a.views - b.views)[0],
      };
    })
    .sort((a, b) => b.medianViews - a.medianViews);
  const solid = rows.filter((r) => r.n >= 3);
  const top = solid[0];
  const bottom = solid[solid.length - 1];
  let verdict: any = null;
  if (top && bottom && top !== bottom) {
    const floor = top.worst.views;
    const crossover = uniq.filter((h) => h.pattern === bottom.pattern && h.views > floor).length;
    verdict = {
      split: `"${top.pattern}" hooks: median ${top.medianViews} views (n=${top.n}). "${bottom.pattern}" hooks: median ${bottom.medianViews} (n=${bottom.n}).`,
      crossover,
      strength: crossover === 0 ? "rule so far: no losing-shape hook has beaten the worst winning-shape hook" : `tendency: ${crossover} of ${bottom.n} "${bottom.pattern}" hooks beat the worst "${top.pattern}" hook`,
      rewriteThis: bottom.worst,
    };
  }
  const split = (test: (h: string) => boolean) => {
    const yes = uniq.filter((h) => test(h.hook)).map((h) => h.views);
    const no = uniq.filter((h) => !test(h.hook)).map((h) => h.views);
    return { with: { n: yes.length, medianViews: Math.round(median(yes) || 0) }, without: { n: no.length, medianViews: Math.round(median(no) || 0) } };
  };
  return {
    uniqueHooks: uniq.length,
    repostsFolded: posts.length - uniq.length,
    byPattern: rows,
    verdict,
    sayYouFirstLine: split((h) => /\byou(r)?\b/i.test(h)),
    curiosityWords: split((h) => CURIOSITY.test(h)),
  };
}
