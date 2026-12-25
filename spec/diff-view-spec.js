const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { CompositeDisposable, Disposable, TextBuffer } = require("lumine");

// The spec runner freezes setTimeout, so the editors a diff opens are awaited
// by polling on animation frames instead of timers.
function pollUntil(condition, timeoutMs = 15000) {
  const start = performance.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      if (condition()) {
        resolve();
      } else if (performance.now() - start > timeoutMs) {
        reject(new Error("Timed out waiting for condition"));
      } else {
        requestAnimationFrame(check);
      }
    };
    check();
  });
}

describe("diff-view", () => {
  let workspaceElement, mainModule;

  beforeEach(async () => {
    workspaceElement = lumine.views.getView(lumine.workspace);
    jasmine.attachToDOM(workspaceElement);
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
    expect(state()).toEqual({ type: "checkbox", checked: false });
    expect(lumine.commands.canDispatch(workspaceElement, "diff-view:set-ignore-whitespace")).toBe(
      true,
    );
    mainModule.options = { ignoreWhitespace: true };
    expect(state()).toEqual({ type: "checkbox", checked: true });
    expect(lumine.commands.canDispatch(workspaceElement, "diff-view:set-ignore-whitespace")).toBe(
      false,
    );
    expect(
      lumine.commands.getCommandState("diff-view:toggle", { target: workspaceElement }),
    ).toBeNull();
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

    beforeEach(() => {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "diff-view-saved-"));
      tempEditors = [];
      targetDisposables = new CompositeDisposable();
      spyOn(lumine.repositories, "retain").and.callFake(() => new Disposable());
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

    function treeTarget(filePath, kind = "file") {
      const tree = document.createElement("div");
      tree.className = "tree-view";
      const row = tree.appendChild(document.createElement("div"));
      row.className = "file";
      const target = row.appendChild(document.createElement("span"));
      workspaceElement.appendChild(tree);
      const getEntryForTarget = jasmine.createSpy().and.callFake((element) => {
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
      expect(compared.editor1).toBe(editor);
      expect(compared.editor1.getText()).toBe("changed in buffer\n");
      expect(compared.editor1.getBuffer().getFileState()).toBe("modified");
      expect(compared.editor2.getText()).toBe("saved\n");
      expect(compared.editor2.getPath()).toBeUndefined();
      expect(compared.editor2.getBuffer().getFileState()).toBe("unmodified");
      expect(mainModule.diffView.getNumDifferences()).toBe(1);

      mainModule.disable();
      expect(compared.editor1.isDestroyed()).toBe(false);
      expect(compared.editor2.isDestroyed()).toBe(true);
    });

    it("reads the external disk version of a conflicted buffer", async () => {
      const { editor, filePath } = await openSavedFile("conflicted.txt", "original\n");
      editor.setText("local changes\n");
      fs.writeFileSync(filePath, "external changes\n");
      editor.getBuffer().setFileState("conflicted");

      await mainModule.diffWithSavedFile();

      expect(comparedEditors().editor1.getText()).toBe("local changes\n");
      expect(comparedEditors().editor2.getText()).toBe("external changes\n");
    });

    it("reads the disk snapshot using the buffer's encoding", async () => {
      const windows1251 = Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2, 0x0a]);
      const { editor } = await openSavedFile("encoded.txt", windows1251);
      const reloaded = new Promise((resolve) => editor.getBuffer().onDidReload(resolve));
      editor.setEncoding("WINDOWS-1251");
      await reloaded;
      editor.setText("local\n");

      await mainModule.diffWithSavedFile();

      expect(comparedEditors().editor2.getText()).toBe("Привет\n");
      expect(comparedEditors().editor2.getEncoding()).toBe("WINDOWS-1251");
    });

    it("represents a removed file with an empty snapshot instead of Git HEAD", async () => {
      const { editor, filePath } = await openSavedFile("removed.txt", "saved\n");
      editor.setText("kept in buffer\n");
      fs.unlinkSync(filePath);
      editor.getBuffer().setFileState("removed");
      const repositoryForPath = spyOn(lumine.repositories, "resolveForPath").and.returnValue(
        Promise.resolve({ getFileAtRevision: () => Promise.resolve("git head\n") }),
      );

      await mainModule.diffWithSavedFile();

      expect(comparedEditors().editor2.getText()).toBe("");
      expect(repositoryForPath).not.toHaveBeenCalled();
      expect(mainModule.diffView.getNumDifferences()).toBe(1);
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
      expect(lumine.workspace.paneForItem(comparedEditors().editor2)).toBe(rightPane);
      mainModule.disable();

      expect(lumine.workspace.getCenter().getPanes()).toContain(rightPane);
      expect(lumine.workspace.getCenter().getPanes().length).toBe(paneCount);
      expect(rightPane.getItems()).toEqual([]);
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

      expect(snapshot.isDestroyed()).toBe(true);
      expect(lumine.workspace.getCenter().getPanes()).not.toContain(ownedPane);
      expect(lumine.workspace.getCenter().getPanes()).toContain(existingPane);
    });

    it("removes its empty pane when the snapshot is closed by hand", async () => {
      const { editor } = await openSavedFile("closed-snapshot.txt", "saved\n");
      editor.setText("buffer\n");

      await mainModule.diffWithSavedFile();
      const snapshot = comparedEditors().editor2;
      const ownedPane = lumine.workspace.paneForItem(snapshot);
      snapshot.destroy();

      expect(mainModule.diffView).toBeNull();
      expect(lumine.workspace.getCenter().getPanes()).not.toContain(ownedPane);
    });

    it("uses the editor under the dispatch target before the active editor", async () => {
      const first = await openSavedFile("first.txt", "first saved\n");
      first.editor.setText("first buffer\n");
      lumine.workspace.getActivePane().splitRight();
      const second = await openSavedFile("second.txt", "second saved\n");
      second.editor.setText("second buffer\n");

      await mainModule.diffWithSavedFile({ target: lumine.views.getView(first.editor) });

      expect(comparedEditors().editor1).toBe(first.editor);
      expect(comparedEditors().editor2.getText()).toBe("first saved\n");
    });

    it("warns for a buffer that has never been saved", async () => {
      const editor = await lumine.workspace.open();
      editor.setText("unsaved\n");
      const warnings = [];
      spyOn(lumine.notifications, "addWarning").and.callFake((_title, options) =>
        warnings.push(options.detail),
      );
      const paneCount = lumine.workspace.getCenter().getPanes().length;

      await mainModule.diffWithSavedFile();

      expect(warnings).toEqual([
        "Save the current buffer before comparing it with the saved file.",
      ]);
      expect(mainModule.diffView).toBeNull();
      expect(lumine.workspace.getCenter().getPanes().length).toBe(paneCount);
    });

    it("stays silent when there is no editor surface", async () => {
      const warning = spyOn(lumine.notifications, "addWarning");
      spyOn(lumine.workspace, "getActiveTextEditor").and.returnValue(null);

      await mainModule.diffWithSavedFile();

      expect(warning).not.toHaveBeenCalled();
    });

    it("reports read failures without opening an orphan pane", async () => {
      await openSavedFile("unreadable.txt", "saved\n");
      spyOn(TextBuffer, "load").and.returnValue(Promise.reject(new Error("read denied")));
      const warnings = [];
      spyOn(lumine.notifications, "addWarning").and.callFake((_title, options) =>
        warnings.push(options.detail),
      );
      const paneCount = lumine.workspace.getCenter().getPanes().length;

      await mainModule.diffWithSavedFile();

      expect(warnings).toEqual(["Could not read the saved file: read denied"]);
      expect(mainModule.diffView).toBeNull();
      expect(lumine.workspace.getCenter().getPanes().length).toBe(paneCount);
    });

    it("does not revive a request that was disabled while its file was loading", async () => {
      await openSavedFile("slow.txt", "saved\n");
      let resolveLoad;
      spyOn(TextBuffer, "load").and.returnValue(
        new Promise((resolve) => {
          resolveLoad = resolve;
        }),
      );
      const pending = mainModule.diffWithSavedFile();
      const snapshot = new TextBuffer({ text: "saved\n" });

      mainModule.disable();
      resolveLoad(snapshot);
      await pending;

      expect(mainModule.diffView).toBeNull();
      expect(snapshot.isDestroyed()).toBe(true);
    });

    it("drops a snapshot if the buffer changes path while it is loading", async () => {
      const { editor } = await openSavedFile("old-name.txt", "saved\n");
      let resolveLoad;
      spyOn(TextBuffer, "load").and.returnValue(
        new Promise((resolve) => {
          resolveLoad = resolve;
        }),
      );
      const pending = mainModule.diffWithSavedFile();
      const snapshot = new TextBuffer({ text: "saved\n" });

      editor.getBuffer().setPath(path.join(tempDir, "new-name.txt"));
      resolveLoad(snapshot);
      await pending;

      expect(mainModule.diffView).toBeNull();
      expect(snapshot.isDestroyed()).toBe(true);
    });

    it("keeps a comparison editor that was already open", async () => {
      const left = await openSavedFile("already-left.txt", "left\n");
      const leftPane = lumine.workspace.paneForItem(left.editor);
      leftPane.splitRight();
      const right = await openSavedFile("already-right.txt", "right\n");
      leftPane.activateItem(left.editor);
      leftPane.activate();
      const event = treeTarget(right.filePath);

      await mainModule.diffPanes(event, null, { autoDiff: false, muteNotifications: true });
      expect(comparedEditors().editor2).toBe(right.editor);
      mainModule.disable();

      expect(right.editor.isDestroyed()).toBe(false);
      expect(lumine.workspace.paneForItem(right.editor)).not.toBeNull();
    });

    it("drops the original saved snapshot after a round trip through another path", async () => {
      const { editor, filePath } = await openSavedFile("before.txt", "saved\n");
      const gate = Promise.withResolvers();
      spyOn(TextBuffer, "load").and.returnValue(gate.promise);
      const pending = mainModule.diffWithSavedFile();
      const snapshot = new TextBuffer({ text: "obsolete\n" });
      editor.getBuffer().setPath(path.join(tempDir, "other.txt"));
      editor.getBuffer().setPath(filePath);
      gate.resolve(snapshot);
      expect(await pending).toBeNull();
      expect(snapshot.isDestroyed()).toBeTrue();
      expect(mainModule.diffView).toBeNull();
    });

    it("does not adopt an unrelated editor returned from a path opener", async () => {
      const source = await openSavedFile("source.txt", "left\n");
      const other = await openSavedFile("unrelated.txt", "right\n");
      other.editor.setText("unrelated edits\n");
      const pane = lumine.workspace.paneForItem(source.editor);
      pane.activateItem(source.editor);
      const event = treeTarget(path.join(tempDir, "requested.txt"));
      spyOn(lumine.workspace, "open").and.resolveTo(other.editor);
      spyOn(lumine.notifications, "addWarning");
      expect(await mainModule.diffPanes(event)).toBeNull();
      expect(other.editor.isDestroyed()).toBeFalse();
      expect(other.editor.getText()).toBe("unrelated edits\n");
      expect(lumine.workspace.paneForItem(other.editor)).toBe(pane);
    });

    it("keeps the user's edits if the comparison is cancelled while its runtime loads", async () => {
      await openSavedFile("left.txt", "left\n");
      const rightPath = path.join(tempDir, "right.txt");
      fs.writeFileSync(rightPath, "right\n");
      const gate = Promise.withResolvers();
      const load = spyOn(mainModule, "loadRuntime").and.returnValue(gate.promise);
      const pending = mainModule.diffPanes(treeTarget(rightPath));
      try {
        await pollUntil(() => load.calls.any());
        const [right] = lumine.workspace.getTextEditorsForPath(rightPath);
        tempEditors.push(right);
        right.setText("my unsaved changes\n");
        mainModule.disable();
        expect(right.isDestroyed()).toBeFalse();
        expect(right.getText()).toBe("my unsaved changes\n");
      } finally {
        gate.resolve();
        await pending;
      }
    });

    it("keeps a tab renamed back to the same spelling after the comparison starts", async () => {
      await openSavedFile("left.txt", "left\n");
      const target = path.join(tempDir, "target.txt");
      fs.writeFileSync(target, "right\n");
      await mainModule.diffPanes(treeTarget(target), null, { autoDiff: false });
      const { editor2 } = comparedEditors();
      tempEditors.push(editor2);
      editor2.getBuffer().setPath(path.join(tempDir, "next.txt"));
      editor2.getBuffer().setPath(target);
      mainModule.disable();
      expect(editor2.isDestroyed()).toBeFalse();
    });

    it("keeps a created comparison tab when it becomes the next target", async () => {
      const { editor: sourceEditor } = await openSavedFile("tab-source.txt", "source\n");
      const targetPath = path.join(tempDir, "tab-target.txt");
      fs.writeFileSync(targetPath, "target\n");
      const treeEvent = treeTarget(targetPath);
      await mainModule.diffPanes(treeEvent, null, { autoDiff: false, muteNotifications: true });
      const targetEditor = comparedEditors().editor2;
      await targetEditor.getBuffer().getFileWatchStartPromise();
      tempEditors.push(targetEditor);
      lumine.workspace.paneForItem(sourceEditor).activate();
      const tabEvent = tabTarget(targetEditor);

      await mainModule.diffPanes(tabEvent, null, { autoDiff: false, muteNotifications: true });

      expect(targetEditor.isDestroyed()).toBe(false);
      expect(comparedEditors().editor2).toBe(targetEditor);
    });

    it("keeps unsaved changes in a created tab when starting its Git diff", async () => {
      await openSavedFile("git-created-source.txt", "source\n");
      const targetPath = path.join(tempDir, "git-created-target.txt");
      fs.writeFileSync(targetPath, "target\n");
      const treeEvent = treeTarget(targetPath);
      await mainModule.diffPanes(treeEvent, null, { autoDiff: false, muteNotifications: true });
      const targetEditor = comparedEditors().editor2;
      await targetEditor.getBuffer().getFileWatchStartPromise();
      tempEditors.push(targetEditor);
      targetEditor.setText("unsaved target\n");
      spyOn(lumine.repositories, "resolveForPath").and.returnValue(
        Promise.resolve({ getFileAtRevision: () => Promise.resolve("head target\n") }),
      );
      const tabEvent = tabTarget(targetEditor);

      await mainModule.diffGit(tabEvent);

      expect(targetEditor.isDestroyed()).toBe(false);
      expect(comparedEditors().editor1).toBe(targetEditor);
      expect(comparedEditors().editor1.getText()).toBe("unsaved target\n");
      expect(comparedEditors().editor2.getText()).toBe("head target\n");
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
      expect(editor1).toBe(active.editor);
      expect(editor2.getBuffer()).toBe(clicked.editor.getBuffer());
      expect(editor2.getSelectedBufferRange()).toEqual(selection);
      expect(clicked.editor.getSelectedBufferRange()).toEqual(selection);
    });

    it("compares the registered inactive editor with its own saved file", async () => {
      const clicked = await openSavedFile("clicked.txt", "clicked saved\n");
      clicked.editor.setText("clicked buffer\n");
      const active = await openSavedFile("other.txt", "other saved\n");
      const pane = lumine.workspace.paneForItem(clicked.editor);
      const { target } = tabTarget(clicked.editor);
      expect(pane.getActiveItem()).toBe(active.editor);

      await lumine.commands.dispatch(target, "diff-view:diff-with-saved-file");

      expect(comparedEditors().editor1).toBe(clicked.editor);
      expect(comparedEditors().editor2.getText()).toBe("clicked saved\n");
      expect(pane.getActiveItem()).toBe(clicked.editor);
    });

    it("does not replace an explicit empty editor with Git HEAD", async () => {
      const { editor } = await openSavedFile("explicit.txt", "left\n");
      lumine.workspace.getActivePane().splitRight();
      const emptyEditor = await lumine.workspace.open();
      const repositoryForPath = spyOn(lumine.repositories, "resolveForPath").and.returnValue(
        Promise.resolve({ getFileAtRevision: () => Promise.resolve("git head\n") }),
      );

      await mainModule.diffEditors(editor, emptyEditor, {
        autoDiff: false,
        muteNotifications: true,
      });

      expect(comparedEditors().editor2).toBe(emptyEditor);
      expect(comparedEditors().editor2.getText()).toBe("");
      expect(repositoryForPath).not.toHaveBeenCalled();
    });

    it("does not replace a selected empty file with Git HEAD", async () => {
      await openSavedFile("empty-target-left.txt", "left\n");
      const emptyPath = path.join(tempDir, "empty-target.txt");
      fs.writeFileSync(emptyPath, "");
      const repositoryForPath = spyOn(lumine.repositories, "resolveForPath").and.returnValue(
        Promise.resolve({ getFileAtRevision: () => Promise.resolve("git head\n") }),
      );
      const event = treeTarget(emptyPath);

      await mainModule.diffPanes(event, null, { autoDiff: false, muteNotifications: true });

      const targetBuffer = comparedEditors().editor2.getBuffer();
      await targetBuffer.getFileWatchStartPromise();
      expect(comparedEditors().editor2.getText()).toBe("");
      expect(repositoryForPath).not.toHaveBeenCalled();
      mainModule.disable();
      if (!targetBuffer.isDestroyed()) targetBuffer.setPath(null);
    });

    it("computes a quick Git fallback even when auto diff is disabled", async () => {
      await openSavedFile("quick-git.txt", "working tree\n");
      spyOn(lumine.repositories, "resolveForPath").and.returnValue(
        Promise.resolve({ getFileAtRevision: () => Promise.resolve("git head\n") }),
      );

      await mainModule.diffPanes(null, null, { autoDiff: false, muteNotifications: true });

      expect(comparedEditors().editor2.getText()).toBe("git head\n");
      expect(mainModule.diffView.getNumDifferences()).toBe(1);
    });

    it("does not insert the word Mixed into a Git snapshot", async () => {
      await openSavedFile("mixed.txt", "one\r\ntwo\n");
      spyOn(lumine.repositories, "resolveForPath").and.returnValue(
        Promise.resolve({ getFileAtRevision: () => Promise.resolve("one\nchanged\n") }),
      );

      await mainModule.diffGit();

      expect(comparedEditors().editor2.getText()).toBe("one\nchanged\n");
      expect(comparedEditors().editor2.getText()).not.toContain("Mixed");
    });

    it("shows the Git target when another tab was active", async () => {
      const active = await openSavedFile("git-active.txt", "active\n");
      const target = await openSavedFile("git-target.txt", "target\n");
      const targetPane = lumine.workspace.paneForItem(target.editor);
      targetPane.activateItem(active.editor);
      spyOn(lumine.repositories, "resolveForPath").and.returnValue(
        Promise.resolve({ getFileAtRevision: () => Promise.resolve("head target\n") }),
      );
      const event = treeTarget(target.filePath);

      await mainModule.diffGit(event);

      expect(comparedEditors().editor1).toBe(target.editor);
      expect(targetPane.getActiveItem()).toBe(target.editor);
    });

    it("leaves the comparison alone when a clicked target loses its registration or path", async () => {
      const active = await openSavedFile("left.txt", "left\n");
      lumine.workspace.getActivePane().splitRight();
      const right = await openSavedFile("right.txt", "right\n");
      await mainModule.diffEditors(active.editor, right.editor, { autoDiff: false });
      const comparison = mainModule.diffView;
      const retired = treeTarget(right.filePath);
      const tab = tabTarget(right.editor);
      expect(lumine.commands.canDispatch(tab.target, "diff-view:enable")).toBe(true);

      const pathless = treeTarget(null, "synthetic-root");
      expect(lumine.commands.canDispatch(pathless.target, "diff-view:enable")).toBe(false);
      expect(await mainModule.diffPanes(pathless)).toBeNull();
      pathless.provider.dispose();
      expect(lumine.commands.canDispatch(retired.target, "diff-view:enable")).toBe(true);
      retired.provider.dispose();
      retired.getEntryForTarget.calls.reset();
      tab.registration.dispose();

      for (const event of [retired, tab]) {
        expect(lumine.commands.canDispatch(event.target, "diff-view:enable")).toBe(false);
        expect(lumine.commands.canDispatch(event.target, "diff-view:git-head")).toBe(false);
        expect(await mainModule.diffPanes(event)).toBeNull();
      }
      expect(retired.getEntryForTarget).not.toHaveBeenCalled();
      expect(mainModule.diffView).toBe(comparison);
    });
  });

  describe("diff request failures", () => {
    it("handles a rejected editor request without an unhandled rejection", async () => {
      const errors = [];
      spyOn(lumine.notifications, "addError").and.callFake((_title, options) =>
        errors.push(options.detail),
      );

      const result = await mainModule.diffPanes(
        null,
        Promise.reject(new Error("editor request failed")),
      );

      expect(result).toBeNull();
      expect(errors).toEqual(["editor request failed"]);
      expect(mainModule.diffView).toBeNull();
    });

    it("reports a synchronous quick-diff setup failure", async () => {
      spyOn(lumine.workspace, "getTextEditors").and.returnValue([]);
      spyOn(lumine.workspace, "buildTextEditor").and.throwError("could not build editor");
      const errors = [];
      spyOn(lumine.notifications, "addError").and.callFake((_title, options) =>
        errors.push(options.detail),
      );

      const result = await mainModule.diffPanes();

      expect(result).toBeNull();
      expect(errors).toEqual(["could not build editor"]);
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

      expect(mainModule.diffView).toBe(currentDiff);
      expect(staleEditor.isDestroyed()).toBe(true);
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

      expect(firstScratch.isDestroyed()).toBe(true);
      expect(secondScratch).not.toBe(firstScratch);
      expect(secondScratch.isDestroyed()).toBe(false);
      expect(mainModule.diffView._editorDiffExtender2.getEditor()).toBe(secondScratch);
      expect(lumine.workspace.getCenter().getPanes().length).toBe(initialPaneCount + 1);
    });

    it("does not undo a soft-wrap change made while setup is waiting", async () => {
      const { editor1 } = await openEditorsSideBySide("left\n", "right\n");
      editor1.setSoftWrapped(false);
      let resolveGitSetup;
      const setupGitRepo = spyOn(mainModule, "_setupGitRepo").and.returnValue(
        new Promise((resolve) => {
          resolveGitSetup = resolve;
        }),
      );
      const pending = mainModule.diffPanes(null, null, {
        turnOffSoftWrap: true,
        muteNotifications: true,
      });
      await pollUntil(() => setupGitRepo.calls.count() === 1);

      editor1.setSoftWrapped(true);
      mainModule.disable();
      resolveGitSetup();
      await pending;

      expect(editor1.isSoftWrapped()).toBe(true);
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

      expect(result).toBeNull();
      expect(mainModule.diffView).toBeNull();
      expect(mainModule.contextMenuSubscriptions).toBeNull();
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
      await pollUntil(
        () => mainModule.diffView != null && mainModule.diffView.getNumDifferences() === 2,
      );

      expect(mainModule.isEnabled).toBe(true);
      expect(mainModule.diffView.getNumDifferences()).toBe(2);

      const classesOf = (editor) =>
        editor
          .getDecorations({ type: "line" })
          .map((decoration) => decoration.getProperties().class)
          .join(" ");
      const allClasses = classesOf(editor1) + " " + classesOf(editor2);
      expect(allClasses).toContain("diff-view-added");
      expect(allClasses).toContain("diff-view-removed");

      // one side must carry the added highlight and the other the removed one
      const added = /diff-view-added/.test(classesOf(editor1)) ? editor1 : editor2;
      const removed = added === editor1 ? editor2 : editor1;
      expect(classesOf(added)).toContain("diff-view-added");
      expect(classesOf(removed)).toContain("diff-view-removed");
    });

    it("closes the center document from a footer control while retaining its diff", async () => {
      const { editor1, editor2 } = await openEditorsSideBySide("one\ntwo\n", "one\nfoo\n");
      mainModule.diffEditors(editor1, editor2, { autoDiff: false, muteNotifications: true });
      await pollUntil(() => mainModule.footerView != null);
      const footer = mainModule.footerView;
      const closingEditor = await lumine.workspace.open();

      await lumine.commands.dispatch(
        mainModule.footerView.element.querySelector(".next-diff"),
        "core:close",
      );

      expect(closingEditor.isDestroyed()).toBe(true);
      expect(mainModule.isEnabled).toBe(true);
      expect(mainModule.footerView).toBe(footer);
      expect(editor1.isDestroyed()).toBe(false);
      expect(editor2.isDestroyed()).toBe(false);
    });

    it("shows the footer panel with the number of differences", async () => {
      const { editor1, editor2 } = await openEditorsSideBySide("one\ntwo\n", "one\nfoo\n");

      mainModule.diffEditors(editor1, editor2, { autoDiff: false, muteNotifications: true });
      await pollUntil(
        () =>
          workspaceElement.querySelector(".diff-view-ui .num-diff-value") != null &&
          workspaceElement.querySelector(".diff-view-ui .num-diff-value").textContent === "1",
      );

      const footer = workspaceElement.querySelector(".diff-view-ui");
      expect(footer).not.toBeNull();
      expect(footer.querySelector(".num-diff-text").textContent).toBe("difference");
    });

    describe("when the diff runs out of its compute budget", () => {
      // jsdiff spends the budget against Date.now, which the harness freezes.
      beforeEach(() => jasmine.useRealClock());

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
        await pollUntil(
          () =>
            workspaceElement.querySelector(".diff-view-ui .num-diff-text")?.textContent ===
            "too many differences",
        );

        expect(workspaceElement.querySelector(".diff-view-ui .num-diff-value").textContent).toBe(
          "",
        );
        expect(editor1.getDecorations({ type: "line" }).length).toBe(0);
        expect(editor2.getDecorations({ type: "line" }).length).toBe(0);
      });

      it("warns with the budget it gave up at", async () => {
        const [text1, text2] = pathologicalPair(500);
        const { editor1, editor2 } = await openEditorsSideBySide(text1, text2);
        const warnings = [];
        spyOn(lumine.notifications, "addWarning").and.callFake((title, options) =>
          warnings.push(options.detail),
        );

        mainModule.diffEditors(editor1, editor2, { autoDiff: false, computeTimeout: 1 });
        await pollUntil(() => warnings.length > 0);

        expect(warnings[0]).toContain("1ms");
        expect(warnings[0]).toContain("Compute Timeout");
      });

      it("draws the diff normally once the budget allows it", async () => {
        const [text1, text2] = pathologicalPair(500);
        const { editor1, editor2 } = await openEditorsSideBySide(text1, text2);

        mainModule.diffEditors(editor1, editor2, {
          autoDiff: false,
          muteNotifications: true,
          computeTimeout: 0,
        });
        await pollUntil(
          () => mainModule.diffView != null && mainModule.diffView.getNumDifferences() === 500,
        );

        expect(editor1.getDecorations({ type: "line" }).length).toBeGreaterThan(0);
      });
    });

    it("disable() clears the diff state and decorations", async () => {
      const { editor1, editor2 } = await openEditorsSideBySide("a\nb\n", "a\nc\n");

      mainModule.diffEditors(editor1, editor2, { autoDiff: false, muteNotifications: true });
      await pollUntil(
        () => mainModule.diffView != null && mainModule.diffView.getNumDifferences() > 0,
      );

      mainModule.disable();

      expect(mainModule.isEnabled).toBe(false);
      expect(mainModule.diffView).toBeNull();
      expect(mainModule.footerView).toBeNull();
      const lineClasses = editor1
        .getDecorations({ type: "line" })
        .map((decoration) => decoration.getProperties().class)
        .join(" ");
      expect(lineClasses).not.toContain("diff-view-added");
      expect(lineClasses).not.toContain("diff-view-removed");
    });
  });

  describe("when an edit outdates the diff", () => {
    it("does not measure lines the buffer no longer has", async () => {
      const { editor1, editor2 } = await openEditorsSideBySide(
        Array.from({ length: 60 }, (_, i) => `line ${i}`).join("\n"),
        Array.from({ length: 60 }, (_, i) => (i === 30 ? "changed" : `line ${i}`)).join("\n"),
      );

      mainModule.diffEditors(editor1, editor2, { autoDiff: false, muteNotifications: true });
      await pollUntil(
        () => mainModule.diffView != null && mainModule.diffView.getNumDifferences() > 0,
      );

      // The chunks still describe 60 lines. A resize or a soft-wrap change can
      // land in this window, and it used to throw out of a timer, which opened
      // the dev tools with nothing in the console to say why.
      editor2.setText("one line\n");

      expect(() => mainModule.diffView._syncViewZoneHeights()).not.toThrow();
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
      await pollUntil(
        () => mainModule.diffView != null && mainModule.diffView.getNumDifferences() > 0,
      );
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const extender = mainModule.diffView._editorDiffExtender2;
      const zonesBefore = extender.getViewZones().slice();
      expect(zonesBefore.length).toBeGreaterThan(0);

      editor2.setText("one line\n");
      mainModule.diffView._syncViewZoneHeights();

      // Recomputing against stale chunks would place spacers at the wrong rows,
      // and retaining their old spacers would misalign the edited document too.
      expect(zonesBefore.every((zone) => zone.marker.isDestroyed())).toBe(true);
      expect(extender.getViewZones()).toEqual([]);

      await mainModule.updateDiff({ editor1, editor2 });
      mainModule.diffView._syncViewZoneHeights();
      expect(extender.getViewZones().length).toBeGreaterThan(0);
      expect(extender.getViewZones().every((zone) => !zonesBefore.includes(zone))).toBe(true);
    });
  });

  describe("equalize widths", () => {
    it("sets the flex scale on the panes rather than on their elements", async () => {
      const { editor1, editor2 } = await openEditorsSideBySide("a\nb\n", "a\nc\n");
      mainModule.diffEditors(editor1, editor2, { autoDiff: false, muteNotifications: true });
      await pollUntil(
        () => mainModule.diffView != null && mainModule.diffView.getNumDifferences() > 0,
      );

      const pane1 = lumine.workspace.paneForItem(editor1);
      const pane2 = lumine.workspace.paneForItem(editor2);
      pane1.setFlexScale(0.4);
      pane2.setFlexScale(1.6);

      mainModule.equalizeWidths();

      // A style written behind the pane's back holds only until the next thing
      // that reads the model, and then the panes spring back.
      expect(pane1.getFlexScale()).toBe(1);
      expect(pane2.getFlexScale()).toBe(1);
    });
  });

  describe("highlight colors", () => {
    it("uses package CSS variables with syntax color fallbacks", () => {
      const stylesheet = fs.readFileSync(
        path.join(__dirname, "..", "styles", "diff-view.css"),
        "utf8",
      );

      expect(stylesheet).toContain("var(--diff-view-added-color, var(--syntax-color-added))");
      expect(stylesheet).toContain("var(--diff-view-removed-color, var(--syntax-color-removed))");
    });

    it("does not register redundant color settings", () => {
      const { configSchema } = lumine.packages.getActivePackage("diff-view").metadata;
      expect(configSchema.overrideThemeColors).toBeUndefined();
      expect(configSchema.addedColor).toBeUndefined();
      expect(configSchema.removedColor).toBeUndefined();
    });
  });

  describe("provided services", () => {
    it("provides the diff-view control service", async () => {
      const service = mainModule.provideDiffView();
      expect(typeof service.getMarkerLayers).toBe("function");
      expect(typeof service.diffEditors).toBe("function");
      expect(typeof service.disable).toBe("function");

      const { editor1, editor2 } = await openEditorsSideBySide("x\ny\n", "x\nz\n");
      const layersPromise = service.getMarkerLayers();
      service.diffEditors(editor1, editor2, { autoDiff: false, muteNotifications: true });
      const layers = await layersPromise;
      expect(layers.editor1.lineMarkerLayer).toBeDefined();
      expect(layers.editor2.lineMarkerLayer).toBeDefined();
      expect(layers.editor1.id).toBe(editor1.id);

      service.disable();
      expect(mainModule.isEnabled).toBe(false);
    });

    it("declares the diff-view service and no split-diff alias", () => {
      const { providedServices } = lumine.packages.getActivePackage("diff-view").metadata;
      expect(providedServices["diff-view"].versions["1.0.0"]).toBe("provideDiffView");
      expect(providedServices["split-diff"]).toBeUndefined();
    });

    it("provides the scrollbar-marker data surface on the service", async () => {
      const service = mainModule.provideDiffView();
      expect(service.getDiffView()).toBeNull();

      let latest = null;
      const subscription = service.onDidUpdate((data) => {
        latest = data;
      });

      const { editor1, editor2 } = await openEditorsSideBySide("1\n2\n", "1\n3\n");
      mainModule.diffEditors(editor1, editor2, { autoDiff: false, muteNotifications: true });
      await pollUntil(() => latest != null && latest.chunks != null);

      expect(latest.editor1).toBe(editor1);
      expect(latest.editor2).toBe(editor2);
      expect(latest.addedColorSide).toBe("left");
      expect(service.getDiffView().chunks.length).toBeGreaterThan(0);
      expect(service.getDiffView().addedColorSide).toBe("left");

      subscription.dispose();
    });
  });
});
