const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const path = require("node:path");

function deferred() {
  let resolve;
  const promise = new Promise((accept) => (resolve = accept));
  return { promise, resolve };
}

describe("Diff View native runtime", () => {
  let main;
  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    main = (await lumine.packages.activatePackage("diff-view")).mainModule;
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("diff-view");
  });

  async function editors() {
    const editor1 = await lumine.workspace.open();
    editor1.setText("before\n");
    lumine.workspace.getActivePane().splitRight();
    const editor2 = await lumine.workspace.open();
    editor2.setText("after\n");
    return { editor1, editor2 };
  }

  it("loads the bootstrap without the display, footer, scrolling, or calculation runtime", () => {
    const script = `
      const Module = require("node:module");
      const original = Module._load;
      Module._load = function(request, ...args) {
        return request === "lumine" ? { Disposable: class {} } : original.call(this, request, ...args);
      };
      const main = require("./lib/diff-view");
      if (typeof main.provideDiffView !== "function" || typeof main.activate !== "function") throw new Error("Missing bootstrap");
      console.log(JSON.stringify(Object.keys(require.cache).filter(file => /(?:diff-display|footer-view|sync-scroll|compute-diff|runtime)\\.js$/.test(file))));
    `;
    const output = execFileSync(process.execPath, ["-e", script], {
      cwd: path.resolve(__dirname, "../.."),
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      windowsHide: true,
      encoding: "utf8",
    });
    assert.deepEqual(JSON.parse(output.trim()), []);
  });

  it("shares native runtime imports and preserves the CommonJS constructors", async (t) => {
    const RuntimeLoader = require("../../lib/runtime-loader");
    const loader = new RuntimeLoader();
    const importing = t.mock.method(loader, "importRuntime");
    const first = loader.load();
    assert.equal(loader.load(), first);
    const runtime = await first;
    assert.equal(runtime, require("../../lib/runtime"));
    assert.equal(runtime.DiffView, require("../../lib/diff-display"));
    assert.equal(runtime.computeDiff, require("../../lib/compute-diff").computeDiff);
    assert.equal(importing.mock.callCount(), 1);
  });

  it("retries an import failure and can start a new comparison", async (t) => {
    const pair = await editors();
    const load = main.loadRuntime.bind(main);
    const loadRuntimeFailure = new Error("temporary runtime failure");
    const imported = t.mock.method(main, "loadRuntime", () => Promise.reject(loadRuntimeFailure));
    assert.equal(await main.diffEditors(pair.editor1, pair.editor2), null);
    assert.equal(main.diffView, null);
    imported.mock.mockImplementation(load);
    await main.diffEditors(pair.editor1, pair.editor2);
    assert.notEqual(main.diffView, null);
    assert.equal(main.diffView.getNumDifferences(), 1);
  });

  it("does not mutate editors or construct a diff after cancellation during import", async (t) => {
    const pair = await editors();
    const importing = deferred();
    const started = deferred();
    const runtime = await main.loadRuntime();
    t.mock.method(main, "loadRuntime", () => {
      started.resolve();
      return importing.promise;
    });
    const setup = t.mock.method(main, "_setupVisibleEditors");
    const pending = main.diffEditors(pair.editor1, pair.editor2, { turnOffSoftWrap: true });
    await started.promise;
    main.disable();
    importing.resolve(runtime);
    assert.equal(await pending, null);
    assert.equal(setup.mock.callCount(), 0);
    assert.equal(main.diffView, null);
    assert.equal(pair.editor1.isDestroyed(), false);
    assert.equal(pair.editor2.isDestroyed(), false);
  });

  it("discards a superseded import and compares the latest buffer contents", async (t) => {
    const pair = await editors();
    const runtime = await main.loadRuntime();
    const importing = deferred();
    const started = deferred();
    const load = t.mock.method(main, "loadRuntime", () => {
      started.resolve();
      return importing.promise;
    });
    const first = main.diffEditors(pair.editor1, pair.editor2);
    await started.promise;
    const mockResult = runtime;
    load.mock.mockImplementation(async () => mockResult);
    pair.editor2.setText("latest\n");
    await main.diffEditors(pair.editor1, pair.editor2);
    const currentView = main.diffView;
    importing.resolve(runtime);
    assert.equal(await first, null);
    assert.equal(main.diffView, currentView);
    assert.equal(currentView.getNumDifferences(), 1);
  });

  it("keeps an import from a retired package generation out of the reloaded comparison", async (t) => {
    const pair = await editors();
    const oldMain = main;
    const runtime = await main.loadRuntime();
    const importing = deferred();
    const started = deferred();
    t.mock.method(main, "loadRuntime", () => {
      started.resolve();
      return importing.promise;
    });
    const pending = main.diffEditors(pair.editor1, pair.editor2);
    await started.promise;
    await lumine.packages.unloadPackage("diff-view");
    main = (await lumine.packages.activatePackage("diff-view")).mainModule;
    await main.diffEditors(pair.editor1, pair.editor2);
    const currentView = main.diffView;
    importing.resolve(runtime);
    assert.equal(await pending, null);
    assert.notEqual(main, oldMain);
    assert.equal(main.diffView, currentView);
    assert.equal(currentView.constructor, require("../../lib/diff-display"));
    assert.notEqual(currentView.constructor, runtime.DiffView);
  });
});
