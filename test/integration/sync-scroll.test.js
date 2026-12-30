const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { TextBuffer, TextEditor } = require("lumine");
const SyncScroll = require("../../lib/sync-scroll");

function buildSide() {
  const buffer = new TextBuffer(("abcdefghijklmnop".repeat(12) + "\n").repeat(120));
  const editor = new TextEditor({ buffer, autoHeight: false, softWrapped: false });
  const view = editor.getElement();
  view.style.cssText = "width:300px;height:120px";
  view.setUpdatedSynchronously(false);
  globalThis.attachToDOM(view);
  const frames = [];
  view.onDidLayoutVisibleLines((frame) => frames.push(frame));
  return { editor, view, frames };
}

describe("SyncScroll", () => {
  let left, right, syncScroll;

  beforeEach(() => {
    left = buildSide();
    right = buildSide();
  });

  afterEach(() => {
    syncScroll?.dispose();
    syncScroll = null;
    for (const { editor, view } of [left, right]) {
      editor.destroy();
      view.remove();
    }
  });

  it("moves and renders the follower before the next animation frame", () => {
    syncScroll = new SyncScroll(left.editor, right.editor, false);
    left.view.setScrollTop(120);
    assert.equal(right.view.getScrollTop(), 120);
    assert.deepEqual(
      right.frames.map((frame) => frame.scrollTop),
      [120],
    );
    assert.equal(left.frames.length, 0);
  });

  it("uses one Core link for both directions and releases it once", (t) => {
    const syncFrom = t.mock.fn();
    const dispose = t.mock.fn();
    const calls = [];
    left.view.linkScroll = (other, options) => {
      assert.ok(other === right.view, "linked the right editor");
      calls.push(options);
      return { syncFrom, dispose };
    };
    t.mock.method(lumine.workspace, "getActiveTextEditor", () => right.editor);
    syncScroll = new SyncScroll(left.editor, right.editor, true);
    syncScroll.syncPositions();
    assert.deepEqual(calls, [{ horizontal: true }]);
    assert.ok(syncFrom.mock.calls[0].arguments[0] === right.view, "active editor leads");
    left.view.setScrollTop(120);
    assert.equal(right.frames.length, 0, "no parallel package listener");
    syncScroll.dispose();
    syncScroll.dispose();
    assert.equal(dispose.mock.callCount(), 1);
  });

  it("keeps per-axis synchronization on Core without linkScroll", () => {
    left.view.linkScroll = undefined;
    syncScroll = new SyncScroll(left.editor, right.editor, true);
    left.view.setScrollTop(120);
    right.view.setScrollLeft(48);
    assert.equal(right.view.getScrollTop(), 120);
    assert.equal(left.view.getScrollLeft(), 48);
    syncScroll.dispose();
    left.view.setScrollTop(240);
    assert.equal(right.view.getScrollTop(), 120);
  });

  it("syncs in both directions without echoing the follower", () => {
    syncScroll = new SyncScroll(left.editor, right.editor, false);
    right.view.setScrollTop(80);
    assert.equal(left.view.getScrollTop(), 80);
    assert.equal(right.frames.length, 0);
    left.view.setScrollTop(200);
    assert.equal(right.view.getScrollTop(), 200);
    assert.equal(left.frames.length, 1);
    assert.equal(right.frames.length, 1);
  });

  it("leaves horizontal scrolling alone in vertical mode", () => {
    syncScroll = new SyncScroll(left.editor, right.editor, false);
    left.view.setScrollLeft(40);
    assert.equal(right.view.getScrollLeft(), 0);
    assert.equal(right.frames.length, 0);
  });

  it("renders a horizontal change in the same frame", () => {
    syncScroll = new SyncScroll(left.editor, right.editor, true);
    left.view.setScrollLeft(75);
    assert.equal(right.view.getScrollLeft(), 75);
    assert.deepEqual(
      right.frames.map((frame) => frame.scrollLeft),
      [75],
    );
  });

  it("skips rendering when neither offset has moved", (t) => {
    right.view.setScrollTop(50);
    right.view.setScrollLeft(75);
    syncScroll = new SyncScroll(left.editor, right.editor, true);
    left.view.setScrollTop(50);
    left.view.setScrollLeft(75);
    t.mock.method(lumine.workspace, "getActiveTextEditor", () => left.editor);
    syncScroll.syncPositions();
    assert.equal(right.frames.length, 0);
  });

  it("aligns both enabled axes from the active editor in one render", (t) => {
    right.view.setScrollTop(140);
    right.view.setScrollLeft(75);
    t.mock.method(lumine.workspace, "getActiveTextEditor", () => right.editor);
    syncScroll = new SyncScroll(left.editor, right.editor, true);
    syncScroll.syncPositions();
    assert.equal(left.frames.length, 1);
    assert.equal(left.frames[0].scrollTop, 140);
    assert.equal(left.frames[0].scrollLeft, 75);
    assert.equal(right.frames.length, 0);
  });

  it("aligns vertically from the left editor when neither one is active", (t) => {
    left.view.setScrollTop(60);
    left.view.setScrollLeft(75);
    t.mock.method(lumine.workspace, "getActiveTextEditor", () => null);
    syncScroll = new SyncScroll(left.editor, right.editor, false);
    syncScroll.syncPositions();
    assert.equal(right.view.getScrollTop(), 60);
    assert.equal(right.view.getScrollLeft(), 0);
  });

  it("includes a leader change triggered by a follower notification in one render", () => {
    syncScroll = new SyncScroll(left.editor, right.editor, true);
    const subscription = right.view.onDidChangeScrollTop(() => left.view.setScrollLeft(75));
    try {
      left.view.setScrollTop(120);
      assert.equal(right.view.getScrollTop(), 120);
      assert.equal(right.view.getScrollLeft(), 75);
      assert.equal(right.frames.length, 1);
      assert.equal(left.frames.length, 0);
    } finally {
      subscription.dispose();
    }
  });

  it("skips the next axis and render when the first notification disposes the link", (t) => {
    left.view.setScrollTop(120);
    left.view.setScrollLeft(75);
    t.mock.method(lumine.workspace, "getActiveTextEditor", () => left.editor);
    syncScroll = new SyncScroll(left.editor, right.editor, true);
    const subscription = right.view.onDidChangeScrollTop(() => syncScroll.dispose());
    try {
      syncScroll.syncPositions();
      assert.equal(right.view.getScrollTop(), 120);
      assert.equal(right.view.getScrollLeft(), 0);
      assert.equal(right.frames.length, 0);
    } finally {
      subscription.dispose();
    }
  });

  it("ignores a queued listener if an earlier listener disposes the link", () => {
    const subscription = left.view.onDidChangeScrollTop(() => syncScroll.dispose());
    syncScroll = new SyncScroll(left.editor, right.editor, false);
    try {
      left.view.setScrollTop(120);
      assert.equal(right.view.getScrollTop(), 0);
      assert.equal(right.frames.length, 0);
    } finally {
      subscription.dispose();
    }
  });

  it("stops syncing after disposal", () => {
    syncScroll = new SyncScroll(left.editor, right.editor, false);
    syncScroll.dispose();
    left.view.setScrollTop(90);
    syncScroll.syncPositions();
    assert.equal(right.view.getScrollTop(), 0);
  });

  for (const side of ["leader", "follower"]) {
    it(`ignores the link after the ${side} is destroyed`, (t) => {
      left.view.setScrollTop(90);
      t.mock.method(lumine.workspace, "getActiveTextEditor", () => left.editor);
      syncScroll = new SyncScroll(left.editor, right.editor, false);
      (side === "leader" ? left : right).editor.destroy();
      syncScroll.syncPositions();
      assert.equal(right.frames.length, 0);
    });
  }
});
