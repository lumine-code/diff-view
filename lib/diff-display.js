const { CompositeDisposable } = require("lumine");
const EditorDiffExtender = require("./editor-diff-extender");
const ComputeWordDiff = require("./compute-word-diff");
const WordWindow = require("./word-window");

const MAX_WORD_LINE_UNITS = 65536;
const WINDOW_WORD_ROWS = 512;
const yieldToRenderer = () => globalThis.scheduler?.yield?.() ?? new Promise(setImmediate);

// Index both halves so an edit can retire a pair even when just one side
// has painted words. Missing rows never match a real row in the next chunk.
class WordRows {
  left = new Map();
  right = new Map();

  constructor(windows) {
    this.windows = windows;
  }

  add(row) {
    if (row.left != null) this.left.set(row.left, row);
    if (row.right != null) this.right.set(row.right, row);
  }

  take(row) {
    this.left.delete(row.left);
    this.right.delete(row.right);
    return row;
  }

  takeMatch(left, right) {
    const row = left != null ? this.left.get(left) : this.right.get(right);
    if (row?.complete && row.left === left && row.right === right) return this.take(row);
  }

  retire(row) {
    this.take(row);
    this.windows?.left.remove(row);
    this.windows?.right.remove(row);
    if (row.markers) for (const marker of row.markers) marker.destroy();
  }

  retireRemaining() {
    for (const row of this.left.values()) this.retire(row);
    for (const row of this.right.values()) this.retire(row);
  }

  splice(side, changes, translate) {
    const index = this[side];
    if (!translate) {
      for (const { oldRange } of changes) {
        const row = index.get(oldRange.start.row);
        if (row) this.retire(row);
      }
      return;
    }
    // Marker positions already followed the splice. Only shift the lookup
    // keys, leaving all untouched decorations in their original layers.
    const shifted = new Map();
    for (const [line, row] of index) {
      const next = translate(line);
      if (next == null) this.retire(row);
      else {
        row[side] = next;
        shifted.set(next, row);
      }
    }
    this[side] = shifted;
  }
}

// Transaction changes are ordered in the original buffer. Each end pair
// already includes the cumulative shift through that splice. Look up only
// the last preceding change, even for hundreds of independent cursors.
function rowTranslation(changes) {
  return (line) => {
    let lo = 0,
      hi = changes.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (changes[mid].oldRange.start.row <= line) lo = mid + 1;
      else hi = mid;
    }
    if (!lo) return line;
    const { oldRange, newRange } = changes[lo - 1];
    if (line <= oldRange.end.row) return null;
    return line + newRange.end.row - oldRange.end.row;
  };
}

module.exports = class DiffView {
  /*
   * @param editors Array of editors being diffed.
   */
  constructor(editors, onDidAlign) {
    this._onDidAlign = onDidAlign;
    this._editorDiffExtender1 = new EditorDiffExtender(editors.editor1);
    this._editorDiffExtender2 = new EditorDiffExtender(editors.editor2);
    this._chunks = [];
    this._destroyed = false;
    this._pendingZoneSync = null;
    this._addedColorSide = "left";
    this._isSelectionActive = false;
    this._selectedChunkIndex = 0;
    this._COPY_HELP_MESSAGE = "No differences selected.";
    this._markerLayers = {};
    this._subscriptions = new CompositeDisposable();

    this._wordRows = new WordRows();
    this._subscriptions.add(
      editors.editor1
        .getBuffer()
        .onDidChange(({ changes }) => this._invalidateRows("left", changes)),
      editors.editor2
        .getBuffer()
        .onDidChange(({ changes }) => this._invalidateRows("right", changes)),
    );

    // Set up soft-wrap change listeners for dynamic updates
    this._setupSoftWrapListeners(editors.editor1, editors.editor2);
  }

  _invalidateRows(side, changes) {
    // Manual comparisons have no scheduled replacement.
    const structural = changes.some(
      ({ oldRange, newRange }) =>
        oldRange.start.row !== oldRange.end.row || newRange.start.row !== newRange.end.row,
    );
    if (structural) this._rowsMoved = true;
    if (!this.autoDiff) {
      this._disposeWordWindows();
      for (const side of [this._editorDiffExtender1, this._editorDiffExtender2]) {
        side.destroyWordMarkers();
        side.destroyViewZones();
      }
      return;
    }
    const translate = structural ? rowTranslation(changes) : null;
    this._wordRows.splice(side, changes, translate);
    if (structural) {
      const edited = side === "left" ? this._editorDiffExtender1 : this._editorDiffExtender2;
      edited.translateViewZones(translate);
    }
  }

  /**
   * Recalculate view zone heights when either editor's effective wrapping changes.
   */
  _setupSoftWrapListeners(editor1, editor2) {
    const editors = [editor1, editor2];
    const scheduleSync = () => {
      if (
        this._pendingZoneSync ||
        this._destroyed ||
        (!this._comparedRevisions && !this._chunks.length)
      )
        return;
      this._pendingZoneSync = lumine.views.updateDocument(() => {
        this._pendingZoneSync = null;
        this._syncViewZoneHeights();
      });
    };
    this._scheduleZoneSync = scheduleSync;
    // Both sides must finish wrapping before we measure either one. A
    // resize is delivered after rAF, so consume any queued model work here
    // and measure the resulting spacers before the browser paints.
    const bind = () => {
      this._resizeObserver?.disconnect();
      const owner = editor1.getElement().ownerDocument.defaultView;
      const observer = new owner.ResizeObserver(() => {
        if (this._destroyed || observer !== this._resizeObserver) return;
        if (editors.some((editor) => editor.isDestroyed())) return;
        for (const editor of editors) {
          if (editor.component?.attached) editor.component.didResize();
        }
        if (!this._pendingZoneSync) return;
        this._pendingZoneSync.dispose();
        this._pendingZoneSync = null;
        this._syncViewZoneHeights();
        for (const editor of editors) {
          if (editor.component?.attached) editor.component.updateSync();
        }
        // A follower may have clamped a scroll event to its old extent
        // while the leader rewrapped. Both extents are now final.
        this._onDidAlign?.();
      });
      this._resizeObserver = observer;
      for (const editor of editors) {
        const element = editor.getElement();
        observer.observe(element);
        const viewport = element.querySelector(".scroll-view");
        if (viewport) observer.observe(viewport);
      }
    };
    bind();
    this._subscriptions.add(
      editor1.getElement().onDidAttach(bind),
      editor2.getElement().onDidAttach(bind),
      editor1.onDidChangeSoftWrapColumn(scheduleSync),
      editor2.onDidChangeSoftWrapColumn(scheduleSync),
      lumine.config.onDidChange("editor.fontSize", scheduleSync),
    );
  }

  _syncViewZoneHeights() {
    if (this._destroyed || !this._chunksFitBuffers()) return;
    const left = this._editorDiffExtender1;
    const right = this._editorDiffExtender2;
    const a = left.getEditor();
    const b = right.getEditor();
    const zonesA = new Map();
    const zonesB = new Map();
    const heightA = a.getLineHeightInPixels();
    const heightB = b.getLineHeightInPixels();
    // With folds, hidden rows can cancel extra wraps in the total.
    const unfolded =
      !a.displayLayer.foldsMarkerLayer.getMarkerCount() &&
      !b.displayLayer.foldsMarkerLayer.getMarkerCount();
    const canSkip = heightA === heightB && unfolded;
    // Even an editor with soft wrap turned off can wrap a very long line.
    const plainA = unfolded && a.getScreenLineCount() === a.getLineCount();
    const plainB = unfolded && b.getScreenLineCount() === b.getLineCount();

    const balance = (endA, endB, rowsA, rowsB) => {
      const delta = rowsA * heightA - rowsB * heightB;
      if (!delta) return;
      // The preceding wrapped line and a one-sided change can owe height
      // at the same boundary. Row -1 is the gap before the first line.
      const zones = delta > 0 ? zonesB : zonesA;
      const row = (delta > 0 ? endB : endA) - 1;
      zones.set(row, (zones.get(row) ?? 0) + Math.abs(delta));
    };

    // Split only intervals containing wraps. Share each midpoint between
    // both halves, so even fully wrapped text needs one lookup per boundary.
    const align = (startA, startB, count, topA, topB, rowsA, rowsB) => {
      if (canSkip && rowsA === count && rowsB === count) return;
      if (count === 1) {
        balance(startA + 1, startB + 1, rowsA, rowsB);
        return;
      }
      const half = Math.floor(count / 2);
      const midA = plainA ? startA + half : a.screenRowForBufferRow(startA + half);
      const midB = plainB ? startB + half : b.screenRowForBufferRow(startB + half);
      align(startA, startB, half, topA, topB, midA - topA, midB - topB);
      align(
        startA + half,
        startB + half,
        count - half,
        midA,
        midB,
        rowsA - (midA - topA),
        rowsB - (midB - topB),
      );
    };

    let posA = 0;
    let posB = 0;
    const unchanged = (endA, endB) => {
      const count = Math.min(endA - posA, endB - posB);
      if (count <= 0) return;
      const rowsA = plainA ? count : left.getBufferRangeScreenRowCount(posA, posA + count);
      const rowsB = plainB ? count : right.getBufferRangeScreenRowCount(posB, posB + count);
      if (canSkip && rowsA === count && rowsB === count) return;
      align(
        posA,
        posB,
        count,
        a.screenRowForBufferRow(posA),
        b.screenRowForBufferRow(posB),
        rowsA,
        rowsB,
      );
    };

    for (const { oldLineStart, oldLineEnd, newLineStart, newLineEnd } of this._chunks) {
      unchanged(oldLineStart, newLineStart);
      balance(
        oldLineEnd,
        newLineEnd,
        plainA
          ? oldLineEnd - oldLineStart
          : left.getBufferRangeScreenRowCount(oldLineStart, oldLineEnd),
        plainB
          ? newLineEnd - newLineStart
          : right.getBufferRangeScreenRowCount(newLineStart, newLineEnd),
      );
      posA = oldLineEnd;
      posB = newLineEnd;
    }
    unchanged(a.getLineCount(), b.getLineCount());
    left.syncViewZones(zonesA);
    right.syncViewZones(zonesB);
  }

  /**
   * Whether the chunks still describe the buffers in front of us. A displayed
   * comparison belongs to exact text revisions. The chunks are ordered, so the
   * last one's end lines also bound every line number the sync derives from them.
   *
   * @return Whether the comparison is current and within both buffers.
   */
  _chunksFitBuffers() {
    const editors = [this._editorDiffExtender1.getEditor(), this._editorDiffExtender2.getEditor()];
    if (
      editors.some((editor) => editor.isDestroyed()) ||
      this._comparedRevisions?.some(
        (revision, index) => revision !== editors[index].getBuffer().getTextRevision(),
      )
    ) {
      return false;
    }

    var chunks = this._chunks || [];
    if (chunks.length === 0) {
      return true;
    }

    var lastChunk = chunks[chunks.length - 1];
    return (
      lastChunk.oldLineEnd <= editors[0].getLineCount() &&
      lastChunk.newLineEnd <= editors[1].getLineCount()
    );
  }

  /**
   * Adds highlighting to the editors to show the diff.
   *
   * @param diff The diff to highlight.
   * @param addedColorSide The side that the added highlights should be applied to. Either 'left' or 'right'.
   * @param isWordDiffEnabled Whether differences between words per line should be highlighted.
   * @param isWhitespaceIgnored Whether whitespace should be ignored.
   * @param deadline The shared line and word comparison deadline, or Infinity for no limit.
   */
  displayDiff(diff, addedColorSide, isWordDiffEnabled, isWhitespaceIgnored, deadline = Infinity) {
    this._rowsMoved = false;
    this._chunks = diff.chunks || [];
    this._grouped = diff.grouped === true;
    this._comparedRevisions = [this._editorDiffExtender1, this._editorDiffExtender2].map(
      (extender) => extender.getEditor().getBuffer().getTextRevision(),
    );
    this._addedColorSide = addedColorSide;

    const leftHighlightType = addedColorSide === "right" ? "removed" : "added";
    const rightHighlightType = addedColorSide === "right" ? "added" : "removed";
    // Avoid switching representations on every edit near the cutoff.
    const windowThreshold = this._wordRows.windows ? WINDOW_WORD_ROWS / 2 : WINDOW_WORD_ROWS;
    const windowed =
      isWordDiffEnabled &&
      !this._grouped &&
      this._chunks.reduce(
        (n, c) => n + Math.max(c.oldLineEnd - c.oldLineStart, c.newLineEnd - c.newLineStart),
        0,
      ) >= windowThreshold;

    // Only reuse completed rows whose pairing, colors and whitespace policy
    // survived. Text edits already retired their affected pairs on both sides.
    const reuse =
      this.autoDiff &&
      windowed === Boolean(this._wordRows.windows) &&
      isWordDiffEnabled &&
      !this._grouped &&
      this._wordSide === addedColorSide &&
      this._wordWhitespace === isWhitespaceIgnored;
    if (!reuse) {
      this._disposeWordWindows();
      this._editorDiffExtender1.destroyWordMarkers();
      this._editorDiffExtender2.destroyWordMarkers();
    }
    this._wordSide = addedColorSide;
    this._wordWhitespace = isWhitespaceIgnored;
    const words = {
      pending: [],
      leftHighlightType,
      rightHighlightType,
      isWhitespaceIgnored,
      deadline,
      pairs: new Map(),
      deferred: [],
    };
    const previous = this._wordRows;
    const windows = windowed
      ? (previous.windows ?? {
          left: new WordWindow(
            this._editorDiffExtender1,
            "left",
            leftHighlightType,
            () => this._wordRows.left,
          ),
          right: new WordWindow(
            this._editorDiffExtender2,
            "right",
            rightHighlightType,
            () => this._wordRows.right,
          ),
        })
      : null;
    this._wordRows = new WordRows(windows);
    this._editorDiffExtender1.syncLineHighlights(
      this._chunks,
      "oldLineStart",
      "oldLineEnd",
      leftHighlightType,
    );
    this._editorDiffExtender2.syncLineHighlights(
      this._chunks,
      "newLineStart",
      "newLineEnd",
      rightHighlightType,
    );
    if (isWordDiffEnabled && !this._grouped) {
      for (const chunk of this._chunks) {
        const count = Math.max(
          chunk.oldLineEnd - chunk.oldLineStart,
          chunk.newLineEnd - chunk.newLineStart,
        );
        for (let offset = 0; offset < count; offset++) {
          const left =
            chunk.oldLineStart + offset < chunk.oldLineEnd ? chunk.oldLineStart + offset : null;
          const right =
            chunk.newLineStart + offset < chunk.newLineEnd ? chunk.newLineStart + offset : null;
          const row = previous.takeMatch(left, right);
          if (row) this._wordRows.add(row);
          else words.pending.push({ left, right });
        }
      }
    }
    previous.retireRemaining();
    if (windows) {
      windows.left.refresh(true);
      windows.right.refresh(true);
      // Start with what can be seen, including a comparison opened far down
      // the document. The shared deadline still covers all remaining rows.
      const visible = [],
        distant = [];
      for (const row of words.pending) {
        (windows.left.rows.has(row.left) || windows.right.rows.has(row.right)
          ? visible
          : distant
        ).push(row);
      }
      words.pending = visible.concat(distant);
    }
    // Keep small updates synchronous. For a dense first comparison publish
    // the lines now and share the remaining word budget with input and paint.
    if (words.pending.length <= 32) {
      for (const row of words.pending) this._highlightWordRow(row, words);
      words.pending.length = 0;
    }

    this._markerLayers = {
      editor1: {
        id: this._editorDiffExtender1.getEditor().id,
        lineMarkerLayer: this._editorDiffExtender1.getLineMarkerLayer(),
        highlightType: leftHighlightType,
        selectionMarkerLayer: this._editorDiffExtender1.getSelectionMarkerLayer(),
      },
      editor2: {
        id: this._editorDiffExtender2.getEditor().id,
        lineMarkerLayer: this._editorDiffExtender2.getLineMarkerLayer(),
        highlightType: rightHighlightType,
        selectionMarkerLayer: this._editorDiffExtender2.getSelectionMarkerLayer(),
      },
    };

    // Sync view zone heights for soft-wrap alignment
    this._scheduleZoneSync();
    return words;
  }

  async finishWordRows(words, current) {
    const left = this._editorDiffExtender1.getEditor();
    const right = this._editorDiffExtender2.getEditor();
    let index = 0;
    while (index < words.pending.length) {
      await yieldToRenderer();
      if (!current() || Date.now() >= words.deadline) return;
      const nextYield = performance.now() + 4;
      left.batchDecorations(() =>
        right.batchDecorations(() => {
          do {
            this._highlightWordRow(words.pending[index++], words);
          } while (index < words.pending.length && performance.now() < nextYield && current());
        }),
      );
    }
  }

  async applyWordDiffs(jobs, results, current) {
    let nextYield = performance.now() + 4;
    for (let i = 0; i < results.length && current(); i++) {
      const result = results[i];
      if (!result) continue;
      const job = jobs[i];
      for (const [leftRow, rightRow, record] of job.rows) {
        const sides = [
          [this._editorDiffExtender1, leftRow, result.removed, job.leftHighlightType],
          [this._editorDiffExtender2, rightRow, result.added, job.rightHighlightType],
        ];
        for (const [extender, row, ranges, type] of sides) {
          for (const [start, end] of ranges) {
            if (!current()) return;
            this._addWord(record, extender, row, start, end, type);
            if (performance.now() >= nextYield) {
              await yieldToRenderer();
              nextYield = performance.now() + 4;
            }
          }
        }
        record.complete = true;
      }
    }
  }

  _addWord(record, extender, row, start, end, type) {
    const windows = this._wordRows.windows;
    if (windows) {
      const window = extender === this._editorDiffExtender1 ? windows.left : windows.right;
      window.add(record, start, end);
    } else (record.markers ??= []).push(extender.addWordHighlight(row, start, end, type));
  }

  _disposeWordWindows() {
    this._wordRows.windows?.left.dispose();
    this._wordRows.windows?.right.dispose();
    this._wordRows = new WordRows();
  }

  // An unrelated edit should leave the navigation counter, cursor owners
  // and selection markers together. Never transfer a selection to a changed
  // range, or to the same coordinates after a structural edit.
  retainSelection(chunks) {
    if (this._rowsMoved || !this.autoDiff) return false;
    if (!this._navigationChunk && !this._chunkOwners?.size) return !this._isSelectionActive;
    const selected = this._navigationChunk ? [this._navigationChunk] : this._chunkOwners.keys();
    const matches = [];
    for (const previous of selected) {
      const side = previous.oldLineStart < previous.oldLineEnd ? 1 : 2;
      const row = side === 1 ? previous.oldLineStart : previous.newLineStart;
      const index = this._getChunkIndexByLineNumber(side, row, chunks);
      const next = chunks[index];
      if (
        !next ||
        next.oldLineStart !== previous.oldLineStart ||
        next.oldLineEnd !== previous.oldLineEnd ||
        next.newLineStart !== previous.newLineStart ||
        next.newLineEnd !== previous.newLineEnd ||
        (this._navigationChunk && this._selectedChunkIndex !== index)
      )
        return false;
      matches.push([index, previous]);
    }
    for (const [index, previous] of matches) chunks[index] = previous;
    return true;
  }

  resetSelection() {
    this._clearSelectionOwners();
    this._editorDiffExtender1.deselectAllLines();
    this._editorDiffExtender2.deselectAllLines();
    this._isSelectionActive = false;
    this._selectedChunkIndex = 0;
  }

  clearDiff() {
    this.resetSelection();
    this._pendingZoneSync?.dispose();
    this._pendingZoneSync = null;
    this._comparedRevisions = null;
    this._grouped = false;
    this._disposeWordWindows();
    this._editorDiffExtender1.destroyMarkers();
    this._editorDiffExtender2.destroyMarkers();
    this._editorDiffExtender1.destroyViewZones();
    this._editorDiffExtender2.destroyViewZones();
    // The chunks describe the markers just destroyed, so they go with them.
    // displayDiff sets them again; a diff that never gets that far leaves
    // nothing behind for a service consumer to draw from.
    this._chunks = [];
  }

  /**
   * Called to move the current selection highlight to the next diff chunk.
   * @param isSyncScrollEnabled Only autoscroll one editor if sync scroll is enabled or we will get in an infinite loop
   */
  nextDiff(isSyncScrollEnabled) {
    if (!this._chunksFitBuffers()) return -1;
    if (this._isSelectionActive) {
      this._selectedChunkIndex++;
      if (this._selectedChunkIndex >= this.getNumDifferences()) {
        this._selectedChunkIndex = 0;
      }
    } else {
      this._isSelectionActive = true;
    }

    var success = this._selectChunk(this._selectedChunkIndex, true, isSyncScrollEnabled);
    if (!success) {
      return -1;
    }

    return this._selectedChunkIndex;
  }

  /**
   * Called to move the current selection highlight to the previous diff chunk.
   * @param isSyncScrollEnabled Only autoscroll one editor if sync scroll is enabled or we will get in an infinite loop
   */
  prevDiff(isSyncScrollEnabled) {
    if (!this._chunksFitBuffers()) return -1;
    if (this._isSelectionActive) {
      this._selectedChunkIndex--;
      if (this._selectedChunkIndex < 0) {
        this._selectedChunkIndex = this.getNumDifferences() - 1;
      }
    } else {
      this._isSelectionActive = true;
    }

    var success = this._selectChunk(this._selectedChunkIndex, true, isSyncScrollEnabled);
    if (!success) {
      return -1;
    }

    return this._selectedChunkIndex;
  }

  copyToRight() {
    return this._copySelection(1, 2);
  }

  copyToLeft() {
    return this._copySelection(2, 1);
  }

  /**
   * Cleans up the editor indicated by index. A clean up will remove the editor
   * or the pane if necessary. Typically left editor == 1 and right editor == 2.
   *
   * @param editorIndex The index of the editor to clean up.
   */
  cleanUpEditor(editorIndex) {
    if (editorIndex === 1) {
      this._editorDiffExtender1.cleanUp();
    } else if (editorIndex === 2) {
      this._editorDiffExtender2.cleanUp();
    }
  }

  _copyIsCurrent() {
    const current = [this._editorDiffExtender1, this._editorDiffExtender2].every(
      (extender, index) =>
        this._comparedRevisions?.[index] === extender.getEditor().getBuffer().getTextRevision(),
    );
    if (!current)
      lumine.notifications.addWarning("Diff View", {
        detail: "The comparison is out of date. Compare again before copying a difference.",
        persistent: false,
        icon: "diff",
      });
    return current;
  }

  _copySelection(from, to) {
    if (!this._copyIsCurrent()) return;
    // Capture the complete selection before any edit can translate a cursor
    // or change which chunks are highlighted. Both directions use the same
    // original coordinates and one undo transaction.
    const selected = this._chunks.filter((chunk) => chunk.isSelected);
    if (!selected.length) {
      lumine.notifications.addWarning("Diff View", {
        detail: this._COPY_HELP_MESSAGE,
        persistent: false,
        icon: "diff",
      });
      return;
    }
    const sourceEditor = this[`_editorDiffExtender${from}`].getEditor();
    const targetEditor = this[`_editorDiffExtender${to}`].getEditor();
    if (targetEditor.isReadOnly()) return;
    const source = sourceEditor.getBuffer(),
      target = targetEditor.getBuffer();
    const sourceKey = from === 1 ? "old" : "new",
      targetKey = to === 1 ? "old" : "new";
    let units = 0;
    const chunks = this._chunks,
      sourceRevision = source.getTextRevision();
    const edits = selected.map((chunk) => {
      let text = source.getTextSnapshotInRange([
        [chunk[`${sourceKey}LineStart`], 0],
        [chunk[`${sourceKey}LineEnd`], 0],
      ]);
      if (chunk[`${targetKey}LineStart`] > target.getLastRow()) {
        const ending =
          target.getPreferredLineEnding() ||
          target.lineEndingForRow(Math.max(0, target.getLastRow() - 1)) ||
          "\n";
        text = text.replace(0, 0, ending);
      }
      const range = target.clipRange([
        [chunk[`${targetKey}LineStart`], 0],
        [chunk[`${targetKey}LineEnd`], 0],
      ]);
      units +=
        text.length +
        target.characterIndexForPosition(range.end) -
        target.characterIndexForPosition(range.start);
      return { range, text };
    });
    if (units <= 1024 * 1024 && edits.length <= 128) {
      targetEditor.transact(() => {
        for (let i = edits.length - 1; i >= 0; i--) {
          const { range, text } = edits[i];
          targetEditor.setTextInBufferRange(range, text, { normalizeLineEndings: false });
        }
      });
      if (this._chunks === chunks)
        this._selectedChunkIndex = Math.max(-1, this._selectedChunkIndex - edits.length);
      return;
    }
    return target.applyTextEdits(edits, {
      expectedRevision: target.getTextRevision(),
      isCurrent: () =>
        !this._destroyed &&
        this._chunks === chunks &&
        !source.isDestroyed() &&
        !sourceEditor.isDestroyed() &&
        !targetEditor.isDestroyed() &&
        source.getTextRevision() === sourceRevision &&
        !targetEditor.isReadOnly(),
    });
  }

  /**
   * Restores soft wrap to the appropriate editor.
   * @param editorIndex The index of the editor to restore soft wrap to.
   */
  restoreEditorSoftWrap(editorIndex) {
    if (editorIndex === 1) {
      this._editorDiffExtender1.getEditor().setSoftWrapped(true);
    } else if (editorIndex === 2) {
      this._editorDiffExtender2.getEditor().setSoftWrapped(true);
    }
  }

  /**
   * Destroys the editor diff extenders and cleans up subscriptions.
   */
  destroy() {
    this._destroyed = true;
    this._disposeWordWindows();
    this._clearSelectionOwners();
    this._pendingZoneSync?.dispose();
    this._pendingZoneSync = null;
    this._resizeObserver?.disconnect();
    if (this._subscriptions) {
      this._subscriptions.dispose();
      this._subscriptions = null;
    }
    this._editorDiffExtender1.destroy();
    this._editorDiffExtender2.destroy();
  }

  /**
   * Gets the number of differences between the editors.
   *
   * @return int The number of differences between the editors.
   */
  getNumDifferences() {
    return Array.isArray(this._chunks) ? this._chunks.length : 0;
  }

  /**
   * Gets the marker layers in use by the editors.
   * @return An object containing the marker layers and approriate information.
   */
  getMarkerLayers() {
    return this._markerLayers;
  }

  /**
   * Handles when the cursor moves in the editor. Will highlight chunks that have a cursor in them.
   * @param cursor The cursor object from the event.
   * @param oldBufferPosition The old position of the cursor in the buffer.
   * @param newBufferPosition The new position of the cursor in the buffer.
   */
  handleCursorChange(cursor, _oldBufferPosition, newBufferPosition) {
    if (this._destroyed || this._navigating) return;
    const side = cursor.editor === this._editorDiffExtender1.getEditor() ? 1 : 2;
    const index = this._getChunkIndexByLineNumber(side, newBufferPosition.row);
    const chunk = this._chunks[index];
    if (!this._navigationChunk && this._cursorChunks?.get(cursor) === chunk) return;

    this.handleCursorRemoved(cursor);
    if (this._navigationChunk) {
      const previous = this._navigationChunk;
      this._navigationChunk = null;
      if (previous !== chunk) this._deselectChunk(previous);
    }
    if (!chunk) return;
    (this._cursorChunks ??= new Map()).set(cursor, chunk);
    const counts = (this._chunkOwners ??= new Map());
    counts.set(chunk, (counts.get(chunk) ?? 0) + 1);
    if (!chunk.isSelected) this._selectChunk(index, false);
  }

  // Two cursors may share a difference. Only the last one leaving it
  // retires the markers and removes it from the next copy operation.
  handleCursorRemoved(cursor) {
    const chunk = this._cursorChunks?.get(cursor);
    if (!chunk) return;
    this._cursorChunks.delete(cursor);
    const count = this._chunkOwners.get(chunk) - 1;
    if (count) this._chunkOwners.set(chunk, count);
    else {
      this._chunkOwners.delete(chunk);
      this._deselectChunk(chunk);
    }
  }

  _deselectChunk(chunk) {
    chunk.isSelected = false;
    this._editorDiffExtender1.deselectLines(chunk.oldLineStart, chunk.oldLineEnd);
    this._editorDiffExtender2.deselectLines(chunk.newLineStart, chunk.newLineEnd);
  }

  _clearSelectionOwners() {
    if (this._navigationChunk) this._navigationChunk.isSelected = false;
    this._navigationChunk = null;
    if (this._chunkOwners) {
      for (const chunk of this._chunkOwners.keys()) chunk.isSelected = false;
      this._chunkOwners.clear();
      this._cursorChunks.clear();
    }
  }

  // ----------------------------------------------------------------------- //
  // --------------------------- PRIVATE METHODS --------------------------- //
  // ----------------------------------------------------------------------- //

  /**
   * Selects and highlights the diff chunk in both editors according to the
   * given index.
   *
   * @param index The index of the diff chunk to highlight in both editors.
   * @param isNextOrPrev Whether we are moving to a direct sibling (if not, this is a click)
   * @param isSyncScrollEnabled Only autoscroll one editor if sync scroll is enabled or we will get in an infinite loop
   */
  _selectChunk(index, isNextOrPrev, isSyncScrollEnabled) {
    var diffChunk = this._chunks[index];
    if (diffChunk != null) {
      if (isNextOrPrev) {
        // Navigation replaces every previous highlight. The two programmatic
        // moves describe one selection, including an empty side at EOF.
        this._clearSelectionOwners();
        this._navigationChunk = diffChunk;
        const request = (this._navigating = {});
        const current = () =>
          !this._destroyed && this._navigating === request && this._navigationChunk === diffChunk;
        try {
          this._editorDiffExtender1.deselectAllLines();
          if (!current()) return false;
          this._editorDiffExtender2.deselectAllLines();
          if (!current()) return false;
          const left = this._editorDiffExtender1.getEditor();
          const right = this._editorDiffExtender2.getEditor();
          left.setCursorBufferPosition([diffChunk.oldLineStart, 0], { autoscroll: false });
          if (!current()) return false;
          left.scrollToBufferPosition([diffChunk.oldLineStart, 0], { mode: "zone" });
          if (!current()) return false;
          right.setCursorBufferPosition([diffChunk.newLineStart, 0], { autoscroll: false });
          if (!current()) return false;
          if (!isSyncScrollEnabled)
            right.scrollToBufferPosition([diffChunk.newLineStart, 0], { mode: "zone" });
          if (!current()) return false;
        } finally {
          if (this._navigating === request) this._navigating = null;
        }
      }

      // highlight selection in both editors
      diffChunk.isSelected = true;
      this._editorDiffExtender1.selectLines(diffChunk.oldLineStart, diffChunk.oldLineEnd);
      this._editorDiffExtender2.selectLines(diffChunk.newLineStart, diffChunk.newLineEnd);

      return true;
    }

    return false;
  }

  /**
   * Gets the index of a chunk by the line number.
   * @param editorIndex The index of the editor to check.
   * @param lineNumber  The line number to use to check if it is in a chunk.
   * @return The index of the chunk.
   */
  _getChunkIndexByLineNumber(editorIndex, lineNumber, chunks = this._chunks) {
    if (!Number.isInteger(lineNumber) || (editorIndex !== 1 && editorIndex !== 2)) return -1;
    // Both sides are ordered, half-open ranges. Skip empty sides as
    // well as earlier changes without scanning the entire comparison.
    const left = editorIndex === 1;
    let lo = 0;
    let hi = chunks.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const chunk = chunks[mid];
      if ((left ? chunk.oldLineEnd : chunk.newLineEnd) <= lineNumber) lo = mid + 1;
      else hi = mid;
    }
    const chunk = chunks[lo];
    return chunk && (left ? chunk.oldLineStart : chunk.newLineStart) <= lineNumber ? lo : -1;
  }

  _highlightWordRow({ left: leftRow, right: rightRow }, words) {
    const left = this._editorDiffExtender1;
    const right = this._editorDiffExtender2;
    const leftEditor = left.getEditor();
    const rightEditor = right.getEditor();
    const leftBuffer = leftEditor.getBuffer();
    const rightBuffer = rightEditor.getBuffer();
    const { leftHighlightType, rightHighlightType, isWhitespaceIgnored, deadline } = words;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return;
    const leftLength = leftRow != null ? leftBuffer.lineLengthForRow(leftRow) : 0;
    const rightLength = rightRow != null ? rightBuffer.lineLengthForRow(rightRow) : 0;
    if (leftLength > MAX_WORD_LINE_UNITS || rightLength > MAX_WORD_LINE_UNITS) return;

    const record = { left: leftRow, right: rightRow, complete: true };
    // A replacement against an empty or missing row changes the entire
    // populated side. Its marker needs only the length in buffer columns.
    if (!leftLength || !rightLength) {
      if (leftLength && (!isWhitespaceIgnored || !leftBuffer.isRowBlank(leftRow))) {
        this._addWord(record, left, leftRow, 0, leftLength, leftHighlightType);
      }
      if (rightLength && (!isWhitespaceIgnored || !rightBuffer.isRowBlank(rightRow))) {
        this._addWord(record, right, rightRow, 0, rightLength, rightHighlightType);
      }
      this._wordRows.add(record);
      return;
    }

    const oldText = leftEditor.lineTextForBufferRow(leftRow);
    const newText = rightEditor.lineTextForBufferRow(rightRow);
    if (oldText === newText) return;
    const result = this._compareWordPair(oldText, newText, remaining, words);
    if (!result) return;
    this._wordRows.add(record);
    if (result.rows) {
      record.complete = false;
      result.rows.push([leftRow, rightRow, record]);
      return;
    }
    for (const [start, end] of result.removed) {
      this._addWord(record, left, leftRow, start, end, leftHighlightType);
    }
    for (const [start, end] of result.added) {
      this._addWord(record, right, rightRow, start, end, rightHighlightType);
    }
  }

  _compareWordPair(oldText, newText, remaining, words) {
    let matches = words.pairs.get(oldText);
    if (!matches) {
      matches = new Map();
      words.pairs.set(oldText, matches);
    }
    const cached = matches.get(newText);
    if (cached) return cached;

    const units = oldText.length + newText.length;
    let diff;
    if (units <= 128) {
      diff = ComputeWordDiff.computeWordDiff(
        oldText,
        newText,
        Number.isFinite(remaining) ? remaining : 0,
      );
      if (!diff) return null;
    } else if (units <= 2048) {
      diff = ComputeWordDiff.computeWordDiff(oldText, newText, Math.min(remaining, 4), 16);
    }

    let result = ComputeWordDiff.wordHighlightRanges(diff, words.isWhitespaceIgnored);
    if (!result) {
      result = {
        pair: [oldText, newText],
        rows: [],
        leftHighlightType: words.leftHighlightType,
        rightHighlightType: words.rightHighlightType,
      };
      words.deferred.push(result);
    }
    matches.set(newText, result);
    return result;
  }
};
