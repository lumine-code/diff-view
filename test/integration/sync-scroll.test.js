const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Emitter } = require("lumine");
const SyncScroll = require("../../lib/sync-scroll");

// A stand-in for a text editor element and its component. The component records
// what it was told and whether it was asked to render, which is what the
// same-frame guarantee is made of: setScrollTop reports whether the value
// moved, and only a move may schedule a render.
function buildFakeEditor(name) {
  const emitter = new Emitter();
  const component = {
    scrollTop: 0,
    scrollLeft: 0,
    updateSyncCount: 0,
    getScrollTop() {
      return this.scrollTop;
    },
    getScrollLeft() {
      return this.scrollLeft;
    },
    setScrollTop(value) {
      if (value === this.scrollTop) return false;
      this.scrollTop = value;
      emitter.emit("did-change-scroll-top", value);
      return true;
    },
    setScrollLeft(value) {
      if (value === this.scrollLeft) return false;
      this.scrollLeft = value;
      emitter.emit("did-change-scroll-left", value);
      return true;
    },
    updateSync() {
      this.updateSyncCount++;
    },
  };
  const editorView = {
    name,
    getComponent: () => component,
    getScrollTop: () => component.scrollTop,
    getScrollLeft: () => component.scrollLeft,
    setScrollTop(value) {
      // The element path a real editor exposes: state now, render later.
      component.setScrollTop(value);
    },
    onDidChangeScrollTop: (callback) => emitter.on("did-change-scroll-top", callback),
    onDidChangeScrollLeft: (callback) => emitter.on("did-change-scroll-left", callback),
  };
  return { editor: { name }, editorView, component };
}

describe("SyncScroll", () => {
  let left, right, syncScroll;

  beforeEach((t) => {
    left = buildFakeEditor("left");
    right = buildFakeEditor("right");
    const viewsByEditor = new Map([
      [left.editor, left.editorView],
      [right.editor, right.editorView],
    ]);
    t.mock.method(lumine.views, "getView", (object) => viewsByEditor.get(object));
  });

  afterEach(() => {
    if (syncScroll != null) {
      syncScroll.dispose();
      syncScroll = null;
    }
  });

  describe("vertical scrolling", () => {
    beforeEach(() => {
      syncScroll = new SyncScroll(left.editor, right.editor, false);
    });

    it("moves and renders the other editor in the same tick", () => {
      left.component.setScrollTop(120);

      // Synchronously, with no frame or timer awaited in between.
      assert.equal(right.component.scrollTop, 120);
      assert.equal(right.component.updateSyncCount, 1);
    });

    it("syncs in both directions", () => {
      right.component.setScrollTop(80);
      assert.equal(left.component.scrollTop, 80);

      left.component.setScrollTop(200);
      assert.equal(right.component.scrollTop, 200);
    });

    it("does not render the other editor when the position did not move", () => {
      right.component.scrollTop = 50;
      left.component.setScrollTop(50);
      assert.equal(right.component.updateSyncCount, 0);
    });

    it("does not bounce the scroll back and forth", () => {
      left.component.setScrollTop(300);

      assert.equal(left.component.scrollTop, 300);
      assert.equal(right.component.scrollTop, 300);
      // One hop only: the guard stops the follower's own event re-entering.
      assert.equal(left.component.updateSyncCount, 0);
      assert.equal(right.component.updateSyncCount, 1);
    });

    it("leaves horizontal scrolling alone when it was not requested", () => {
      left.component.setScrollLeft(40);
      assert.equal(right.component.scrollLeft, 0);
    });

    it("stops syncing once disposed", () => {
      syncScroll.dispose();
      syncScroll = null;

      left.component.setScrollTop(90);
      assert.equal(right.component.scrollTop, 0);
    });

    for (const owner of ["source", "follower"]) {
      it(`resumes syncing when the ${owner} component is present again`, (t) => {
        const view = owner === "source" ? left.editorView : right.editorView;
        const originalGetComponent = view.getComponent;
        const component = t.mock.method(view, "getComponent", () => null);
        left.component.setScrollTop(90);
        assert.equal(right.component.scrollTop, 0);
        assert.equal(right.component.updateSyncCount, 0);

        component.mock.mockImplementation(originalGetComponent);
        left.component.setScrollTop(120);
        assert.equal(right.component.scrollTop, 120);
        assert.equal(right.component.updateSyncCount, 1);
      });
    }

    it("reports an unexpected error and unlocks subsequent synchronization", (t) => {
      left.component.scrollTop = 80;
      const getActiveTextEditorResult = left.editor;
      t.mock.method(lumine.workspace, "getActiveTextEditor", () => getActiveTextEditorResult);
      const originalSetScrollTop = right.component.setScrollTop;
      const setTop = t.mock.method(right.component, "setScrollTop", () => {
        throw new Error("Scroll failed");
      });
      assert.throws(
        () => syncScroll.syncPositions(),
        (error) => error instanceof Error && error.message === "Scroll failed",
      );

      setTop.mock.mockImplementation(originalSetScrollTop);
      syncScroll.syncPositions();
      assert.equal(right.component.scrollTop, 80);
      assert.equal(right.component.updateSyncCount, 1);
    });
  });

  describe("horizontal scrolling", () => {
    beforeEach(() => {
      syncScroll = new SyncScroll(left.editor, right.editor, true);
    });

    it("moves and renders the other editor in the same tick", () => {
      left.component.setScrollLeft(75);

      assert.equal(right.component.scrollLeft, 75);
      assert.equal(right.component.updateSyncCount, 1);
    });

    it("does not render the other editor when the position did not move", () => {
      right.component.scrollLeft = 75;
      left.component.setScrollLeft(75);
      assert.equal(right.component.updateSyncCount, 0);
    });

    it("combines the enabled axes in one synchronous render when aligning positions", (t) => {
      right.component.scrollTop = 140;
      right.component.scrollLeft = 75;
      const getActiveTextEditorResult2 = right.editor;
      t.mock.method(lumine.workspace, "getActiveTextEditor", () => getActiveTextEditorResult2);

      syncScroll.syncPositions();

      assert.equal(left.component.scrollTop, 140);
      assert.equal(left.component.scrollLeft, 75);
      assert.equal(left.component.updateSyncCount, 1);
      assert.equal(right.component.updateSyncCount, 0);
    });

    it("includes a leader change triggered by a follower notification in one render", () => {
      const subscription = right.editorView.onDidChangeScrollTop(() => {
        left.component.setScrollLeft(75);
      });
      try {
        left.component.setScrollTop(120);
        assert.equal(right.component.scrollTop, 120);
        assert.equal(right.component.scrollLeft, 75);
        assert.equal(right.component.updateSyncCount, 1);
        assert.equal(left.component.updateSyncCount, 0);
      } finally {
        subscription.dispose();
      }
    });

    it("does not apply the second axis or render if the first notification disposes the link", (t) => {
      left.component.scrollTop = 120;
      left.component.scrollLeft = 75;
      const getActiveTextEditorResult3 = left.editor;
      t.mock.method(lumine.workspace, "getActiveTextEditor", () => getActiveTextEditorResult3);
      const subscription = right.editorView.onDidChangeScrollTop(() => syncScroll.dispose());
      try {
        syncScroll.syncPositions();
        assert.equal(right.component.scrollTop, 120);
        assert.equal(right.component.scrollLeft, 0);
        assert.equal(right.component.updateSyncCount, 0);
      } finally {
        subscription.dispose();
      }
    });
  });

  it("ignores a queued listener if an earlier listener disposes the link", () => {
    const subscription = left.editorView.onDidChangeScrollTop(() => syncScroll.dispose());
    syncScroll = new SyncScroll(left.editor, right.editor, false);
    try {
      left.component.setScrollTop(120);
      assert.equal(right.component.scrollTop, 0);
      assert.equal(right.component.updateSyncCount, 0);
    } finally {
      subscription.dispose();
    }
  });

  describe("syncPositions", () => {
    beforeEach(() => {
      syncScroll = new SyncScroll(left.editor, right.editor, false);
    });

    it("aligns from the active editor", (t) => {
      right.component.scrollTop = 140;
      const getActiveTextEditorResult4 = right.editor;
      t.mock.method(lumine.workspace, "getActiveTextEditor", () => getActiveTextEditorResult4);

      syncScroll.syncPositions();

      assert.equal(left.component.scrollTop, 140);
    });

    it("aligns from the left editor when neither one is active", (t) => {
      left.component.scrollTop = 60;
      t.mock.method(lumine.workspace, "getActiveTextEditor", () => null);

      syncScroll.syncPositions();

      assert.equal(right.component.scrollTop, 60);
    });
  });
});
