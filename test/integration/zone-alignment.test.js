const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");

function isCloseTo(actual, expected, precision = 2) {
  if (actual === null || expected === null) throw new TypeError("Expected numbers");
  if (Math.abs(expected) === Infinity) return actual === expected;
  const scale = 10 ** (precision + 1);
  return Math.round(Math.abs(expected - actual) * scale) <= (10 ** -precision / 2) * scale;
}
const DiffView = require("../../lib/diff-display");
const { computeDiff } = require("../../lib/compute-diff");

describe("view zone alignment", () => {
  let editor1, editor2, diffView;

  beforeEach(async () => {
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    editor1 = await lumine.workspace.open();
    lumine.workspace.getActivePane().splitRight();
    editor2 = await lumine.workspace.open();
  });

  afterEach(() => {
    if (diffView) {
      diffView.destroy();
      diffView = null;
    }
  });

  function totalZoneHeight(extender) {
    return extender.getViewZones().reduce((sum, zone) => sum + zone.pixelHeight, 0);
  }

  // The invariant every spacer exists for: screen rows plus spacers add up to
  // the same height on both sides, whatever each side's wrapping does.
  function expectHeightsBalanced() {
    const lineHeight = editor1.getLineHeightInPixels();
    const side1 =
      editor1.getScreenLineCount() * lineHeight + totalZoneHeight(diffView._editorDiffExtender1);
    const side2 =
      editor2.getScreenLineCount() * lineHeight + totalZoneHeight(diffView._editorDiffExtender2);
    assert.equal(side1, side2);
  }

  function renderEditors() {
    editor1.component.updateSync();
    editor2.component.updateSync();
  }

  it("balances the first resized frame with no debounce on either side", async () => {
    const root = lumine.workspace.getElement();
    const previous = root.style.cssText;
    const SyncScroll = require("../../lib/sync-scroll");
    let sync;
    try {
      root.style.cssText = "position:fixed;inset:0;width:1000px;height:500px";
      for (const editor of [editor1, editor2]) {
        editor.setSoftWrapped(true);
        editor.getElement().setUpdatedSynchronously(false);
      }
      editor1.setText("word ".repeat(26) + "\nafter");
      editor2.setText("short\nafter");
      diffView = new DiffView({ editor1, editor2 }, () => sync?.syncPositions());
      diffView.displayDiff(
        computeDiff(editor1.getText(), editor2.getText(), false, 0),
        "left",
        false,
        false,
      );
      sync = new SyncScroll(editor1, editor2, false);
      sync.syncPositions();
      const top = (editor) =>
        editor.component
          .lineComponentForRow(editor.screenRowForBufferRow(1))
          .element.getBoundingClientRect().top;
      for (const width of [620, 1000]) {
        await new Promise((resolve) => requestAnimationFrame(resolve));
        const oldColumn = editor1.getSoftWrapColumn();
        const positions = await new Promise((resolve) => {
          const observer = new ResizeObserver(() => {
            observer.disconnect();
            resolve([top(editor1), top(editor2)]);
          });
          observer.observe(root);
          root.style.width = width + "px";
        });
        assert.notEqual(editor1.getSoftWrapColumn(), oldColumn);
        assert.ok(isCloseTo(positions[0], positions[1], 0));
      }
    } finally {
      sync?.dispose();
      root.style.cssText = previous;
    }
  });

  for (const editedSide of ["left", "right"]) {
    it(`removes stale spacers after a same-line-count edit on the ${editedSide} until a fresh comparison`, () => {
      editor1.setText("common\nextra\nend");
      editor2.setText("common\nend");
      diffView = new DiffView({ editor1, editor2 });
      const compare = () => {
        diffView.displayDiff(
          computeDiff(editor1.getText(), editor2.getText(), false, 0),
          "left",
          false,
          false,
        );
        diffView._syncViewZoneHeights();
      };
      compare();
      const oldZones = diffView._editorDiffExtender2.getViewZones().slice();
      assert.equal(oldZones.length, 1);
      expectHeightsBalanced();

      const edited = editedSide === "left" ? editor1 : editor2;
      const lineCount = edited.getLineCount();
      edited.setTextInBufferRange(
        [
          [0, 0],
          [0, 6],
        ],
        "changed",
      );
      assert.equal(edited.getLineCount(), lineCount);
      assert.equal(
        oldZones.every((zone) => zone.marker.isDestroyed()),
        true,
      );
      assert.deepEqual(diffView._editorDiffExtender1.getViewZones(), []);
      assert.deepEqual(diffView._editorDiffExtender2.getViewZones(), []);

      // A queued layout callback must not recreate spacers from chunks whose
      // line numbers still fit, but whose source text is no longer current.
      diffView._syncViewZoneHeights();
      assert.deepEqual(diffView._editorDiffExtender1.getViewZones(), []);
      assert.deepEqual(diffView._editorDiffExtender2.getViewZones(), []);

      diffView.clearDiff();
      compare();
      assert.equal(diffView._editorDiffExtender2.getViewZones().length, 1);
      expectHeightsBalanced();
    });
  }

  for (const emptySide of ["left", "right"]) {
    it(`balances an empty ${emptySide} editor against a wrapped final line`, () => {
      const text = `first\n${"wrapped ".repeat(12)}`;
      editor1.setText(emptySide === "left" ? "" : text);
      editor2.setText(emptySide === "right" ? "" : text);
      lumine.config.set("editor.softWrapMaxColumn", 20);
      editor1.setSoftWrapped(true);
      editor2.setSoftWrapped(true);
      renderEditors();

      diffView = new DiffView({ editor1, editor2 });
      diffView.displayDiff(
        computeDiff(editor1.getText(), editor2.getText(), false, 0),
        "left",
        false,
        false,
      );
      diffView._syncViewZoneHeights();
      renderEditors();

      const empty = emptySide === "left" ? editor1 : editor2;
      const populated = emptySide === "left" ? editor2 : editor1;
      assert.equal(empty.getLineCount(), 1);
      assert.ok(populated.getScreenLineCount() > populated.getLineCount());
      expectHeightsBalanced();
    });
  }

  for (const longerSide of ["left", "right"]) {
    for (const wrapped of [false, true]) {
      it(`aligns common text after extra first lines on the ${longerSide}${wrapped ? " with a wrapped first common line" : ""}`, () => {
        const common = [`!? Groups ${"group ".repeat(12)}`, "body", "end"].join("\n");
        const longer = `SOFiSTiK 2023\n\n${common}`;
        editor1.setText(longerSide === "left" ? longer : common);
        editor2.setText(longerSide === "right" ? longer : common);
        lumine.config.set("editor.softWrapMaxColumn", 20);
        editor1.setSoftWrapped(wrapped);
        editor2.setSoftWrapped(wrapped);
        renderEditors();

        diffView = new DiffView({ editor1, editor2 });
        diffView._chunks = computeDiff(editor1.getText(), editor2.getText(), false, 0).chunks;
        diffView._syncViewZoneHeights();
        renderEditors();

        const shorterExtender =
          longerSide === "left" ? diffView._editorDiffExtender2 : diffView._editorDiffExtender1;
        const zone = shorterExtender.getViewZones().find((z) => z.lineNumber === -1);
        assert.notEqual(zone, undefined);
        assert.equal(zone.pixelHeight, 2 * editor1.getLineHeightInPixels());
        assert.equal(zone.decoration.getProperties().position, "before");
        assert.deepEqual(zone.marker.getStartBufferPosition().toArray(), [0, 0]);
        assert.equal(zone.element.isConnected, true);

        const row1 = longerSide === "left" ? 2 : 0;
        const row2 = longerSide === "right" ? 2 : 0;
        const view1 = lumine.views.getView(editor1);
        const view2 = lumine.views.getView(editor2);
        // Equal total heights do not prove placement: a spacer after the first
        // line would balance the files while leaving their first common text apart.
        for (const offset of [0, 1]) {
          assert.ok(
            isCloseTo(
              view1.pixelPositionForBufferPosition([row1 + offset, 0]).top,
              view2.pixelPositionForBufferPosition([row2 + offset, 0]).top,
              5,
            ),
          );
        }
        if (wrapped) {
          assert.ok(
            editor1.screenRowForBufferRow(row1 + 1) - editor1.screenRowForBufferRow(row1) > 1,
          );
          assert.ok(
            editor2.screenRowForBufferRow(row2 + 1) - editor2.screenRowForBufferRow(row2) > 1,
          );
        }
        expectHeightsBalanced();
      });
    }
  }

  it("sums a line owed height by the wrap walk and by a chunk at once", () => {
    // Every left line wraps; the right side stays unwrapped — so the
    // per-line walk owes the right side the extra rows. Lines 3-4 are also
    // deleted on the right, so the delete chunk owes the gap after line 2 too.
    // Both land on line 2, and dropping either walks the sides apart by
    // exactly that height on every unequal-width resize.
    const wide = Array.from({ length: 10 }, (_, i) => `line ${i} ${"x".repeat(30)}`);
    editor1.setText(wide.join("\n"));
    editor1.setSoftWrapped(true);
    editor1.displayLayer.reset({ softWrapColumn: 20 });
    const narrow = wide.slice();
    narrow.splice(3, 2);
    editor2.setText(narrow.join("\n"));
    editor2.setSoftWrapped(false);

    diffView = new DiffView({ editor1, editor2 });
    diffView._chunks = [{ oldLineStart: 3, oldLineEnd: 5, newLineStart: 3, newLineEnd: 3 }];
    diffView._syncViewZoneHeights();

    const lineHeight = editor1.getLineHeightInPixels();
    const rowsPerLeftLine = editor1.screenRowForBufferRow(1) - editor1.screenRowForBufferRow(0);
    assert.ok(rowsPerLeftLine > 1);
    assert.equal(editor2.getScreenLineCount(), narrow.length);

    // Line 2's zone carries both debts: its own wrap difference plus the
    // deleted chunk's rows.
    const zone = diffView._editorDiffExtender2.getViewZones().find((z) => z.lineNumber === 2);
    const wrapDebt = (rowsPerLeftLine - 1) * lineHeight;
    const chunkDebt = 2 * rowsPerLeftLine * lineHeight;
    assert.equal(zone.pixelHeight, wrapDebt + chunkDebt);

    expectHeightsBalanced();
  });

  it("balances the two sides when only the chunk differs", () => {
    const lines = Array.from({ length: 10 }, (_, i) => `line ${i}`);
    editor1.setText(lines.join("\n"));
    const shorter = lines.slice();
    shorter.splice(5, 3);
    editor2.setText(shorter.join("\n"));

    diffView = new DiffView({ editor1, editor2 });
    diffView._chunks = [{ oldLineStart: 5, oldLineEnd: 8, newLineStart: 5, newLineEnd: 5 }];
    diffView._syncViewZoneHeights();

    expectHeightsBalanced();
  });

  it("finds distant wraps without walking every unchanged line", (t) => {
    const lines = Array.from({ length: 8192 }, (_, row) =>
      [7, 8100, 8191].includes(row) ? "word ".repeat(20) : "short",
    );
    for (const editor of [editor1, editor2]) editor.setText(lines.join("\n"));
    editor1.setSoftWrapped(true);
    editor1.displayLayer.reset({ softWrapColumn: 20 });
    editor2.setSoftWrapped(false);
    diffView = new DiffView({ editor1, editor2 });
    const mapping = t.mock.method(editor1, "screenRowForBufferRow");
    diffView._syncViewZoneHeights();
    assert.deepEqual(
      diffView._editorDiffExtender2.getViewZones().map((zone) => zone.lineNumber),
      [7, 8100, 8191],
    );
    assert.ok(mapping.mock.callCount() < 80, "only subdivide regions containing wraps");
    expectHeightsBalanced();
  });

  it("rebalances after the wrapping changes, reusing the standing zones", () => {
    const wide = Array.from({ length: 10 }, (_, i) => `line ${i} ${"x".repeat(30)}`);
    editor1.setText(wide.join("\n"));
    const narrow = wide.slice();
    narrow.splice(3, 2);
    editor2.setText(narrow.join("\n"));

    diffView = new DiffView({ editor1, editor2 });
    diffView._chunks = [{ oldLineStart: 3, oldLineEnd: 5, newLineStart: 3, newLineEnd: 3 }];
    diffView._syncViewZoneHeights();
    expectHeightsBalanced();
    const zoneBefore = diffView._editorDiffExtender2.getViewZones().find((z) => z.lineNumber === 2);

    // What a pane resize does: the wrap column moves, every height changes.
    editor1.setSoftWrapped(true);
    editor1.displayLayer.reset({ softWrapColumn: 20 });
    diffView._syncViewZoneHeights();

    expectHeightsBalanced();
    // Resized in place, not recreated — recreating dropped the content height
    // for a frame and let each editor re-anchor onto a different row.
    const zoneAfter = diffView._editorDiffExtender2.getViewZones().find((z) => z.lineNumber === 2);
    assert.equal(zoneAfter, zoneBefore);
  });

  it("rebalances automatically when wrap bounds change without a viewport resize", async () => {
    const lines = Array.from({ length: 10 }, (_, i) => `line ${i} ${"x".repeat(70)}`);
    editor1.setText(lines.join("\n"));
    const shorter = lines.slice();
    shorter.splice(3, 2);
    editor2.setText(shorter.join("\n"));
    await editor1.update({ softWrapped: true, softWrapMinColumn: 100, softWrapMaxColumn: 100 });
    editor2.setSoftWrapped(false);

    diffView = new DiffView({ editor1, editor2 });
    diffView._chunks = [{ oldLineStart: 3, oldLineEnd: 5, newLineStart: 3, newLineEnd: 3 }];
    diffView._syncViewZoneHeights();
    const heightBefore = totalZoneHeight(diffView._editorDiffExtender2);
    expectHeightsBalanced();

    await editor1.update({ softWrapMinColumn: 20, softWrapMaxColumn: 20 });
    await conditionPromise(
      () => totalZoneHeight(diffView._editorDiffExtender2) > heightBefore,
      "the diff alignment to follow the effective wrapping column",
    );

    expectHeightsBalanced();
  });
});
