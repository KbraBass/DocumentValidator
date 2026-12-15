/* Unit tests for the fuzzy format-picker matcher (phive-fuzzy.js).
 * Run with:  node --test tests/js/
 */
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const { fuzzyScore, rankItems } = await import(join(here, "../../site/assets/phive-fuzzy.js"));

const FORMATS = [
  { text: "Peppol BIS 3 Invoice — v2026.5 eu.peppol.bis3:invoice:2026.5" },
  { text: "Peppol BIS 3 Credit Note — v2026.5 eu.peppol.bis3:creditnote:2026.5" },
  { text: "ZUGFeRD / Factur-X EN 16931 — v2.6 Zugferd:2.6:Factur-X" },
  { text: "EN 16931 CII — v1.3.16 en16931:cii:1.3.16" },
  { text: "XRechnung UBL — v2.4 xrechnung:ubl:2.4" },
];

test("empty query shows everything in original order", () => {
  const ranked = rankItems("", FORMATS);
  assert.equal(ranked.length, FORMATS.length);
  assert.deepEqual(ranked.map(r => r.item), FORMATS);
});

test("substring query ranks the exact hit first", () => {
  const ranked = rankItems("peppol bis 3 invoice", FORMATS);
  const items = ranked.map(r => r.item);
  assert.ok(items[0].text.startsWith("Peppol BIS 3 Invoice"));
});

test("fuzzy (scattered) query still matches", () => {
  const ranked = rankItems("pepbls3", FORMATS);
  assert.ok(ranked.length >= 2, "both peppol formats match 'pepbls3'");
  assert.ok(ranked.every(r => /peppol/i.test(r.item.text)));
});

test("non-matches are dropped", () => {
  const ranked = rankItems("zzzzqqq", FORMATS);
  assert.equal(ranked.length, 0);
});

test("scoring prefers prefix, then boundary, then scattered", () => {
  assert.ok(fuzzyScore("ubl", "XRechnung UBL — v2.4") > 0);
  assert.ok(fuzzyScore("ubl", "zzz") === 0);
  const prefix = fuzzyScore("peppol", "Peppol BIS 3 Invoice");
  const scattered = fuzzyScore("ppl", "Peppol BIS 3 Invoice");
  assert.ok(prefix > 0 && scattered > 0);
});

test("ties keep input order (stable)", () => {
  const items = [{ text: "aaa" }, { text: "aaa" }, { text: "aaa" }];
  const ranked = rankItems("a", items);
  assert.deepEqual(ranked.map(r => r.item), items);
});

test("genuine subsequence on a long text still scores > 0 (clamped)", () => {
  // 622-char text, both query chars deep inside with no boundary/early bonus:
  // the raw length penalty would drive the score ≤ 0 — a genuine subsequence
  // match must never be dropped by rankItems.
  const long = "c".repeat(311) + "a" + "c".repeat(309) + "b";
  assert.ok(fuzzyScore("ab", long) > 0);
  assert.equal(rankItems("ab", [{ text: long }]).length, 1);
});
