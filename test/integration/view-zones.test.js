const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const EditorDiffExtender = require("../../lib/editor-diff-extender");

describe("view zones", () => {
  let editor, extender;

  beforeEach(async () => {
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    editor = await lumine.workspace.open();
    editor.setText(Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n"));
    extender = new EditorDiffExtender(editor);
  });

  afterEach(() => {
    extender.destroy();
  });

  function zoneAt(lineNumber) {
    return extender.getViewZones().find((zone) => zone.lineNumber === lineNumber);
  }

  describe("syncViewZones", () => {
    it("places a leading zone before the first screen row of a wrapped line", () => {
      editor.setText(`${"group ".repeat(12)}\nbody\nend`);
      lumine.config.set("editor.softWrapMaxColumn", 20);
      editor.setSoftWrapped(true);
      editor.component.updateSync();
      assert.ok(editor.screenRowForBufferRow(1) > 1);
      const view = lumine.views.getView(editor);
      const firstLineTop = view.pixelPositionForBufferPosition([0, 0]).top;

      extender.syncViewZones(new Map([[-1, 40]]));
      editor.component.updateSync();

      const zone = zoneAt(-1);
      assert.equal(extender.getViewZones().length, 1);
      assert.deepEqual(zone.marker.getStartBufferPosition().toArray(), [0, 0]);
      assert.equal(zone.decoration.getProperties().position, "before");
      assert.equal(zone.element.isConnected, true);
      assert.equal(view.pixelPositionForBufferPosition([0, 0]).top, firstLineTop + 40);
    });

    it("keeps and resizes the leading zone in place", () => {
      extender.syncViewZones(new Map([[-1, 20]]));
      editor.component.updateSync();
      const original = zoneAt(-1);
      const originalElement = original.element;
      const firstLineTop = lumine.views.getView(editor).pixelPositionForBufferPosition([0, 0]).top;

      extender.syncViewZones(new Map([[-1, 20]]));
      assert.equal(zoneAt(-1), original);
      assert.equal(zoneAt(-1).element, originalElement);

      extender.syncViewZones(new Map([[-1, 55]]));
      editor.component.updateSync();

      assert.equal(zoneAt(-1), original);
      assert.equal(zoneAt(-1).element, originalElement);
      assert.equal(original.element.style.minHeight, "55px");
      assert.equal(original.pixelHeight, 55);
      assert.deepEqual(original.marker.getStartBufferPosition().toArray(), [0, 0]);
      assert.equal(
        lumine.views.getView(editor).pixelPositionForBufferPosition([0, 0]).top,
        firstLineTop + 35,
      );
    });

    it("removes the leading zone while keeping a zone after the first line", () => {
      extender.syncViewZones(
        new Map([
          [-1, 20],
          [0, 40],
        ]),
      );
      editor.component.updateSync();
      const removed = zoneAt(-1);
      const kept = zoneAt(0);

      extender.syncViewZones(new Map([[0, 40]]));
      editor.component.updateSync();

      assert.equal(extender.getViewZones().length, 1);
      assert.equal(zoneAt(-1), undefined);
      assert.equal(zoneAt(0), kept);
      assert.equal(removed.marker.isDestroyed(), true);
      assert.equal(removed.element.isConnected, false);
      assert.ok(lumine.views.getView(editor).pixelPositionForBufferPosition([0, 0]).top === 0);
    });

    it("ignores positions before the leading zone", () => {
      assert.doesNotThrow(() => extender.syncViewZones(new Map([[-2, 20]])));
      assert.ok(extender.getViewZones().length === 0);
    });

    it("places a zone for each requested line", () => {
      extender.syncViewZones(
        new Map([
          [3, 20],
          [8, 40],
        ]),
      );

      assert.equal(extender.getViewZones().length, 2);
      assert.equal(zoneAt(3).element.style.minHeight, "20px");
      assert.equal(zoneAt(8).element.style.minHeight, "40px");
    });

    it("keeps the very same zone when nothing about it changed", () => {
      extender.syncViewZones(new Map([[3, 20]]));
      const original = zoneAt(3);
      const originalElement = original.element;

      extender.syncViewZones(new Map([[3, 20]]));

      // Identity, not just equality: recreating the zone would drop the
      // editor's content height for a frame, which is what pulled the two
      // editors out of alignment on every re-diff.
      assert.equal(zoneAt(3), original);
      assert.equal(zoneAt(3).element, originalElement);
      assert.equal(originalElement.isConnected, true);
    });

    it("resizes a zone in place rather than replacing it", () => {
      extender.syncViewZones(new Map([[3, 20]]));
      const original = zoneAt(3);

      extender.syncViewZones(new Map([[3, 55]]));

      assert.equal(zoneAt(3), original);
      assert.equal(zoneAt(3).element.style.minHeight, "55px");
      assert.equal(extender.getViewZones().length, 1);
    });

    it("removes the zones that are no longer wanted and keeps the rest", () => {
      extender.syncViewZones(
        new Map([
          [3, 20],
          [8, 40],
        ]),
      );
      const kept = zoneAt(8);

      extender.syncViewZones(new Map([[8, 40]]));

      assert.equal(extender.getViewZones().length, 1);
      assert.equal(zoneAt(3), undefined);
      assert.equal(zoneAt(8), kept);
    });

    it("ignores a line the buffer does not have", () => {
      // Chunks describe the buffer as it was when the diff ran, so an edit can
      // leave a line number past the end before the next diff lands.
      assert.doesNotThrow(() => extender.syncViewZones(new Map([[500, 20]])));
      assert.ok(extender.getViewZones().length === 0);
    });

    it("ignores a zero or negative height", () => {
      extender.syncViewZones(
        new Map([
          [3, 0],
          [4, -10],
        ]),
      );
      assert.ok(extender.getViewZones().length === 0);
    });
  });

  describe("destroyMarkers", () => {
    it("leaves the view zones standing", () => {
      extender.syncViewZones(new Map([[3, 20]]));
      const zone = zoneAt(3);

      // A re-diff clears the highlights and then reconciles the zones; taking
      // the zones down here is what made the editors jump between the two.
      extender.destroyMarkers();

      assert.equal(extender.getViewZones().length, 1);
      assert.equal(zoneAt(3), zone);
      assert.equal(zone.element.isConnected, true);
    });
  });

  describe("getBufferRangeScreenRowCount", () => {
    it("counts one row per line when nothing wraps", () => {
      assert.equal(extender.getBufferRangeScreenRowCount(0, 5), 5);
    });

    it("counts the last line when the range runs past the end of the buffer", () => {
      const lineCount = editor.getLineCount();
      assert.equal(extender.getBufferRangeScreenRowCount(0, lineCount), lineCount);
    });

    it("is zero for an empty range", () => {
      assert.ok(extender.getBufferRangeScreenRowCount(4, 4) === 0);
      assert.ok(extender.getBufferRangeScreenRowCount(6, 2) === 0);
    });
  });
});
