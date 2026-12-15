/* Tiny dependency-free fuzzy matcher for the format (VESID) picker.
 *
 * Scoring is a case-insensitive subsequence match with the usual quality
 * signals, so typing "pepbls3" or "peppol bis 3" still finds
 * "eu.peppol.bis3:invoice:2026.5":
 *
 *   • every query character must occur, in order (subsequence);
 *   • consecutive runs score higher than scattered characters;
 *   • matches at word boundaries (start, after a separator like :, ., -, /,
 *     space) score higher — separators are exactly what VESIDs are made of;
 *   • prefix and substring hits get large bonuses;
 *   • earlier matches and shorter targets are preferred.
 *
 * Ties keep the original order (Array.prototype.sort is stable), so the
 * manifest order remains the deterministic fallback.
 */

const WORD = /[a-z0-9]/;

/**
 * Score {@code text} against {@code query}. Higher is better; 0 means "no
 * match" (the query is not a subsequence of the text) and a genuine
 * subsequence match always scores ≥ 1, even when the length penalty would
 * otherwise drive it to ≤ 0. An empty query scores 1 for everything
 * (show all, original order).
 */
export function fuzzyScore(query, text) {
  if (!query) return 1;
  const t = text.toLowerCase();
  const q = query.toLowerCase();

  // Fast paths: literal substring (large bonus, position-sensitive) and
  // prefix (largest bonus).
  const at = t.indexOf(q);
  let score = 0;
  if (at === 0) score += 1000;
  else if (at > 0) score += 400 - Math.min(at, 200);

  // Subsequence scan with run / boundary / position bonuses.
  let qi = 0;
  let run = 0;
  let lastTextIndex = -2;
  for (let i = 0; i < t.length && qi < q.length; i++) {
    if (t[i] !== q[qi]) continue;
    if (i === lastTextIndex + 1) run++;          // consecutive run continues
    else run = 0;                                  // run broken / restarted
    lastTextIndex = i;
    // Boundary bonus: query char sits at a word start.
    if (i === 0 || !WORD.test(t[i - 1])) score += 60;
    // Run bonus: each consecutive character compounds.
    score += 20 + run * 20;
    // Early-match bonus.
    score += Math.max(0, 40 - i);
    qi++;
  }
  if (qi < q.length) return 0;                      // not a subsequence

  // Prefer shorter targets among equally good matches. The penalty (up to -50)
  // can in principle outweigh the bonuses for very long texts — clamp genuine
  // matches to a positive score so rankItems never drops a real subsequence.
  score -= Math.min(t.length, 500) * 0.1;
  return Math.max(score, 1);
}

/**
 * Rank {@code items} by {@code fuzzyScore(query, item.text)}, best first,
 * keeping the input order for ties. Items scoring 0 (no match) are dropped
 * unless the query is empty.
 *
 * @param {string} query
 * @param {Array<{text: string}>} items
 * @returns {Array<{item: any, score: number}>}
 */
export function rankItems(query, items) {
  const q = (query || "").trim();
  if (!q) return items.map(item => ({ item, score: 1 }));
  const scored = [];
  for (const item of items) {
    const score = fuzzyScore(q, item.text);
    if (score > 0) scored.push({ item, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored;
}
