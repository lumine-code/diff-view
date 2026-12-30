const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { CompositeDisposable, Emitter } = require("lumine");

describe("diff-view marker layer", () => {
  let editor1, editor2, mainModule, provider, layer1, layer2, layers, service, consumerDisposable;

  // Minimal stand-in for the layer object a renderer's host passes to
  // `initialize` and `getItems` (see lib/layer.js in the marker package).
  function makeLayer(t, targetEditor) {
    const fake = {
      editor: targetEditor,
      props: provider,
      cache: new Map(),
      items: [],
      disposables: new CompositeDisposable(),
    };
    fake.updateSync = t.mock.fn(() => {
      const items = provider.getItems(fake);
      if (items) {
        fake.items = items;
      }
    });
    fake.update = fake.updateSync;
    provider.initialize(fake);
    layers.push(fake);
    return fake;
  }

  // Fake service mirroring the object returned by provideDiffView():
  // onDidUpdate callbacks receive { chunks, editor1, editor2, addedColorSide }
  // or null.
  function makeFakeService() {
    const emitter = new Emitter();
    return {
      emitter,
      getDiffView: () => null,
      onDidUpdate: (callback) => emitter.on("did-update-diff", callback),
    };
  }

  beforeEach(async (t) => {
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    const pack = await lumine.packages.activatePackage("diff-view");
    mainModule = pack.mainModule;
    // The package wires the layer to its own service at activation; the specs
    // drive the layer through a fake service instead.
    mainModule.markerLayerConnection.dispose();
    provider = mainModule.provideMarkerLayer();
    layers = [];
    editor1 = await lumine.workspace.open();
    editor1.setText(Array(50).fill("old text").join("\n"));
    editor2 = await lumine.workspace.open();
    editor2.setText(Array(50).fill("new text").join("\n"));
    layer1 = makeLayer(t, editor1);
    layer2 = makeLayer(t, editor2);
    service = makeFakeService();
    consumerDisposable = mainModule.markerLayer.connect(service);
  });

  afterEach(() => {
    consumerDisposable.dispose();
    for (const layer of layers) {
      layer.disposables.dispose();
    }
  });

  it("activates and provides a marker layer descriptor", () => {
    assert.equal(lumine.packages.isPackageActive("diff-view"), true);
    assert.equal(provider.name, "diff-view");
    assert.equal(typeof provider.description, "string");
    assert.equal(provider.timer, undefined);
    assert.equal(provider.merge, true);
    assert.equal(provider.enabled, "diff-view.marker.enabled");
    assert.equal(provider.threshold, "diff-view.marker.threshold");
    assert.equal(typeof provider.initialize, "function");
    assert.equal(typeof provider.getItems, "function");
  });

  it("marks the chunks of both diff editors with added and removed classes", () => {
    service.emitter.emit("did-update-diff", {
      chunks: [{ oldLineStart: 2, oldLineEnd: 4, newLineStart: 2, newLineEnd: 3 }],
      editor1,
      editor2,
    });
    assert.deepEqual(layer1.items, [{ row: 2, end: 3, cls: "added" }]);
    assert.deepEqual(layer2.items, [{ row: 2, end: 2, cls: "removed" }]);
  });

  it("swaps the classes when the diff puts the added color on the right", () => {
    service.emitter.emit("did-update-diff", {
      chunks: [{ oldLineStart: 2, oldLineEnd: 4, newLineStart: 2, newLineEnd: 3 }],
      editor1,
      editor2,
      addedColorSide: "right",
    });
    assert.deepEqual(layer1.items, [{ row: 2, end: 3, cls: "removed" }]);
    assert.deepEqual(layer2.items, [{ row: 2, end: 2, cls: "added" }]);
  });

  it("skips one-sided chunks on the editor they cover no lines of", () => {
    // A pure insertion: no rows in the old file, two rows in the new one.
    service.emitter.emit("did-update-diff", {
      chunks: [{ oldLineStart: 5, oldLineEnd: 5, newLineStart: 5, newLineEnd: 7 }],
      editor1,
      editor2,
    });
    assert.deepEqual(layer1.items, []);
    assert.deepEqual(layer2.items, [{ row: 5, end: 6, cls: "removed" }]);
  });

  it("returns one raw item per two-sided chunk and leaves merging to the host", () => {
    service.emitter.emit("did-update-diff", {
      chunks: [
        { oldLineStart: 2, oldLineEnd: 4, newLineStart: 2, newLineEnd: 4 },
        { oldLineStart: 4, oldLineEnd: 7, newLineStart: 4, newLineEnd: 7 },
      ],
      editor1,
      editor2,
    });
    assert.deepEqual(layer1.items, [
      { row: 2, end: 3, cls: "added" },
      { row: 4, end: 6, cls: "added" },
    ]);
  });

  it("draws a diff that is already running on a layer attached afterwards", async (t) => {
    // Chunks are cached per editor even when that editor has no layer yet: a
    // layer built after the diff started must draw it without waiting for the
    // next update.
    const editor3 = await lumine.workspace.open();
    editor3.setText(Array(50).fill("new text").join("\n"));
    service.emitter.emit("did-update-diff", {
      chunks: [{ oldLineStart: 2, oldLineEnd: 4, newLineStart: 2, newLineEnd: 4 }],
      editor1,
      editor2: editor3,
    });

    const late = makeLayer(t, editor3);
    late.updateSync();
    assert.deepEqual(late.items, [{ row: 2, end: 3, cls: "removed" }]);
  });

  it("keeps the current diff when its marker layer detaches and reattaches", (t) => {
    service.emitter.emit("did-update-diff", {
      chunks: [{ oldLineStart: 2, oldLineEnd: 4, newLineStart: 2, newLineEnd: 3 }],
      editor1,
      editor2,
    });
    layer1.disposables.dispose();

    const replacement = makeLayer(t, editor1);
    replacement.updateSync();

    assert.deepEqual(replacement.items, [{ row: 2, end: 3, cls: "added" }]);
  });

  it("covers every screen row of a chunk whose lines wrap", () => {
    // Screen rows, not buffer rows: a marker that ended at the first screen row
    // of the chunk's last line covered a fraction of what the chunk spans.
    editor1.setText(Array(50).fill("word ".repeat(40)).join("\n"));
    editor1.setSoftWrapped(true);
    editor1.displayLayer.reset({ softWrapColumn: 20 });

    service.emitter.emit("did-update-diff", {
      chunks: [{ oldLineStart: 2, oldLineEnd: 4, newLineStart: 2, newLineEnd: 4 }],
      editor1,
      editor2,
    });

    const [item] = layer1.items;
    assert.equal(item.row, editor1.screenRowForBufferRow(2));
    // The last screen row of buffer line 3 is the row before line 4 starts.
    assert.equal(item.end, editor1.screenRowForBufferRow(4) - 1);
    assert.ok(item.end > item.row + 1);
  });

  it("marks the last chunk of the file without running past the end", () => {
    const lastRow = editor1.getLastBufferRow();
    service.emitter.emit("did-update-diff", {
      chunks: [
        {
          oldLineStart: lastRow,
          oldLineEnd: lastRow + 1,
          newLineStart: lastRow,
          newLineEnd: lastRow + 1,
        },
      ],
      editor1,
      editor2,
    });

    assert.deepEqual(layer1.items, [
      {
        row: editor1.screenRowForBufferRow(lastRow),
        end: editor1.getLastScreenRow(),
        cls: "added",
      },
    ]);
  });

  it("keeps the previous items when an edit has outdated the chunks", () => {
    service.emitter.emit("did-update-diff", {
      chunks: [{ oldLineStart: 40, oldLineEnd: 42, newLineStart: 40, newLineEnd: 42 }],
      editor1,
      editor2,
    });
    const before = layer1.items;
    assert.equal(before.length, 1);

    // The buffer shrinks below the chunk before the next diff lands. Rows past
    // the end clip to the last line, which would pile every marker at the
    // bottom of the map, so the layer holds what it had.
    editor1.setText("one line\n");
    layer1.updateSync();

    assert.equal(layer1.items, before);
  });

  it("maps a plain prefix once and skips stale geometry before the next publication", (t) => {
    const chunks = Array.from({ length: 20 }, (_, i) => ({
      oldLineStart: i * 2,
      oldLineEnd: i * 2 + 1,
      newLineStart: i * 2,
      newLineEnd: i * 2 + 1,
    }));
    const translate = t.mock.method(editor1, "screenRowForBufferRow");
    const publish = () => service.emitter.emit("did-update-diff", { chunks, editor1, editor2 });
    publish();
    assert.equal(translate.mock.callCount(), 1);
    assert.deepEqual(layer1.items.at(-1), { row: 38, end: 38, cls: "added" });
    editor1.getBuffer().insert([0, 0], "wide ".repeat(100));
    editor1.setSoftWrapped(true);
    editor1.displayLayer.reset({ softWrapColumn: 20 });
    translate.mock.resetCalls();
    assert.equal(provider.getItems(layer1), null);
    assert.equal(translate.mock.callCount(), 0);
    publish();
    assert.ok(layer1.items.at(-1).row > 38);
    assert.equal(layer1.items.at(-1).row, editor1.screenRowForBufferRow(38));
  });

  it("clears the previous editors when the diff view is closed", () => {
    service.emitter.emit("did-update-diff", {
      chunks: [{ oldLineStart: 2, oldLineEnd: 4, newLineStart: 2, newLineEnd: 4 }],
      editor1,
      editor2,
    });
    assert.equal(layer1.items.length, 1);
    assert.equal(layer2.items.length, 1);

    service.emitter.emit("did-update-diff", null);
    assert.deepEqual(layer1.items, []);
    assert.deepEqual(layer2.items, []);
  });

  it("clears the layers when the consumer is disposed", () => {
    service.emitter.emit("did-update-diff", {
      chunks: [{ oldLineStart: 2, oldLineEnd: 4, newLineStart: 2, newLineEnd: 4 }],
      editor1,
      editor2,
    });
    assert.equal(layer1.items.length, 1);

    consumerDisposable.dispose();
    assert.deepEqual(layer1.items, []);
    assert.deepEqual(layer2.items, []);
    assert.equal(mainModule.markerLayer.diffService, null);

    layer1.updateSync.mock.resetCalls();
    service.emitter.emit("did-update-diff", {
      chunks: [{ oldLineStart: 2, oldLineEnd: 4, newLineStart: 2, newLineEnd: 4 }],
      editor1,
      editor2,
    });
    assert.equal(layer1.updateSync.mock.callCount(), 0);
  });
});
