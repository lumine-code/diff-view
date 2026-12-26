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
      deselectAllLines() {},
      selectLines() {},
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
    assert.deepEqual(
      left.setCursorBufferPosition.mock.calls.map((call) => call.arguments),
      [[[3, 0], { autoscroll: false }]],
    );
    assert.deepEqual(
      left.scrollToBufferPosition.mock.calls.map((call) => call.arguments),
      [[[3, 0], { mode: "zone" }]],
    );
    assert.deepEqual(
      right.scrollToBufferPosition.mock.calls.map((call) => call.arguments),
      [[[8, 0], { mode: "zone" }]],
    );
  });

  it("lets pixel synchronization reveal the follower without a second request", () => {
    display._selectChunk(0, true, true);
    assert.deepEqual(
      left.scrollToBufferPosition.mock.calls.map((call) => call.arguments),
      [[[3, 0], { mode: "zone" }]],
    );
    assert.equal(right.scrollToBufferPosition.mock.callCount(), 0);
  });

  it("keeps the viewport still when a visible chunk is selected by pointer", () => {
    display._selectChunk(0, false, false);
    assert.equal(left.scrollToBufferPosition.mock.callCount(), 0);
    assert.equal(right.scrollToBufferPosition.mock.callCount(), 0);
  });
});
