const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("word highlights", () => {
  let mainModule;
  let editor1;
  let editor2;

  beforeEach(async () => {
    const text = await lumine.packages.activatePackage("language-text");
    await text.resourceLoadPromise;
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    const pkg = await lumine.packages.activatePackage("diff-view");
    mainModule = pkg.mainModule;
    lumine.config.set("diff-view.diffWords", true);
    editor1 = await lumine.workspace.open();
    editor1.setText("prefix old suffix\n");
    lumine.workspace.getActivePane().splitRight();
    editor2 = await lumine.workspace.open();
    editor2.setText("prefix new suffix\n");
    const grammar = lumine.grammars.grammarForScopeName("text.plain");
    for (const editor of [editor1, editor2]) lumine.grammars.assignGrammar(editor, grammar);
  });

  afterEach(() => {
    mainModule.disable();
  });

  function wordDecorations(editor) {
    return editor
      .getDecorations({ type: "highlight" })
      .filter((decoration) => /^diff-view-word-/.test(decoration.getProperties().class));
  }

  function wordMarkers() {
    return [...wordDecorations(editor1), ...wordDecorations(editor2)].map((decoration) =>
      decoration.getMarker(),
    );
  }

  async function startDiff(options = {}) {
    await mainModule.diffEditors(editor1, editor2, {
      autoDiff: false,
      muteNotifications: true,
      scrollSyncType: "None",
      ...options,
    });
    assert.equal(wordDecorations(editor1).length, 1);
    assert.equal(wordDecorations(editor2).length, 1);
  }

  it("highlights the changed words at their buffer columns", async () => {
    await startDiff();

    assert.deepEqual(wordDecorations(editor1)[0].getMarker().getBufferRange().serialize(), [
      [0, 7],
      [0, 10],
    ]);
    assert.deepEqual(wordDecorations(editor2)[0].getMarker().getBufferRange().serialize(), [
      [0, 7],
      [0, 10],
    ]);
  });

  it("uses row lengths for whole-line changes and skips only oversized detail", async (t) => {
    const large = "x".repeat(65537);
    const added = "😀" + "y".repeat(65534);
    editor1.setText(`start\n${large}\n  \n${added}\nend\n`);
    editor2.setText("start\nend\n");
    const read = t.mock.method(editor1, "lineTextForBufferRow");
    await mainModule.diffEditors(editor1, editor2, {
      autoDiff: false,
      computeTimeout: 0,
      ignoreWhitespace: true,
      muteNotifications: true,
      scrollSyncType: "None",
    });
    assert.equal(mainModule.diffView.getNumDifferences(), 1);
    assert.equal(read.mock.callCount(), 0);
    assert.deepEqual(wordDecorations(editor2), []);
    assert.deepEqual(
      wordMarkers().map((marker) => marker.getBufferRange().serialize()),
      [
        [
          [3, 0],
          [3, added.length],
        ],
      ],
    );
  });

  it("keeps an in-flight comparison across both edit debounces and retires it on a new edit", async (t) => {
    const prefix = "x".repeat(1200);
    editor1.setText(`${prefix} old`);
    editor2.setText(`${prefix} new`);
    const entered = Promise.withResolvers();
    const result = Promise.withResolvers();
    const worker = t.mock.method(mainModule, "_requestWorkerComparison", (_job, signal) => {
      entered.resolve(signal);
      return result.promise;
    });
    const pending = mainModule.diffEditors(editor1, editor2, {
      autoDiff: true,
      computeTimeout: 0,
      muteNotifications: true,
      scrollSyncType: "None",
    });
    const signal = await entered.promise;
    editor1.getBuffer().emitDidStopChangingEvent();
    editor2.getBuffer().emitDidStopChangingEvent();
    assert.equal(worker.mock.callCount(), 1);
    assert.equal(signal.aborted, false);
    editor2.setText(editor1.getText());
    assert.equal(signal.aborted, true);
    editor2.getBuffer().emitDidStopChangingEvent();
    result.resolve([{ removed: [[0, 3]], added: [[0, 3]] }]);
    await pending;
    assert.ok(mainModule.diffView.getNumDifferences() === 0);
    assert.deepEqual(wordMarkers(), []);
  });

  it("replaces the previous word markers before publishing a recomputed diff", async () => {
    await startDiff();
    const oldMarkers = wordMarkers();

    mainModule.updateDiff({ editor1, editor2 });

    assert.equal(
      oldMarkers.every((marker) => marker.isDestroyed()),
      true,
    );
    assert.equal(wordDecorations(editor1).length, 1);
    assert.equal(wordDecorations(editor2).length, 1);
  });

  it("removes word highlights immediately when Show Word Diff is turned off", async () => {
    await startDiff();
    const oldMarkers = wordMarkers();

    lumine.config.set("diff-view.diffWords", false);

    assert.equal(
      oldMarkers.every((marker) => marker.isDestroyed()),
      true,
    );
    assert.deepEqual(wordDecorations(editor1), []);
    assert.deepEqual(wordDecorations(editor2), []);
    assert.equal(mainModule.diffView.getNumDifferences(), 1);
  });

  it("removes word markers synchronously when the diff is disabled", async () => {
    await startDiff();
    const oldMarkers = wordMarkers();
    const extenders = [
      mainModule.diffView._editorDiffExtender1,
      mainModule.diffView._editorDiffExtender2,
    ];
    const ownedLayers = extenders.flatMap((extender) => [
      extender.getLineMarkerLayer(),
      extender._wordMarkerLayer,
      extender.getSelectionMarkerLayer(),
    ]);

    mainModule.disable();

    assert.equal(
      oldMarkers.every((marker) => marker.isDestroyed()),
      true,
    );
    assert.equal(
      ownedLayers.every((layer) => layer.isDestroyed()),
      true,
    );
    assert.deepEqual(wordDecorations(editor1), []);
    assert.deepEqual(wordDecorations(editor2), []);
  });

  it("keeps diff markers out of the default layer and preserves another consumer's markers", async () => {
    const defaultMarker = editor1.markBufferRange([
      [0, 0],
      [0, 6],
    ]);
    const otherLayer = editor2.addMarkerLayer();
    const otherMarker = otherLayer.markBufferRange([
      [0, 0],
      [0, 6],
    ]);
    editor1.decorateMarker(defaultMarker, { type: "highlight", class: "another-consumer" });
    editor2.decorateMarker(otherMarker, { type: "highlight", class: "another-consumer" });

    await startDiff();
    assert.deepEqual(editor1.getMarkers(), [defaultMarker]);
    assert.deepEqual(editor2.getMarkers(), []);
    const ownedMarkers = wordMarkers();

    mainModule.disable();

    assert.equal(
      ownedMarkers.every((marker) => marker.isDestroyed()),
      true,
    );
    assert.equal(defaultMarker.isDestroyed(), false);
    assert.equal(otherMarker.isDestroyed(), false);
    assert.equal(otherLayer.isDestroyed(), false);
    assert.equal(editor1.getDecorations({ class: "another-consumer" }).length, 1);
    assert.equal(editor2.getDecorations({ class: "another-consumer" }).length, 1);
    defaultMarker.destroy();
    otherLayer.destroy();
  });

  it("clears stale highlights on both sides before automatic recomputation", async (t) => {
    await startDiff({ autoDiff: true });
    const oldMarkers = wordMarkers();
    const update = t.mock.method(mainModule, "updateDiff");

    editor2.setText(editor1.getText());

    // onDidStopChanging has not fired yet. The old word markers describe
    // different text, so none of them may decorate the edited buffers.
    assert.equal(update.mock.callCount(), 0);
    assert.equal(
      oldMarkers.every((marker) => marker.isDestroyed()),
      true,
    );
    assert.deepEqual(wordDecorations(editor1), []);
    assert.deepEqual(wordDecorations(editor2), []);

    mainModule.updateDiff({ editor1, editor2 });
    assert.ok(mainModule.diffView.getNumDifferences() === 0);
  });

  it("clears stale word highlights after an edit with Auto Diff disabled", async () => {
    await startDiff();
    const oldMarkers = wordMarkers();

    editor1.setText("a completely different buffer\n");

    assert.equal(
      oldMarkers.every((marker) => marker.isDestroyed()),
      true,
    );
    assert.deepEqual(wordDecorations(editor1), []);
    assert.deepEqual(wordDecorations(editor2), []);
  });

  it("cleans up word markers when the package is deactivated and uses the new generation", async () => {
    await startDiff();
    const oldMarkers = wordMarkers();

    await lumine.packages.deactivatePackage("diff-view");

    assert.equal(
      oldMarkers.every((marker) => marker.isDestroyed()),
      true,
    );
    assert.deepEqual(wordDecorations(editor1), []);
    assert.deepEqual(wordDecorations(editor2), []);

    const pkg = await lumine.packages.activatePackage("diff-view");
    mainModule = pkg.mainModule;
    await startDiff();
    assert.equal(
      wordMarkers().every((marker) => !oldMarkers.includes(marker)),
      true,
    );
  });
});
