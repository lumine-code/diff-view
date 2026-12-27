const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { CompositeDisposable, Disposable, TextBuffer } = require("lumine");

describe("diff-view", () => {
  let workspaceElement, mainModule;

  beforeEach(async () => {
    workspaceElement = lumine.views.getView(lumine.workspace);
    globalThis.attachToDOM(workspaceElement);
    const pkg = await lumine.packages.activatePackage("diff-view");
    mainModule = pkg.mainModule;
  });

  afterEach(() => {
    mainModule.disable();
  });

  it("exposes the whitespace option and disables it when the comparison overrides it", () => {
    lumine.config.set("diff-view.ignoreWhitespace", false);
    mainModule.options = {};
    const state = () =>
      lumine.commands.getCommandState("diff-view:set-ignore-whitespace", {
        target: workspaceElement,
      });
    assert.deepEqual(state(), { type: "checkbox", checked: false });
    assert.equal(
      lumine.commands.canDispatch(workspaceElement, "diff-view:set-ignore-whitespace"),
      true,
    );
    mainModule.options = { ignoreWhitespace: true };
    assert.deepEqual(state(), { type: "checkbox", checked: true });
    assert.equal(
      lumine.commands.canDispatch(workspaceElement, "diff-view:set-ignore-whitespace"),
      false,
    );
    assert.equal(
      lumine.commands.getCommandState("diff-view:toggle", { target: workspaceElement }),
      null,
    );
    mainModule.options = {};
  });

  async function openEditorsSideBySide(text1, text2) {
    const editor1 = await lumine.workspace.open();
    editor1.setText(text1);
    lumine.workspace.getActivePane().splitRight();
    const editor2 = await lumine.workspace.open();
    editor2.setText(text2);
    return { editor1, editor2 };
  }

  describe("diffing a buffer with its saved file", () => {
    let tempDir;
    let tempEditors;
    let targetDisposables;

    beforeEach((t) => {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "diff-view-saved-"));
      tempEditors = [];
      targetDisposables = new CompositeDisposable();
      t.mock.method(lumine.repositories, "retain", () => new Disposable());
    });

    afterEach(() => {
      targetDisposables.dispose();
      mainModule.disable();
      for (const editor of tempEditors) {
        if (!editor.isDestroyed()) {
          const buffer = editor.getBuffer();
          editor.destroy();
          if (!buffer.isDestroyed()) buffer.setPath(null);
        }
      }
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    async function openSavedFile(name, text) {
      const filePath = path.join(tempDir, name);
      fs.writeFileSync(filePath, text);
      const editor = await lumine.workspace.open(filePath);
      await editor.getBuffer().getFileWatchStartPromise();
      tempEditors.push(editor);
      return { editor, filePath };
    }

    function comparedEditors() {
      return {
        editor1: mainModule.diffView._editorDiffExtender1.getEditor(),
        editor2: mainModule.diffView._editorDiffExtender2.getEditor(),
      };
    }

    function treeTarget(t, filePath, kind = "file") {
      const tree = document.createElement("div");
      tree.className = "tree-view";
      const row = tree.appendChild(document.createElement("div"));
      row.className = "file";
      const target = row.appendChild(document.createElement("span"));
      workspaceElement.appendChild(tree);
      const getEntryForTarget = t.mock.fn((element) => {
        return element === target ? { path: filePath, kind } : null;
      });
      const provider = lumine.packages.serviceHub.provide("tree-view.selection", "1.0.0", {
        getEntryForTarget,
      });
      targetDisposables.add(provider, new Disposable(() => tree.remove()));
      return { target, provider, getEntryForTarget };
    }

    function tabTarget(editor) {
      const tab = document.createElement("div");
      tab.className = "tab texteditor";
      const target = tab.appendChild(document.createElement("span"));
      workspaceElement.appendChild(tab);
      const registration = lumine.workspace.addPaneItemTarget(tab, editor);
      targetDisposables.add(registration, new Disposable(() => tab.remove()));
      return { target, registration };
    }

    it("compares unsaved changes with an independent disk snapshot", async () => {
      const { editor } = await openSavedFile("modified.txt", "saved\n");
      editor.setText("changed in buffer\n");

      await lumine.commands.dispatch(
        lumine.views.getView(editor),
        "diff-view:diff-with-saved-file",
      );

      const compared = comparedEditors();
      assert.equal(compared.editor1, editor);
      assert.equal(compared.editor1.getText(), "changed in buffer\n");
      assert.equal(compared.editor1.getBuffer().getFileState(), "modified");
      assert.equal(compared.editor2.getText(), "saved\n");
      assert.equal(compared.editor2.getPath(), undefined);
      assert.equal(compared.editor2.getBuffer().getFileState(), "unmodified");
      assert.equal(mainModule.diffView.getNumDifferences(), 1);

      mainModule.disable();
      assert.equal(compared.editor1.isDestroyed(), false);
      assert.equal(compared.editor2.isDestroyed(), true);
    });

    it("reads the external disk version of a conflicted buffer", async () => {
      const { editor, filePath } = await openSavedFile("conflicted.txt", "original\n");
      editor.setText("local changes\n");
      fs.writeFileSync(filePath, "external changes\n");
      editor.getBuffer().setFileState("conflicted");

      await mainModule.diffWithSavedFile();

      assert.equal(comparedEditors().editor1.getText(), "local changes\n");
      assert.equal(comparedEditors().editor2.getText(), "external changes\n");
    });

    it("reads the disk snapshot using the buffer's encoding", async () => {
      const windows1251 = Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2, 0x0a]);
      const { editor } = await openSavedFile("encoded.txt", windows1251);
      const reloaded = new Promise((resolve) => editor.getBuffer().onDidReload(resolve));
      editor.setEncoding("WINDOWS-1251");
      await reloaded;
      editor.setText("local\n");

      await mainModule.diffWithSavedFile();

      assert.equal(comparedEditors().editor2.getText(), "Привет\n");
      assert.equal(comparedEditors().editor2.getEncoding(), "WINDOWS-1251");
    });

    it("represents a removed file with an empty snapshot instead of Git HEAD", async (t) => {
      const { editor, filePath } = await openSavedFile("removed.txt", "saved\n");
      editor.setText("kept in buffer\n");
      fs.unlinkSync(filePath);
      await globalThis.conditionPromise(
        () => editor.getBuffer().getFileState() === "removed",
        "the file watcher to observe deletion",
      );
      await editor.whenGrammarSettled();
      const resolveForPathResult = Promise.resolve({
        getFileAtRevision: () => Promise.resolve("git head\n"),
      });
      const repositoryForPath = t.mock.method(
        lumine.repositories,
        "resolveForPath",
        () => resolveForPathResult,
      );

      await mainModule.diffWithSavedFile();

      assert.equal(comparedEditors().editor1.getText(), "kept in buffer\n");
      assert.equal(comparedEditors().editor2.getText(), "");
      assert.equal(repositoryForPath.mock.callCount(), 0);
      assert.equal(mainModule.diffView.getNumDifferences(), 1);
    });

    it("keeps an existing empty right pane when the snapshot closes", async () => {
      const { editor } = await openSavedFile("existing-pane.txt", "saved\n");
      editor.setText("buffer\n");
      const sourcePane = lumine.workspace.paneForItem(editor);
      const rightPane = sourcePane.splitRight();
      const paneCount = lumine.workspace.getCenter().getPanes().length;
      sourcePane.activateItem(editor);
      sourcePane.activate();

      await mainModule.diffWithSavedFile();
      assert.equal(lumine.workspace.paneForItem(comparedEditors().editor2), rightPane);
      mainModule.disable();

      assert.ok(lumine.workspace.getCenter().getPanes().includes(rightPane));
      assert.equal(lumine.workspace.getCenter().getPanes().length, paneCount);
      assert.deepEqual(rightPane.getItems(), []);
    });

    it("removes only its own pane after the snapshot tab is moved", async () => {
      const { editor } = await openSavedFile("moved-snapshot.txt", "saved\n");
      editor.setText("buffer\n");
      const sourcePane = lumine.workspace.paneForItem(editor);

      await mainModule.diffWithSavedFile();
      const snapshot = comparedEditors().editor2;
      const ownedPane = lumine.workspace.paneForItem(snapshot);
      const existingPane = sourcePane.splitDown();
      ownedPane.moveItemToPane(snapshot, existingPane, 0);
      mainModule.disable();

      assert.equal(snapshot.isDestroyed(), true);
      assert.ok(!lumine.workspace.getCenter().getPanes().includes(ownedPane));
      assert.ok(lumine.workspace.getCenter().getPanes().includes(existingPane));
    });

    it("removes its empty pane when the snapshot is closed by hand", async () => {
      const { editor } = await openSavedFile("closed-snapshot.txt", "saved\n");
      editor.setText("buffer\n");

      await mainModule.diffWithSavedFile();
      const snapshot = comparedEditors().editor2;
      const ownedPane = lumine.workspace.paneForItem(snapshot);
      snapshot.destroy();

      assert.equal(mainModule.diffView, null);
      assert.ok(!lumine.workspace.getCenter().getPanes().includes(ownedPane));
    });

    it("uses the editor under the dispatch target before the active editor", async () => {
      const first = await openSavedFile("first.txt", "first saved\n");
      first.editor.setText("first buffer\n");
      lumine.workspace.getActivePane().splitRight();
      const second = await openSavedFile("second.txt", "second saved\n");
      second.editor.setText("second buffer\n");

      await mainModule.diffWithSavedFile({ target: lumine.views.getView(first.editor) });

      assert.equal(comparedEditors().editor1, first.editor);
      assert.equal(comparedEditors().editor2.getText(), "first saved\n");
    });

    it("warns for a buffer that has never been saved", async (t) => {
      const editor = await lumine.workspace.open();
      editor.setText("unsaved\n");
      const warnings = [];
      t.mock.method(lumine.notifications, "addWarning", (_title, options) =>
        warnings.push(options.detail),
      );
      const paneCount = lumine.workspace.getCenter().getPanes().length;

      await mainModule.diffWithSavedFile();

      assert.deepEqual(warnings, [
        "Save the current buffer before comparing it with the saved file.",
      ]);
      assert.equal(mainModule.diffView, null);
      assert.equal(lumine.workspace.getCenter().getPanes().length, paneCount);
    });

    it("stays silent when there is no editor surface", async (t) => {
      const warning = t.mock.method(lumine.notifications, "addWarning", () => {});
      t.mock.method(lumine.workspace, "getActiveTextEditor", () => null);

      await mainModule.diffWithSavedFile();

      assert.equal(warning.mock.callCount(), 0);
    });

    it("reports read failures without opening an orphan pane", async (t) => {
      await openSavedFile("unreadable.txt", "saved\n");
      const loadResult = Promise.reject(new Error("read denied"));
      t.mock.method(TextBuffer, "load", () => loadResult);
      const warnings = [];
      t.mock.method(lumine.notifications, "addWarning", (_title, options) =>
        warnings.push(options.detail),
      );
      const paneCount = lumine.workspace.getCenter().getPanes().length;

      await mainModule.diffWithSavedFile();

      assert.deepEqual(warnings, ["Could not read the saved file: read denied"]);
      assert.equal(mainModule.diffView, null);
      assert.equal(lumine.workspace.getCenter().getPanes().length, paneCount);
    });

    it("does not revive a request that was disabled while its file was loading", async (t) => {
      await openSavedFile("slow.txt", "saved\n");
      let resolveLoad;
      const loadResult2 = new Promise((resolve) => {
        resolveLoad = resolve;
      });
      t.mock.method(TextBuffer, "load", () => loadResult2);
      const pending = mainModule.diffWithSavedFile();
      const snapshot = new TextBuffer({ text: "saved\n" });

      mainModule.disable();
      resolveLoad(snapshot);
      await pending;

      assert.equal(mainModule.diffView, null);
      assert.equal(snapshot.isDestroyed(), true);
    });

    it("drops a snapshot if the buffer changes path while it is loading", async (t) => {
      const { editor } = await openSavedFile("old-name.txt", "saved\n");
      let resolveLoad;
      const loadResult3 = new Promise((resolve) => {
        resolveLoad = resolve;
      });
      t.mock.method(TextBuffer, "load", () => loadResult3);
      const pending = mainModule.diffWithSavedFile();
      const snapshot = new TextBuffer({ text: "saved\n" });

      editor.getBuffer().setPath(path.join(tempDir, "new-name.txt"));
      resolveLoad(snapshot);
      await pending;

      assert.equal(mainModule.diffView, null);
      assert.equal(snapshot.isDestroyed(), true);
    });

    it("keeps a comparison editor that was already open", async (t) => {
      const left = await openSavedFile("already-left.txt", "left\n");
      const leftPane = lumine.workspace.paneForItem(left.editor);
      leftPane.splitRight();
      const right = await openSavedFile("already-right.txt", "right\n");
      leftPane.activateItem(left.editor);
      leftPane.activate();
      const event = treeTarget(t, right.filePath);

      await mainModule.diffPanes(event, null, { autoDiff: false, muteNotifications: true });
      assert.equal(comparedEditors().editor2, right.editor);
      mainModule.disable();

      assert.equal(right.editor.isDestroyed(), false);
      assert.notEqual(lumine.workspace.paneForItem(right.editor), null);
    });

    it("drops the original saved snapshot after a round trip through another path", async (t) => {
      const { editor, filePath } = await openSavedFile("before.txt", "saved\n");
      const gate = Promise.withResolvers();
      const loadResult4 = gate.promise;
      t.mock.method(TextBuffer, "load", () => loadResult4);
      const pending = mainModule.diffWithSavedFile();
      const snapshot = new TextBuffer({ text: "obsolete\n" });
      editor.getBuffer().setPath(path.join(tempDir, "other.txt"));
      editor.getBuffer().setPath(filePath);
      gate.resolve(snapshot);
      assert.equal(await pending, null);
      assert.equal(snapshot.isDestroyed(), true);
      assert.equal(mainModule.diffView, null);
    });

    it("does not adopt an unrelated editor returned from a path opener", async (t) => {
      const source = await openSavedFile("source.txt", "left\n");
      const other = await openSavedFile("unrelated.txt", "right\n");
      other.editor.setText("unrelated edits\n");
      const pane = lumine.workspace.paneForItem(source.editor);
      pane.activateItem(source.editor);
      const event = treeTarget(t, path.join(tempDir, "requested.txt"));
      const openResult = other.editor;
      t.mock.method(lumine.workspace, "open", async () => openResult);
      t.mock.method(lumine.notifications, "addWarning", () => {});
      assert.equal(await mainModule.diffPanes(event), null);
      assert.equal(other.editor.isDestroyed(), false);
      assert.equal(other.editor.getText(), "unrelated edits\n");
      assert.equal(lumine.workspace.paneForItem(other.editor), pane);
    });

    it("keeps the user's edits if the comparison is cancelled while its runtime loads", async (t) => {
      await openSavedFile("left.txt", "left\n");
      const rightPath = path.join(tempDir, "right.txt");
      fs.writeFileSync(rightPath, "right\n");
      const gate = Promise.withResolvers();
      const loadRuntimeResult = gate.promise;
      const load = t.mock.method(mainModule, "loadRuntime", () => loadRuntimeResult);
      const pending = mainModule.diffPanes(treeTarget(t, rightPath));
      try {
        await globalThis.waitForFrames(() => load.mock.callCount() > 0);
        const [right] = lumine.workspace.getTextEditorsForPath(rightPath);
        tempEditors.push(right);
        right.setText("my unsaved changes\n");
        mainModule.disable();
        assert.equal(right.isDestroyed(), false);
        assert.equal(right.getText(), "my unsaved changes\n");
      } finally {
        gate.resolve();
        await pending;
      }
    });

    it("keeps a tab renamed back to the same spelling after the comparison starts", async (t) => {
      await openSavedFile("left.txt", "left\n");
      const target = path.join(tempDir, "target.txt");
      fs.writeFileSync(target, "right\n");
      await mainModule.diffPanes(treeTarget(t, target), null, { autoDiff: false });
      const { editor2 } = comparedEditors();
      tempEditors.push(editor2);
      editor2.getBuffer().setPath(path.join(tempDir, "next.txt"));
      editor2.getBuffer().setPath(target);
      mainModule.disable();
      assert.equal(editor2.isDestroyed(), false);
    });

    it("keeps a created comparison tab when it becomes the next target", async (t) => {
      const { editor: sourceEditor } = await openSavedFile("tab-source.txt", "source\n");
      const targetPath = path.join(tempDir, "tab-target.txt");
      fs.writeFileSync(targetPath, "target\n");
      const treeEvent = treeTarget(t, targetPath);
      await mainModule.diffPanes(treeEvent, null, { autoDiff: false, muteNotifications: true });
      const targetEditor = comparedEditors().editor2;
      await targetEditor.getBuffer().getFileWatchStartPromise();
      tempEditors.push(targetEditor);
      lumine.workspace.paneForItem(sourceEditor).activate();
      const tabEvent = tabTarget(targetEditor);

      await mainModule.diffPanes(tabEvent, null, { autoDiff: false, muteNotifications: true });

      assert.equal(targetEditor.isDestroyed(), false);
      assert.equal(comparedEditors().editor2, targetEditor);
    });

    it("keeps unsaved changes in a created tab when starting its Git diff", async (t) => {
      await openSavedFile("git-created-source.txt", "source\n");
      const targetPath = path.join(tempDir, "git-created-target.txt");
      fs.writeFileSync(targetPath, "target\n");
      const treeEvent = treeTarget(t, targetPath);
      await mainModule.diffPanes(treeEvent, null, { autoDiff: false, muteNotifications: true });
      const targetEditor = comparedEditors().editor2;
      await targetEditor.getBuffer().getFileWatchStartPromise();
      tempEditors.push(targetEditor);
      targetEditor.setText("unsaved target\n");
      const resolveForPathResult2 = Promise.resolve({
        getFileAtRevision: () => Promise.resolve("head target\n"),
      });
      t.mock.method(lumine.repositories, "resolveForPath", () => resolveForPathResult2);
      const tabEvent = tabTarget(targetEditor);

      await mainModule.diffGit(tabEvent);

      assert.equal(targetEditor.isDestroyed(), false);
      assert.equal(comparedEditors().editor1, targetEditor);
      assert.equal(comparedEditors().editor1.getText(), "unsaved target\n");
      assert.equal(comparedEditors().editor2.getText(), "head target\n");
    });

    it("compares a clicked inactive tab with its own buffer and selection", async () => {
      const clicked = await openSavedFile("inactive.txt", "saved\n");
      clicked.editor.setText("clicked buffer\n");
      clicked.editor.setSelectedBufferRange([
        [0, 0],
        [0, 7],
      ]);
      const selection = clicked.editor.getSelectedBufferRange();
      const active = await openSavedFile("active.txt", "active buffer\n");
      const { target } = tabTarget(clicked.editor);

      await lumine.commands.dispatch(target, "diff-view:enable");

      const { editor1, editor2 } = comparedEditors();
      assert.equal(editor1, active.editor);
      assert.equal(editor2.getBuffer(), clicked.editor.getBuffer());
      assert.deepEqual(editor2.getSelectedBufferRange(), selection);
      assert.deepEqual(clicked.editor.getSelectedBufferRange(), selection);
    });

    it("compares the registered inactive editor with its own saved file", async () => {
      const clicked = await openSavedFile("clicked.txt", "clicked saved\n");
      clicked.editor.setText("clicked buffer\n");
      const active = await openSavedFile("other.txt", "other saved\n");
      const pane = lumine.workspace.paneForItem(clicked.editor);
      const { target } = tabTarget(clicked.editor);
      assert.equal(pane.getActiveItem(), active.editor);

      await lumine.commands.dispatch(target, "diff-view:diff-with-saved-file");

      assert.equal(comparedEditors().editor1, clicked.editor);
      assert.equal(comparedEditors().editor2.getText(), "clicked saved\n");
      assert.equal(pane.getActiveItem(), clicked.editor);
    });

    it("does not replace an explicit empty editor with Git HEAD", async (t) => {
      const { editor } = await openSavedFile("explicit.txt", "left\n");
      lumine.workspace.getActivePane().splitRight();
      const emptyEditor = await lumine.workspace.open();
      const resolveForPathResult3 = Promise.resolve({
        getFileAtRevision: () => Promise.resolve("git head\n"),
      });
      const repositoryForPath = t.mock.method(
        lumine.repositories,
        "resolveForPath",
        () => resolveForPathResult3,
      );

      await mainModule.diffEditors(editor, emptyEditor, {
        autoDiff: false,
        muteNotifications: true,
      });

      assert.equal(comparedEditors().editor2, emptyEditor);
      assert.equal(comparedEditors().editor2.getText(), "");
      assert.equal(repositoryForPath.mock.callCount(), 0);
    });

    it("does not replace a selected empty file with Git HEAD", async (t) => {
      await openSavedFile("empty-target-left.txt", "left\n");
      const emptyPath = path.join(tempDir, "empty-target.txt");
      fs.writeFileSync(emptyPath, "");
      const resolveForPathResult4 = Promise.resolve({
        getFileAtRevision: () => Promise.resolve("git head\n"),
      });
      const repositoryForPath = t.mock.method(
        lumine.repositories,
        "resolveForPath",
        () => resolveForPathResult4,
      );
      const event = treeTarget(t, emptyPath);

      await mainModule.diffPanes(event, null, { autoDiff: false, muteNotifications: true });

      const targetBuffer = comparedEditors().editor2.getBuffer();
      await targetBuffer.getFileWatchStartPromise();
      assert.equal(comparedEditors().editor2.getText(), "");
      assert.equal(repositoryForPath.mock.callCount(), 0);
      mainModule.disable();
      if (!targetBuffer.isDestroyed()) targetBuffer.setPath(null);
    });

    it("computes a quick Git fallback even when auto diff is disabled", async (t) => {
      await openSavedFile("quick-git.txt", "working tree\n");
      const resolveForPathResult5 = Promise.resolve({
        getFileAtRevision: () => Promise.resolve("git head\n"),
      });
      t.mock.method(lumine.repositories, "resolveForPath", () => resolveForPathResult5);

      await mainModule.diffPanes(null, null, { autoDiff: false, muteNotifications: true });

      assert.equal(comparedEditors().editor2.getText(), "git head\n");
      assert.equal(mainModule.diffView.getNumDifferences(), 1);
    });

    it("does not insert the word Mixed into a Git snapshot", async (t) => {
      await openSavedFile("mixed.txt", "one\r\ntwo\n");
      const resolveForPathResult6 = Promise.resolve({
        getFileAtRevision: () => Promise.resolve("one\nchanged\n"),
      });
      t.mock.method(lumine.repositories, "resolveForPath", () => resolveForPathResult6);

      await mainModule.diffGit();

      assert.equal(comparedEditors().editor2.getText(), "one\nchanged\n");
      assert.ok(!comparedEditors().editor2.getText().includes("Mixed"));
    });

    it("shows the Git target when another tab was active", async (t) => {
      const active = await openSavedFile("git-active.txt", "active\n");
      const target = await openSavedFile("git-target.txt", "target\n");
      const targetPane = lumine.workspace.paneForItem(target.editor);
      targetPane.activateItem(active.editor);
      const resolveForPathResult7 = Promise.resolve({
        getFileAtRevision: () => Promise.resolve("head target\n"),
      });
      t.mock.method(lumine.repositories, "resolveForPath", () => resolveForPathResult7);
      const event = treeTarget(t, target.filePath);

      await mainModule.diffGit(event);

      assert.equal(comparedEditors().editor1, target.editor);
      assert.equal(targetPane.getActiveItem(), target.editor);
    });

    it("keeps the previous file target if registering a new selection fails", (t) => {
      const { target } = treeTarget(t, path.join(tempDir, "previous.txt"));
      const failure = new Error("Cannot update the menu");
      const refresh = t.mock.method(lumine.commands, "invalidateAvailability", () => {
        throw failure;
      });
      try {
        assert.throws(
          () => mainModule.consumeTreeViewSelection({ getEntryForTarget: () => null }),
          (error) => error === failure,
        );
      } finally {
        refresh.mock.restore();
      }
      assert.equal(lumine.commands.canDispatch(target, "diff-view:enable"), true);
    });

    it("leaves the comparison alone when a clicked target loses its registration or path", async (t) => {
      const active = await openSavedFile("left.txt", "left\n");
      lumine.workspace.getActivePane().splitRight();
      const right = await openSavedFile("right.txt", "right\n");
      await mainModule.diffEditors(active.editor, right.editor, { autoDiff: false });
      const comparison = mainModule.diffView;
      const retired = treeTarget(t, right.filePath);
      const tab = tabTarget(right.editor);
      assert.equal(lumine.commands.canDispatch(tab.target, "diff-view:enable"), true);

      const pathless = treeTarget(t, null, "synthetic-root");
      assert.equal(lumine.commands.canDispatch(pathless.target, "diff-view:enable"), false);
      assert.equal(await mainModule.diffPanes(pathless), null);
      pathless.provider.dispose();
      assert.equal(lumine.commands.canDispatch(retired.target, "diff-view:enable"), true);
      retired.provider.dispose();
      retired.getEntryForTarget.mock.resetCalls();
      tab.registration.dispose();

      for (const event of [retired, tab]) {
        assert.equal(lumine.commands.canDispatch(event.target, "diff-view:enable"), false);
        assert.equal(lumine.commands.canDispatch(event.target, "diff-view:git-head"), false);
        assert.equal(await mainModule.diffPanes(event), null);
      }
      assert.equal(retired.getEntryForTarget.mock.callCount(), 0);
      assert.equal(mainModule.diffView, comparison);
    });
  });

  describe("diff request failures", () => {
    it("handles a rejected editor request without an unhandled rejection", async (t) => {
      const errors = [];
      t.mock.method(lumine.notifications, "addError", (_title, options) =>
        errors.push(options.detail),
      );

      const result = await mainModule.diffPanes(
        null,
        Promise.reject(new Error("editor request failed")),
      );

      assert.equal(result, null);
      assert.deepEqual(errors, ["editor request failed"]);
      assert.equal(mainModule.diffView, null);
    });

    it("reports a synchronous quick-diff setup failure", async (t) => {
      const getTextEditorsResult = [];
      t.mock.method(lumine.workspace, "getTextEditors", () => getTextEditorsResult);
      t.mock.method(lumine.workspace, "buildTextEditor", () => {
        throw new Error("could not build editor");
      });
      const errors = [];
      t.mock.method(lumine.notifications, "addError", (_title, options) =>
        errors.push(options.detail),
      );

      const result = await mainModule.diffPanes();

      assert.equal(result, null);
      assert.deepEqual(errors, ["could not build editor"]);
    });

    it("cleans up a stale request without replacing the newer diff", async () => {
      const { editor1, editor2 } = await openEditorsSideBySide("new left\n", "new right\n");
      const staleEditor = lumine.workspace.buildTextEditor({ autoHeight: false });
      let resolveStale;
      const stale = mainModule.diffPanes(
        null,
        new Promise((resolve) => {
          resolveStale = resolve;
        }),
        { autoDiff: false, muteNotifications: true },
      );

      await mainModule.diffEditors(editor1, editor2, {
        autoDiff: false,
        muteNotifications: true,
      });
      const currentDiff = mainModule.diffView;
      resolveStale({ editor1, editor2: staleEditor, createdEditor2: true });
      await stale;

      assert.equal(mainModule.diffView, currentDiff);
      assert.equal(staleEditor.isDestroyed(), true);
    });

    it("does not let a second quick diff reuse the first request's scratch editor", async () => {
      const editor = await lumine.workspace.open();
      editor.setText("left\n");
      const initialPaneCount = lumine.workspace.getCenter().getPanes().length;

      const first = mainModule.diffPanes(null, null, {
        autoDiff: false,
        muteNotifications: true,
      });
      const firstScratch = mainModule.pendingDiffRequest.editors.editor2;
      const second = mainModule.diffPanes(null, null, {
        autoDiff: false,
        muteNotifications: true,
      });
      const secondScratch = mainModule.pendingDiffRequest.editors.editor2;

      await Promise.all([first, second]);

      assert.equal(firstScratch.isDestroyed(), true);
      assert.notEqual(secondScratch, firstScratch);
      assert.equal(secondScratch.isDestroyed(), false);
      assert.equal(mainModule.diffView._editorDiffExtender2.getEditor(), secondScratch);
      assert.equal(lumine.workspace.getCenter().getPanes().length, initialPaneCount + 1);
    });

    it("does not undo a soft-wrap change made while setup is waiting", async (t) => {
      const { editor1 } = await openEditorsSideBySide("left\n", "right\n");
      editor1.setSoftWrapped(false);
      let resolveGitSetup;
      const mockResult = new Promise((resolve) => {
        resolveGitSetup = resolve;
      });
      const setupGitRepo = t.mock.method(mainModule, "_setupGitRepo", () => mockResult);
      const pending = mainModule.diffPanes(null, null, {
        turnOffSoftWrap: true,
        muteNotifications: true,
      });
      await globalThis.waitForFrames(() => setupGitRepo.mock.callCount() === 1);

      editor1.setSoftWrapped(true);
      mainModule.disable();
      resolveGitSetup();
      await pending;

      assert.equal(editor1.isSoftWrapped(), true);
    });

    it("does not recommit after an update subscriber disables the diff", async () => {
      const { editor1, editor2 } = await openEditorsSideBySide("left\n", "right\n");
      const subscription = mainModule.provideDiffView().onDidUpdate(() => {
        if (mainModule.isEnabled) mainModule.disable();
      });

      const result = await mainModule.diffEditors(editor1, editor2, {
        autoDiff: false,
        muteNotifications: true,
      });

      assert.equal(result, null);
      assert.equal(mainModule.diffView, null);
      assert.equal(mainModule.contextMenuSubscriptions, null);
      subscription.dispose();
    });
  });

  describe("diffing two editors", () => {
    it("computes the diff and renders chunk decorations", async () => {
      const { editor1, editor2 } = await openEditorsSideBySide(
        "aaa\nbbb\nccc\n",
        "aaa\nxxx\nccc\nddd\n",
      );

      mainModule.diffEditors(editor1, editor2, { autoDiff: false, muteNotifications: true });
      await globalThis.waitForFrames(
        () => mainModule.diffView != null && mainModule.diffView.getNumDifferences() === 2,
      );

      assert.equal(mainModule.isEnabled, true);
      assert.equal(mainModule.diffView.getNumDifferences(), 2);

      const classesOf = (editor) =>
        editor
          .getDecorations({ type: "line" })
          .map((decoration) => decoration.getProperties().class)
          .join(" ");
      const allClasses = classesOf(editor1) + " " + classesOf(editor2);
      assert.ok(allClasses.includes("diff-view-added"));
      assert.ok(allClasses.includes("diff-view-removed"));

      // one side must carry the added highlight and the other the removed one
      const added = /diff-view-added/.test(classesOf(editor1)) ? editor1 : editor2;
      const removed = added === editor1 ? editor2 : editor1;
      assert.ok(classesOf(added).includes("diff-view-added"));
      assert.ok(classesOf(removed).includes("diff-view-removed"));
    });

    it("closes the center document from a footer control while retaining its diff", async () => {
      const { editor1, editor2 } = await openEditorsSideBySide("one\ntwo\n", "one\nfoo\n");
      mainModule.diffEditors(editor1, editor2, { autoDiff: false, muteNotifications: true });
      await globalThis.waitForFrames(() => mainModule.footerView != null);
      const footer = mainModule.footerView;
      const closingEditor = await lumine.workspace.open();

      await lumine.commands.dispatch(
        mainModule.footerView.element.querySelector(".next-diff"),
        "core:close",
      );

      assert.equal(closingEditor.isDestroyed(), true);
      assert.equal(mainModule.isEnabled, true);
      assert.equal(mainModule.footerView, footer);
      assert.equal(editor1.isDestroyed(), false);
      assert.equal(editor2.isDestroyed(), false);
    });

    it("shows the footer panel with the number of differences", async () => {
      const { editor1, editor2 } = await openEditorsSideBySide("one\ntwo\n", "one\nfoo\n");

      mainModule.diffEditors(editor1, editor2, { autoDiff: false, muteNotifications: true });
      await globalThis.waitForFrames(
        () =>
          workspaceElement.querySelector(".diff-view-ui .num-diff-value") != null &&
          workspaceElement.querySelector(".diff-view-ui .num-diff-value").textContent === "1",
      );

      const footer = workspaceElement.querySelector(".diff-view-ui");
      assert.notEqual(footer, null);
      assert.equal(footer.querySelector(".num-diff-text").textContent, "difference");
    });

    describe("when the diff runs out of its compute budget", () => {
      // Every other line differs, which is the shape the O(ND) diff costs the
      // most on. A 1ms budget makes it give up regardless of the machine.
      function pathologicalPair(differences) {
        const oldLines = [];
        const newLines = [];
        for (let i = 0; i < differences; i++) {
          oldLines.push(`old ${i}`, `same ${i}`);
          newLines.push(`new ${i}`, `same ${i}`);
        }
        return [oldLines.join("\n") + "\n", newLines.join("\n") + "\n"];
      }

      it("says so in the footer instead of drawing an empty diff", async () => {
        const [text1, text2] = pathologicalPair(500);
        const { editor1, editor2 } = await openEditorsSideBySide(text1, text2);

        mainModule.diffEditors(editor1, editor2, {
          autoDiff: false,
          muteNotifications: true,
          computeTimeout: 1,
        });
        await globalThis.waitForFrames(
          () =>
            workspaceElement.querySelector(".diff-view-ui .num-diff-text")?.textContent ===
            "too many differences",
        );

        assert.equal(
          workspaceElement.querySelector(".diff-view-ui .num-diff-value").textContent,
          "",
        );
        assert.equal(editor1.getDecorations({ type: "line" }).length, 0);
        assert.equal(editor2.getDecorations({ type: "line" }).length, 0);
      });

      it("warns with the budget it gave up at", async (t) => {
        const [text1, text2] = pathologicalPair(500);
        const { editor1, editor2 } = await openEditorsSideBySide(text1, text2);
        const warnings = [];
        t.mock.method(lumine.notifications, "addWarning", (title, options) =>
          warnings.push(options.detail),
        );

        mainModule.diffEditors(editor1, editor2, { autoDiff: false, computeTimeout: 1 });
        await globalThis.waitForFrames(() => warnings.length > 0);

        assert.ok(warnings[0].includes("1ms"));
        assert.ok(warnings[0].includes("Compute Timeout"));
      });

      it("draws the diff normally once the budget allows it", async () => {
        const [text1, text2] = pathologicalPair(500);
        const { editor1, editor2 } = await openEditorsSideBySide(text1, text2);

        mainModule.diffEditors(editor1, editor2, {
          autoDiff: false,
          muteNotifications: true,
          computeTimeout: 0,
        });
        await globalThis.waitForFrames(
          () => mainModule.diffView != null && mainModule.diffView.getNumDifferences() === 500,
        );

        assert.ok(editor1.getDecorations({ type: "line" }).length > 0);
      });
    });

    it("disable() clears the diff state and decorations", async () => {
      const { editor1, editor2 } = await openEditorsSideBySide("a\nb\n", "a\nc\n");

      mainModule.diffEditors(editor1, editor2, { autoDiff: false, muteNotifications: true });
      await globalThis.waitForFrames(
        () => mainModule.diffView != null && mainModule.diffView.getNumDifferences() > 0,
      );

      mainModule.disable();

      assert.equal(mainModule.isEnabled, false);
      assert.equal(mainModule.diffView, null);
      assert.equal(mainModule.footerView, null);
      const lineClasses = editor1
        .getDecorations({ type: "line" })
        .map((decoration) => decoration.getProperties().class)
        .join(" ");
      assert.ok(!lineClasses.includes("diff-view-added"));
      assert.ok(!lineClasses.includes("diff-view-removed"));
    });
  });

  describe("when an edit outdates the diff", () => {
    it("does not measure lines the buffer no longer has", async () => {
      const { editor1, editor2 } = await openEditorsSideBySide(
        Array.from({ length: 60 }, (_, i) => `line ${i}`).join("\n"),
        Array.from({ length: 60 }, (_, i) => (i === 30 ? "changed" : `line ${i}`)).join("\n"),
      );

      mainModule.diffEditors(editor1, editor2, { autoDiff: false, muteNotifications: true });
      await globalThis.waitForFrames(
        () => mainModule.diffView != null && mainModule.diffView.getNumDifferences() > 0,
      );

      // The chunks still describe 60 lines. A resize or a soft-wrap change can
      // land in this window, and it used to throw out of a timer, which opened
      // the dev tools with nothing in the console to say why.
      editor2.setText("one line\n");

      assert.doesNotThrow(() => mainModule.diffView._syncViewZoneHeights());
    });

    it("removes obsolete view zones until a fresh comparison catches up", async () => {
      const { editor1, editor2 } = await openEditorsSideBySide(
        Array.from({ length: 60 }, (_, i) => `line ${i}`).join("\n"),
        Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n"),
      );

      mainModule.diffEditors(editor1, editor2, {
        autoDiff: false,
        muteNotifications: true,
        computeTimeout: 0,
      });
      await globalThis.waitForFrames(
        () => mainModule.diffView != null && mainModule.diffView.getNumDifferences() > 0,
      );
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const extender = mainModule.diffView._editorDiffExtender2;
      const zonesBefore = extender.getViewZones().slice();
      assert.ok(zonesBefore.length > 0);

      editor2.setText("one line\n");
      mainModule.diffView._syncViewZoneHeights();

      // Recomputing against stale chunks would place spacers at the wrong rows,
      // and retaining their old spacers would misalign the edited document too.
      assert.equal(
        zonesBefore.every((zone) => zone.marker.isDestroyed()),
        true,
      );
      assert.deepEqual(extender.getViewZones(), []);

      await mainModule.updateDiff({ editor1, editor2 });
      mainModule.diffView._syncViewZoneHeights();
      assert.ok(extender.getViewZones().length > 0);
      assert.equal(
        extender.getViewZones().every((zone) => !zonesBefore.includes(zone)),
        true,
      );
    });
  });

  describe("equalize widths", () => {
    it("sets the flex scale on the panes rather than on their elements", async () => {
      const { editor1, editor2 } = await openEditorsSideBySide("a\nb\n", "a\nc\n");
      mainModule.diffEditors(editor1, editor2, { autoDiff: false, muteNotifications: true });
      await globalThis.waitForFrames(
        () => mainModule.diffView != null && mainModule.diffView.getNumDifferences() > 0,
      );

      const pane1 = lumine.workspace.paneForItem(editor1);
      const pane2 = lumine.workspace.paneForItem(editor2);
      pane1.setFlexScale(0.4);
      pane2.setFlexScale(1.6);

      mainModule.equalizeWidths();

      // A style written behind the pane's back holds only until the next thing
      // that reads the model, and then the panes spring back.
      assert.equal(pane1.getFlexScale(), 1);
      assert.equal(pane2.getFlexScale(), 1);
    });
  });

  describe("highlight colors", () => {
    it("uses package CSS variables with syntax color fallbacks", () => {
      const stylesheet = fs.readFileSync(
        path.join(__dirname, "../..", "styles", "diff-view.css"),
        "utf8",
      );

      assert.ok(stylesheet.includes("var(--diff-view-added-color, var(--syntax-color-added))"));
      assert.ok(stylesheet.includes("var(--diff-view-removed-color, var(--syntax-color-removed))"));
    });

    it("does not register redundant color settings", () => {
      const { configSchema } = lumine.packages.getActivePackage("diff-view").metadata;
      assert.equal(configSchema.overrideThemeColors, undefined);
      assert.equal(configSchema.addedColor, undefined);
      assert.equal(configSchema.removedColor, undefined);
    });
  });

  describe("provided services", () => {
    it("provides the diff-view control service", async () => {
      const service = mainModule.provideDiffView();
      assert.equal(typeof service.getMarkerLayers, "function");
      assert.equal(typeof service.diffEditors, "function");
      assert.equal(typeof service.disable, "function");

      const { editor1, editor2 } = await openEditorsSideBySide("x\ny\n", "x\nz\n");
      const layersPromise = service.getMarkerLayers();
      service.diffEditors(editor1, editor2, { autoDiff: false, muteNotifications: true });
      const layers = await layersPromise;
      assert.notEqual(layers.editor1.lineMarkerLayer, undefined);
      assert.notEqual(layers.editor2.lineMarkerLayer, undefined);
      assert.equal(layers.editor1.id, editor1.id);

      service.disable();
      assert.equal(mainModule.isEnabled, false);
    });

    it("declares the diff-view service and no split-diff alias", () => {
      const { providedServices } = lumine.packages.getActivePackage("diff-view").metadata;
      assert.equal(providedServices["diff-view"].versions["1.0.0"], "provideDiffView");
      assert.equal(providedServices["split-diff"], undefined);
    });

    it("provides the scrollbar-marker data surface on the service", async () => {
      const service = mainModule.provideDiffView();
      assert.equal(service.getDiffView(), null);

      let latest = null;
      const subscription = service.onDidUpdate((data) => {
        latest = data;
      });

      const { editor1, editor2 } = await openEditorsSideBySide("1\n2\n", "1\n3\n");
      mainModule.diffEditors(editor1, editor2, { autoDiff: false, muteNotifications: true });
      await globalThis.waitForFrames(() => latest != null && latest.chunks != null);

      assert.equal(latest.editor1, editor1);
      assert.equal(latest.editor2, editor2);
      assert.equal(latest.addedColorSide, "left");
      assert.ok(service.getDiffView().chunks.length > 0);
      assert.equal(service.getDiffView().addedColorSide, "left");

      subscription.dispose();
    });
  });
});
