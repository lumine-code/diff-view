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
    it(`aligns a multi-cursor copy to the ${direction} and restores both gaps on undo`, async () => {
      const source = direction === "left" ? right : left;
      const target = direction === "left" ? left : right;
      const original = "start\none\ntwo\nthree";
      source.setText("start\nextra1\none\nextra2\ntwo\nextra3\nthree");
      target.setText(original);
      await main.diffEditors(left, right, { autoDiff: true, computeTimeout: 0 });
      await frame();
      await frame();
      source.setCursorBufferPosition([1, 0]);
      source.addCursorAtBufferPosition([5, 0]);
      target.getBuffer().clearUndoStack();
      const top = (ed, row) =>
        ed.component.lineComponentForRow(row).element.getBoundingClientRect().top;
      const aligned = (rows) => {
        for (const [i, row] of rows.entries())
          assert.equal(top(source, 2 * i + 2), top(target, row));
      };
      aligned([1, 2, 3]);
      if (direction === "left") await main.copyToLeft();
      else await main.copyToRight();
      await frame();
      assert.equal(target.getText(), "start\nextra1\none\ntwo\nextra3\nthree");
      aligned([2, 3, 5]);
      target.undo();
      await frame();
      assert.equal(target.getText(), original);
      aligned([1, 2, 3]);
      assert.equal(target.getBuffer().undo(), false);
    });

    it(`keeps an untouched gap and word pair through disjoint edits on the ${direction}`, async () => {
      left.setText("start\nhead\nanchor\nextra\ncommon\nold here\nlast\nend");
      right.setText("start\nhead\nanchor\ncommon\nnew here\nlast\nend");
      await main.diffEditors(left, right, { autoDiff: true, computeTimeout: 0 });
      await frame();
      await frame();
      const view = main.diffView;
      const gap = view._editorDiffExtender2.getViewZones()[0];
      const markers = [view._editorDiffExtender1, view._editorDiffExtender2].map(
        (e, i) => e._wordMarkerLayer.findMarkers({ startBufferRow: 5 - i })[0],
      );
      const editor = direction === "left" ? left : right;
      const buffer = editor.getBuffer();
      const original = editor.getText();
      buffer.clearUndoStack();
      const check = () => {
        assert.ok(
          view._editorDiffExtender2.getViewZones().includes(gap),
          "unaffected gap retained",
        );
        assert.ok(
          markers.every((m) => !m.isDestroyed()),
          "unaffected pair retained",
        );
      };
      for (const reverse of [false, true]) {
        const rows = [1, editor.getLastBufferRow()];
        if (reverse) rows.reverse();
        editor.transact(() => {
          for (const row of rows) buffer.insert([row, 0], "inserted\n");
        });
        check();
        await frame();
        check();
        assert.equal(gap.lineNumber, direction === "left" ? 2 : 3);
        assert.deepEqual(
          markers.map((m) => m.getStartBufferPosition().row),
          direction === "left" ? [6, 4] : [5, 5],
        );
        editor.undo();
        check();
        await frame();
        check();
        assert.equal(editor.getText(), original);
        assert.equal(gap.lineNumber, 2);
      }
    });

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

  it("reuses navigation and scrolling for a stable change and drops a resolved selection", async () => {
    left.setText("header\nold\nshared\nother\nend");
    right.setText("header\nnew\nshared\nchanged\nend");
    await main.diffEditors(left, right, { autoDiff: true, computeTimeout: 0 });
    main.nextDiff();
    const link = main.syncScroll;
    const layer = main.diffView.getMarkerLayers().editor1.selectionMarkerLayer;
    const marker = layer.getMarkers()[0];
    left.getBuffer().insert([3, 1], "X");
    left.getBuffer().emitDidStopChangingEvent();
    assert.ok(main.syncScroll === link, "scroll controller retained");
    assert.ok(layer.getMarkers()[0] === marker, "navigation marker retained");
    assert.equal(main.footerView.selectionCount.classList.contains("hidden"), false);
    await main.copyToRight();
    assert.equal(right.getText(), "header\nold\nshared\nchanged\nend");
    right.getBuffer().emitDidStopChangingEvent();
    assert.ok(marker.isDestroyed());
    assert.equal(layer.getMarkerCount(), 0);
    assert.equal(main.footerView.selectionCount.classList.contains("hidden"), true);
    main.options.scrollSyncType = "None";
    await main.updateDiff({ editor1: left, editor2: right });
    assert.equal(main.syncScroll, null);
  });

  it("keeps the same visible words across the window cutoff and a distant fold", async () => {
    await compare(1536);
    const layer = main.diffView._editorDiffExtender1._wordMarkerLayer;
    const marker = layer.findMarkers({ startBufferRow: 6 })[0];
    assert.ok(marker && layer.getMarkerCount() < 120);
    right.setTextInBufferRange(
      [
        [1533, 0],
        [1533, 3],
      ],
      "old",
    );
    await main.updateDiff({ editor1: left, editor2: right });
    assert.equal(main.diffView.getNumDifferences(), 511);
    assert.ok(!marker.isDestroyed());
    left.foldBufferRange([
      [12, 2],
      [1200, 2],
    ]);
    await frame();
    await frame();
    assert.equal(layer.findMarkers({ startBufferRow: 1206 }).length, 1);
    assert.equal(layer.findMarkers({ startBufferRow: 600 }).length, 0);
    assert.ok(layer.getMarkerCount() < 120);
    left.unfoldAll();
    await frame();
    await frame();
    assert.equal(layer.findMarkers({ startBufferRow: 1206 }).length, 0);
    assert.equal(layer.findMarkers({ startBufferRow: 18 }).length, 1);
  });

  it("mounts words before distant scroll frames and retires only the old window", async () => {
    await compare(3600);
    const view = main.diffView;
    const layer = view._editorDiffExtender1._wordMarkerLayer;
    const initial = layer.findMarkers({ startBufferRow: 6 })[0];
    assert.ok(initial && layer.getMarkerCount() < 120);
    for (const row of [1800, 1785, 2700, 0]) {
      left.getElement().setScrollTop(row * left.getLineHeightInPixels());
      await frame();
      const wanted = row + 6;
      for (const ext of [view._editorDiffExtender1, view._editorDiffExtender2]) {
        const markers = ext._wordMarkerLayer.findMarkers({ startBufferRow: wanted });
        assert.equal(markers.length, 1);
        assert.deepEqual(markers[0].getBufferRange().serialize(), [
          [wanted, 0],
          [wanted, 3],
        ]);
        assert.ok(ext._wordMarkerLayer.getMarkerCount() < 120);
        assert.ok(
          ext
            .getEditor()
            .getElement()
            .querySelector(".diff-view-word-added .region, .diff-view-word-removed .region"),
        );
      }
      assert.ok(initial.isDestroyed());
    }
    main.disable();
    assert.ok(layer.isDestroyed());
    left.getElement().setScrollTop(500);
    await frame();
    assert.equal(left.getElement().querySelectorAll(".diff-view-word-added").length, 0);
  });
});
