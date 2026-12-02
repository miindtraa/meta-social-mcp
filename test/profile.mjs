// Unit checks for the profile audit's keyword logic (no network).
import assert from "node:assert/strict";
import { ctaKeywordsIn, keywordStatus } from "../dist/profile.js";

const reg = {
  automated: new Set(["P_AUTO"]),
  commentAll: new Set(["MORNING", "RITUAL"]),
  dm: new Set(["TRIBE", "NQH", "MONEY", "MORNING"]),
  registryKnown: true,
};

let passed = 0;
const t = (label, fn) => {
  fn();
  passed++;
  console.log("ok -", label);
};

t("finds comment and DM keywords with straight and curly quotes", () => {
  const k = ctaKeywordsIn('Comment "NQH" & we will send it.\nOr DM us “TRIBE”. comment ‘70 DAYS’ too. Comment "NQH" again');
  assert.deepEqual(k, [
    { verb: "comment", keyword: "NQH" },
    { verb: "dm", keyword: "TRIBE" },
    { verb: "comment", keyword: "70 DAYS" },
  ]);
});

t("a DM-only keyword asked as a comment is dead unless the post has its own automation", () => {
  const k = ctaKeywordsIn('comment "TRIBE" below');
  assert.equal(keywordStatus("P1", k, reg).status, "dead");
  assert.equal(keywordStatus("P_AUTO", k, reg).status, "ok");
});

t("all-posts comment keywords and live DM keywords pass", () => {
  assert.equal(keywordStatus("P1", ctaKeywordsIn('Comment "MORNING"'), reg).status, "ok");
  assert.equal(keywordStatus("P1", ctaKeywordsIn('DM us "MONEY"'), reg).status, "ok");
  assert.equal(keywordStatus("P1", ctaKeywordsIn('DM us "ROADMAP"'), reg).status, "dead");
});

t("no registry means unknown, not a false alarm", () => {
  const r = keywordStatus("P1", ctaKeywordsIn('comment "TRIBE"'), { ...reg, registryKnown: false });
  assert.equal(r.status, "unknown");
});

console.log(`profile: ${passed} passed`);
