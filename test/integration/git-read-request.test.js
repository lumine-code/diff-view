const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const path = require("path");
const { Disposable } = require("lumine");

function deferred() {
  let resolve, reject;
  const promise = new Promise((finish, fail) => {
    resolve = finish;
    reject = fail;
  });
  return { promise, resolve, reject };
}

describe("diff-view Git read requests", () => {
  let main, editor, repository, resolver, releases;
  beforeEach(async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    main = (await lumine.packages.activatePackage("diff-view")).mainModule;
    editor = await lumine.workspace.open(__filename);
    editor.setText("working copy\n");
    repository = {
      getFileAtRevision: t.mock.fn(async () => "from Git\n"),
    };
    resolver = t.mock.method(lumine.repositories, "resolveForPath", async () => repository);
    releases = [];
    t.mock.method(lumine.repositories, "retain", () => {
      const release = t.mock.fn();
      releases.push(release);
      return new Disposable(release);
    });
  });
  afterEach(() => {
    main.disable();
    if (!editor.isDestroyed()) editor.destroy();
  });

  it("aligns Git revisions in baseline order and maps insertions back to the left pane", async (t) => {
    const base = "header\nrepeat\nrepeat\nend\n";
    const live = "header\nrepeat\nrepeat\nrepeat\nend\n";
    editor.setText(live);
    const mockResult = base;
    repository.getFileAtRevision.mock.mockImplementation(async () => mockResult);
    const compareTextResult = [{ oldStart: 4, oldLines: 0, newStart: 4, newLines: 1 }];
    const compare = t.mock.method(
      lumine.repositories,
      "compareText",
      async () => compareTextResult,
    );
    await main.diffGit(undefined, "HEAD~1");
    assert.equal(compare.mock.callCount(), 1);
    const [before, after, options] = compare.mock.calls.at(0).arguments;
    assert.equal(before, base);
    assert.equal(after, live);
    assert.equal(options.repository, repository);
    assert.partialDeepStrictEqual(main.diffView._chunks[0], {
      oldLineStart: 3,
      oldLineEnd: 4,
      newLineStart: 3,
      newLineEnd: 3,
    });
  });

  it("resolves the dispatch target authoritatively and holds its repository until the read finishes", async () => {
    const read = deferred();
    const mockResult2 = read.promise;
    repository.getFileAtRevision.mock.mockImplementation(() => mockResult2);
    const comparing = main.diffGit({ target: lumine.views.getView(editor) });
    await conditionPromise(() => repository.getFileAtRevision.mock.callCount() > 0);
    assert.ok(
      resolver.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [editor.getPath()])),
    );
    assert.equal(releases[0].mock.callCount(), 0);
    assert.equal(repository.getFileAtRevision.mock.calls.at(-1).arguments[2].signal.aborted, false);
    read.resolve("from Git\n");
    await comparing;
    assert.equal(releases[0].mock.callCount(), 1);
    assert.equal(main.diffView._editorDiffExtender2.getEditor().getText(), "from Git\n");
  });

  it("normalizes Git text to the working copy's CRLF line endings", async () => {
    editor.setText("working copy\r\n");
    await main.diffGit();
    assert.equal(main.diffView._editorDiffExtender2.getEditor().getText(), "from Git\r\n");
  });

  it("uses a supplied editor without enumerating the workspace", async (t) => {
    const scan = t.mock.method(lumine.workspace, "getTextEditors");
    const lookup = t.mock.method(lumine.workspace, "getTextEditorsForPath");
    const request = { id: main.diffRequestId };
    const pair = await main._getEditorsForGitDiff(editor.getPath(), "previous\n", request, editor);
    try {
      assert.equal(pair.editor1, editor);
      assert.equal(scan.mock.callCount(), 0);
      assert.equal(lookup.mock.callCount(), 0);
    } finally {
      main._cleanUpCreatedEditors(pair);
    }
    assert.equal(editor.isDestroyed(), false);
  });

  it("leaves an existing blank editor untouched during quick comparison", async () => {
    const blank = lumine.workspace.buildTextEditor();
    lumine.workspace.paneForItem(editor).splitRight({ items: [blank] });
    try {
      await main.diffPanes(null, null, { autoDiff: false, muteNotifications: true });
      assert.equal(repository.getFileAtRevision.mock.callCount(), 0);
      assert.equal(blank.getText(), "");
      main.disable();
      assert.equal(blank.isDestroyed(), false);
    } finally {
      blank.destroy();
    }
  });

  it("closes a pristine generated Git fallback after use", async () => {
    editor.setText("working copy\r\n");
    const result = await main.diffPanes(null, null, { autoDiff: false, muteNotifications: true });
    assert.equal(result.editor2.getText(), "from Git\r\n");
    main.disable();
    assert.equal(result.editor2.isDestroyed(), true);
  });

  it("aborts a disabled Git comparison and ignores its late read failure", async (t) => {
    const read = deferred();
    const mockResult3 = read.promise;
    repository.getFileAtRevision.mock.mockImplementation(() => mockResult3);
    const error = t.mock.method(lumine.notifications, "addError", () => {});
    const warning = t.mock.method(lumine.notifications, "addWarning", () => {});
    const comparing = main.diffGit();
    await conditionPromise(() => repository.getFileAtRevision.mock.callCount() > 0);
    const signal = repository.getFileAtRevision.mock.calls.at(-1).arguments[2].signal;
    main.disable();
    assert.equal(signal.aborted, true);
    read.reject(new Error("late Git failure"));
    await comparing;
    assert.equal(releases[0].mock.callCount(), 1);
    assert.equal(main.diffView, null);
    assert.equal(error.mock.callCount(), 0);
    assert.equal(warning.mock.callCount(), 0);
  });

  it("cancels discovery before retaining or reading an obsolete editor path", async () => {
    const discovery = deferred();
    const mockResult4 = discovery.promise;
    resolver.mock.mockImplementation(() => mockResult4);
    const comparing = main.diffGit();
    editor.getBuffer().setPath(path.join(path.dirname(__filename), "renamed.js"));
    discovery.resolve(repository);
    await comparing;
    assert.equal(repository.getFileAtRevision.mock.callCount(), 0);
    assert.ok(releases.length === 0);
    assert.equal(main.diffView, null);
  });

  it("supersedes an in-flight Git read with a newer comparison without applying stale text", async () => {
    const read = deferred();
    repository.getFileAtRevision.mock.mockImplementation(
      (
        (values) => () =>
          values.shift()
      )([read.promise, Promise.resolve("new Git text\n")]),
    );
    const first = main.diffGit();
    await conditionPromise(() => repository.getFileAtRevision.mock.callCount() > 0);
    const signal = repository.getFileAtRevision.mock.calls.at(0).arguments[2].signal;
    await main.diffGit();
    const current = main.diffView;
    assert.equal(signal.aborted, true);
    read.resolve("obsolete Git text\n");
    await first;
    assert.equal(main.diffView, current);
    assert.equal(current._editorDiffExtender2.getEditor().getText(), "new Git text\n");
    assert.equal(
      releases.every((release) => release.mock.callCount() === 1),
      true,
    );
  });

  it("reports a real Git read error with its diagnostic instead of claiming the version is absent", async (t) => {
    const mockFailure = new Error("Git executable could not be started");
    repository.getFileAtRevision.mock.mockImplementation(() => Promise.reject(mockFailure));
    const errors = t.mock.method(lumine.notifications, "addError", () => {});
    const warnings = t.mock.method(lumine.notifications, "addWarning", () => {});
    await main.diffGit();
    assert.equal(errors.mock.calls.at(-1).arguments[0], "Diff View");
    assert.equal(
      errors.mock.calls.at(-1).arguments[1].detail,
      "Git executable could not be started",
    );
    assert.equal(warnings.mock.callCount(), 0);
    assert.equal(main.diffView, null);
    assert.equal(releases[0].mock.callCount(), 1);
  });

  it("aborts a quick Git fallback when its pending comparison is disabled", async () => {
    const read = deferred();
    repository.getFileAtRevision.mock.mockImplementation((_file, _revision, { signal }) => {
      signal.addEventListener("abort", () => read.reject(new Error("aborted")), { once: true });
      return read.promise;
    });
    const comparing = main.diffPanes(null, null, { autoDiff: false, muteNotifications: true });
    await conditionPromise(() => repository.getFileAtRevision.mock.callCount() > 0);
    const scratch = main.pendingDiffRequest.editors.editor2;
    const signal = repository.getFileAtRevision.mock.calls.at(-1).arguments[2].signal;
    main.disable();
    await comparing;
    assert.equal(signal.aborted, true);
    assert.equal(scratch.isDestroyed(), true);
    assert.equal(releases[0].mock.callCount(), 1);
  });

  it("aborts a repository read when its editor changes path", async () => {
    const read = deferred();
    const mockResult5 = read.promise;
    repository.getFileAtRevision.mock.mockImplementation(() => mockResult5);
    const comparing = main.diffGit();
    await conditionPromise(() => repository.getFileAtRevision.mock.callCount() > 0);
    const signal = repository.getFileAtRevision.mock.calls.at(-1).arguments[2].signal;
    editor.getBuffer().setPath(path.join(path.dirname(__filename), "different.js"));
    assert.equal(signal.aborted, true);
    read.resolve("old path's Git text\n");
    await comparing;
    assert.equal(main.diffView, null);
    assert.equal(releases[0].mock.callCount(), 1);
  });

  it("does not reopen a comparison when a Git read completes after package deactivation", async () => {
    const read = deferred();
    const mockResult6 = read.promise;
    repository.getFileAtRevision.mock.mockImplementation(() => mockResult6);
    const comparing = main.diffGit();
    await conditionPromise(() => repository.getFileAtRevision.mock.callCount() > 0);
    const signal = repository.getFileAtRevision.mock.calls.at(-1).arguments[2].signal;
    await lumine.packages.deactivatePackage("diff-view");
    assert.equal(signal.aborted, true);
    read.resolve("old generation's Git text\n");
    await comparing;
    assert.equal(main.diffView, null);
    assert.equal(main.isEnabled, false);
    assert.equal(releases[0].mock.callCount(), 1);
  });

  it("keeps text entered into the blank side while its Git fallback is loading", async () => {
    const read = deferred();
    const mockResult7 = read.promise;
    repository.getFileAtRevision.mock.mockImplementation(() => mockResult7);
    const comparing = main.diffPanes(null, null, { autoDiff: false, muteNotifications: true });
    await conditionPromise(() => repository.getFileAtRevision.mock.callCount() > 0);
    const scratch = main.pendingDiffRequest.editors.editor2;
    scratch.setText("typed while Git was loading\n");
    read.resolve("from Git\n");
    await comparing;
    assert.equal(main.diffView._editorDiffExtender2.getEditor(), scratch);
    assert.equal(scratch.getText(), "typed while Git was loading\n");
    main.disable();
    assert.equal(scratch.isDestroyed(), false);
    scratch.destroy();
  });
});
