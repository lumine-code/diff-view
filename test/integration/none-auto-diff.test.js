const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Automatic comparison with None", () => {
  let main, left, right, grammar, runtime;
  beforeEach(async () => {
    const text = await lumine.packages.activatePackage("language-text");
    await text.resourceLoadPromise;
    if (lumine.packages.isPackageLoaded("diff-view"))
      await lumine.packages.unloadPackage("diff-view");
    globalThis.attachToDOM(lumine.workspace.getElement());
    main = (await lumine.packages.activatePackage("diff-view")).mainModule;
    left = await lumine.workspace.open();
    lumine.workspace.getActivePane().splitRight();
    right = await lumine.workspace.open();
    grammar = lumine.grammars.grammarForScopeName("text.plain");
    for (const editor of [left, right]) lumine.grammars.assignGrammar(editor, grammar);
    left.setText("before\n");
    right.setText("after\n");
    runtime = await main.loadRuntime();
  });
  afterEach(async () => {
    main.disable();
    lumine.config.unset("diff-view.diffWords");
    await lumine.packages.unloadPackage("diff-view");
    left.destroy();
    right.destroy();
  });
  const compare = (autoDiff = true) =>
    main.diffEditors(left, right, {
      autoDiff,
      muteNotifications: true,
      scrollSyncType: "Vertical",
      diffWords: false,
    });
  const stopped = (editor) => editor.getBuffer().emitDidStopChangingEvent();

  it("finishes an explicit comparison when an unchanged None buffer finishes debouncing", async (t) => {
    lumine.grammars.assignGrammar(left, lumine.grammars.nullGrammar);
    const entered = Promise.withResolvers();
    const result = Promise.withResolvers();
    t.mock.method(runtime, "computeDiff", () => null);
    t.mock.method(main, "_requestWorkerComparison", (_job, signal) => {
      entered.resolve(signal);
      return result.promise;
    });
    t.mock.method(lumine.repositories, "compareText", async () => [
      { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 },
    ]);

    const pending = compare();
    const signal = await entered.promise;
    stopped(left);
    stopped(right);
    result.resolve(["before\n", "after\n"]);
    await pending;
    assert.equal(signal.aborted, false);
    assert.equal(main.diffView.getNumDifferences(), 1);
    left.setText("changed\n");
    stopped(left);
    assert.equal(main.diffView.getNumDifferences(), 0);
  });

  it("keeps explicit initial None comparison but refuses automatic text/config reads", async (t) => {
    lumine.grammars.assignGrammar(left, lumine.grammars.nullGrammar);
    await compare();
    assert.equal(main.diffView.getNumDifferences(), 1);
    const readLeft = t.mock.method(left, "getText");
    const readRight = t.mock.method(right, "getText");
    stopped(left);
    stopped(right);
    lumine.config.set("diff-view.diffWords", !lumine.config.get("diff-view.diffWords"));
    assert.equal(readLeft.mock.callCount(), 0);
    assert.equal(readRight.mock.callCount(), 0);
    assert.equal(main.diffView.getNumDifferences(), 0);
    assert.equal(main.syncScroll, null);
    assert.equal(main.isEnabled, true);
    await compare();
    assert.equal(main.diffView.getNumDifferences(), 1);
    assert.ok(readLeft.mock.callCount() > 0);
  });

  it("clears on either None and resumes current data only after both grammars return", async (t) => {
    await compare();
    const readLeft = t.mock.method(left, "getText");
    const readRight = t.mock.method(right, "getText");
    lumine.grammars.assignGrammar(left, lumine.grammars.nullGrammar);
    assert.equal(main.diffView.getNumDifferences(), 0);
    assert.equal(main.syncScroll, null);
    right.setText("before\n");
    stopped(right);
    lumine.grammars.assignGrammar(right, lumine.grammars.nullGrammar);
    lumine.grammars.assignGrammar(left, grammar);
    assert.equal(readLeft.mock.callCount(), 0);
    assert.equal(readRight.mock.callCount(), 0);
    assert.equal(main.diffView.getNumDifferences(), 0);
    lumine.grammars.assignGrammar(right, grammar);
    assert.equal(readLeft.mock.callCount(), 1);
    assert.equal(readRight.mock.callCount(), 1);
    assert.equal(main.diffView.getNumDifferences(), 0);
    assert.equal(left.getBuffer().getText(), "before\n");
    assert.equal(right.getBuffer().getText(), "before\n");
    right.setText("resumed\n");
    stopped(right);
    assert.equal(main.diffView.getNumDifferences(), 1);
  });

  it("does not turn automatic comparison back on when its option is disabled", async (t) => {
    await compare(false);
    const readLeft = t.mock.method(left, "getText");
    const readRight = t.mock.method(right, "getText");
    lumine.grammars.assignGrammar(right, lumine.grammars.nullGrammar);
    assert.equal(main.diffView.getNumDifferences(), 0);
    lumine.grammars.assignGrammar(right, grammar);
    stopped(right);
    assert.equal(readLeft.mock.callCount(), 0);
    assert.equal(readRight.mock.callCount(), 0);
    await compare(false);
    assert.equal(main.diffView.getNumDifferences(), 1);
  });

  it("cannot overwrite a fresh same-grammar comparison after a source-read callback round trip", async (t) => {
    left.setText("after\n");
    await compare();
    assert.equal(main.diffView.getNumDifferences(), 0);
    const read = left.getText.bind(left);
    let replace = true;
    t.mock.method(left, "getText", () => {
      const text = read();
      if (replace) {
        replace = false;
        lumine.grammars.assignGrammar(left, lumine.grammars.nullGrammar);
        left.setText("fresh\n");
        lumine.grammars.assignGrammar(left, grammar);
      }
      return text;
    });
    const compute = t.mock.method(runtime, "computeDiff");
    stopped(left);
    assert.equal(compute.mock.callCount(), 1);
    assert.equal(compute.mock.calls.at(-1).arguments[0], "fresh\n");
    assert.equal(main.diffView.getNumDifferences(), 1);
  });

  it("does not paint an old synchronous computation if its callback selects None", async (t) => {
    await compare();
    const compute = runtime.computeDiff;
    let suspend = true;
    t.mock.method(runtime, "computeDiff", (...args) => {
      const result = compute(...args);
      if (suspend) {
        suspend = false;
        lumine.grammars.assignGrammar(right, lumine.grammars.nullGrammar);
      }
      return result;
    });
    stopped(left);
    assert.equal(main.diffView.getNumDifferences(), 0);
    assert.equal(main.syncScroll, null);
    lumine.grammars.assignGrammar(right, grammar);
    assert.equal(main.diffView.getNumDifferences(), 1);
    assert.equal(main.isEnabled, true);
  });

  it("preserves the fresh comparison when scroll cleanup changes the source generation", async (t) => {
    await compare();
    const previous = main.syncScroll;
    // An unchanged pair now keeps its scroll link. Change the enabled axes
    // to exercise a real replacement and the reentrant disposal callback.
    main.options.scrollSyncType = "Vertical + Horizontal";
    const dispose = previous.dispose.bind(previous);
    t.mock.method(previous, "dispose", () => {
      dispose();
      lumine.grammars.assignGrammar(left, lumine.grammars.nullGrammar);
      left.setText("fresh during cleanup\n");
      lumine.grammars.assignGrammar(left, grammar);
    });
    stopped(left);
    assert.notEqual(main.syncScroll, null);
    assert.notEqual(main.syncScroll, previous);
    assert.equal(main.diffView.getNumDifferences(), 1);
    assert.equal(left.getBuffer().getText(), "fresh during cleanup\n");
  });
});
