const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { TextBuffer } = require("lumine");
const { computeSourceDiff } = require("../../lib/compute-source-diff");
const { computeDiff } = require("../../lib/compute-diff");

function source(text) {
  const buffer = new TextBuffer(text);
  const snapshot = buffer.getTextSnapshot();
  buffer.destroy();
  return snapshot;
}

describe("Source-backed comparison", () => {
  const values = [
    "",
    "a",
    "a\nb\nc\n",
    "a\nx\nc\n",
    "a\nb\n",
    "a\n    b\n",
    "a\r\nb\r\n",
    "\n\na\n\n",
    "😀\nx\n",
  ];
  for (const left of values) {
    for (const right of values) {
      it(`preserves line comparison semantics for ${JSON.stringify([left, right])}`, async () => {
        for (const trim of [true, false]) {
          const actual = await computeSourceDiff(source(left), source(right), trim, 0);
          assert.deepEqual(
            actual.chunks,
            computeDiff(left, right, trim, 0).chunks,
            JSON.stringify([left, right, trim]),
          );
        }
      });
    }
  }

  it("normalizes CRLF split between source chunks and groups lone-CR changes in real buffer rows", async () => {
    const prefix = source("x".repeat(65535) + "\r");
    const left = prefix.replace(prefix.length, prefix.length, "\na\r\nb\n");
    const right = source("x".repeat(65535) + "\na\nb\n");
    assert.deepEqual((await computeSourceDiff(left, right, false, 0)).chunks, []);
    assert.deepEqual((await computeSourceDiff(source("a\rb"), source("a\rc"), false, 0)).chunks, [
      { oldLineStart: 0, oldLineEnd: 1, newLineStart: 0, newLineEnd: 1 },
    ]);
  });

  it("compares and groups a giant line without requesting an oversized native string", async (testContext) => {
    let left = source("x".repeat(65536));
    for (let i = 0; i < 14; i++) left = left.replace(left.length, left.length, left);
    const right = left.replace(left.length - 1, left.length, "y");
    const slice = left.constructor.prototype.slice;
    const spy = testContext.mock.method(
      left.constructor.prototype,
      "slice",
      function (start = 0, end = this.length) {
        assert.ok(end - start <= 65536);
        return slice.call(this, start, end);
      },
    );
    const result = await computeSourceDiff(left, right, false, 0);
    assert.equal(result.grouped, true);
    assert.deepEqual(result.chunks, [
      { oldLineStart: 0, oldLineEnd: 1, newLineStart: 0, newLineEnd: 1 },
    ]);
    assert.ok(spy.mock.callCount() > 0);
  });

  it("narrows a large document to a small exact changed region and cancels obsolete work", async () => {
    const left = source("same\n".repeat(100000) + "old\nend\n");
    const right = left.replace(left.length - 8, left.length - 5, "new");
    const result = await computeSourceDiff(left, right, false, 0);
    assert.equal(result.grouped, undefined);
    assert.deepEqual(result.chunks, [
      { oldLineStart: 100000, oldLineEnd: 100001, newLineStart: 100000, newLineEnd: 100001 },
    ]);
    let checks = 0;
    await assert.rejects(
      computeSourceDiff(left, right, false, 0, () => ++checks < 2),
      { name: "AbortError" },
    );
  });

  it("keeps sparse edits separate across forty thousand lines without reading the whole source", async (testContext) => {
    const text = Array.from(
      { length: 40000 },
      (_, i) => `const row_${i} = compute(value, 200);\n`,
    ).join("");
    const left = source(text);
    const right = source(
      text.replace("row_1000 ", "row_edited ").replace("row_37000 ", "row_last "),
    );
    const original = left.constructor.prototype.toString;
    testContext.mock.method(left.constructor.prototype, "toString", function () {
      assert.ok(this.length < text.length);
      return original.call(this);
    });
    for (const trim of [false, true]) {
      const result = await computeSourceDiff(left, right, trim, 0);
      assert.deepEqual(
        result.chunks,
        [1000, 37000].map((row) => ({
          oldLineStart: row,
          oldLineEnd: row + 1,
          newLineStart: row,
          newLineEnd: row + 1,
        })),
      );
    }
  });

  it("trims complete blocks and oversized individual rows without losing the following line", async () => {
    const longLine = " ".repeat(110000) + "value" + "\t".repeat(90000);
    const left = source("  first   \n".repeat(8000) + longLine + "\n  next \n");
    const right = source("first\n".repeat(8000) + "value\nnext\n");
    assert.deepEqual((await computeSourceDiff(left, right, true, 0)).chunks, []);
  });

  it("groups a dense alignment before creating thousands of editor markers", async () => {
    const left = source("before\nsame\n".repeat(3000));
    const right = source("after\nsame\n".repeat(3000));
    const result = await computeSourceDiff(left, right, false, 0);
    assert.equal(result.grouped, true);
    assert.deepEqual(result.chunks, [
      { oldLineStart: 0, newLineStart: 0, oldLineEnd: 5999, newLineEnd: 5999 },
    ]);
  });

  it("uses repeated common rows inside a bounded region without losing absolute offsets", async (t) => {
    const host = t.mock.method(lumine.repositories, "compareText");
    const prefix = "header\n".repeat(9000);
    const left = source(prefix + "a\n}\n".repeat(300) + "tail\n");
    const right = source(prefix + "b\nc\n}\n".repeat(300) + "tail\n");
    const result = await computeSourceDiff(left, right, false, 0);
    assert.equal(host.mock.callCount(), 0);
    assert.equal(result.chunks.length, 300);
    assert.deepEqual(result.chunks.at(-1), {
      oldLineStart: 9598,
      oldLineEnd: 9599,
      newLineStart: 9897,
      newLineEnd: 9899,
    });
    assert.equal(result.oldLineOffsets[9599], 1);
    assert.deepEqual(result.newLineOffsets, {});
  });
});

describe("Large source comparison integration", () => {
  let main, left, right;
  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    main = (await lumine.packages.activatePackage("diff-view")).mainModule;
    left = await lumine.workspace.open();
    right = await lumine.workspace.open(null, { split: "right" });
  });
  afterEach(() => {
    main.disable();
    left.destroy();
    right.destroy();
  });

  const compareInBackground = () =>
    main.diffEditors(left, right, {
      autoDiff: false,
      muteNotifications: true,
      computeTimeout: 0,
      diffWords: false,
      ignoreWhitespace: true,
      scrollSyncType: "None",
    });

  function differentText(prefix) {
    return Array.from({ length: 200 }, (_, index) => `${prefix} ${index}\n`).join("");
  }

  it("can still compare independent editors when the Git executable is missing", async (testContext) => {
    left.setText(differentText("before"));
    right.setText(differentText("after"));
    const error = Object.assign(new Error("Missing Git"), {
      gitCode: "ERR_GIT_EXECUTABLE_NOT_FOUND",
    });
    const compareTextFailure = error;
    const compare = testContext.mock.method(lumine.repositories, "compareText", () =>
      Promise.reject(compareTextFailure),
    );
    await compareInBackground();
    assert.equal(compare.mock.callCount(), 1);
    assert.equal(main.diffView.getNumDifferences(), 1);
  });

  it("aborts an in-flight host comparison and rejects its late result after editing", async (testContext) => {
    left.setText(differentText("before"));
    right.setText(differentText("after"));
    const started = Promise.withResolvers();
    const pending = Promise.withResolvers();
    testContext.mock.method(lumine.repositories, "compareText", (_a, _b, { signal }) => {
      started.resolve(signal);
      return pending.promise;
    });
    const comparison = compareInBackground();
    const signal = await started.promise;
    right.setText("fresh\n");
    assert.equal(signal.aborted, true);
    pending.resolve([{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 }]);
    await comparison;
    assert.equal(main.diffView.getNumDifferences(), 0);
  });

  it("redraws an ambiguous comparison when the shared Git algorithm changes", async () => {
    const text = await lumine.packages.activatePackage("language-text");
    await text.resourceLoadPromise;
    const grammar = lumine.grammars.grammarForScopeName("text.plain");
    for (const editor of [left, right]) lumine.grammars.assignGrammar(editor, grammar);
    const blocks = (count, label) =>
      Array.from({ length: count }, (_, i) => ["", "text(", label + i, ")"]).flat();
    const section = Array.from({ length: 10 }, (_, i) => "section " + i);
    const start = ["preamble", "start"];
    left.setText([...start, ...section, ...blocks(8, "old"), "last", ""].join("\n"));
    right.setText(
      [...start, ...blocks(8, "inserted"), ...section, ...blocks(2, "new"), "last", ""].join("\n"),
    );
    const previous = lumine.config.get("git.diffAlgorithm");
    try {
      lumine.config.set("git.diffAlgorithm", "myers");
      await compareInBackground();
      assert.ok(main.diffView._chunks[0].oldLineEnd > 2);
      lumine.config.set("git.diffAlgorithm", "patience");
      await conditionPromise(() => main.diffView?._chunks[0]?.newLineEnd === 34);
      assert.partialDeepStrictEqual(main.diffView._chunks[0], {
        oldLineStart: 2,
        oldLineEnd: 2,
        newLineStart: 2,
        newLineEnd: 34,
      });
    } finally {
      main.disable();
      lumine.config.set("git.diffAlgorithm", previous);
    }
  });

  it("keeps the renderer available during an exact comparison of small, mostly different files", async (testContext) => {
    const leftText = differentText("before") + "  anchor\r\n" + differentText("old");
    const rightText = differentText("after") + "anchor\n" + differentText("new");
    left.setText(leftText);
    right.setText(rightText);

    let workerStarted;
    const started = new Promise((resolve) => (workerStarted = resolve));
    const compute = main._requestWorkerComparison.bind(main);
    const worker = testContext.mock.method(main, "_requestWorkerComparison", (...args) => {
      const result = compute(...args);
      workerStarted();
      return result;
    });
    const comparison = compareInBackground();
    await Promise.race([started, comparison]);
    await new Promise(setImmediate);
    assert.equal(worker.mock.callCount(), 1);
    assert.equal(main.diffView.getNumDifferences(), 0);

    assert.notEqual(await comparison, null);
    const coordinates = ({ oldLineStart, oldLineEnd, newLineStart, newLineEnd }) => ({
      oldLineStart,
      oldLineEnd,
      newLineStart,
      newLineEnd,
    });
    assert.deepEqual(main.diffView._chunks.map(coordinates), [
      { oldLineStart: 0, oldLineEnd: 200, newLineStart: 0, newLineEnd: 200 },
      { oldLineStart: 201, oldLineEnd: 401, newLineStart: 201, newLineEnd: 401 },
    ]);
  });

  it("stops obsolete worker work on an edit and publishes only a fresh comparison", async (testContext) => {
    left.setText(differentText("before"));
    right.setText(differentText("after"));
    let workerStarted;
    const started = new Promise((resolve) => (workerStarted = resolve));
    const compute = main._requestWorkerComparison.bind(main);
    const worker = testContext.mock.method(main, "_requestWorkerComparison", (...args) => {
      const result = compute(...args);
      workerStarted(main.comparisonWorker);
      return result;
    });
    const comparison = compareInBackground();
    const obsoleteWorker = await Promise.race([started, comparison.then(() => null)]);
    assert.notEqual(obsoleteWorker, null);
    right.setText(left.getText().replace("before 0", "fresh"));
    assert.equal(obsoleteWorker?.closed, true);
    await comparison;
    assert.equal(main.diffView.getNumDifferences(), 0);
    await compareInBackground();
    assert.equal(main.diffView.getNumDifferences(), 1);
    assert.equal(worker.mock.callCount(), 1);
  });

  it("settles a worker decode failure once and ignores late results after reopening", async (testContext) => {
    const revoke = testContext.mock.method(URL, "revokeObjectURL");
    const report = testContext.mock.method(lumine.notifications, "addError", () => {});
    let first, terminate;
    const request = main._requestWorkerComparison.bind(main);
    const dispatchLateResult = () =>
      first.worker.dispatchEvent(
        new MessageEvent("message", { data: { result: computeDiff("old", "late", true, 0) } }),
      );
    const compare = testContext.mock.method(main, "_requestWorkerComparison", (...args) => {
      const result = request(...args);
      first = main.comparisonWorker;
      terminate = testContext.mock.method(first.worker, "terminate");
      first.worker.dispatchEvent(new MessageEvent("messageerror"));
      first.worker.dispatchEvent(new MessageEvent("messageerror"));
      assert.equal(terminate.mock.callCount(), 1);
      assert.equal(first.pending, null);
      dispatchLateResult();
      return result;
    });

    left.setText(differentText("before"));
    right.setText(differentText("after"));
    {
      const comparison = await compareInBackground();
      assert.equal(comparison.editor1, left);
      assert.equal(comparison.editor2, right);
    }
    assert.equal(compare.mock.callCount(), 1);
    assert.deepEqual(globalThis.callArgs(revoke), [[first?.url]]);
    assert.equal(main.diffView.getNumDifferences(), 0);
    assert.equal(main.footerView.numDifferencesText.textContent, "differences");
    assert.deepEqual(
      globalThis.callArgs(report).map(([title, { detail }]) => [title, detail]),
      [["Diff View", "Unable to decode a comparison result"]],
    );

    main.disable();
    left.setText(differentText("before") + "anchor\n" + differentText("old"));
    right.setText(differentText("after") + "anchor\n" + differentText("new"));
    let reopenedView, display;
    compare.mock.mockImplementation((...args) => {
      const result = request(...args);
      reopenedView = main.diffView;
      display = testContext.mock.method(reopenedView, "displayDiff");
      assert.notEqual(main.comparisonWorker.worker, first.worker);
      dispatchLateResult();
      assert.equal(main.footerView.numDifferencesText.textContent, "comparing");
      return result;
    });

    {
      const comparison = await compareInBackground();
      assert.equal(comparison.editor1, left);
      assert.equal(comparison.editor2, right);
    }
    assert.equal(compare.mock.callCount(), 2);
    assert.equal(main.diffView, reopenedView);
    assert.equal(reopenedView.getNumDifferences(), 2);
    assert.equal(display.mock.callCount(), 1);
    assert.equal(terminate.mock.callCount(), 1);
    assert.equal(report.mock.callCount(), 1);
  });

  it("copies many independent hunks through custom trackers with one undo", async (testContext) => {
    const original = "old\nsame\n".repeat(129);
    const expected = "new\nsame\n".repeat(129);
    left.setText(expected);
    right.setText(original);
    await main.diffEditors(left, right, {
      autoDiff: false,
      muteNotifications: true,
      computeTimeout: 0,
    });
    assert.equal(main.diffView._chunks.length, 129);
    for (const chunk of main.diffView._chunks) chunk.isSelected = true;
    const buffer = right.getBuffer();
    let calls = 0;
    const layer = buffer.addMarkerLayer({
      trackRanges(entries) {
        calls++;
        return entries.map(({ id }) => ({ id, range: buffer.getRange() }));
      },
    });
    layer.markRange(buffer.getRange(), { invalidate: "never" });
    const errors = testContext.mock.method(lumine.notifications, "addError", () => {});
    buffer.clearUndoStack();
    await main.copyToRight();
    assert.equal(right.getText(), expected);
    assert.equal(calls, 129);
    assert.equal(errors.mock.callCount(), 0);
    right.undo();
    assert.equal(right.getText(), original);
    assert.equal(buffer.undo(), false);
  });

  it("copies a grouped snapshot and undoes it without whole-document or selected-range strings", async (testContext) => {
    let text = source("x".repeat(65536));
    for (let i = 0; i < 14; i++) text = text.replace(text.length, text.length, text);
    left.getBuffer().setTextInRange(left.getBuffer().getRange(), text);
    right.setText("different");
    testContext.mock.method(left, "getText", () => {
      throw new Error("Whole document string");
    });
    testContext.mock.method(right, "getText", () => {
      throw new Error("Whole document string");
    });
    testContext.mock.method(left, "getTextInBufferRange", () => {
      throw new Error("Whole copied range string");
    });
    await main.diffEditors(left, right, {
      autoDiff: false,
      muteNotifications: true,
      computeTimeout: 0,
      scrollSyncType: "None",
    });
    assert.equal(main.diffView.getNumDifferences(), 1);
    assert.ok(main.footerView.numDifferencesText.textContent.includes("grouped"));
    main.diffView._chunks[0].isSelected = true;
    await main.copyToRight();
    assert.equal(right.getBuffer().getTextSnapshot().equals(text), true);
    right.undo();
    assert.equal(right.getBuffer().getText(), "different");
  });

  it("refuses stale hunk geometry before modifying either editor", async (testContext) => {
    left.setText("left");
    right.setText("right");
    await main.diffEditors(left, right, { autoDiff: false, muteNotifications: true });
    main.diffView._chunks[0].isSelected = true;
    left.setText("fresh source");
    const warning = testContext.mock.method(lumine.notifications, "addWarning", () => {});
    main.copyToRight();
    assert.equal(right.getText(), "right");
    assert.ok(warning.mock.callCount() > 0);
  });

  it("discards a pending large copy when its source changes", async () => {
    let text = source("x".repeat(65536));
    for (let i = 0; i < 5; i++) text = text.replace(text.length, text.length, text);
    left.getBuffer().setTextInRange(left.getBuffer().getRange(), text);
    right.setText("unchanged target");
    await main.diffEditors(left, right, {
      autoDiff: false,
      computeTimeout: 0,
      muteNotifications: true,
    });
    main.diffView._chunks[0].isSelected = true;
    const copying = main.copyToRight();
    left.getBuffer().insert([0, 0], "new");
    assert.equal(await copying, false);
    assert.equal(right.getText(), "unchanged target");
  });
});
