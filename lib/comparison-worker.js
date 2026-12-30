const { normalizeText, computeDiff, orderedChunks } = require("./compute-diff");
const { computeWordDiff, wordHighlightRanges } = require("./compute-word-diff");

module.exports = function connect(port) {
  port.onmessage = ({ data }) => {
    try {
      const { type, left, right, ignoreWhitespace, timeout, pairs } = data;
      let result;
      if (type === "words") result = compareWords(pairs, timeout, ignoreWhitespace);
      else if (type === "local") result = computeDiff(left, right, ignoreWhitespace, timeout);
      else {
        const a = normalizeText(left, ignoreWhitespace);
        const b = normalizeText(right, ignoreWhitespace);
        const chunks = orderedChunks(a, b);
        result = chunks ? { chunks } : [a, b];
      }
      port.postMessage({ result });
    } catch (error) {
      port.postMessage({ error: error.message });
    }
  };
};

function compareWords(pairs, timeout, ignoreWhitespace) {
  const deadline = timeout > 0 ? Date.now() + timeout : Infinity;
  const results = [];
  for (const [left, right] of pairs) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const diff = computeWordDiff(left, right, Number.isFinite(remaining) ? remaining : 0);
    results.push(wordHighlightRanges(diff, ignoreWhitespace));
  }
  return results;
}
