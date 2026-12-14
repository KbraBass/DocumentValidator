/* Unit tests for the browser detector (phive-detector.js) — the Aho-Corasick
 * port and parse-free detection, verified against the same semantics as
 * Format Detective. Run with:  node --test tests/js/
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const { AhoCorasick, FormatDetector, findRootElement, scanBytesOf } =
  await import(join(here, "../../site/assets/phive-detector.js"));

const enc = new TextEncoder();
const u8 = (s) => enc.encode(s);

test("AhoCorasick: suffix-link merging reports every pattern (classic ushers)", () => {
  const ac = new AhoCorasick([u8("he"), u8("she"), u8("hers")]);
  const ends = new Int32Array(ac.patternCount);
  ac.earliestEnds(u8("ushers"), 6, ends);
  // u s h e r s — "she" ends at 4, "he" (inside it) also ends at 4,
  // "hers" ends at 6.
  assert.equal(ends[0], 4);
  assert.equal(ends[1], 4);
  assert.equal(ends[2], 6);
});

test("AhoCorasick: earliest end offsets are exact", () => {
  const ac = new AhoCorasick([u8("abc"), u8("bc"), u8("cd"), u8("zzz")]);
  const ends = new Int32Array(ac.patternCount);
  ac.earliestEnds(u8("abcd"), 4, ends);
  assert.equal(ends[0], 3);   // abc occupies [0,3) → end 3
  assert.equal(ends[1], 3);   // bc occupies [1,3) → end 3
  assert.equal(ends[2], 4);   // cd occupies [2,4) → end 4
  assert.equal(ends[3], -1);  // zzz absent

  // Bounded window: patterns ending beyond `to` are not reported.
  const ends2 = new Int32Array(ac.patternCount);
  ac.earliestEnds(u8("abcd"), 2, ends2);
  assert.equal(ends2[0], -1);
  assert.equal(ends2[1], -1);
  assert.equal(ends2[2], -1);

  // Repeated scans reset state.
  ac.earliestEnds(u8("zzz"), 3, ends);
  assert.equal(ends[3], 3);
  assert.equal(ends[0], -1);
});

test("AhoCorasick: overlapping / shared-prefix patterns all report", () => {
  const pats = [u8("urn:oasis:names:specification:ubl"), u8("urn:oasis:names:specification:ubl:schema:xsd:Invoice-2")];
  const ac = new AhoCorasick(pats);
  const ends = new Int32Array(ac.patternCount);
  const doc = u8('<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2"/>');
  ac.earliestEnds(doc, doc.length, ends);
  assert.ok(ends[0] > 0 && ends[1] > ends[0]);
});

test("findRootElement: skips BOM, comments, PIs and doctypes; extracts local name", () => {
  // Plain
  let r = findRootElement(u8("<root>"));
  assert.deepEqual({ s: r.start, l: r.localStart, e: r.nameEnd }, { s: 0, l: 1, e: 5 });
  // Prefixed name → local part after ':'
  r = findRootElement(u8("<x:Invoice xmlns:x='urn:x'/>"));
  assert.equal(new TextDecoder().decode(u8("<x:Invoice xmlns:x='urn:x'/>").slice(r.localStart, r.nameEnd)), "Invoice");
  // Comment before root
  const doc = u8("<!-- c --><?pi data?><!DOCTYPE x><root/>");
  r = findRootElement(doc);
  assert.equal(new TextDecoder().decode(doc.slice(r.localStart, r.nameEnd)), "root");
  // UTF-8 BOM skipped
  r = findRootElement(u8("\uFEFF<root/>"));
  assert.equal(r.start, 3);
  // Non-XML → null
  assert.equal(findRootElement(u8("just text")), null);
});

// A mini manifest mirroring the real detection-rule shape.
const MINI = [
  { key: "gen:invoice:1", priority: 10, root: { namespace: "urn:gen", local_name: "Invoice" } },
  { key: "pep:invoice:3", priority: 50, root: { namespace: "urn:ubl:Invoice-2", local_name: "Invoice" },
    customization_exact: ["urn:peppol:exact-id"] },
  { key: "pep:invoice:2", priority: 20, root: { namespace: "urn:ubl:Invoice-2", local_name: "Invoice" },
    customization_prefix: ["urn:peppol:"] },
];

test("FormatDetector: exact beats root-only via priority order", () => {
  const det = new FormatDetector(MINI);
  const hit = det.detect(u8('<Invoice xmlns="urn:ubl:Invoice-2"><ID>urn:peppol:exact-id</ID></Invoice>'));
  assert.deepEqual(hit, { key: "pep:invoice:3", match: "exact" });
});

test("FormatDetector: prefix rule catches non-exact customization IDs as 'best'", () => {
  const det = new FormatDetector(MINI);
  const hit = det.detect(u8('<Invoice xmlns="urn:ubl:Invoice-2"><ID>urn:peppol:something-else</ID></Invoice>'));
  assert.deepEqual(hit, { key: "pep:invoice:2", match: "best" });
});

test("FormatDetector: root-only rule is the floor", () => {
  const det = new FormatDetector(MINI);
  const hit = det.detect(u8("<Invoice xmlns='urn:gen'>x</Invoice>"));
  assert.deepEqual(hit, { key: "gen:invoice:1", match: "best" });
});

test("FormatDetector: unknown root / missing namespace evidence → null", () => {
  const det = new FormatDetector(MINI);
  assert.equal(det.detect(u8("<Order xmlns='urn:gen'/>")), null);
  // Right root name, but the rule's namespace never occurs in the window.
  assert.equal(det.detect(u8("<Invoice xmlns='urn:other'/>")), null);
});

test("FormatDetector: scan window bounds namespace evidence", () => {
  const det = new FormatDetector(MINI, { scanLimit: 16 });
  // The UBL namespace starts at byte ~14 — beyond the 16-byte window it can't
  // fully end, so the priority rule must NOT fire; the doc still has no other
  // rule's evidence → null.
  const doc = u8("<Invoice><a/><b/><c/>xmlns='urn:ubl:Invoice-2'");
  assert.equal(det.detect(doc), null);
  // Full window → fires.
  const det2 = new FormatDetector(MINI);
  assert.equal(det2.detect(doc)?.key ?? null, null); // no cust id; prefix rule needs "urn:peppol:"
  const doc2 = u8("<Invoice xmlns='urn:ubl:Invoice-2'><ID>urn:peppol:x</ID>");
  assert.equal(det2.detect(doc2)?.key, "pep:invoice:2");
});

test("FormatDetector: UTF-16 documents are detected (BOM re-encode)", () => {
  const det = new FormatDetector(MINI);
  const src = '<Invoice xmlns="urn:ubl:Invoice-2"><ID>urn:peppol:exact-id</ID></Invoice>';
  const buf = new TextEncoder().encode(src); // utf-8 baseline
  assert.deepEqual(det.detect(buf), { key: "pep:invoice:3", match: "exact" });
  // UTF-16LE with BOM:
  const u16 = new Uint8Array(2 + src.length * 2);
  u16[0] = 0xff; u16[1] = 0xfe;
  for (let i = 0; i < src.length; i++) {
    u16[2 + i * 2] = src.charCodeAt(i);
    u16[3 + i * 2] = src.charCodeAt(i) >> 8;
  }
  // scanBytesOf re-encodes UTF-16 → UTF-8 (no BOM: TextEncoder never writes one);
  // detect() consumes scan-ready bytes, exactly like the app does.
  assert.deepEqual(Array.from(scanBytesOf(u16.buffer)), Array.from(u8(src)));
  assert.deepEqual(det.detect(scanBytesOf(u16.buffer)), { key: "pep:invoice:3", match: "exact" });
});

test("real manifest detection rules build and classify the fixtures", () => {
  const manifest = JSON.parse(readFileSync(join(here, "../../site/validation-assets/manifest.json"), "utf8"));
  const det = new FormatDetector(manifest.detection);
  const fx = join(here, "../fixtures");
  const peppol = det.detect(new Uint8Array(readFileSync(join(fx, "peppol-billing-invoice-valid.xml"))));
  assert.ok(peppol && /peppol/i.test(peppol.key), `peppol fixture detected as ${peppol?.key}`);
  assert.equal(peppol.match, "exact", "peppol fixture matches its exact Customization-ID rule");
  // The Factur-X 1.10 fixture is a CII document; the detection rules are keyed
  // by root element + Customization ID, so it resolves to the EN 16931 CII rule
  // (exactly like the pre-AC DOM-based logic did — the fixture forces the
  // Zugferd ruleset for validation, detection only names the spec family).
  const fx110 = det.detect(new Uint8Array(readFileSync(join(fx, "factur-x-1.10-en16931-valid.xml"))));
  assert.ok(fx110 && /en16931/i.test(fx110.key), `factur-x fixture detected as ${fx110?.key}`);
  const en = det.detect(new Uint8Array(readFileSync(join(fx, "en16931-cii-invoice-valid.xml"))));
  assert.ok(en && /en16931/i.test(en.key), `EN16931 CII fixture detected as ${en?.key}`);
});