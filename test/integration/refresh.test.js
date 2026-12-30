const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");

const frame = () => new Promise(requestAnimationFrame);

describe("automatic diff refresh", () => {
  let main, left, right, root, css;
  beforeEach(async () => {
    root = lumine.workspace.getElement();
    css = root.style.cssText;
    root.style.cssText = "position:fixed;inset:0;width:1000px;height:520px";
    globalThis.attachToDOM(root);
    await (
      await lumine.packages.activatePackage("language-text")
    ).resourceLoadPromise;
    main = (await lumine.packages.activatePackage("diff-view")).mainModule;
    left = await lumine.workspace.open();
    right = await lumine.workspace.open(null, { split: "right" });
    for (const editor of [left, right]) {
      editor.getElement().setUpdatedSynchronously(false);
      lumine.grammars.assignGrammar(editor, lumine.grammars.grammarForScopeName("text.plain"));
    }
  });
  afterEach(() => {
    main.disable();
    root.style.cssText = css;
  });

  async function compare(rows = 300) {
    for (const [editor, label] of [
      [left, "old"],
      [right, "new"],
    ]) {
      editor.setText(
        Array.from({ length: rows }, (_, i) => (i % 3 ? "same" : label) + " " + i).join("\n"),
      );
      editor.setCursorBufferPosition([0, 0]);
    }
    await main.diffEditors(left, right, {
      autoDiff: true,
      computeTimeout: 0,
      scrollSyncType: "Vertical",
    });
    await frame();
    await frame();
  }

  it("uses the ordered alignment in the worker and keeps the gutter on color changes", async (t) => {
    const host = t.mock.method(lumine.repositories, "compareText");
    const request = t.mock.method(main, "_requestWorkerComparison");
    await compare(4500);
    assert.ok(request.mock.callCount() > 0);
    assert.equal(host.mock.callCount(), 0);
    assert.equal(main.diffView.getNumDifferences(), 1500);
    const gutter = () => left.getElement().querySelector(".line-number.diff-view-line");
    assert.ok(gutter()?.classList.contains("diff-view-added"));
    main.options.addedColorSide = "right";
    await main.updateDiff({ editor1: left, editor2: right });
    await frame();
    assert.ok(gutter()?.classList.contains("diff-view-removed"));
    const layer = main.diffView._editorDiffExtender1._gutter;
    main.disable();
    assert.ok(layer.isDestroyed());
    await frame();
    assert.equal(gutter(), null);
  });

  it("follows the visible pane on return without syncing a hidden editor's reset", async (t) => {
    await compare();
    const a = left.getElement(),
      b = right.getElement();
    a.setScrollTop(120);
    const pane = lumine.workspace.paneForItem(right);
    const other = await lumine.workspace.open();
    t.after(() => other.destroy());
    await globalThis.waitForFrames(() => !b.isVisible());
    const sync = t.mock.method(b, "syncScrollFrom");
    a.setScrollTop(450);
    a.setScrollTop(320);
    assert.equal(sync.mock.callCount(), 0);
    b.setScrollTop(0);
    assert.equal(a.getScrollTop(), 320);
    left.setTextInBufferRange(
      [
        [0, 0],
        [0, 3],
      ],
      "older",
    );
    await main.updateDiff({ editor1: left, editor2: right });
    pane.activateItem(right);
    await frame();
    assert.ok(b.isVisible());
    assert.equal(a.getScrollTop(), 320);
    assert.equal(b.getScrollTop(), 320);
    assert.equal(right.component.lineComponentForRow(18).element.textContent, "new 18");
  });

  it("coalesces a burst on both sides and drops scheduled work on disable", async (t) => {
    await compare();
    const update = t.mock.method(main, "updateDiff");
    left.getBuffer().insert([0, 0], "X");
    right.getBuffer().insert([3, 0], "Y");
    left.getBuffer().insert([0, 0], "Z");
    await conditionPromise(
      () => main.diffView.automaticallyCompared && main.diffView._chunksFitBuffers(),
      "the last edited pair to be published",
    );
    left.getBuffer().emitDidStopChangingEvent();
    right.getBuffer().emitDidStopChangingEvent();
    assert.equal(update.mock.callCount(), 1);
    right.getBuffer().insert([0, 0], "retired");
    assert.ok(main.scheduledDiff?.timer != null);
    main.disable();
    assert.equal(main.scheduledDiff, null);
  });

  it("keeps ambiguous rows on Git and only reports a failed refresh once", async (t) => {
    await compare(600);
    const report = t.mock.method(main, "_reportDiffError", () => {});
    const host = t.mock.method(lumine.repositories, "compareText", async () => {
      throw new Error("comparison failed");
    });
    const worker = t.mock.method(main, "_requestWorkerComparison");
    // The existing common line also appears at a changed position.
    left.setTextInBufferRange(
      [
        [0, 0],
        [0, 5],
      ],
      "same 1",
    );
    await conditionPromise(() => report.mock.callCount() > 0, "an automatic comparison failure");
    left.getBuffer().emitDidStopChangingEvent();
    right.getBuffer().emitDidStopChangingEvent();
    assert.equal(host.mock.callCount(), 1);
    assert.equal(worker.mock.callCount(), 0);
    assert.equal(report.mock.callCount(), 1);
    assert.equal(main.diffView.getNumDifferences(), 0);
  });

  for (const direction of ["left", "right"]) {
    it(`keeps common rows aligned on the first frame after copying to the ${direction} and undoing`, async () => {
      const source = direction === "left" ? right : left;
      const target = direction === "left" ? left : right;
      source.setText("header\nextra\ncommon\nend");
      target.setText("header\ncommon\nend");
      await main.diffEditors(left, right, { autoDiff: true, computeTimeout: 0 });
      await frame();
      await frame();
      const top = (editor, row) =>
        editor.component.lineComponentForRow(row).element.getBoundingClientRect().top;
      assert.equal(top(source, 2), top(target, 1));
      main.nextDiff();
      target.getBuffer().clearUndoStack();
      if (direction === "left") await main.copyToLeft();
      else await main.copyToRight();
      assert.equal(target.getText(), source.getText());
      await frame();
      assert.equal(top(source, 2), top(target, 2), "first frame after copying");
      target.undo();
      await frame();
      assert.equal(target.getText(), "header\ncommon\nend");
      assert.equal(top(source, 2), top(target, 1), "first frame after undo");
      assert.equal(target.getBuffer().undo(), false);
    });
  }
});
