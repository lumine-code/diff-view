const fs = require("node:fs");
const path = require("node:path");
const {
  AnimationFrame,
  CompositeDisposable,
  Disposable,
  Emitter,
  ServiceSelection,
  TextBuffer,
} = require("lumine");
const {
  captureTarget,
  openComparisonTarget,
  rightOf,
  bindEditors,
  preserveEditor,
} = require("./comparison-target");
const markerLayer = require("./marker-layer");
const runtimeLoader = new (require("./runtime-loader"))();
let runtime;
const AUTO_DIFF_DELAY_MS = 90;
const INLINE_ROWS = 4096;
const INLINE_UNITS = 65536;

// A one-shot TextBuffer data source. The no-op change subscription marks it as
// a self-watching custom source, so loading a snapshot does not briefly create
// a second filesystem watcher for the live editor's path.
class SavedFileSnapshot {
  constructor(filePath) {
    this.filePath = filePath;
  }

  getPath() {
    return this.filePath;
  }

  getBaseName() {
    return path.basename(this.filePath);
  }

  existsSync() {
    return fs.existsSync(this.filePath);
  }

  createReadStream() {
    return fs.createReadStream(this.filePath);
  }

  onDidChange() {
    return new Disposable();
  }
}

module.exports = {
  provideBackgroundTips() {
    return {
      packageName: "diff-view",
      tips: [
        "{% if keys['diff-view:git-head'] %}You can diff the current file against its last commit with {{ 'diff-view:git-head' | keystroke }}{% else %}You can diff two files side by side, or the current file against its last commit.{% endif %}",
        "{% if keys['diff-view:diff-with-saved-file'] %}Compare the current buffer with its saved file using {{ 'diff-view:diff-with-saved-file' | keystroke }}{% else %}Compare the current buffer with its saved file before resolving an external change or deletion.{% endif %}",
      ],
    };
  },

  diffView: null,
  subscriptions: null,
  editorSubscriptions: null,
  lineEndingSubscription: null,
  contextMenuSubscriptions: null,
  isEnabled: false,
  activeEditors: null,
  originalEditor1SoftWrap: null,
  originalEditor2SoftWrap: null,
  docksToReopen: { left: false, right: false, bottom: false },
  splitDiffResolves: [],
  options: {},
  centerLinePosition: 0.5,
  centerLineElements: [],
  _centerLineDragCleanup: null,
  _centerLineDragElement: null,
  markerLayerConnection: null,
  diffRequestId: 0,
  pendingDiffRequest: null,
  diffUpdateId: 0,
  diffComputation: null,
  comparisonWorker: null,
  automaticDiffPaused: false,

  activate() {
    this.automaticDiffPaused = false;
    this.contextForService = this;
    this.emitter = new Emitter();

    this.treeSelection = new ServiceSelection({
      onDidChange: () => lumine.commands.invalidateAvailability(),
    });
    this.subscriptions = new CompositeDisposable();
    this.subscriptions.add(
      lumine.commands.add("lumine-workspace", {
        "diff-view:enable": {
          description: "Compare the selected files, or the two open editors.",
          isAvailable: (event) => {
            const file = this._getExplicitFileTarget(event.target);
            return file == null || Boolean(file.path || file.editor);
          },
          didDispatch: (event) => this.diffPanes(event),
        },
        "diff-view:next-diff": {
          description: "Move both panes to the next difference.",
          didDispatch: () => {
            if (this.isEnabled) {
              this.nextDiff();
            } else {
              this.diffPanes();
            }
          },
        },
        "diff-view:prev-diff": {
          description: "Move both panes to the previous difference.",
          didDispatch: () => {
            if (this.isEnabled) {
              this.prevDiff();
            } else {
              this.diffPanes();
            }
          },
        },
        "diff-view:copy-to-right": {
          description: "Copy this difference from the left pane to the right.",
          isAvailable: () => this.canCopyToSide(2),
          didDispatch: () => {
            if (this.isEnabled) {
              return this.copyToRight();
            }
          },
        },
        "diff-view:copy-to-left": {
          description: "Copy this difference from the right pane to the left.",
          isAvailable: () => this.canCopyToSide(1),
          didDispatch: () => {
            if (this.isEnabled) {
              return this.copyToLeft();
            }
          },
        },
        "diff-view:disable": {
          description: "Stop comparing and close editors created for the comparison.",
          didDispatch: () => this.disable(),
        },
        "diff-view:close": {
          description: "Close the comparison, leaving both editors open.",
          didDispatch: () => this.close(),
        },
        "diff-view:set-ignore-whitespace": {
          description: "Treat lines differing only in spacing as the same.",
          checked: () =>
            Boolean(this.options.ignoreWhitespace ?? this._getConfig("ignoreWhitespace")),
          isAvailable: () => this.options.ignoreWhitespace == null,
          didDispatch: () => this.toggleIgnoreWhitespace(),
        },
        "diff-view:set-auto-diff": {
          description: "Compare again by itself whenever either side changes.",
          didDispatch: () => this.toggleAutoDiff(),
        },
        "diff-view:toggle": () => this.toggle(),
        "diff-view:toggle-soft-wrap": {
          description: "Wrap long lines in both panes at once.",
          isAvailable: () => Boolean(this.isEnabled && this.diffView),
          didDispatch: () => this.toggleSoftWrap(),
        },
        "diff-view:equalize-widths": {
          description: "Give the two panes the same width again.",
          isAvailable: () => Boolean(this.isEnabled && this.diffView),
          didDispatch: () => this.equalizeWidths(),
        },
        "diff-view:git-head": {
          description: "Compare this file with the version in Git HEAD.",
          isAvailable: (event) => Boolean(this._getFileForEvent(event).path),
          didDispatch: (event) => this.diffGit(event),
        },
        "diff-view:git-commit": {
          description: "Compare this file with its version in the previous commit.",
          isAvailable: (event) => Boolean(this._getFileForEvent(event).path),
          didDispatch: (event) => this.diffGit(event, "HEAD~1"),
        },
        "diff-view:diff-with-saved-file": {
          description: "Compare the current buffer with the version saved on disk.",
          isAvailable: (event) => {
            const { editor, path } = this._getFileForEvent(event);
            return Boolean(editor && path);
          },
          didDispatch: (event) => this.diffWithSavedFile(event),
        },
        "diff-view:toggle-center-line": {
          description: "Show or hide the ribbon joining the two sides.",
          isAvailable: () => Boolean(this.isEnabled && this.diffView),
          didDispatch: () => this.toggleCenterLine(),
        },
      }),
    );

    // The scrollbar/minimap layer consumes the package's own diff-view
    // service, exactly as the standalone adapter used to.
    markerLayer.activate();
    this.markerLayerConnection = markerLayer.connect(this.provideDiffView());
  },

  deactivate() {
    this.treeSelection?.dispose();
    this.treeSelection = null;
    this.disable();
    // A disable between two diffs is a reset and the waiters keep waiting for
    // the next one, but the package going away means no diff is ever coming.
    while (this.splitDiffResolves.length) {
      this.splitDiffResolves.pop()(null);
    }
    if (this.markerLayerConnection != null) {
      this.markerLayerConnection.dispose();
      this.markerLayerConnection = null;
    }
    markerLayer.deactivate();
    this.subscriptions?.dispose();
    this.emitter?.dispose();
  },

  get treeViewSelection() {
    return this.treeSelection?.current ?? null;
  },

  consumeTreeViewSelection(service, delivery) {
    return this.treeSelection?.add(service, delivery) ?? new Disposable();
  },

  // called by "toggle" command
  // toggles split diff
  toggle() {
    if (this.isEnabled) {
      this.disable();
    } else {
      this.diffPanes();
    }
  },

  canCopyToSide(side) {
    if (!this.isEnabled || !this.diffView) return false;
    const editor = this.diffView[`_editorDiffExtender${side}`]?.getEditor();
    return Boolean(editor && !editor.isDestroyed() && !editor.isReadOnly());
  },

  // called by "close" command
  // closes the diff view but keeps the secondary editor as a standard editor
  close() {
    this.diffRequestId++;
    this._cancelPendingDiffRequest();
    this._cancelDiffComputation();
    this._closeComparisonWorker();
    this.isEnabled = false;
    lumine.commands.invalidateAvailability();

    // remove listeners
    if (this.editorSubscriptions != null) {
      this.editorSubscriptions.dispose();
      this.editorSubscriptions = null;
    }
    if (this.contextMenuSubscriptions != null) {
      this.contextMenuSubscriptions.dispose();
      this.contextMenuSubscriptions = null;
    }
    if (this.lineEndingSubscription != null) {
      this.lineEndingSubscription.dispose();
      this.lineEndingSubscription = null;
    }

    if (this.diffView != null) {
      // Remove center line elements before cleanup
      this._removeCenterLineElements();

      const editor1 =
        this.diffView._editorDiffExtender1 != null
          ? this.diffView._editorDiffExtender1.getEditor()
          : null;
      const editor2 =
        this.diffView._editorDiffExtender2 != null
          ? this.diffView._editorDiffExtender2.getEditor()
          : null;

      // Restore original soft wrap state (with safety checks)
      if (editor1 != null && !editor1.isDestroyed() && this.originalEditor1SoftWrap != null) {
        try {
          editor1.setSoftWrapped(this.originalEditor1SoftWrap);
        } catch {
          /* editor may be destroyed */
        }
      }
      if (editor2 != null && !editor2.isDestroyed() && this.originalEditor2SoftWrap != null) {
        try {
          editor2.setSoftWrapped(this.originalEditor2SoftWrap);
        } catch {
          /* editor may be destroyed */
        }
      }

      // Destroy diff view (clears markers) but don't destroy editors
      this.diffView.destroy();
      this.diffView = null;
    }

    // remove views
    if (this.footerView != null) {
      this.footerView.destroy();
      this.footerView = null;
    }

    if (this.syncScroll != null) {
      this.syncScroll.dispose();
      this.syncScroll = null;
    }

    // auto hide tree view while diffing #82
    const hideDocks =
      this.options.hideDocks != null ? this.options.hideDocks : this._getConfig("hideDocks");
    if (hideDocks) {
      if (this.docksToReopen.left) {
        lumine.workspace.getLeftDock().show();
      }
      if (this.docksToReopen.right) {
        lumine.workspace.getRightDock().show();
      }
      if (this.docksToReopen.bottom) {
        lumine.workspace.getBottomDock().show();
      }
    }

    // reset all variables
    this.docksToReopen = { left: false, right: false, bottom: false };
    this.activeEditors = null;
    this.originalEditor1SoftWrap = null;
    this.originalEditor2SoftWrap = null;
    this.options = {};
    // Clear scroll-map layers
    this._updateScrollMapLayers();
  },

  _getExplicitFileTarget(target) {
    if (!target) return null;
    const item = lumine.workspace.getPaneItemForTarget(target);
    if (item != null) {
      const editor = lumine.workspace.isTextEditor(item) && !item.isDestroyed() ? item : null;
      return { editor, path: editor?.getPath() ?? null };
    }

    const entry = this.treeViewSelection?.getEntryForTarget?.(target);
    if (entry != null) {
      return { editor: null, path: entry.kind === "file" ? entry.path : null };
    }

    // A retired tab or tree row must never redirect an action to the active editor.
    const element = target.nodeType === 1 ? target : target.parentElement;
    return element?.closest?.(".tab, .tree-view .file") ? { editor: null, path: null } : null;
  },

  _getFileForEvent(event) {
    const target = event?.target;
    const file = this._getExplicitFileTarget(target);
    if (file != null) return file;

    const element = target?.nodeType === 1 ? target : target?.parentElement;
    const editor =
      lumine.workspace.getTextEditorForElement(element, { includeMini: false }) ??
      lumine.workspace.getActiveTextEditor() ??
      null;
    return { editor, path: editor?.getPath() ?? null };
  },

  // Diffs the file against its git version (HEAD by default, or specified ref).
  async diffGit(event, ref = "HEAD") {
    const { editor: targetEditor, path: filePath } = this._getFileForEvent(event);

    if (!filePath) {
      if (!targetEditor) return;
      lumine.notifications.addWarning("Diff View", {
        detail: "No file found to diff",
        persistent: false,
        icon: "diff",
      });
      return;
    }

    const requestId = ++this.diffRequestId;
    if (targetEditor != null) {
      this._preservePendingEditor(targetEditor);
    }
    this._cancelPendingDiffRequest();
    const request = {
      id: requestId,
      options: {},
      allowGitFallback: false,
      source: targetEditor && captureTarget(targetEditor),
      abortController: new AbortController(),
    };
    this.pendingDiffRequest = request;
    let repository, gitText;
    try {
      ({ repository, text: gitText } = await this._readGitRevision(filePath, ref, request, [
        targetEditor,
      ]));
    } catch (error) {
      if (this._isCurrentDiffRequest(request)) this._reportDiffError(error);
      this._finishDiffRequest(request);
      return null;
    }
    if (
      !this._isCurrentDiffRequest(request) ||
      targetEditor?.isDestroyed?.() ||
      (targetEditor != null && targetEditor.getPath() !== filePath)
    ) {
      this._finishDiffRequest(request);
      return null;
    }
    if (repository == null) {
      this._finishDiffRequest(request);
      lumine.notifications.addWarning("Diff View", {
        detail: "File is not in a git repository",
        persistent: false,
        icon: "diff",
      });
      return;
    }

    if (gitText == null) {
      this._finishDiffRequest(request);
      lumine.notifications.addWarning("Diff View", {
        detail: `No ${ref} version found for this file`,
        persistent: false,
        icon: "diff",
      });
      return;
    }

    if (targetEditor != null) this._preserveEditorOnDisable(targetEditor);
    this._disableActiveDiff();
    request.gitRepository = repository;
    const editorsPromise = this._getEditorsForGitDiff(filePath, gitText, request, targetEditor);
    return this._runDiffRequest(request, editorsPromise);
  },

  // Compares the current in-memory buffer with an independent snapshot of its
  // backing file. A missing backing file is represented by an empty snapshot,
  // which keeps the command useful after an external deletion.
  async diffWithSavedFile(event) {
    const { editor: editor1, path: filePath } = this._getFileForEvent(event);
    if (editor1 == null) return null;

    const editorPane = lumine.workspace.paneForItem(editor1);
    if (editorPane == null) {
      lumine.notifications.addWarning("Diff View", {
        detail: "The current editor is not open in a workspace pane.",
        persistent: false,
        icon: "diff",
      });
      return null;
    }

    if (!filePath) {
      lumine.notifications.addWarning("Diff View", {
        detail: "Save the current buffer before comparing it with the saved file.",
        persistent: false,
        icon: "diff",
      });
      return null;
    }

    const requestId = ++this.diffRequestId;
    this._preservePendingEditor(editor1);
    this._cancelPendingDiffRequest();
    const source = captureTarget(editor1, editorPane);
    const encoding = editor1.getEncoding();
    const current = () =>
      requestId === this.diffRequestId && source.isCurrent() && editor1.getEncoding() === encoding;
    let savedBuffer;
    try {
      savedBuffer = await TextBuffer.load(new SavedFileSnapshot(filePath), {
        encoding,
        mustExist: true,
      });
    } catch (error) {
      if (error?.code === "ENOENT") {
        savedBuffer = new TextBuffer({ encoding });
      } else {
        if (current()) {
          lumine.notifications.addWarning("Diff View", {
            detail: `Could not read the saved file: ${error.message}`,
            persistent: false,
            icon: "diff",
          });
        }
        return null;
      }
    }

    try {
      await savedBuffer.getFileWatchStartPromise();
    } catch (error) {
      savedBuffer.destroy();
      if (current()) this._reportDiffError(error);
      return null;
    }

    if (!current()) {
      savedBuffer.destroy();
      return null;
    }

    // The loaded buffer is a snapshot, not another live owner of the path.
    // Detaching it prevents Save from overwriting the file being compared.
    try {
      savedBuffer.setPath(null);
      savedBuffer.setFileState("unmodified");
      const grammar = editor1.getGrammar();
      if (grammar?.scopeName) {
        lumine.grammars.assignLanguageMode(savedBuffer, grammar.scopeName);
      }
    } catch (error) {
      savedBuffer.destroy();
      if (current()) this._reportDiffError(error);
      return null;
    }

    this._preserveEditorOnDisable(editor1);
    this._disableActiveDiff();
    let editors;
    try {
      editors = this._getEditorsForSavedFile(editor1, savedBuffer);
    } catch (error) {
      if (!savedBuffer.isDestroyed()) savedBuffer.destroy();
      if (current()) this._reportDiffError(error);
      return null;
    }

    return this._runDiffRequest(
      { id: requestId, options: {}, allowGitFallback: false, source },
      editors,
    );
  },

  _getEditorsForSavedFile(editor1, savedBuffer) {
    const sourcePane = lumine.workspace.paneForItem(editor1);
    if (sourcePane == null) {
      throw new Error("The current editor is no longer open in a workspace pane.");
    }

    let editor2 = null;
    let rightPane = null;
    let createdRightPane = false;
    try {
      editor2 = lumine.workspace.buildTextEditor({ autoHeight: false, buffer: savedBuffer });
      editor2.setEncoding(editor1.getEncoding());
      ({ pane: rightPane, created: createdRightPane } = rightOf(sourcePane));
      rightPane.addItem(editor2);
      sourcePane.activateItem(editor1);
      rightPane.activateItem(editor2);
    } catch (error) {
      if (editor2 != null && !editor2.isDestroyed()) editor2.destroy();
      if (createdRightPane && rightPane?.getItems().length === 0) rightPane.destroy();
      throw error;
    }

    return {
      editor1,
      editor2,
      createdEditor2: true,
      ownedPane2: createdRightPane ? rightPane : null,
      editor2Encoding: editor1.getEncoding(),
    };
  },

  _preserveEditorOnDisable(editor) {
    preserveEditor(this.activeEditors, editor);
  },

  _preservePendingEditor(editor) {
    preserveEditor(this.pendingDiffRequest?.editors, editor);
  },

  // Gets editors for git diff - current file on left, HEAD on right
  async _getEditorsForGitDiff(filePath, gitHeadText, request, targetEditor = null) {
    request.source ??= targetEditor
      ? captureTarget(targetEditor)
      : await openComparisonTarget(filePath, { split: "left" });
    if (!request.source) return null;
    const {
      editor: editor1,
      pane: editor1Pane,
      created: createdEditor1,
      ownedPane: ownedPane1,
    } = request.source;
    if (!this._isCurrentDiffRequest(request)) {
      return {
        editor1,
        editor2: null,
        cleanupEditor1: createdEditor1,
        ownedPane1,
      };
    }
    if (editor1Pane == null) {
      if (createdEditor1) editor1.destroy();
      throw new Error("The file did not open in a workspace pane.");
    }
    let editor2 = null;
    let rightPane = null;
    let createdRightPane = false;

    try {
      editor1Pane.activateItem(editor1);
      editor2 = lumine.workspace.buildTextEditor({ autoHeight: false });
      // Normalize line endings to match editor1
      const BufferExtender = require("./buffer-extender");
      const buffer1LineEnding = new BufferExtender(editor1.getBuffer()).getLineEnding();
      if (["\n", "\r\n", "\r"].includes(buffer1LineEnding)) {
        editor2.getBuffer().setPreferredLineEnding(buffer1LineEnding);
      }
      editor2.setTextInBufferRange(editor2.getBuffer().getRange(), gitHeadText);

      // Set grammar to match the original file (after text is set)
      const grammar = editor1.getGrammar();
      if (grammar && grammar.scopeName) {
        lumine.grammars.assignLanguageMode(editor2.getBuffer(), grammar.scopeName);
      }

      // Add to pane to the right
      const sourcePane = lumine.workspace.paneForItem(editor1);
      if (sourcePane == null) throw new Error("The file is no longer open in a workspace pane.");
      ({ pane: rightPane, created: createdRightPane } = rightOf(sourcePane));
      rightPane.addItem(editor2);
      rightPane.activateItem(editor2);

      return {
        editor1,
        editor2,
        createdEditor2: true,
        ownedPane2: createdRightPane ? rightPane : null,
        cleanupEditor1: createdEditor1,
        ownedPane1,
      };
    } catch (error) {
      if (editor2 != null) editor2.destroy();
      if (createdRightPane && rightPane?.getItems().length === 0) rightPane.destroy();
      if (createdEditor1 && request.source.unchanged())
        this._destroyCreatedEditor(editor1, ownedPane1);
      throw error;
    }
  },

  // called by "Disable" command
  // removes diff and sync scroll, disposes of subscriptions
  disable() {
    this.diffRequestId++;
    this._cancelPendingDiffRequest();
    this._closeComparisonWorker();
    this._disableActiveDiff();
  },

  _disableActiveDiff() {
    this._cancelDiffComputation();
    this.isEnabled = false;
    lumine.commands.invalidateAvailability();

    // remove listeners
    if (this.editorSubscriptions != null) {
      this.editorSubscriptions.dispose();
      this.editorSubscriptions = null;
    }
    if (this.contextMenuSubscriptions != null) {
      this.contextMenuSubscriptions.dispose();
      this.contextMenuSubscriptions = null;
    }
    if (this.lineEndingSubscription != null) {
      this.lineEndingSubscription.dispose();
      this.lineEndingSubscription = null;
    }

    if (this.diffView != null) {
      // Remove center line elements before cleanup
      this._removeCenterLineElements();

      const editor1 =
        this.diffView._editorDiffExtender1 != null
          ? this.diffView._editorDiffExtender1.getEditor()
          : null;
      const editor2 =
        this.diffView._editorDiffExtender2 != null
          ? this.diffView._editorDiffExtender2.getEditor()
          : null;

      const editors = this.activeEditors;
      this._releaseComparisonEditor(
        editor1,
        editors?.createdEditor1,
        editors?.ownedPane1,
        editors?.source,
        this.originalEditor1SoftWrap,
      );
      this._releaseComparisonEditor(
        editor2,
        editors?.createdEditor2,
        editors?.ownedPane2,
        editors?.target,
        this.originalEditor2SoftWrap,
      );
      this.diffView.destroy();
      this.diffView = null;
    }

    // remove views
    if (this.footerView != null) {
      this.footerView.destroy();
      this.footerView = null;
    }

    if (this.syncScroll != null) {
      this.syncScroll.dispose();
      this.syncScroll = null;
    }

    // auto hide tree view while diffing #82
    const hideDocks =
      this.options.hideDocks != null ? this.options.hideDocks : this._getConfig("hideDocks");
    if (hideDocks) {
      if (this.docksToReopen.left) {
        lumine.workspace.getLeftDock().show();
      }
      if (this.docksToReopen.right) {
        lumine.workspace.getRightDock().show();
      }
      if (this.docksToReopen.bottom) {
        lumine.workspace.getBottomDock().show();
      }
    }

    // reset all variables
    this.docksToReopen = { left: false, right: false, bottom: false };
    this.activeEditors = null;
    this.originalEditor1SoftWrap = null;
    this.originalEditor2SoftWrap = null;
    this.options = {};
    // Clear scroll-map layers
    this._updateScrollMapLayers();
  },

  // called by "ignore whitespace toggle" command
  toggleIgnoreWhitespace() {
    // if ignoreWhitespace is not being overridden
    if (this.options.ignoreWhitespace == null) {
      const ignoreWhitespace = this._getConfig("ignoreWhitespace");
      this._setConfig("ignoreWhitespace", !ignoreWhitespace);
      if (this.footerView != null) {
        this.footerView.setIgnoreWhitespace(!ignoreWhitespace);
      }
    }
  },

  // called by "auto diff toggle" command
  toggleAutoDiff() {
    // if autoDiff is not being overridden
    if (this.options.autoDiff == null) {
      const autoDiff = this._getConfig("autoDiff");
      this._setConfig("autoDiff", !autoDiff);
      if (this.footerView != null) {
        this.footerView.setAutoDiff(!autoDiff);
      }
    }
  },

  // called by "toggle soft-wrap" command
  toggleSoftWrap() {
    if (this.isEnabled && this.diffView != null) {
      const editor1 =
        this.diffView._editorDiffExtender1 != null
          ? this.diffView._editorDiffExtender1.getEditor()
          : null;
      const editor2 =
        this.diffView._editorDiffExtender2 != null
          ? this.diffView._editorDiffExtender2.getEditor()
          : null;
      if (editor1 != null || editor2 != null) {
        const isSoftWrapped =
          (editor1 != null && editor1.isSoftWrapped()) ||
          (editor2 != null && editor2.isSoftWrapped());
        const newValue = !isSoftWrapped;
        if (editor1 != null) {
          editor1.setSoftWrapped(newValue);
        }
        if (editor2 != null) {
          editor2.setSoftWrapped(newValue);
        }
        if (this.footerView != null) {
          this.footerView.setSoftWrap(newValue);
        }
      }
    }
  },

  // called by "equalize widths" command
  equalizeWidths() {
    if (this.isEnabled && this.diffView != null) {
      const editor1 =
        this.diffView._editorDiffExtender1 != null
          ? this.diffView._editorDiffExtender1.getEditor()
          : null;
      const editor2 =
        this.diffView._editorDiffExtender2 != null
          ? this.diffView._editorDiffExtender2.getEditor()
          : null;
      if (editor1 != null && editor2 != null) {
        const pane1 = lumine.workspace.paneForItem(editor1);
        const pane2 = lumine.workspace.paneForItem(editor2);
        // Through the model rather than the element's style: the pane writes
        // its own flex-grow from the model, so a style set behind its back
        // holds only until the next thing that asks the model — a divider
        // drag, a deserialized layout — and the panes spring back.
        if (pane1 != null && pane2 != null && pane1 !== pane2) {
          pane1.setFlexScale(1);
          pane2.setFlexScale(1);
        }
      }
    }
  },

  // called by "toggle center line" command
  toggleCenterLine() {
    if (this.isEnabled && this.diffView != null) {
      const isEnabled = this.centerLineElements.length > 0;
      if (isEnabled) {
        this._removeCenterLineElements();
        if (this.footerView != null) {
          this.footerView.setCenterLine(false);
        }
      } else {
        this._addCenterLineElement();
        if (this.footerView != null) {
          this.footerView.setCenterLine(true);
        }
      }
    }
  },

  _getCenterContainer(document = lumine.workspace.getMainWindow().getDocument()) {
    return document.querySelector(
      "lumine-workspace lumine-pane-container:not(lumine-dock lumine-pane-container)",
    );
  },

  _addCenterLineElement() {
    this.centerLineLeases = new CompositeDisposable();
    this.centerLineLeases.add(
      lumine.workspace.observeWindows((window) => {
        const root = window.getElement(),
          document = window.getDocument();
        if (!root || !document) return;
        const element = document.createElement("div");
        element.className = "diff-view-center-line";
        root.appendChild(element);
        this.centerLineElements.push(element);
        element.addEventListener("mousedown", (event) => this._onCenterLineDragStart(event));
        const observer = new document.defaultView.ResizeObserver(() =>
          this._updateCenterLinePositions(),
        );
        const container = this._getCenterContainer(document);
        if (container) observer.observe(container);
        const lease = new CompositeDisposable(
          new Disposable(() => {
            if (this._centerLineDragElement === element) this._centerLineDragCleanup();
            observer.disconnect();
            element.remove();
            const index = this.centerLineElements.indexOf(element);
            if (index >= 0) this.centerLineElements.splice(index, 1);
          }),
          window.onWillDestroy(() => {
            this.centerLineLeases.remove(lease);
            lease.dispose();
          }),
        );
        this.centerLineLeases.add(lease);
        this._updateCenterLinePositions();
      }),
    );
  },

  _updateCenterLinePositions(source, bounds) {
    for (const element of this.centerLineElements) {
      const rect =
        element.ownerDocument === source
          ? bounds
          : this._getCenterContainer(element.ownerDocument)?.getBoundingClientRect();
      if (!rect) continue;
      element.style.top = `${rect.top + rect.height * this.centerLinePosition}px`;
      element.style.left = `${rect.left}px`;
      element.style.right = `${element.ownerDocument.defaultView.innerWidth - rect.right}px`;
    }
  },

  _removeCenterLineElements() {
    this.centerLineLeases?.dispose();
    this.centerLineLeases = null;
    this._centerLineDragCleanup?.();
    for (const el of this.centerLineElements) {
      if (el.parentNode != null) {
        el.parentNode.removeChild(el);
      }
    }
    this.centerLineElements = [];
  },

  _onCenterLineDragStart(event) {
    if (event.button !== 0) return;
    const element = event.currentTarget;
    if (!element.isConnected || !this.centerLineElements.includes(element)) return;
    event.preventDefault();
    event.stopPropagation();
    this._centerLineDragCleanup?.();
    const document = element.ownerDocument;
    const owner = document.defaultView;
    const controller = new owner.AbortController();
    const frame = new AnimationFrame();
    const cleanup = () => {
      if (this._centerLineDragCleanup !== cleanup) return;
      this._centerLineDragCleanup = null;
      this._centerLineDragElement = null;
      frame.dispose();
      controller.abort();
    };
    this._centerLineDragCleanup = cleanup;
    this._centerLineDragElement = element;

    const start = event.clientY;
    let position;
    const update = () => {
      if (!element.isConnected || element.ownerDocument !== document) return cleanup();
      const bounds = this._getCenterContainer(document)?.getBoundingClientRect();
      if (!(bounds?.height > 0)) return;
      const fraction = Math.max(0, Math.min(1, (position - bounds.top) / bounds.height));
      if (this.centerLinePosition === fraction) return;
      this.centerLinePosition = fraction;
      this._updateCenterLinePositions(document, bounds);
    };
    const options = { capture: true, passive: true, signal: controller.signal };
    document.addEventListener(
      "mousemove",
      (move) => {
        if (!(move.buttons & 1)) return cleanup();
        position = move.clientY;
        frame.schedule(owner, update);
      },
      options,
    );
    document.addEventListener(
      "mouseup",
      (release) => {
        if (release.button !== 0 && release.buttons & 1) return;
        cleanup();
        if (release.button !== 0) return;
        if (position == null && release.clientY === start) return;
        position = release.clientY;
        update();
      },
      options,
    );
    owner.addEventListener("blur", cleanup, { signal: controller.signal });
    document.addEventListener("pointercancel", cleanup, options);
  },

  // called by "Move to next diff" command
  nextDiff() {
    if (this.diffView != null) {
      let isSyncScrollEnabled = false;
      const scrollSyncType =
        this.options.scrollSyncType != null
          ? this.options.scrollSyncType
          : this._getConfig("scrollSyncType");
      if (scrollSyncType === "Vertical + Horizontal" || scrollSyncType === "Vertical") {
        isSyncScrollEnabled = true;
      }
      const selectedIndex = this.diffView.nextDiff(isSyncScrollEnabled);
      if (this.footerView != null && selectedIndex >= 0) {
        this.footerView.showSelectionCount(selectedIndex + 1);
      }
    }
  },

  // called by "Move to previous diff" command
  prevDiff() {
    if (this.diffView != null) {
      let isSyncScrollEnabled = false;
      const scrollSyncType =
        this.options.scrollSyncType != null
          ? this.options.scrollSyncType
          : this._getConfig("scrollSyncType");
      if (scrollSyncType === "Vertical + Horizontal" || scrollSyncType === "Vertical") {
        isSyncScrollEnabled = true;
      }
      const selectedIndex = this.diffView.prevDiff(isSyncScrollEnabled);
      if (this.footerView != null && selectedIndex >= 0) {
        this.footerView.showSelectionCount(selectedIndex + 1);
      }
    }
  },

  // called by "Copy to right" command
  copyToRight() {
    if (this.diffView != null) {
      const result = this.diffView.copyToRight();
      if (this.footerView != null) {
        this.footerView.hideSelectionCount();
      }
      return this._settleCopy(result);
    }
  },

  // called by "Copy to left" command
  copyToLeft() {
    if (this.diffView != null) {
      const result = this.diffView.copyToLeft();
      if (this.footerView != null) {
        this.footerView.hideSelectionCount();
      }
      return this._settleCopy(result);
    }
  },

  _settleCopy(result) {
    if (!result?.then) return result;
    return result.catch((error) => {
      if (error.name !== "AbortError" && error.code !== "ERR_STALE_EDIT")
        this._reportDiffError(error);
      return false;
    });
  },

  // called by the commands enable/toggle to do initial diff
  // sets up subscriptions for auto diff and disabling when a pane is destroyed
  // event is an optional argument of a file path to diff with current
  // editorsPromise is an optional argument of a promise that returns with 2 editors
  // options is an optional argument with optional properties that are used to override user's settings
  diffPanes(event, editorsPromise, options = {}) {
    const hasExplicitEditors = editorsPromise != null;
    let fileTarget = null;

    if (!hasExplicitEditors) {
      try {
        fileTarget = this._getExplicitFileTarget(event?.target);
      } catch (error) {
        this._reportDiffError(error);
        return Promise.resolve(null);
      }
    }

    const targetEditor = fileTarget?.editor;
    const filePath = fileTarget?.path;
    if (fileTarget && !filePath && !targetEditor) return Promise.resolve(null);

    const activeEditor = lumine.workspace.getCenter().getActiveTextEditor();
    const editorToCompare = !filePath || targetEditor !== activeEditor ? targetEditor : null;
    const allowGitFallback =
      !hasExplicitEditors &&
      (!fileTarget ||
        (filePath != null && !editorToCompare && filePath === activeEditor?.getPath()));
    const request = {
      id: ++this.diffRequestId,
      options,
      allowGitFallback,
    };
    if (targetEditor != null) {
      this._preservePendingEditor(targetEditor);
      this._preserveEditorOnDisable(targetEditor);
    }
    if (fileTarget && activeEditor != null) {
      this._preservePendingEditor(activeEditor);
      this._preserveEditorOnDisable(activeEditor);
    }
    this._cancelPendingDiffRequest();
    this._disableActiveDiff();

    if (!hasExplicitEditors) {
      try {
        if (fileTarget) {
          editorsPromise = this._getEditorsForDiffWithActive(
            { path: filePath, editorToCompare, activeEditor },
            request,
          );
        } else {
          editorsPromise = this._getEditorsForQuickDiff();
        }
      } catch (error) {
        editorsPromise = Promise.reject(error);
      }
    }

    return this._runDiffRequest(request, editorsPromise);
  },

  async _runDiffRequest(request, editorsPromise) {
    request.abortController ??= new AbortController();
    let editors = null;
    let prepared = null;
    let stateAdopted = false;
    let cleanupPerformed = false;
    let committed = false;
    if (editorsPromise != null && typeof editorsPromise.then !== "function") {
      bindEditors(request, editorsPromise);
    }
    this.pendingDiffRequest = request;

    try {
      editors = await Promise.resolve(editorsPromise);
      if (request.editors !== editors) bindEditors(request, editors);
      if (editors == null) return null;
      if (!this._isCurrentDiffRequest(request) || this._editorsAreDestroyed(editors)) return null;
      const loadedRuntime = await this.loadRuntime();
      if (!this._isCurrentDiffRequest(request) || this._editorsAreDestroyed(editors)) return null;
      runtime = loadedRuntime;
      if (editors.editor2Encoding != null) {
        editors.editor2.setEncoding(editors.editor2Encoding);
      }

      prepared = await this._setupVisibleEditors(editors, request);
      if (!this._isCurrentDiffRequest(request) || this._editorsAreDestroyed(editors)) return null;

      this.options = request.options;
      if (request.gitRepository) editors.gitRepository = request.gitRepository;
      this.activeEditors = editors;
      this.originalEditor1SoftWrap = prepared.originalEditor1SoftWrap;
      this.originalEditor2SoftWrap = prepared.originalEditor2SoftWrap;
      this.lineEndingSubscription = prepared.lineEndingSubscription;
      prepared.lineEndingSubscription = null;
      stateAdopted = true;

      this.diffView = new runtime.DiffView(editors, () => this.syncScroll?.syncPositions());

      // add listeners
      this._setupEditorSubscriptions(editors);

      // add the bottom UI panel
      if (this.footerView == null) {
        const ignoreWhitespace =
          this.options.ignoreWhitespace != null
            ? this.options.ignoreWhitespace
            : this._getConfig("ignoreWhitespace");
        const autoDiff =
          this.options.autoDiff != null ? this.options.autoDiff : this._getConfig("autoDiff");
        const softWrapEnabled =
          (editors.editor1 != null && editors.editor1.isSoftWrapped()) ||
          (editors.editor2 != null && editors.editor2.isSoftWrapped());
        this.footerView = new runtime.FooterView(
          ignoreWhitespace,
          this.options.ignoreWhitespace != null,
          autoDiff,
          this.options.autoDiff != null,
          softWrapEnabled,
        );
        this.footerView.createPanel();
      }
      this.footerView.show();

      // auto hide tree view while diffing #82
      const hideDocks =
        this.options.hideDocks != null ? this.options.hideDocks : this._getConfig("hideDocks");
      if (hideDocks) {
        this.docksToReopen.left = lumine.workspace.getLeftDock().isVisible();
        this.docksToReopen.right = lumine.workspace.getRightDock().isVisible();
        this.docksToReopen.bottom = lumine.workspace.getBottomDock().isVisible();
        lumine.workspace.getLeftDock().hide();
        lumine.workspace.getRightDock().hide();
        lumine.workspace.getBottomDock().hide();
      }

      // add context menu items for active diff (shows diff commands in editor context menu)
      this.contextMenuSubscriptions = new CompositeDisposable();
      this.contextMenuSubscriptions.add(
        lumine.contextMenu.add({
          "lumine-text-editor.diff-view:not([mini])": [
            {
              label: "Diff View",
              id: "diff-view:editor-context",
              group: "views",
              order: 20,
              submenu: [
                { label: "Move to Next Diff", command: "diff-view:next-diff" },
                { label: "Move to Previous Diff", command: "diff-view:prev-diff" },
                { type: "separator" },
                { label: "Copy to Right", command: "diff-view:copy-to-right" },
                { label: "Copy to Left", command: "diff-view:copy-to-left" },
                { type: "separator" },
                { label: "Toggle Ignore Whitespace", command: "diff-view:set-ignore-whitespace" },
              ],
            },
          ],
        }),
      );
      committed = true;
      request.committed = true;

      // Always compute the initial state. In particular, Git fallback inserts
      // its text before the change subscriptions exist, and autoDiff may be off.
      await this.updateDiff(editors);
      if (!this._isCurrentDiffRequest(request)) return null;
      return editors;
    } catch (error) {
      if (this._isCurrentDiffRequest(request)) {
        if (stateAdopted && this.diffView != null) {
          this._disableActiveDiff();
          cleanupPerformed = true;
        }
        this._reportDiffError(error);
      }
      return null;
    } finally {
      if (!committed && !cleanupPerformed && !request.resourcesCleaned) {
        prepared ??= request.prepared;
        this._cleanUpPreparedEditors(editors, prepared);
        this._cleanUpCreatedEditors(editors);
        if (stateAdopted && this._isCurrentDiffRequest(request)) {
          if (this.lineEndingSubscription != null) {
            this.lineEndingSubscription.dispose();
          }
          this.lineEndingSubscription = null;
          this.activeEditors = null;
          this.originalEditor1SoftWrap = null;
          this.originalEditor2SoftWrap = null;
          this.options = {};
        }
      }
      this._finishDiffRequest(request);
    }
  },

  _cancelPendingDiffRequest() {
    const request = this.pendingDiffRequest;
    this.pendingDiffRequest = null;
    request?.abortController?.abort();
    this._finishDiffRequest(request);
    if (request == null || request.committed || request.resourcesCleaned) return;

    request.cancelled = true;
    if (request.editors != null) {
      this._cleanUpPreparedEditors(request.editors, request.prepared);
      this._cleanUpCreatedEditors(request.editors);
      request.resourcesCleaned = true;
    }
  },

  _finishDiffRequest(request) {
    request?.gitReadSubscriptions?.dispose();
    if (request) request.gitReadSubscriptions = null;
    if (this.pendingDiffRequest === request) this.pendingDiffRequest = null;
  },

  loadRuntime() {
    return runtimeLoader.load();
  },

  _isCurrentDiffRequest(request) {
    return (
      request.id === this.diffRequestId &&
      !request.cancelled &&
      !request.abortController?.signal.aborted &&
      (!request.source || request.source.isCurrent()) &&
      (!request.target || request.target.isCurrent())
    );
  },

  _editorsAreDestroyed(editors) {
    return editors.editor1?.isDestroyed?.() || editors.editor2?.isDestroyed?.();
  },

  _reportDiffError(error) {
    lumine.notifications.addError("Diff View", {
      detail: error?.message || String(error),
      persistent: true,
      icon: "diff",
    });
  },

  _canAutomaticallyDiff(editors) {
    return Boolean(
      editors?.editor1 &&
      editors?.editor2 &&
      !this._editorsAreDestroyed(editors) &&
      editors.editor1.getGrammar() !== lumine.grammars.nullGrammar &&
      editors.editor2.getGrammar() !== lumine.grammars.nullGrammar,
    );
  },

  _pauseAutomaticDiff() {
    if (this.automaticDiffPaused) return;
    this.automaticDiffPaused = true;
    this._clearComparison();
  },

  _clearComparison(tooLarge = false) {
    const view = this.diffView;
    const updateId = this.diffUpdateId;
    const syncScroll = this.syncScroll;
    this.syncScroll = null;
    view?.clearDiff();
    syncScroll?.dispose();
    if (this.diffView !== view || this.diffUpdateId !== updateId) return;
    if (tooLarge) this.footerView?.setTooManyDifferences();
    else this.footerView?.setNumDifferences(0);
    this.footerView?.hideSelectionCount();
    while (this.splitDiffResolves?.length)
      this.splitDiffResolves.pop()(view?.getMarkerLayers() ?? {});
    this._updateScrollMapLayers();
  },

  _cancelDiffComputation() {
    clearTimeout(this.scheduledDiff?.timer);
    this.scheduledDiff = null;
    const previous = this.diffComputation;
    this.diffComputation = null;
    previous?.abort();
  },

  _closeComparisonWorker() {
    this.comparisonWorker?.close();
    this.comparisonWorker = null;
  },

  _requestWorkerComparison(request, signal) {
    if (!this.comparisonWorker || this.comparisonWorker.closed) {
      const ComparisonWorkerClient = require("./comparison-worker-client");
      this.comparisonWorker = new ComparisonWorkerClient();
    }
    return this.comparisonWorker.request(request, signal);
  },

  _runDiffComputation(buffers, current, run) {
    const controller = new AbortController();
    const subscriptions = new CompositeDisposable();
    const abort = () => controller.abort();
    const computation = { abort, current: () => !controller.signal.aborted && current() };
    this.diffComputation = computation;
    for (const buffer of new Set(buffers)) {
      subscriptions.add(buffer.onDidChange(abort), buffer.onDidChangeLanguageMode(abort));
    }
    const finish = () => {
      subscriptions.dispose();
      if (this.diffComputation === computation) this.diffComputation = null;
    };
    let result;
    try {
      result = run(controller.signal);
    } catch (error) {
      finish();
      throw error;
    }
    if (!result) return finish();
    return result
      .catch((error) => {
        if (error.name !== "AbortError" && current()) this._reportDiffError(error);
      })
      .finally(finish);
  },

  // Explicit comparisons may read None. Automatic change/config work may not.
  updateDiff(editors, { automatic = false } = {}) {
    if (automatic && (!this.isEnabled || !this.diffView)) return;
    const updateId = ++this.diffUpdateId;
    this._cancelDiffComputation();
    if (automatic && !this._canAutomaticallyDiff(editors)) {
      this._pauseAutomaticDiff();
      return;
    }
    const view = this.diffView;
    const buffers = [editors.editor1.getBuffer(), editors.editor2.getBuffer()];
    const modes = buffers.map((buffer) => buffer.getLanguageMode());
    const revisions = buffers.map((buffer) => buffer.getTextRevision());
    const sameComparison = () => this.diffView === view && this.diffUpdateId === updateId;
    const current = () =>
      sameComparison() &&
      !this._editorsAreDestroyed(editors) &&
      (!automatic || this._canAutomaticallyDiff(editors)) &&
      buffers.every(
        (buffer, index) =>
          buffer.getLanguageMode() === modes[index] &&
          buffer.getTextRevision() === revisions[index],
      );
    this.automaticDiffPaused = false;
    this.isEnabled = true;

    // force softwrap to be off if it somehow turned back on #143
    const turnOffSoftWrap =
      this.options.turnOffSoftWrap != null
        ? this.options.turnOffSoftWrap
        : this._getConfig("turnOffSoftWrap");
    if (turnOffSoftWrap) {
      if (editors.editor1.isSoftWrapped()) {
        editors.editor1.setSoftWrapped(false);
      }
      if (editors.editor2.isSoftWrapped()) {
        editors.editor2.setSoftWrapped(false);
      }
    }
    if (!current()) return;

    const ignoreWhitespace =
      this.options.ignoreWhitespace != null
        ? this.options.ignoreWhitespace
        : this._getConfig("ignoreWhitespace");

    const computeTimeout =
      this.options.computeTimeout != null
        ? this.options.computeTimeout
        : this._getConfig("computeTimeout");
    const deadline = computeTimeout > 0 ? Date.now() + computeTimeout : Infinity;
    const { computeSourceDiff, small } = require("./compute-source-diff");
    const {
      compareNormalized,
      normalizeText,
      unambiguous,
      missingGit,
      orderedChunks,
    } = require("./compute-diff");
    const sources = buffers.map((buffer) => buffer.getTextSnapshot());
    if (!current()) return;
    const publish = (computedDiff, signal) => {
      const comparisonIsCurrent = () => !signal.aborted && current();
      if (!comparisonIsCurrent()) return;
      if (computedDiff == null) return this._reportDiffTooLarge(computeTimeout);
      const words = this._resumeUpdateDiff(editors, computedDiff, deadline, comparisonIsCurrent);
      if (comparisonIsCurrent()) {
        view.automaticallyCompared = automatic;
        lumine.commands.invalidateAvailability();
      }
      if (!words || (!words.pending.length && !words.deferred.length)) return;
      return Promise.resolve().then(async () => {
        if (words.pending.length) await view.finishWordRows(words, comparisonIsCurrent);
        const jobs = words.deferred;
        if (!jobs.length || !comparisonIsCurrent()) return;
        const remaining = deadline - Date.now();
        if (remaining <= 0) return;
        const results = await this._requestWorkerComparison(
          {
            type: "words",
            pairs: jobs.map(({ pair }) => pair),
            ignoreWhitespace,
            timeout: Number.isFinite(remaining) ? remaining : 0,
          },
          signal,
        );
        await view.applyWordDiffs(jobs, results, comparisonIsCurrent);
      });
    };
    const sourceBacked = sources.some((source) => !small(source) || source.hasLoneCarriageReturn);
    let left, right, preparedLines;
    if (!sourceBacked) {
      left = editors.editor1.getText();
      if (!current()) return;
      right = editors.editor2.getText();
      if (!current()) return;
      // Limit both input work and the edit-distance search. The full user
      // timeout belongs to the worker when this quick attempt cannot finish.
      if (sources.every((source) => source.length <= 32768 && source.lineCount <= 512)) {
        const inlineTimeout = computeTimeout > 0 ? Math.min(4, computeTimeout) : 4;
        const result = runtime.computeDiff(left, right, ignoreWhitespace, inlineTimeout, 16);
        if (!current()) return;
        if (
          result &&
          unambiguous(
            result,
            normalizeText(left, ignoreWhitespace),
            normalizeText(right, ignoreWhitespace),
          )
        ) {
          return this._runDiffComputation(buffers, current, (signal) => publish(result, signal));
        }
      } else if (
        deadline - Date.now() >= 4 &&
        sources.every((source) => source.length <= INLINE_UNITS && source.lineCount <= INLINE_ROWS)
      ) {
        // A single linear pass is cheaper than starting a worker for a
        // modest file. Never run the edit-distance search at this size.
        preparedLines = [
          normalizeText(left, ignoreWhitespace),
          normalizeText(right, ignoreWhitespace),
        ];
        const chunks = orderedChunks(...preparedLines);
        if (!current()) return;
        if (chunks && Date.now() < deadline) {
          return this._runDiffComputation(buffers, current, (signal) =>
            publish({ chunks }, signal),
          );
        }
      }
    }

    // Keep the previous frame and its scroll link intact while Git works.
    // Brief refreshes should not swap the count for a spinner and back.
    const refreshing = view._comparedRevisions != null;
    if (!refreshing) this.footerView?.setPending();
    if (!current()) return;
    return this._runDiffComputation(buffers, current, async (signal) => {
      if (!current() || signal.aborted) return;
      const indicator =
        refreshing &&
        setTimeout(() => {
          if (current() && !signal.aborted) this.footerView?.setRefreshing(true);
        }, 200);
      let result;
      let complete = false;
      try {
        const path = editors.editor1.getPath() || editors.editor2.getPath();
        const repository =
          editors.gitRepository && !editors.gitRepository.isDestroyed?.()
            ? editors.gitRepository
            : path && lumine.repositories.getForPath(path);
        const options = { repository, reverse: Boolean(editors.gitRepository), signal };
        if (sourceBacked) {
          result = await computeSourceDiff(
            sources[0],
            sources[1],
            ignoreWhitespace,
            computeTimeout,
            () => !signal.aborted && current(),
            options,
          );
        } else {
          const remaining = deadline - Date.now();
          if (remaining > 0) {
            const response =
              preparedLines ??
              (await this._requestWorkerComparison(
                {
                  type: "lines",
                  left,
                  right,
                  ignoreWhitespace,
                  timeout: Number.isFinite(remaining) ? remaining : 0,
                },
                signal,
              ));
            if (signal.aborted || !current()) return;
            const remainingMs = deadline - Date.now();
            if (remainingMs > 0 && response.chunks) {
              result = response;
            } else if (remainingMs > 0) {
              result = await compareNormalized(response[0], response[1], {
                ...options,
                timeoutMs: Number.isFinite(remainingMs) ? remainingMs : 0,
              });
            }
          }
        }
        complete = current() && !signal.aborted;
      } catch (error) {
        if (!sourceBacked && !editors.gitRepository && missingGit(error)) {
          // Comparing ordinary files must still work without a Git executable.
          const remaining = deadline - Date.now();
          if (remaining > 0 && current() && !signal.aborted) {
            result = await this._requestWorkerComparison(
              {
                type: "local",
                left,
                right,
                ignoreWhitespace,
                timeout: Number.isFinite(remaining) ? remaining : 0,
              },
              signal,
            );
          }
        } else if (error.code !== "ERR_GIT_LINE_DIFF_TOO_LARGE") throw error;
        complete = current() && !signal.aborted;
      } finally {
        if (indicator) clearTimeout(indicator);
        if (!complete && sameComparison()) {
          if (!signal.aborted) this._clearComparison();
          else if (refreshing) this.footerView?.setRefreshing(false);
          else this.footerView?.setNumDifferences(0);
        }
      }
      if (complete) return publish(result, signal);
    });
  },

  // the diff ran out of budget before it finished; say why nothing was drawn
  _reportDiffTooLarge(computeTimeout) {
    this._clearComparison(true);

    const muteNotifications =
      this.options.muteNotifications != null
        ? this.options.muteNotifications
        : this._getConfig("muteNotifications");
    if (!muteNotifications) {
      lumine.notifications.addWarning("Diff View", {
        detail:
          "The files differ too much to diff within " +
          computeTimeout +
          "ms. Raise the Compute Timeout setting to allow a slower diff.",
        persistent: false,
        icon: "diff",
      });
    }
  },

  // resumes once the diff has been computed
  _resumeUpdateDiff(editors, computedDiff, deadline, current = () => true) {
    if (this.diffView == null || !current()) {
      return;
    }

    const scrollSyncType = this.options.scrollSyncType ?? this._getConfig("scrollSyncType");
    const horizontal = scrollSyncType === "Vertical + Horizontal";
    const syncEnabled = horizontal || scrollSyncType === "Vertical";
    if (
      this.syncScroll &&
      (!syncEnabled || !this.syncScroll.matches(editors.editor1, editors.editor2, horizontal))
    ) {
      const previous = this.syncScroll;
      this.syncScroll = null;
      previous.dispose();
    }
    if (!current()) return;
    if (!this.diffView.retainSelection(computedDiff.chunks)) {
      this.diffView.resetSelection();
      this.footerView?.hideSelectionCount();
    }
    if (!current()) return;

    // grab the settings for the diff
    const addedColorSide =
      this.options.addedColorSide != null
        ? this.options.addedColorSide
        : this._getConfig("addedColorSide");
    const diffWords =
      this.options.diffWords != null ? this.options.diffWords : this._getConfig("diffWords");
    const ignoreWhitespace =
      this.options.ignoreWhitespace != null
        ? this.options.ignoreWhitespace
        : this._getConfig("ignoreWhitespace");
    const words = this.diffView.displayDiff(
      computedDiff,
      addedColorSide,
      diffWords && !computedDiff.grouped,
      ignoreWhitespace,
      deadline,
    );
    if (!current()) {
      if (!this._canAutomaticallyDiff(editors)) {
        this.automaticDiffPaused = false;
        this._pauseAutomaticDiff();
      }
      return;
    }

    // give the marker layers to those registered with the service
    while (this.splitDiffResolves && this.splitDiffResolves.length) {
      this.splitDiffResolves.pop()(this.diffView.getMarkerLayers());
    }

    if (this.footerView != null) {
      this.footerView.setNumDifferences(this.diffView.getNumDifferences());
      if (computedDiff.grouped) this.footerView.setGroupedDifferences();
    }

    if (syncEnabled && !this.syncScroll) {
      const syncScroll = new runtime.SyncScroll(editors.editor1, editors.editor2, horizontal);
      if (!current()) {
        syncScroll.dispose();
        return;
      }
      this.syncScroll = syncScroll;
      syncScroll.syncPositions();
      if (!current()) return;
    }

    // Update scroll-map layers with diff positions
    this._updateScrollMapLayers();
    return words;
  },

  // Gets the first two visible editors found or creates them as needed.
  // Returns a Promise which yields a value of {editor1: TextEditor, editor2: TextEditor}
  _getEditorsForQuickDiff() {
    let editor1 = null;
    let editor2 = null;
    let createdEditor1 = false;
    let createdEditor2 = false;
    let ownedPane1 = null;
    let ownedPane2 = null;

    try {
      // try to find the first two editors
      const panes = lumine.workspace.getCenter().getPanes();
      for (const p of panes) {
        const activeItem = p.getActiveItem();
        if (lumine.workspace.isTextEditor(activeItem)) {
          if (editor1 === null) {
            editor1 = activeItem;
          } else if (editor2 === null) {
            editor2 = activeItem;
            break;
          }
        }
      }

      // auto open editor panes so we have two to diff with
      if (editor1 === null) {
        editor1 = lumine.workspace.buildTextEditor({ autoHeight: false });
        createdEditor1 = true;
        // add first editor to the first pane
        panes[0].addItem(editor1);
        panes[0].activateItem(editor1);
      }
      if (editor2 === null) {
        editor2 = lumine.workspace.buildTextEditor({ autoHeight: false });
        createdEditor2 = true;
        const rightPaneIndex = panes.indexOf(lumine.workspace.paneForItem(editor1)) + 1;
        if (panes[rightPaneIndex]) {
          // add second editor to existing pane to the right of first editor
          panes[rightPaneIndex].addItem(editor2);
          panes[rightPaneIndex].activateItem(editor2);
        } else {
          // no existing pane so split right
          ownedPane2 = lumine.workspace.paneForItem(editor1).splitRight({ items: [editor2] });
        }
        editor2
          .getBuffer()
          .setLanguageMode(
            lumine.grammars.languageModeForGrammarAndBuffer(
              editor1.getGrammar(),
              editor2.getBuffer(),
            ),
          );
      }

      return {
        editor1,
        editor2,
        createdEditor1,
        createdEditor2,
        ownedPane1,
        ownedPane2,
      };
    } catch (error) {
      if (createdEditor1) this._destroyCreatedEditor(editor1, ownedPane1);
      if (createdEditor2) this._destroyCreatedEditor(editor2, ownedPane2);
      throw error;
    }
  },

  // Gets the active editor and opens the specified file to the right of it
  // Returns a Promise which yields a value of {editor1: TextEditor, editor2: TextEditor}
  async _getEditorsForDiffWithActive(params, request) {
    const { editorToCompare, activeEditor } = params;

    if (activeEditor != null) {
      const editor1 = activeEditor;
      const sourcePane = lumine.workspace.paneForItem(editor1);
      if (sourcePane == null) {
        throw new Error("The active editor is no longer open in a workspace pane.");
      }
      request.source = captureTarget(editor1, sourcePane);
      const { pane: rightPane, created: createdRightPane } = rightOf(sourcePane);
      let openedEditor = null;
      let createdEditor2 = false;

      try {
        if (editorToCompare) {
          createdEditor2 = !rightPane.hasItem(editorToCompare);
          // A copy preserves the clicked view's selection when it needs another pane.
          openedEditor = createdEditor2 ? editorToCompare.copy() : editorToCompare;
          if (createdEditor2 && editorToCompare.isReadOnly()) openedEditor.setReadOnly(true);
          rightPane.activateItem(openedEditor, { activatePane: Boolean(params.path) });
          return {
            editor1,
            editor2: openedEditor,
            createdEditor2,
            ownedPane2: createdEditor2 && createdRightPane ? rightPane : null,
          };
        }
        if (params.path) {
          let filePath = params.path;
          if (editor1.getPath() === filePath) {
            // if diffing with itself, set filePath to null so an empty editor is
            // opened, which will cause a git diff
            filePath = null;
          }
          request.target = await openComparisonTarget(filePath, { pane: rightPane });
          if (!request.target) {
            if (createdRightPane && rightPane.getItems().length === 0) rightPane.destroy();
            if (this._isCurrentDiffRequest(request)) {
              lumine.notifications.addWarning("Diff View", {
                detail: "The selected file could not be opened for comparison.",
                persistent: false,
                icon: "diff",
              });
            }
            return null;
          }
          openedEditor = request.target.editor;
          createdEditor2 = request.target.created;
          const pair = {
            editor1,
            editor2: openedEditor,
            createdEditor2,
            ownedPane2: createdEditor2 && createdRightPane ? rightPane : null,
          };
          if (!this._isCurrentDiffRequest(request)) return pair;
          if (createdEditor2) {
            openedEditor
              .getBuffer()
              .setLanguageMode(
                lumine.grammars.languageModeForGrammarAndBuffer(
                  editor1.getGrammar(),
                  openedEditor.getBuffer(),
                ),
              );
          }
          rightPane.activateItem(openedEditor);
          rightPane.activate();
          return pair;
        }
      } catch (error) {
        if (
          openedEditor != null &&
          createdEditor2 &&
          (!request.target || request.target.unchanged())
        ) {
          this._destroyCreatedEditor(openedEditor, createdRightPane ? rightPane : null);
        } else if (createdRightPane && rightPane.getItems().length === 0) {
          rightPane.destroy();
        }
        throw error;
      }
    } else {
      const noActiveEditorMsg = "No active file found! (Try focusing a text editor)";
      lumine.notifications.addWarning("Diff View", {
        detail: noActiveEditorMsg,
        persistent: false,
        icon: "diff",
      });
      return null;
    }

    return null;
  },

  _cleanUpPreparedEditors(editors, prepared) {
    if (prepared?.lineEndingSubscription != null) {
      prepared.lineEndingSubscription.dispose();
      prepared.lineEndingSubscription = null;
    }
    if (editors == null || prepared == null) return;

    if (prepared.changedEditor1SoftWrap && !editors.editor1?.isDestroyed?.()) {
      editors.editor1.setSoftWrapped(prepared.originalEditor1SoftWrap);
    }
    if (prepared.changedEditor2SoftWrap && !editors.editor2?.isDestroyed?.()) {
      editors.editor2.setSoftWrapped(prepared.originalEditor2SoftWrap);
    }
  },

  _cleanUpCreatedEditors(editors) {
    if (editors == null) return;
    if (editors.cleanupEditor1 ?? editors.createdEditor1) {
      this._destroyCreatedEditor(editors.editor1, editors.ownedPane1, editors.source);
    }
    if (editors.cleanupEditor2 ?? editors.createdEditor2) {
      this._destroyCreatedEditor(editors.editor2, editors.ownedPane2, editors.target);
    }
  },

  _releaseComparisonEditor(editor, created, ownedPane, target, softWrap) {
    try {
      if (created) this._destroyCreatedEditor(editor, ownedPane, target);
      if (editor && !editor.isDestroyed() && softWrap != null) editor.setSoftWrapped(softWrap);
    } catch {
      /* editor may be destroyed */
    }
  },

  _destroyCreatedEditor(editor, ownedPane = null, target) {
    const release = editor != null && !editor.isDestroyed() && (!target || target.canRelease());
    const currentPane = release ? lumine.workspace.paneForItem(editor) : null;
    if (
      release &&
      ownedPane != null &&
      currentPane === ownedPane &&
      ownedPane.getItems().length === 1
    ) {
      ownedPane.destroy();
    } else if (release) {
      editor.destroy();
    }
    // Empty-pane ownership is independent of the snapshot's lifetime.
    if (
      ownedPane != null &&
      lumine.workspace.getCenter().getPanes().includes(ownedPane) &&
      ownedPane.getItems().length === 0
    ) {
      ownedPane.destroy();
    }
  },

  // sets up any editor listeners
  _setupEditorSubscriptions(editors) {
    if (this.editorSubscriptions != null) {
      this.editorSubscriptions.dispose();
    }
    this.editorSubscriptions = null;
    this.editorSubscriptions = new CompositeDisposable();
    const owner = this.editorSubscriptions;
    const view = this.diffView;
    const current = () => this.editorSubscriptions === owner && this.diffView === view;
    const updateAutomatically = () => {
      if (current()) this.updateDiff(editors, { automatic: true });
    };

    // add listeners
    const autoDiff =
      this.options.autoDiff != null ? this.options.autoDiff : this._getConfig("autoDiff");
    view.autoDiff = autoDiff;
    if (autoDiff) {
      let handled = false;
      const refresh = () => {
        // A timeout or error is also a completed attempt. The editor's
        // later stop event must not retry it or repeat its notification.
        handled = true;
        updateAutomatically();
      };
      // Share one trailing timer across the pair. Keep the editor's stop
      // signal for explicit flushes and cancel the timer on any newer request.
      const changed = (editor, { oldRange, newRange }) => {
        if (!current()) return;
        handled = false;
        const structural = oldRange.end.row !== newRange.end.row || this.scheduledDiff?.structural;
        clearTimeout(this.scheduledDiff?.timer);
        const request = (this.scheduledDiff = { structural, editor });
        const run = () => {
          if (this.scheduledDiff !== request || !current()) return;
          refresh();
        };
        // A copy or undo can fill an existing spacer. Refresh bounded
        // comparisons after the transaction and before the next paint.
        if (
          structural &&
          [editors.editor1, editors.editor2].every(
            (side) =>
              side.getLineCount() <= INLINE_ROWS && side.getBuffer().getLength() <= INLINE_UNITS,
          )
        ) {
          queueMicrotask(run);
        } else request.timer = setTimeout(run, AUTO_DIFF_DELAY_MS);
      };
      // Both buffers can finish their debounce while a comparison of these
      // exact revisions is still running. Edits and mode changes abort it.
      const stopped = (editor) => {
        if (handled) return;
        if (this.scheduledDiff && this.scheduledDiff.editor !== editor) return;
        // An explicit comparison can also run with None. A debounce from
        // before that request must not cancel it just because automatic
        // comparisons are disabled for the grammar.
        if (this.diffComputation?.current()) return;
        // The second stop event can arrive after a fast first comparison.
        if (view.automaticallyCompared && view._comparedRevisions && view._chunksFitBuffers())
          return;
        refresh();
      };
      for (const editor of [editors.editor1, editors.editor2]) {
        this.editorSubscriptions.add(
          editor.getBuffer().onDidChange((event) => changed(editor, event)),
          editor.onDidStopChanging(() => stopped(editor)),
        );
      }
    }
    const grammarChanged = () => {
      if (!current()) return;
      if (!this._canAutomaticallyDiff(editors) || autoDiff) updateAutomatically();
    };
    this.editorSubscriptions.add(
      editors.editor1.onDidChangeGrammar(grammarChanged),
      editors.editor2.onDidChangeGrammar(grammarChanged),
    );
    this.editorSubscriptions.add(
      editors.editor1.onDidDestroy(() => {
        this.disable();
      }),
    );
    this.editorSubscriptions.add(
      editors.editor2.onDidDestroy(() => {
        this.disable();
      }),
    );
    this.editorSubscriptions.add(
      lumine.config.onDidChange("git.diffAlgorithm", updateAutomatically),
      lumine.config.onDidChange("diff-view", (event) => {
        if (!current()) return;
        const changed = (key) => event.newValue[key] !== event.oldValue[key];
        if (changed("autoDiff")) this._setupEditorSubscriptions(editors);

        // update footer view ignore whitespace checkbox if setting has changed
        if (changed("ignoreWhitespace")) {
          if (this.footerView != null) {
            this.footerView.setIgnoreWhitespace(event.newValue.ignoreWhitespace);
          }
        }
        if (changed("autoDiff")) {
          if (this.footerView != null) {
            this.footerView.setAutoDiff(event.newValue.autoDiff);
          }
        }

        if (
          [
            "autoDiff",
            "ignoreWhitespace",
            "diffWords",
            "addedColorSide",
            "computeTimeout",
            "turnOffSoftWrap",
            "scrollSyncType",
          ].some(changed) &&
          this.diffView === view
        )
          this.updateDiff(editors, { automatic: true });
      }),
    );
    for (const editor of [editors.editor1, editors.editor2]) {
      this.editorSubscriptions.add(
        editor.onDidChangeCursorBufferPosition(
          ({ cursor, oldBufferPosition, newBufferPosition }) => {
            if (current()) view.handleCursorChange(cursor, oldBufferPosition, newBufferPosition);
          },
        ),
        editor.onDidAddCursor((cursor) => {
          if (current()) view.handleCursorChange(cursor, null, cursor.getBufferPosition());
        }),
        editor.onDidRemoveCursor((cursor) => {
          if (current()) view.handleCursorRemoved(cursor);
        }),
      );
    }
  },

  async _setupVisibleEditors(editors, request) {
    const BufferExtender = require("./buffer-extender");
    const buffer1LineEnding = new BufferExtender(editors.editor1.getBuffer()).getLineEnding();
    const prepared = {
      originalEditor1SoftWrap: editors.editor1.isSoftWrapped(),
      originalEditor2SoftWrap: editors.editor2.isSoftWrapped(),
      changedEditor1SoftWrap: false,
      changedEditor2SoftWrap: false,
      lineEndingSubscription: null,
    };
    request.prepared = prepared;

    if (editors.createdEditor2) {
      if (["\n", "\r\n", "\r"].includes(buffer1LineEnding)) {
        editors.editor2.getBuffer().setPreferredLineEnding(buffer1LineEnding);
      }
    }

    if (request.allowGitFallback) {
      await this._setupGitRepo(editors, request);
    }
    if (!this._isCurrentDiffRequest(request) || this._editorsAreDestroyed(editors)) {
      return prepared;
    }

    if (editors.createdEditor2) {
      // want to scroll a newly created editor to the first editor's position
      lumine.views.getView(editors.editor1).focus();
    }

    // unfold all lines so diffs properly align
    editors.editor1.unfoldAll();
    editors.editor2.unfoldAll();

    const muteNotifications =
      request.options.muteNotifications != null
        ? request.options.muteNotifications
        : this._getConfig("muteNotifications");
    const turnOffSoftWrap =
      request.options.turnOffSoftWrap != null
        ? request.options.turnOffSoftWrap
        : this._getConfig("turnOffSoftWrap");
    if (turnOffSoftWrap) {
      let shouldNotify = false;
      if (editors.editor1.isSoftWrapped()) {
        editors.editor1.setSoftWrapped(false);
        prepared.changedEditor1SoftWrap = true;
        shouldNotify = true;
      }
      if (editors.editor2.isSoftWrapped()) {
        editors.editor2.setSoftWrapped(false);
        prepared.changedEditor2SoftWrap = true;
        shouldNotify = true;
      }
      if (shouldNotify && !muteNotifications) {
        const softWrapMsg = "Soft wrap automatically disabled for this diff.";
        lumine.notifications.addInfo("Diff View", {
          detail: softWrapMsg,
          persistent: false,
          icon: "diff",
        });
      }
    }

    const buffer2LineEnding = new BufferExtender(editors.editor2.getBuffer()).getLineEnding();
    if (
      buffer2LineEnding !== "" &&
      buffer1LineEnding !== buffer2LineEnding &&
      editors.editor1.getLineCount() !== 1 &&
      editors.editor2.getLineCount() !== 1 &&
      !muteNotifications
    ) {
      // pop warning if the line endings differ and we haven't done anything about it
      const lineEndingMsg = "Warning: Line endings differ!";
      lumine.notifications.addWarning("Diff View", {
        detail: lineEndingMsg,
        persistent: false,
        icon: "diff",
      });
    }
    // Preserve the source line ending in any edits made after setup (#39).
    if (editors.createdEditor2 && ["\n", "\r\n", "\r"].includes(buffer1LineEnding)) {
      prepared.lineEndingSubscription = editors.editor2.onWillInsertText(() => {
        editors.editor2.getBuffer().setPreferredLineEnding(buffer1LineEnding);
      });
    }
    return prepared;
  },

  async _setupGitRepo(editors, request) {
    const editor1Path = editors.editor1.getPath();
    // Only populate a blank pane owned by this comparison. An empty file
    // or an existing untitled editor belongs to the user.
    if (
      editor1Path != null &&
      editors.createdEditor2 &&
      !editors.editor2.getPath() &&
      request.target.unchanged() &&
      editors.editor2.getLineCount() === 1 &&
      editors.editor2.getBuffer().getLength() === 0
    ) {
      const { repository, text: gitHeadText } = await this._readGitRevision(
        editor1Path,
        "HEAD",
        request,
        [editors.editor1, editors.editor2],
      );
      if (
        gitHeadText != null &&
        this._isCurrentDiffRequest(request) &&
        !this._editorsAreDestroyed(editors) &&
        editors.editor1.getPath() === editor1Path &&
        request.target.unchanged()
      ) {
        const target = request.target;
        editors.editor2.setTextInBufferRange(editors.editor2.getBuffer().getRange(), gitHeadText);
        // A synchronous change handler may also have edited or saved this tab.
        if (
          target.isCurrent() &&
          editors.editor2.getBuffer().getTextRevision() === target.textRevision + 1
        ) {
          request.target = editors.target = captureTarget(editors.editor2);
          request.gitRepository = repository;
        }
      }
    }
  },

  async _readGitRevision(filePath, revision, request, editors = []) {
    request.abortController ??= new AbortController();
    const { signal } = request.abortController;
    const subscriptions = (request.gitReadSubscriptions ??= new CompositeDisposable());
    let lease;
    const abort = () => request.abortController.abort();
    for (const editor of editors) {
      if (!editor) continue;
      subscriptions.add(editor.onDidDestroy(abort));
      if (editor.getPath() === filePath) {
        subscriptions.add(
          editor.onDidChangePath(() => {
            if (editor.getPath() !== filePath) abort();
          }),
        );
      }
    }
    try {
      const repository = await lumine.repositories.resolveForPath(filePath);
      signal.throwIfAborted();
      if (!repository) return { repository: null, text: null };
      lease = lumine.repositories.retain(repository, "diff-view-read");
      signal.throwIfAborted();
      const text = await repository.getFileAtRevision(filePath, revision, { signal });
      signal.throwIfAborted();
      return { repository, text };
    } finally {
      lease?.dispose();
    }
  },

  _getConfig(config) {
    return lumine.config.get(`diff-view.${config}`);
  },

  _setConfig(config, value) {
    lumine.config.set(`diff-view.${config}`, value);
  },

  // --- SERVICE API ---
  getMarkerLayers() {
    return new Promise((resolve) => {
      this.splitDiffResolves.push(resolve);
    });
  },

  diffEditors(editor1, editor2, options) {
    return this.diffPanes(null, Promise.resolve({ editor1, editor2 }), options);
  },

  /**
   * Provides the diff-view service: the control API plus the diff-data
   * surface used by scrollbar-marker integrations.
   * @returns {Object} Service object
   */
  provideDiffView() {
    return {
      getMarkerLayers: this.getMarkerLayers.bind(this.contextForService),
      diffEditors: this.diffEditors.bind(this.contextForService),
      disable: this.disable.bind(this.contextForService),
      getDiffView: () => {
        if (!this.diffView) {
          return null;
        }
        return {
          chunks: this.diffView._chunks,
          grouped: this.diffView._grouped === true,
          editor1: this.diffView._editorDiffExtender1?.getEditor(),
          editor2: this.diffView._editorDiffExtender2?.getEditor(),
          addedColorSide: this.diffView._addedColorSide,
        };
      },
      onDidUpdate: (callback) => {
        return this.emitter.on("did-update-diff", callback);
      },
    };
  },

  provideMarkerLayer() {
    return markerLayer.provideMarkerLayer();
  },

  markerLayer,

  // Update scroll-map layers when diff changes
  _updateScrollMapLayers() {
    const data = this.diffView
      ? {
          chunks: this.diffView._chunks,
          editor1: this.diffView._editorDiffExtender1?.getEditor(),
          editor2: this.diffView._editorDiffExtender2?.getEditor(),
          addedColorSide: this.diffView._addedColorSide,
        }
      : null;
    this.emitter?.emit("did-update-diff", data);
  },
};
