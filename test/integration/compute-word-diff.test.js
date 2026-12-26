const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { computeWordDiff } = require("../../lib/compute-word-diff");

function changedRanges(parts) {
  const ranges = [];
  let column = 0;
  for (const part of parts) {
    if (part.changed) {
      ranges.push([column, column + part.value.length]);
    }
    column += part.value.length;
  }
  return ranges;
}

function interleavedWords(count) {
  const oldWords = [];
  const newWords = [];
  for (let i = 0; i < count; i++) {
    oldWords.push(`old${i}`, `same${i}`);
    newWords.push(`new${i}`, `same${i}`);
  }
  return [oldWords.join(" "), newWords.join(" ")];
}

describe("compute-word-diff", () => {
  it("preserves each side's text and UTF-16 columns when whitespace lengths differ", () => {
    const oldText = "😀\tfoo = 1;";
    const newText = "😀  foo = 2;";
    const result = computeWordDiff(oldText, newText);

    assert.equal(result.removedWords.map((part) => part.value).join(""), oldText);
    assert.equal(result.addedWords.map((part) => part.value).join(""), newText);
    assert.deepEqual(changedRanges(result.removedWords), [
      [2, 3],
      [9, 10],
    ]);
    assert.deepEqual(changedRanges(result.addedWords), [
      [2, 4],
      [10, 11],
    ]);
  });

  it("keeps an unchanged prefix out of an appended suffix's highlight", () => {
    const prefix = "\\par\\addvspace{\\medskipamount} PN-EN~15528~\\cite{pn-en_15528:2015}";
    const suffix = " + Id-16-A1 v2.0~\\cite{rym_kol_id16_a1-2.0}";
    const result = computeWordDiff(prefix, prefix + suffix);

    assert.deepEqual(changedRanges(result.removedWords), []);
    assert.deepEqual(changedRanges(result.addedWords), [
      [prefix.length, prefix.length + suffix.length],
    ]);
  });

  it("does not split an astral character's UTF-16 surrogate pair", () => {
    const result = computeWordDiff("😀", "😃");
    assert.deepEqual(changedRanges(result.removedWords), [[0, 2]]);
    assert.deepEqual(changedRanges(result.addedWords), [[0, 2]]);
  });

  it("highlights the populated side of an empty-line replacement", () => {
    const addition = computeWordDiff("", "text");
    assert.deepEqual(addition.removedWords, []);
    assert.deepEqual(changedRanges(addition.addedWords), [[0, 4]]);

    const deletion = computeWordDiff("text", "");
    assert.deepEqual(deletion.addedWords, []);
    assert.deepEqual(changedRanges(deletion.removedWords), [[0, 4]]);
    assert.deepEqual(computeWordDiff("", ""), { addedWords: [], removedWords: [] });
  });

  describe("the compute budget", () => {
    it("returns null when the search exhausts its time budget", (t) => {
      // Reordering preserves the tokens on both sides and requires a search.
      let now = 0;
      t.mock.method(Date, "now", () => (now += 2));
      assert.equal(computeWordDiff("alpha beta", "beta alpha", 1), null);
      assert.notEqual(computeWordDiff("alpha beta", "beta alpha", 0), null);
    });

    it("takes zero as no limit", () => {
      const [oldText, newText] = interleavedWords(100);
      const result = computeWordDiff(oldText, newText, 0);
      assert.notEqual(result, null);
      assert.equal(result.addedWords.filter((part) => part.changed).length, 100);
      assert.equal(result.removedWords.filter((part) => part.changed).length, 100);
    });

    it("leaves the budget off when none is given", () => {
      const [oldText, newText] = interleavedWords(100);
      assert.deepEqual(computeWordDiff(oldText, newText), computeWordDiff(oldText, newText, 0));
    });
  });
});
