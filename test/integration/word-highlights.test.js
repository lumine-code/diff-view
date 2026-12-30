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
    assert.equal(mainModule.diffView.getNumDifferences(), 0);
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
    assert.equal(mainModule.diffView.getNumDifferences(), 0);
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

  it("keeps unchanged rows, gaps and scroll sync visible through a pending refresh", async (t) => {
    // Exceed the bounded inline comparison to exercise a real pending worker.
    const tail = Array.from({ length: 4500 }, (_, i) => "common " + i).join("\n");
    editor1.setText("extra\nstart\nold here\nanchor\nold there\n" + tail);
    editor2.setText("start\nnew here\nanchor\nnew there\n" + tail);
    const pair = { editor1, editor2 };
    await mainModule.diffEditors(editor1, editor2, {
      autoDiff: true,
      computeTimeout: 0,
      scrollSyncType: "Vertical",
    });
    const view = mainModule.diffView;
    await globalThis.waitForFrames(() => view._editorDiffExtender2.getViewZones().length === 1);
    const zone = view._editorDiffExtender2.getViewZones()[0];
    const layer = view.getMarkerLayers().editor1.lineMarkerLayer;
    const lines = layer.getMarkers();
    const words = wordMarkers();
    assert.equal(words.length, 5);
    const changed = [wordDecorations(editor1)[1], wordDecorations(editor2)[0]].map((d) =>
      d.getMarker(),
    );
    const retained = words.filter((marker) => !changed.includes(marker));
    const pending = Promise.withResolvers();
    const request = mainModule._requestWorkerComparison.bind(mainModule);
    t.mock.method(mainModule, "_requestWorkerComparison", async (...args) => {
      await pending.promise;
      return request(...args);
    });
    const addLine = t.mock.method(layer, "markBufferRange");
    const compute = t.mock.method(require("../../lib/compute-word-diff"), "computeWordDiff");
    editor1.setTextInBufferRange(
      [
        [2, 0],
        [2, 3],
      ],
      "older",
    );
    assert.ok(changed.every((marker) => marker.isDestroyed()));
    assert.ok(retained.every((marker) => !marker.isDestroyed()));
    const work = mainModule.updateDiff(pair);
    try {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      assert.equal(layer.getMarkerCount(), 3);
      assert.ok(lines.every((marker) => !marker.isDestroyed()));
      assert.ok(view._editorDiffExtender2.getViewZones()[0] === zone, "gap survived the edit");
      assert.equal(mainModule.footerView.numDifferencesValue.textContent, "3");
      editor1.getElement().setScrollTop(140);
      assert.equal(editor2.getElement().getScrollTop(), 140);
      assert.equal(view.nextDiff(true), -1);
    } finally {
      pending.resolve();
      await work;
    }
    await new Promise((resolve) => requestAnimationFrame(resolve));
    assert.ok(view._editorDiffExtender2.getViewZones()[0] === zone, "same gap after publication");
    assert.equal(addLine.mock.callCount(), 0);
    assert.equal(compute.mock.callCount(), 1);
    assert.ok(retained.every((marker) => !marker.isDestroyed()));
    assert.equal(wordMarkers().length, 5);
    assert.equal(editor2.getElement().getScrollTop(), 140);
  });

  it("retires changed pairs and translates untouched pairs through a line insertion", async () => {
    editor1.setText("a old\nb old\nc old");
    editor2.setText("a new\nb new\nc new");
    await mainModule.diffEditors(editor1, editor2, { autoDiff: true, computeTimeout: 0 });
    const original = wordMarkers();
    assert.equal(original.length, 6);
    editor2.setTextInBufferRange(
      [
        [1, 2],
        [1, 5],
      ],
      "old",
    );
    assert.deepEqual(
      original.map((marker) => marker.isDestroyed()),
      [false, true, false, false, true, false],
    );
    await mainModule.updateDiff({ editor1, editor2 });
    assert.equal(wordMarkers().length, 4);
    editor1.getBuffer().insert([0, 0], "inserted\n");
    assert.deepEqual(
      original.map((marker) => marker.isDestroyed()),
      [true, true, false, true, true, false],
    );
    await mainModule.updateDiff({ editor1, editor2 });
    assert.equal(original[2].isDestroyed(), false);
    assert.equal(original[5].isDestroyed(), false);
    const rows = (editor) =>
      wordDecorations(editor)
        .map((d) => d.getMarker().getStartBufferPosition().row)
        .sort();
    assert.deepEqual(rows(editor1), [0, 1, 3]);
    assert.deepEqual(rows(editor2), [0, 2]);
  });

  it("coalesces both stop events after an inline refresh and skips marker preferences", async (t) => {
    await startDiff({ autoDiff: true });
    const update = t.mock.method(mainModule, "updateDiff");
    editor1.setText("prefix older suffix\n");
    editor2.setText("prefix newer suffix\n");
    editor1.getBuffer().emitDidStopChangingEvent();
    editor2.getBuffer().emitDidStopChangingEvent();
    assert.equal(update.mock.callCount(), 1);
    lumine.config.set("diff-view.marker.threshold", 20);
    assert.equal(update.mock.callCount(), 1);
    editor1.setText(editor2.getText());
    editor1.getBuffer().emitDidStopChangingEvent();
    assert.equal(update.mock.callCount(), 2);
    assert.equal(mainModule.diffView.getNumDifferences(), 0);
  });

  it("publishes dense lines before word work and cancels that work on a newer edit", async (t) => {
    editor1.setText("old words\n".repeat(150));
    editor2.setText("new words\n".repeat(150));
    const entered = Promise.withResolvers();
    const subscription = mainModule.provideDiffView().onDidUpdate((data) => {
      if (data?.chunks.length) entered.resolve(wordMarkers().length);
    });
    t.after(() => subscription.dispose());
    const start = () =>
      mainModule.diffEditors(editor1, editor2, {
        autoDiff: false,
        computeTimeout: 0,
        muteNotifications: true,
      });
    const pending = start();
    assert.equal(await entered.promise, 0);
    editor1.setText("fresh words\n".repeat(150));
    await pending;
    assert.equal(wordMarkers().length, 0);
    await mainModule.updateDiff({ editor1, editor2 });
    assert.equal(wordMarkers().length, 300);
  });

  it("moves an untouched gap with its anchor and retires it when the gap disappears", async () => {
    editor1.setText("start\nanchor\nextra\nend");
    editor2.setText("start\nanchor\nend");
    await mainModule.diffEditors(editor1, editor2, { autoDiff: true, computeTimeout: 0 });
    const view = mainModule.diffView;
    const zones = () => view._editorDiffExtender2.getViewZones();
    await globalThis.waitForFrames(() => zones().length === 1);
    const gap = zones()[0];
    editor2.getBuffer().insert([0, 0], "first\n");
    assert.equal(gap.lineNumber, 2);
    await mainModule.updateDiff({ editor1, editor2 });
    view._syncViewZoneHeights();
    assert.ok(zones()[0] === gap, "same block at the translated anchor");
    assert.deepEqual(gap.marker.getHeadBufferPosition().toArray(), [2, 6]);
    editor2.setText(editor1.getText());
    await mainModule.updateDiff({ editor1, editor2 });
    view._syncViewZoneHeights();
    assert.equal(zones().length, 0);
    assert.equal(gap.marker.isDestroyed(), true);
  });

  it("clears retained layers and settles service requests if a refresh fails", async (t) => {
    editor1.setText("extra\ncommon\nold");
    editor2.setText("common\nnew");
    await mainModule.diffEditors(editor1, editor2, { autoDiff: true, computeTimeout: 0 });
    const view = mainModule.diffView;
    await globalThis.waitForFrames(() => view._editorDiffExtender2.getViewZones().length === 1);
    const gap = view._editorDiffExtender2.getViewZones()[0];
    const words = wordMarkers();
    const runtime = await mainModule.loadRuntime();
    t.mock.method(runtime, "computeDiff", () => null);
    t.mock.method(mainModule, "_requestWorkerComparison", async () => {
      throw new Error("comparison failed");
    });
    const report = t.mock.method(mainModule, "_reportDiffError", () => {});
    const layers = mainModule.getMarkerLayers();
    await mainModule.updateDiff({ editor1, editor2 });
    assert.equal(report.mock.callCount(), 1);
    assert.equal(gap.marker.isDestroyed(), true);
    assert.ok(words.every((marker) => marker.isDestroyed()));
    assert.equal((await layers).editor1.lineMarkerLayer.getMarkerCount(), 0);
    assert.equal(mainModule.footerView.numDifferencesValue.textContent, "0");
    assert.equal(mainModule.syncScroll, null);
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
