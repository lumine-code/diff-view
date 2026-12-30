const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const computeDiffModule = require("../../lib/compute-diff");

// Every other line differs, so each edit should make a separate chunk.
function interleavedPair(differences) {
  const oldLines = [];
  const newLines = [];
  for (let i = 0; i < differences; i++) {
    oldLines.push(`old ${i}`, `same ${i}`);
    newLines.push(`new ${i}`, `same ${i}`);
  }
  return [oldLines.join("\n") + "\n", newLines.join("\n") + "\n"];
}

describe("compute-diff", () => {
  describe("ordered common lines", () => {
    const { orderedChunks, normalizeText, computeDiff } = computeDiffModule;
    it("keeps every insertion, replacement and deletion between unique anchors", () => {
      const before = "gone\na\nb\nold\nc\nd\nlast";
      const after = "a\nadded\nb\nnew\nmore\nc\nd";
      for (const [left, right] of [
        [before, after],
        [after, before],
      ]) {
        assert.deepEqual(
          orderedChunks(normalizeText(left), normalizeText(right)),
          computeDiff(left, right, false, 0).chunks,
        );
      }
    });

    it("agrees with an exact diff for every accepted short sequence", () => {
      const cases = [""];
      for (let n = 0; n < 3; n++) {
        for (const prefix of cases.slice().filter((text) => text.length === n * 2)) {
          for (const suffix of ["a\n", "b\n", "c\n"]) cases.push(prefix + suffix);
        }
      }
      for (const a of cases)
        for (const b of cases) {
          const chunks = orderedChunks(normalizeText(a), normalizeText(b));
          if (chunks) assert.deepEqual(chunks, computeDiff(a, b, false, 0).chunks);
        }
    });

    it("leaves ambiguous matches, including trimmed duplicates, to Git", () => {
      for (const [a, b] of [
        ["a\nb", "b\na"],
        ["a\na\nb", "a\nb"],
        ["a\nb", "a\nb\nb "],
        ["a", "b"],
      ]) {
        assert.equal(orderedChunks(normalizeText(a, true), normalizeText(b, true)), null);
      }
      assert.deepEqual(orderedChunks("a\na\n", "a\na\n"), []);
    });

    it("matches repeated braces only when all shared occurrences align", () => {
      const before = "head\nold\n}\n\nother\n}\n\nend\n";
      const after = "head\nnew\nmore\n}\n\nchanged\n}\n\nend\n";
      assert.deepEqual(orderedChunks(before, after), computeDiff(before, after, false, 0).chunks);
      assert.equal(orderedChunks(before, after.replace("}\n\n", "}\n")), null);
      assert.equal(orderedChunks(after.replace("}\n\n", "}\n"), before), null);
    });
  });

  describe("computeDiff", () => {
    it("reports no chunks for identical text", () => {
      const result = computeDiffModule.computeDiff("a\nb\nc\n", "a\nb\nc\n", false);
      assert.deepEqual(result.chunks, []);
    });

    it("pairs a changed line as one chunk on both sides", () => {
      const result = computeDiffModule.computeDiff("a\nb\nc\n", "a\nx\nc\n", false);
      assert.equal(result.chunks.length, 1);
      assert.deepEqual(result.chunks[0], {
        newLineStart: 1,
        newLineEnd: 2,
        oldLineStart: 1,
        oldLineEnd: 2,
      });
    });

    it("gives an addition an empty range on the side it is missing from", () => {
      const result = computeDiffModule.computeDiff("a\nb\n", "a\nb\nc\n", false);
      assert.equal(result.chunks.length, 1);
      assert.equal(result.chunks[0].newLineStart, 2);
      assert.equal(result.chunks[0].newLineEnd, 3);
      assert.equal(result.chunks[0].oldLineStart, result.chunks[0].oldLineEnd);
    });

    it("gives a deletion an empty range on the side it is missing from", () => {
      const result = computeDiffModule.computeDiff("a\nb\nc\n", "a\nb\n", false);
      assert.equal(result.chunks.length, 1);
      assert.equal(result.chunks[0].oldLineStart, 2);
      assert.equal(result.chunks[0].oldLineEnd, 3);
      assert.equal(result.chunks[0].newLineStart, result.chunks[0].newLineEnd);
    });

    it("offsets the shorter side so the two line up", () => {
      const result = computeDiffModule.computeDiff("a\nc\n", "a\nb\nc\n", false);
      assert.deepEqual(result.oldLineOffsets, { 1: 1 });
      assert.deepEqual(result.newLineOffsets, {});
    });

    it("ignores whitespace when asked to", () => {
      const withWhitespace = computeDiffModule.computeDiff("a\n    b\n", "a\nb\n", true);
      assert.deepEqual(withWhitespace.chunks, []);

      const withoutIgnoring = computeDiffModule.computeDiff("a\n    b\n", "a\nb\n", false);
      assert.equal(withoutIgnoring.chunks.length, 1);
    });

    it("accepts the whitespace flag as a string, as a service consumer may pass it", () => {
      const result = computeDiffModule.computeDiff("a\n    b\n", "a\nb\n", "true");
      assert.deepEqual(result.chunks, []);
    });

    it("does not report a difference for a trailing newline alone", () => {
      const result = computeDiffModule.computeDiff("a\nb", "a\nb\n\n", false);
      assert.deepEqual(result.chunks, []);
    });

    it("does not report CRLF versus LF as a difference", () => {
      const result = computeDiffModule.computeDiff("a\r\nb\r\nc\r\n", "a\nb\nc\n", false);
      assert.deepEqual(result.chunks, []);
    });

    it("does not report bare CR versus LF as a difference", () => {
      const result = computeDiffModule.computeDiff("a\rb\rc\r", "a\nb\nc\n", false);
      assert.deepEqual(result.chunks, []);
    });

    it("removes trailing CRLFs before adding the canonical newline", () => {
      const result = computeDiffModule.computeDiff("a\r\nb\r\n\r\n", "a\nb", false);
      assert.deepEqual(result.chunks, []);
    });

    it("maps changes in bare-CR text to their logical rows", () => {
      const result = computeDiffModule.computeDiff("a\rb\rc\r", "a\rx\rc\r", false);
      assert.deepEqual(result.chunks, [
        {
          newLineStart: 1,
          newLineEnd: 2,
          oldLineStart: 1,
          oldLineEnd: 2,
        },
      ]);
    });

    it("handles an empty side", () => {
      const added = computeDiffModule.computeDiff("", "a\nb\n", false);
      assert.ok(added.chunks.length > 0);

      const removed = computeDiffModule.computeDiff("a\nb\n", "", false);
      assert.ok(removed.chunks.length > 0);
    });
  });

  describe("the compute budget", () => {
    it("returns null when the search exhausts its time budget", (t) => {
      // Reordering preserves the tokens on both sides and requires a search.
      let now = 0;
      t.mock.method(Date, "now", () => (now += 2));
      assert.equal(computeDiffModule.computeDiff("a\nb\n", "b\na\n", false, 1), null);
      assert.equal(computeDiffModule.computeDiff("a\nb\n", "b\na\n", false, 0).chunks.length, 2);
    });

    it("takes zero as no limit and finishes an interleaved comparison", () => {
      const [oldText, newText] = interleavedPair(500);
      const result = computeDiffModule.computeDiff(oldText, newText, false, 0);
      assert.notEqual(result, null);
      assert.equal(result.chunks.length, 500);
    });

    it("leaves the budget off when none is given", () => {
      const [oldText, newText] = interleavedPair(500);
      const result = computeDiffModule.computeDiff(oldText, newText, false);
      assert.notEqual(result, null);
      assert.equal(result.chunks.length, 500);
    });

    it("diffs a large pair well inside the default budget", () => {
      const oldText = Array.from({ length: 20000 }, (_, i) => `line ${i}`).join("\n") + "\n";
      const newText = oldText.replace("line 19999", "line 19999 changed");

      const start = performance.now();
      const result = computeDiffModule.computeDiff(oldText, newText, false, 250);
      const elapsed = performance.now() - start;

      assert.notEqual(result, null);
      assert.equal(result.chunks.length, 1);
      assert.equal(result.chunks[0].oldLineStart, 19999);
      assert.ok(elapsed < 250);
    });
  });
});
