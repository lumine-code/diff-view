const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("the shared line and word diff budget", () => {
  let mainModule, wordDiffModule, editor1, editor2;

  beforeEach(async () => {
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    const pkg = await lumine.packages.activatePackage("diff-view");
    mainModule = pkg.mainModule;
    wordDiffModule = require("../../lib/compute-word-diff");
    editor1 = await lumine.workspace.open();
    lumine.workspace.getActivePane().splitRight();
    editor2 = await lumine.workspace.open();
    editor1.setText("one old\ntwo old\nunchanged\nthree old\n");
    editor2.setText("one new\ntwo new\nunchanged\nthree new\n");
  });

  afterEach(() => mainModule.disable());

  function expectLineHighlights() {
    for (const editor of [editor1, editor2]) {
      const lines = editor
        .getDecorations({ type: "line" })
        .filter((decoration) => /diff-view-(added|removed)/.test(decoration.getProperties().class));
      assert.equal(lines.length, 2);
      assert.equal(mainModule.diffView.getNumDifferences(), 2);
    }
  }

  it("uses the time left after line comparison across every changed line and chunk", async (testContext) => {
    let clockMs = 100;
    testContext.mock.method(Date, "now", () => clockMs);
    const resume = mainModule._resumeUpdateDiff;
    testContext.mock.method(mainModule, "_resumeUpdateDiff", (editors, diff, deadline) => {
      // Seven of the ten milliseconds have elapsed before word comparison.
      clockMs += 7;
      resume.call(mainModule, editors, diff, deadline);
    });
    const compute = wordDiffModule.computeWordDiff;
    const words = testContext.mock.method(wordDiffModule, "computeWordDiff", (oldText, newText) => {
      const result = compute(oldText, newText);
      clockMs += 4;
      return result;
    });

    await mainModule.diffEditors(editor1, editor2, {
      autoDiff: false,
      computeTimeout: 10,
      muteNotifications: true,
    });

    assert.equal(words.mock.callCount(), 1);
    assert.deepEqual(words.mock.calls.at(0).arguments, ["one old", "one new", 3]);
    expectLineHighlights();
  });

  it("keeps line highlights when detailed word comparison runs out of time", async (testContext) => {
    const words = testContext.mock.method(wordDiffModule, "computeWordDiff", () => null);

    await mainModule.diffEditors(editor1, editor2, {
      autoDiff: false,
      computeTimeout: 0,
      muteNotifications: true,
    });

    assert.ok(words.mock.callCount() > 0);
    expectLineHighlights();
    for (const editor of [editor1, editor2]) {
      assert.ok(
        editor
          .getDecorations({ type: "highlight" })
          .filter((decoration) => /diff-view-word-/.test(decoration.getProperties().class))
          .length === 0,
      );
    }
  });

  it("allows every word comparison when the configured budget is zero", async (testContext) => {
    let clockMs = 100;
    testContext.mock.method(Date, "now", () => clockMs);
    const compute = wordDiffModule.computeWordDiff;
    const words = testContext.mock.method(wordDiffModule, "computeWordDiff", (oldText, newText) => {
      clockMs += 1000;
      return compute(oldText, newText);
    });

    await mainModule.diffEditors(editor1, editor2, {
      autoDiff: false,
      computeTimeout: 0,
      muteNotifications: true,
    });

    assert.equal(words.mock.callCount(), 3);
    assert.deepEqual(
      words.mock.calls.map((call) => call.arguments).map((args) => args[2]),
      [0, 0, 0],
    );
    expectLineHighlights();
  });

  it("compares each repeated pair once and applies the worker's ranges to both editors", async (testContext) => {
    const prefix = "x".repeat(1200) + " 😀 ";
    const left = `${prefix}old`;
    const right = `${prefix}new`;
    editor1.setText([left, "a old", "same", left, "a old", "a old"].join("\n"));
    editor2.setText([right, "a new", "same", right, "a new", "a other"].join("\n"));
    const words = testContext.mock.method(wordDiffModule, "computeWordDiff");
    const worker = testContext.mock.method(mainModule, "_requestWorkerComparison");
    await mainModule.diffEditors(editor1, editor2, {
      autoDiff: false,
      computeTimeout: 0,
      muteNotifications: true,
    });

    assert.deepEqual(
      words.mock.calls.map((call) => call.arguments).map(([a, b]) => [a, b]),
      [
        ["a old", "a new"],
        ["a old", "a other"],
      ],
    );
    const jobs = worker.mock.calls.filter((call) => call.arguments[0].type === "words");
    assert.equal(jobs.length, 1);
    assert.deepEqual(jobs[0].arguments[0].pairs, [[left, right]]);
    assert.deepEqual(await jobs[0].result, [
      {
        removed: [[prefix.length, left.length]],
        added: [[prefix.length, right.length]],
      },
    ]);
    for (const editor of [editor1, editor2]) {
      const positions = editor
        .getDecorations({ type: "highlight" })
        .filter((decoration) => /diff-view-word-/.test(decoration.getProperties().class))
        .map((decoration) => decoration.getMarker().getStartBufferPosition().toArray())
        .sort(([a], [b]) => a - b);
      assert.deepEqual(positions, [
        [0, prefix.length],
        [1, 2],
        [3, prefix.length],
        [4, 2],
        [5, 2],
      ]);
    }
  });

  it("publishes the line comparison before computing detailed changes to a hard word pair", async (testContext) => {
    const left = Array.from({ length: 430 }, (_, i) => `before${i}`).join(" ");
    const right = Array.from({ length: 430 }, (_, i) => `after${i}`).join("\t");
    editor1.setText(`${left} shared`);
    editor2.setText(`${right} shared`);
    const words = testContext.mock.method(wordDiffModule, "computeWordDiff");
    const request = mainModule._requestWorkerComparison.bind(mainModule);
    const compareInWorker = testContext.mock.method(
      mainModule,
      "_requestWorkerComparison",
      (job, signal) => {
        assert.equal(mainModule.diffView.getNumDifferences(), 1);
        return request(job, signal);
      },
    );
    const wordHighlights = (editor) =>
      editor
        .getDecorations({ type: "highlight" })
        .filter((decoration) => /diff-view-word-/.test(decoration.getProperties().class));

    await mainModule.diffEditors(editor1, editor2, {
      autoDiff: false,
      computeTimeout: 0,
      muteNotifications: true,
    });

    assert.equal(compareInWorker.mock.callCount(), 1);
    assert.equal(compareInWorker.mock.calls.at(0).arguments[0].type, "words");
    assert.equal(words.mock.callCount(), 0);
    assert.ok(wordHighlights(editor1).length > 0);
    assert.ok(wordHighlights(editor2).length > 0);
  });
});
