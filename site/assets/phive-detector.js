/* Parse-free format detection for the browser, using the same underlying
 * logic as Basware's Format Detective (format-detective / format-detective-java,
 * vendored into bastron):
 *
 *   1. AhoCorasick  — a dense byte automaton reporting the earliest end of
 *      every pattern in ONE pass over the raw document bytes. Faithful port of
 *      formatdetective/AhoCorasick.java: full DFA (goto expanded through
 *      failure links, so a step is one array load), BFS construction, and the
 *      same earliestEnds() contract.
 *   2. findRootElement — byte-level scan for the document element (skipping
 *      comments, processing instructions and doctypes), port of
 *      formatdetective/Evidence.findRootElement. No DOM, no XML parse: the
 *      local name is read straight out of the bytes.
 *   3. Rule ordering — detection rules are evaluated highest-priority first;
 *      among same-priority rules the most specific evidence wins (the longest
 *      matching exact Customization-ID literal), so a generic rule whose
 *      literal is a proper substring of a more specific rule's literal can
 *      never shadow it (e.g. the Italian Peppol/AGID IDs extend the generic
 *      Peppol billing ID — the specific rule must win). Manifest order breaks
 *      any remaining ties (stable sort).
 *
 * Two evidence modes:
 *
 *   • Byte mode — detect(bytes): Format Detective parity. Every gate is "the
 *     rule's literal occurs somewhere in the bounded scan window" (default
 *     64 KiB; the automaton pass is bounded, findRootElement is not). This is
 *     file-scoped semantics: a literal inside a comment or an embedded
 *     reference counts as evidence.
 *   • Field mode — detect(bytes, evidence) with evidence = the parsed
 *     document's { ns, local, customizationID } (the app's inspectDocument
 *     meta): the namespace gate is equality against the parsed namespace and
 *     the Customization-ID evidence is evaluated against the document's actual
 *     field values (exact = equality; contains / prefix against the value) —
 *     the same semantics tools/validate.py uses, so browser and CLI agree.
 *
 * One automaton is built for ALL rules; one pass classifies a file. Empty
 * literals are ignored at construction (an empty pattern has no root-goto
 * entry, so the automaton could never report it); a rule whose only evidence
 * literals are empty behaves as a root-only rule.
 */

// ── Byte helpers (port of formatdetective/Text.java) ────────────────
const BOM = [0xef, 0xbb, 0xbf];
const COMMENT_OPEN = [0x21, 0x2d, 0x2d];   // "!--"
const COMMENT_CLOSE = [0x2d, 0x2d, 0x3e]; // "-->"
const PI_CLOSE = [0x3f, 0x3e];             // "?>"

const encoder = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;
export function utf8(text) {
  return encoder ? encoder.encode(text) : Uint8Array.from(Buffer.from(text, "utf8"));
}

function isNameByte(b) {
  return (b >= 0x61 && b <= 0x7a)   // a-z
      || (b >= 0x41 && b <= 0x5a)  // A-Z
      || (b >= 0x30 && b <= 0x39)  // 0-9
      || b === 0x5f                // _
      || b === 0x2d                // -
      || b === 0x2e                // .
      || b === 0x3a                // :
      || b >= 0x80;                // non-ASCII (XML name chars, lossily)
}

function startsWith(bytes, offset, prefix) {
  if (offset < 0 || offset + prefix.length > bytes.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (bytes[offset + i] !== prefix[i]) return false;
  }
  return true;
}

function indexOfByte(bytes, value, from) {
  for (let i = Math.max(from, 0); i < bytes.length; i++) {
    if (bytes[i] === value) return i;
  }
  return -1;
}

function indexOfSeq(bytes, seq, from) {
  for (let i = Math.max(from, 0); i + seq.length <= bytes.length; i++) {
    if (startsWith(bytes, i, seq)) return i;
  }
  return -1;
}

// ── Aho-Corasick (port of formatdetective/AhoCorasick.java) ─────────
export class AhoCorasick {
  #transitions;   // dense DFA: transitions[state * 256 + symbol] → next state
  #outputs;       // per state: Int32Array of pattern ids reported, or null
  #lengths;
  #startBytes;    // boolean[256]: bytes that can start a pattern

  /** @param {Uint8Array[]} patterns */
  constructor(patterns) {
    // Trie (goto function) as -1-filled rows.
    const goTo = [new Int32Array(256).fill(-1)];
    const output = [[]];
    this.#lengths = new Int32Array(patterns.length);
    for (let p = 0; p < patterns.length; p++) {
      const bytes = patterns[p];
      this.#lengths[p] = bytes.length;
      let state = 0;
      for (let i = 0; i < bytes.length; i++) {
        const symbol = bytes[i] & 0xff;
        if (goTo[state][symbol] < 0) {
          goTo[state][symbol] = goTo.length;
          goTo.push(new Int32Array(256).fill(-1));
          output.push([]);
        }
        state = goTo[state][symbol];
      }
      output[state].push(p);
    }

    // BFS: expand the partial DFA into a full DFA through failure links.
    const states = goTo.length;
    const failure = new Int32Array(states);
    const transitions = new Int32Array(states * 256);
    const queue = [];
    let head = 0;
    for (let symbol = 0; symbol < 256; symbol++) {
      const next = goTo[0][symbol];
      transitions[symbol] = Math.max(next, 0);
      if (next > 0) queue.push(next);
    }
    while (head < queue.length) {
      const state = queue[head++];
      // Merge the failure state's outputs into this state's (suffix links).
      const failOut = output[failure[state]];
      if (failOut.length) output[state].push(...failOut);
      for (let symbol = 0; symbol < 256; symbol++) {
        const next = goTo[state][symbol];
        if (next >= 0) {
          failure[next] = transitions[failure[state] * 256 + symbol];
          transitions[state * 256 + symbol] = next;
          queue.push(next);
        } else {
          transitions[state * 256 + symbol] = transitions[failure[state] * 256 + symbol];
        }
      }
    }

    this.#transitions = transitions;
    this.#outputs = output.map(out => {
      if (!out.length) return null;
      return Int32Array.from([...new Set(out)]);
    });
    this.#startBytes = new Uint8Array(256);
    for (let symbol = 0; symbol < 256; symbol++) {
      this.#startBytes[symbol] = goTo[0][symbol] > 0 ? 1 : 0;
    }
  }

  get patternCount() { return this.#lengths.length; }

  /**
   * Fills {@code ends} (an Int32Array of patternCount) with the earliest END
   * offset (exclusive, 1-based like the Java original) of each pattern within
   * {@code bytes[0..to)}, or -1 when the pattern does not occur there.
   * One pass over the input reports every pattern at once.
   */
  earliestEnds(bytes, to, ends) {
    ends.fill(-1);
    let remaining = ends.length;
    if (!remaining) return;
    const transitions = this.#transitions;
    const outputs = this.#outputs;
    const startBytes = this.#startBytes;
    let state = 0;
    let index = 0;
    while (index < to && remaining > 0) {
      if (state === 0) {
        // Skip bytes that cannot start any pattern in one sweep.
        while (index < to && !startBytes[bytes[index]]) index++;
        if (index === to) break;
      }
      state = transitions[state * 256 + bytes[index]];
      const reported = outputs[state];
      if (reported) {
        for (let i = 0; i < reported.length; i++) {
          const p = reported[i];
          if (ends[p] < 0) {
            ends[p] = index + 1;
            remaining--;
          }
        }
      }
      index++;
    }
  }
}

// ── Document element, read from raw bytes (port of Evidence.findRootElement) ──
/**
 * Locates the document element without parsing: returns
 * { start, localStart, nameEnd } byte offsets, or null when no element opens
 * (JSON, EDIFACT, binary, truncated markup). Comments, processing
 * instructions and doctypes are skipped.
 */
export function findRootElement(bytes, from = 0) {
  const length = bytes.length;
  let position = from === 0 && startsWith(bytes, 0, BOM) ? 3 : from;
  for (;;) {
    const start = indexOfByte(bytes, 0x3c /* < */, position);
    if (start < 0) return null;
    if (startsWith(bytes, start + 1, COMMENT_OPEN)) {
      const close = indexOfSeq(bytes, COMMENT_CLOSE, start + 4);
      if (close < 0) return null;
      position = close + 3;
    } else if (start + 1 < length && bytes[start + 1] === 0x3f /* ? */) {
      const close = indexOfSeq(bytes, PI_CLOSE, start + 2);
      if (close < 0) return null;
      position = close + 2;
    } else if (start + 1 < length && bytes[start + 1] === 0x21 /* ! */) {
      const close = indexOfByte(bytes, 0x3e /* > */, start + 2);
      if (close < 0) return null;
      position = close + 1;
    } else {
      const nameStart = start + 1;
      let nameEnd = nameStart;
      while (nameEnd < length && isNameByte(bytes[nameEnd])) nameEnd++;
      if (nameEnd === nameStart || nameEnd === length) return null;
      let localStart = nameStart;
      for (let i = nameStart; i < nameEnd; i++) {
        if (bytes[i] === 0x3a /* : */) localStart = i + 1;
      }
      return { start, localStart, nameEnd };
    }
  }
}

// ── Scan-buffer preparation ──────────────────────────────────────────
const decoderUtf16Le = typeof TextDecoder !== "undefined" ? new TextDecoder("utf-16le") : null;
const decoderUtf16Be = typeof TextDecoder !== "undefined" ? new TextDecoder("utf-16be") : null;

/**
 * Decodes a dropped file's bytes to text, sniffing the BOM: UTF-16 LE/BE are
 * decoded as such (the decoders consume the BOM), anything else as UTF-8 (the
 * default decoder strips a UTF-8 BOM). Used by the app flow so UTF-16 files
 * work end-to-end — the text feeds both inspectDocument() and detection.
 */
export function decodeTextWithBom(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return decoderUtf16Le ? decoderUtf16Le.decode(bytes)
      : Buffer.from(bytes).toString("utf16le").replace(/^\uFEFF/, "");
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return decoderUtf16Be ? decoderUtf16Be.decode(bytes)
      : Buffer.from(bytes).toString("utf16be").replace(/^\uFEFF/, "");
  }
  return decoder ? decoder.decode(bytes) : Buffer.from(bytes).toString("utf8");
}

/**
 * The bytes the automaton should scan for a dropped file. UTF-8 (with or
 * without BOM) is scanned as-is; a UTF-16 BOM is decoded and re-encoded to
 * UTF-8 — the browser-side equivalent of Format Detective's
 * Text.utf16AsUtf8(), so UTF-16 documents get the same evidence as UTF-8.
 */
export function scanBytesOf(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return encoder.encode(decoderUtf16Le.decode(bytes));
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return encoder.encode(decoderUtf16Be.decode(bytes));
  }
  return bytes;
}

// ── The detector ──────────────────────────────────────────────────────
const decoder = typeof TextDecoder !== "undefined" ? new TextDecoder() : null;
function decodeName(bytes, from, to) {
  const slice = bytes.subarray(from, to);
  return decoder ? decoder.decode(slice) : Buffer.from(slice).toString("utf8");
}

export class FormatDetector {
  #nsPattern;   // per rule: automaton id of its namespace URI, or -1
  #custExact;   // per rule: number[] of exact-literal automaton ids
  #custWeak;    // per rule: number[] of contains/prefix-literal ids
  #ac;          // the single AhoCorasick for every literal
  #ends;        // Int32Array(patternCount) scratch: earliest end per pattern
  #litLens;     // Int32Array(patternCount): byte length of each interned literal

  /**
   * @param {Array} rules  manifest.detection entries:
   *   { key, priority, root: {namespace, local_name},
   *     customization_exact?, customization_contains?, customization_prefix? }
   * @param {{scanLimit?: number}} [opts]  bounded scan window in bytes
   *   (Format Detective scans a bounded prefix; default 64 KiB).
   */
  constructor(rules, opts = {}) {
    this.scanLimit = Math.max(1, opts.scanLimit || 64 * 1024);
    // Priority descending; the manifest order (already deterministic) breaks
    // same-priority ties via a stable sort. Within equal priority the most
    // specific evidence wins (see detect()).
    this.rules = [...rules].sort((a, b) => (b.priority || 0) - (a.priority || 0));

    // One automaton for every literal: all namespace URIs (the family-gate
    // evidence) and all Customization-ID literals, de-duplicated by value.
    // Empty literals are dropped: an empty pattern has no root-goto entry, so
    // the automaton could never report it — silently disabling the rule that
    // declared it. A rule whose only evidence literals are empty behaves as a
    // root-only rule.
    const literals = [];
    const idOf = new Map();
    const intern = (text) => {
      if (typeof text !== "string" || text.length === 0) return -1;
      const existing = idOf.get(text);
      if (existing !== undefined) return existing;
      const id = literals.length;
      idOf.set(text, id);
      literals.push(utf8(text));
      return id;
    };
    this.#nsPattern = [];      // per rule: automaton id of its namespace, or -1
    this.#custExact = [];      // per rule: number[] of exact-literal ids (>= 0)
    this.#custWeak = [];       // per rule: number[] of contains/prefix ids (>= 0)
    for (const rule of this.rules) {
      this.#nsPattern.push(intern(rule.root?.namespace));
      this.#custExact.push((rule.customization_exact || []).map(intern).filter(id => id >= 0));
      this.#custWeak.push([
        ...(rule.customization_contains || []),
        ...(rule.customization_prefix || []),
      ].map(intern).filter(id => id >= 0));
    }
    this.#ac = new AhoCorasick(literals);
    this.#ends = new Int32Array(Math.max(1, literals.length));
    this.#litLens = new Int32Array(Math.max(1, literals.length));
    for (let id = 0; id < literals.length; id++) this.#litLens[id] = literals[id].length;
  }

  /**
   * Identifies the document's format.
   *
   * @param {Uint8Array} bytes  raw file bytes
   * @param {{ns?: string, local?: string, customizationID?: string}} [evidence]
   *   the parsed document's field values (the app's inspectDocument meta).
   *   When provided, detection is field-scoped: the namespace gate is equality
   *   against the parsed namespace, and the Customization-ID evidence is
   *   evaluated against the actual field values (exact = equality; contains /
   *   prefix against the value) — the same semantics tools/validate.py uses,
   *   so browser and CLI agree. Without evidence, detection is byte-scoped
   *   (Format Detective's file-scoped "literal occurs in the window" family
   *   gate).
   * @returns {{key: string, match: "exact"|"best"} | null}
   */
  detect(bytes, evidence = null) {
    const field = evidence != null;
    if (!field) this.#ac.earliestEnds(bytes, Math.min(bytes.length, this.scanLimit), this.#ends);

    // Document element local name: the parsed value when available, else the
    // byte scan.
    let rootLocal = null;
    if (field && evidence.local != null) {
      rootLocal = evidence.local;
    } else {
      const root = findRootElement(bytes);
      if (root) rootLocal = decodeName(bytes, root.localStart, root.nameEnd);
    }

    // Candidate selection: highest priority wins; among same-priority rules the
    // most specific evidence wins (longest matching exact literal); the manifest
    // order breaks any remaining ties (rules are priority-sorted, stably).
    let bestKey = null, bestMatch = null, bestPriority = -Infinity, bestSpec = -1;
    for (let r = 0; r < this.rules.length; r++) {
      const rule = this.rules[r];
      const priority = rule.priority || 0;
      if (priority < bestPriority) break;   // sorted: nothing better can follow
      if (rootLocal === null || rootLocal !== rule.root?.local_name) continue;

      let spec, match;
      if (field) {
        // Field mode: the gates evaluate the document's parsed values.
        if ((rule.root?.namespace ?? "") !== (evidence.ns ?? "")) continue;
        const c = evidence.customizationID ?? "";
        const exact = rule.customization_exact || [];
        const weakLists = (rule.customization_contains || []).length
          || (rule.customization_prefix || []).length;
        if (exact.includes(c)) {
          spec = utf8(c).length; match = "exact";
        } else if ((rule.customization_contains || []).some(s => c.includes(s))
                || (rule.customization_prefix || []).some(p => c.startsWith(p))) {
          spec = 0; match = "best";
        } else if (exact.length || weakLists) {
          continue;                          // rule demands evidence it didn't get
        } else {
          spec = 0; match = "best";           // root-only rule
        }
      } else {
        // Byte mode: the rule's namespace must occur in the scan window.
        const ns = this.#nsPattern[r];
        if (ns >= 0 && this.#ends[ns] < 0) continue;
        // Customization-ID evidence: a rule's list is a set of alternatives —
        // any one of its literals occurring in the window is a match.
        const exact = this.#custExact[r];
        if (exact.length) {
          let specFound = -1;
          for (const id of exact) {
            if (this.#ends[id] >= 0 && this.#litLens[id] > specFound) specFound = this.#litLens[id];
          }
          if (specFound < 0) continue;
          spec = specFound; match = "exact";
        } else {
          const weak = this.#custWeak[r];
          if (weak.length && !weak.some(id => this.#ends[id] >= 0)) continue;
          spec = 0; match = "best";
        }
      }

      if (priority > bestPriority || (priority === bestPriority && spec > bestSpec)) {
        bestKey = rule.key; bestMatch = match; bestPriority = priority; bestSpec = spec;
      }
    }
    return bestKey === null ? null : { key: bestKey, match: bestMatch };
  }
}
