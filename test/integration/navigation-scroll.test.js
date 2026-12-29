const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const DiffDisplay = require("../../lib/diff-display");

describe("diff navigation scrolling", () => {
  let display, left, right;

  beforeEach((t) => {
    const editor = () => ({
      setCursorBufferPosition: t.mock.fn(),
      scrollToBufferPosition: t.mock.fn(),
    });
    const extender = (value) => ({
      getEditor: () => value,
      deselectAllLines: t.mock.fn(),
      deselectLines: t.mock.fn(),
      selectLines: t.mock.fn(),
    });
    left = editor();
    right = editor();
    display = Object.create(DiffDisplay.prototype);
    display._editorDiffExtender1 = extender(left);
    display._editorDiffExtender2 = extender(right);
    display._chunks = [{ oldLineStart: 3, oldLineEnd: 4, newLineStart: 8, newLineEnd: 9 }];
  });

  it("reveals both navigation destinations through the shared zone", () => {
    display._selectChunk(0, true, false);
    assert.deepEqual(globalThis.callArgs(left.setCursorBufferPosition), [
      [[3, 0], { autoscroll: false }],
    ]);
    assert.deepEqual(globalThis.callArgs(left.scrollToBufferPosition), [
      [[3, 0], { mode: "zone" }],
    ]);
    assert.deepEqual(globalThis.callArgs(right.scrollToBufferPosition), [
      [[8, 0], { mode: "zone" }],
    ]);
  });

  it("lets pixel synchronization reveal the follower without a second request", () => {
    display._selectChunk(0, true, true);
    assert.deepEqual(globalThis.callArgs(left.scrollToBufferPosition), [
      [[3, 0], { mode: "zone" }],
    ]);
    assert.equal(right.scrollToBufferPosition.mock.callCount(), 0);
  });

  it("keeps the viewport still when a visible chunk is selected by pointer", () => {
    display._selectChunk(0, false, false);
    assert.equal(left.scrollToBufferPosition.mock.callCount(), 0);
    assert.equal(right.scrollToBufferPosition.mock.callCount(), 0);
  });

  it("does not move the other editor when positioning the first retires the comparison", () => {
    left.setCursorBufferPosition.mock.mockImplementation(() => {
      display._destroyed = true;
    });
    assert.equal(display._selectChunk(0, true, false), false);
    assert.equal(left.scrollToBufferPosition.mock.callCount(), 0);
    assert.equal(right.setCursorBufferPosition.mock.callCount(), 0);
    assert.equal(right.scrollToBufferPosition.mock.callCount(), 0);
  });

  it("finds distant changes with bounded reads on either side, skipping empty ranges", () => {
    let reads = 0;
    const changes = Array.from({ length: 30000 }, (_, i) => ({
      oldLineStart: i * 3,
      oldLineEnd: i * 3 + (i % 5 === 0 ? 0 : 2),
      newLineStart: i * 4,
      newLineEnd: i * 4 + (i % 5 === 1 ? 0 : 1),
    }));
    display._chunks = new Proxy(changes, {
      get(target, key) {
        if (typeof key === "string" && /^\d+$/.test(key)) reads++;
        return target[key];
      },
    });
    for (const [side, row, expected] of [
      [1, 0, -1],
      [2, 0, 0],
      [2, 4, -1],
      [1, 89996, -1],
      [1, 89997, 29999],
      [1, 89998, 29999],
      [1, 89999, -1],
      [2, 119996, 29999],
      [2, 119997, -1],
    ]) {
      reads = 0;
      assert.equal(display._getChunkIndexByLineNumber(side, row), expected);
      assert.ok(reads <= 18, "reads for row " + row + " = " + reads);
    }
  });

  it("retains the same selection markers until the last cursor leaves a change", () => {
    const a = { editor: left };
    const b = { editor: right };
    display.handleCursorChange(a, { row: 1 }, { row: 3 });
    display.handleCursorChange(a, { row: 3 }, { row: 3 });
    display.handleCursorChange(b, { row: 1 }, { row: 8 });
    display.handleCursorChange(a, { row: 3 }, { row: 5 });
    assert.equal(display._chunks[0].isSelected, true);
    for (const ext of [display._editorDiffExtender1, display._editorDiffExtender2]) {
      assert.equal(ext.selectLines.mock.callCount(), 1);
      assert.equal(ext.deselectLines.mock.callCount(), 0);
    }
    display.handleCursorRemoved(b);
    assert.equal(display._chunks[0].isSelected, false);
    assert.equal(display._editorDiffExtender1.deselectLines.mock.callCount(), 1);
    assert.equal(display._editorDiffExtender2.deselectLines.mock.callCount(), 1);
  });
});
