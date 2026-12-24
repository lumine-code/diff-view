const { CompositeDisposable } = require("lumine");
const EditorDiffExtender = require("./editor-diff-extender");
const ComputeWordDiff = require("./compute-word-diff");

const MAX_WORD_LINE_UNITS = 65536;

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

    // Word ranges and alignment spacers describe the same buffer snapshots.
    // Text edits invalidate both; wrapping changes alone keep the comparison.
    const invalidateComparison = () => {
      this._editorDiffExtender1.destroyWordMarkers();
      this._editorDiffExtender2.destroyWordMarkers();
      this._editorDiffExtender1.destroyViewZones();
      this._editorDiffExtender2.destroyViewZones();
    };
    this._subscriptions.add(
      editors.editor1.getBuffer().onDidChange(invalidateComparison),
      editors.editor2.getBuffer().onDidChange(invalidateComparison),
    );

    // Set up soft-wrap change listeners for dynamic updates
    this._setupSoftWrapListeners(editors.editor1, editors.editor2);
  }

  /**
   * Recalculate view zone heights when either editor's effective wrapping changes.
   */
  _setupSoftWrapListeners(editor1, editor2) {
    const editors = [editor1, editor2];
    const scheduleSync = () => {
      if (this._pendingZoneSync || this._destroyed) return;
      this._pendingZoneSync = lumine.views.updateDocument(() => {
        this._pendingZoneSync = null;
        this._syncViewZoneHeights();
      });
    };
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

  /**
   * Synchronizes view zone heights between the two editors using VS Code-style
   * line-by-line alignment. For each corresponding buffer line, if the screen
   * heights differ (due to wrapping), a view zone is added to the shorter side.
   *
   * This handles both explicit soft-wrap and implicit wrapping when long lines
   * exceed the editor width.
   */
  _syncViewZoneHeights() {
    if (this._destroyed) {
      return;
    }

    var editor1 = this._editorDiffExtender1.getEditor();
    var editor2 = this._editorDiffExtender2.getEditor();

    // The chunks describe the buffers as they were when the diff was computed,
    // and a resize or a soft-wrap change can land in the window between an edit
    // and the diff that follows it. Even when the line count is unchanged, old
    // chunks no longer identify matching text. Wait for a fresh comparison.
    if (!this._chunksFitBuffers()) {
      return;
    }

    // Collected first and applied at the end, so the extenders can leave the
    // zones that are already right in place instead of rebuilding all of them.
    this._desiredZones1 = new Map();
    this._desiredZones2 = new Map();
    // One line can be owed height twice — the per-line walk for its own extra
    // wrap, and a chunk for the gap that follows it — so heights accumulate.
    // Overwriting dropped one of the two and the sides came apart by exactly
    // that zone whenever the panes were unequal.
    this._addDesiredZone = (map, lineNumber, height) => {
      map.set(lineNumber, (map.get(lineNumber) || 0) + height);
    };

    // Current position in each editor (buffer line numbers)
    var pos1 = 0;
    var pos2 = 0;

    // Track cumulative height difference
    // Track cumulative height difference (positive = editor1 taller, negative = editor2 taller)

    // Process chunks and unchanged regions
    var chunks = this._chunks || [];

    for (var i = 0; i < chunks.length; i++) {
      var chunk = chunks[i];

      // === Process unchanged region before this chunk (line by line) ===
      this._syncUnchangedRegion(pos1, chunk.oldLineStart, pos2, chunk.newLineStart);

      // === Process the chunk itself ===
      // For changed regions, compare total heights and add a single view zone,
      // which covers both the line-count difference and any wrapping inside it
      var chunkHeight1 = this._editorDiffExtender1.getBufferRangeHeight(
        chunk.oldLineStart,
        chunk.oldLineEnd,
      );
      var chunkHeight2 = this._editorDiffExtender2.getBufferRangeHeight(
        chunk.newLineStart,
        chunk.newLineEnd,
      );

      var chunkDiff = chunkHeight1 - chunkHeight2;
      if (chunkDiff > 0) {
        // Editor 1 chunk is taller (or has more wrapped content), add spacer to editor 2
        // For non-empty chunks: place after the last line of content
        // For empty chunks (pure deletion): place before chunk position (matching static offset)
        var position =
          chunk.newLineEnd > chunk.newLineStart ? chunk.newLineEnd - 1 : chunk.newLineStart - 1;
        this._addDesiredZone(this._desiredZones2, position, chunkDiff);
      } else if (chunkDiff < 0) {
        // Editor 2 chunk is taller, add spacer to editor 1
        // For non-empty chunks: place after the last line of content
        // For empty chunks (pure addition): place before chunk position (matching static offset)
        position =
          chunk.oldLineEnd > chunk.oldLineStart ? chunk.oldLineEnd - 1 : chunk.oldLineStart - 1;
        this._addDesiredZone(this._desiredZones1, position, -chunkDiff);
      }

      // Update positions to end of this chunk
      pos1 = chunk.oldLineEnd;
      pos2 = chunk.newLineEnd;
    }

    // === Process remaining unchanged lines after last chunk ===
    var lastLine1 = editor1.getLastBufferRow() + 1;
    var lastLine2 = editor2.getLastBufferRow() + 1;

    this._syncUnchangedRegion(pos1, lastLine1, pos2, lastLine2);

    this._editorDiffExtender1.syncViewZones(this._desiredZones1);
    this._editorDiffExtender2.syncViewZones(this._desiredZones2);
    this._desiredZones1 = null;
    this._desiredZones2 = null;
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
   * Synchronizes an unchanged region line by line.
   * For each corresponding buffer line, compares screen heights and adds
   * view zones where they differ.
   *
   * @param start1 Start buffer line in editor 1
   * @param end1 End buffer line in editor 1 (exclusive)
   * @param start2 Start buffer line in editor 2
   * @param end2 End buffer line in editor 2 (exclusive)
   */
  _syncUnchangedRegion(start1, end1, start2, end2) {
    // Never measure past either buffer: the region ends come from chunk
    // boundaries, and the last one runs to a line count taken before the last
    // edit landed.
    var lineCount = Math.min(
      end1 - start1,
      end2 - start2,
      this._editorDiffExtender1.getEditor().getLineCount() - start1,
      this._editorDiffExtender2.getEditor().getLineCount() - start2,
    );
    if (lineCount <= 0) {
      return;
    }

    // A region of n buffer lines spanning exactly n screen rows cannot contain
    // a wrapped line, since every line spans at least one row. When that holds
    // on both sides every line pair already matches, so two range queries
    // settle the whole region instead of two per line — and nothing wrapping
    // is the common case.
    var rows1 = this._editorDiffExtender1.getBufferRangeScreenRowCount(start1, start1 + lineCount);
    var rows2 = this._editorDiffExtender2.getBufferRangeScreenRowCount(start2, start2 + lineCount);
    if (rows1 === lineCount && rows2 === lineCount) {
      return;
    }

    for (var i = 0; i < lineCount; i++) {
      var line1 = start1 + i;
      var line2 = start2 + i;

      var height1 = this._editorDiffExtender1.getWrappedLineHeight(line1);
      var height2 = this._editorDiffExtender2.getWrappedLineHeight(line2);

      var diff = height1 - height2;
      if (diff > 0) {
        // Line in editor 1 is taller (wraps more), add spacer to editor 2
        this._addDesiredZone(this._desiredZones2, line2, diff);
      } else if (diff < 0) {
        // Line in editor 2 is taller (wraps more), add spacer to editor 1
        this._addDesiredZone(this._desiredZones1, line1, -diff);
      }
    }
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
    this._chunks = diff.chunks || [];
    this._grouped = diff.grouped === true;
    this._comparedRevisions = [this._editorDiffExtender1, this._editorDiffExtender2].map(
      (extender) => extender.getEditor().getBuffer().getTextRevision(),
    );
    this._addedColorSide = addedColorSide;

    const leftHighlightType = addedColorSide === "right" ? "removed" : "added";
    const rightHighlightType = addedColorSide === "right" ? "added" : "removed";

    // Keep comparisons local to these two revisions and this whitespace
    // policy. Deferred pairs carry all their row positions to publication.
    const words = {
      leftHighlightType,
      rightHighlightType,
      isWhitespaceIgnored,
      deadline,
      pairs: new Map(),
      deferred: [],
    };
    for (const chunk of this._chunks) {
      this._editorDiffExtender1.highlightLines(
        chunk.oldLineStart,
        chunk.oldLineEnd,
        leftHighlightType,
      );
      this._editorDiffExtender2.highlightLines(
        chunk.newLineStart,
        chunk.newLineEnd,
        rightHighlightType,
      );

      if (isWordDiffEnabled && !this._grouped) this._highlightWordsInChunk(chunk, words);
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
    lumine.views.updateDocument(() => {
      this._syncViewZoneHeights();
    });
    return words.deferred;
  }

  async applyWordDiffs(jobs, results, current) {
    let nextYield = performance.now() + 4;
    for (let i = 0; i < results.length && current(); i++) {
      const result = results[i];
      if (!result) continue;
      const job = jobs[i];
      for (const [leftRow, rightRow] of job.rows) {
        const sides = [
          [this._editorDiffExtender1, leftRow, result.removed, job.leftHighlightType],
          [this._editorDiffExtender2, rightRow, result.added, job.rightHighlightType],
        ];
        for (const [extender, row, ranges, type] of sides) {
          for (const [start, end] of ranges) {
            if (!current()) return;
            extender.addWordHighlight(row, start, end, type);
            if (performance.now() >= nextYield) {
              await new Promise(setImmediate);
              nextYield = performance.now() + 4;
            }
          }
        }
      }
    }
  }

  /**
   * Clears the diff highlighting and offsets from the editors.
   */
  clearDiff() {
    this._editorDiffExtender1.destroyMarkers();
    this._editorDiffExtender2.destroyMarkers();
    // The chunks describe the markers just destroyed, so they go with them.
    // displayDiff sets them again; a diff that never gets that far leaves
    // nothing behind for a service consumer to draw from.
    this._chunks = [];
    this._isSelectionActive = false;
    this._selectedChunkIndex = 0;
  }

  /**
   * Called to move the current selection highlight to the next diff chunk.
   * @param isSyncScrollEnabled Only autoscroll one editor if sync scroll is enabled or we will get in an infinite loop
   */
  nextDiff(isSyncScrollEnabled) {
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

  /**
   * Copies the currently selected diff chunk from the left editor to the right
   * editor.
   */
  copyToRight() {
    if (!this._copyIsCurrent()) return;
    const large = this._copyLargeSelection(1, 2);
    if (large) return large;
    var foundSelection = false;
    var offset = 0; // keep track of line offset (used when there are multiple chunks being moved)

    for (var diffChunk of this._chunks) {
      if (diffChunk.isSelected) {
        foundSelection = true;

        var textToCopy = this._editorDiffExtender1
          .getEditor()
          .getBuffer()
          .getTextSnapshotInRange([
            [diffChunk.oldLineStart, 0],
            [diffChunk.oldLineEnd, 0],
          ]);
        var lastBufferRow = this._editorDiffExtender2.getEditor().getLastBufferRow();

        // insert new line if the chunk we want to copy will be below the last line of the other editor
        if (diffChunk.newLineStart + offset > lastBufferRow) {
          this._editorDiffExtender2
            .getEditor()
            .setCursorBufferPosition([lastBufferRow, Infinity], { autoscroll: false });
          this._editorDiffExtender2.getEditor().insertNewline();
        }

        this._editorDiffExtender2.getEditor().setTextInBufferRange(
          [
            [diffChunk.newLineStart + offset, 0],
            [diffChunk.newLineEnd + offset, 0],
          ],
          textToCopy,
          { normalizeLineEndings: false },
        );
        // offset will be the amount of lines to be copied minus the amount of lines overwritten
        offset +=
          diffChunk.oldLineEnd -
          diffChunk.oldLineStart -
          (diffChunk.newLineEnd - diffChunk.newLineStart);
        // move the selection pointer back so the next diff chunk is not skipped
        if (this._editorDiffExtender1.hasSelection() || this._editorDiffExtender2.hasSelection()) {
          this._selectedChunkIndex--;
        }
      }
    }

    if (!foundSelection) {
      lumine.notifications.addWarning("Diff View", {
        detail: this._COPY_HELP_MESSAGE,
        dismissable: false,
        icon: "diff",
      });
    }
  }

  /**
   * Copies the currently selected diff chunk from the right editor to the left
   * editor.
   */
  copyToLeft() {
    if (!this._copyIsCurrent()) return;
    const large = this._copyLargeSelection(2, 1);
    if (large) return large;
    var foundSelection = false;
    var offset = 0; // keep track of line offset (used when there are multiple chunks being moved)

    for (var diffChunk of this._chunks) {
      if (diffChunk.isSelected) {
        foundSelection = true;

        var textToCopy = this._editorDiffExtender2
          .getEditor()
          .getBuffer()
          .getTextSnapshotInRange([
            [diffChunk.newLineStart, 0],
            [diffChunk.newLineEnd, 0],
          ]);
        var lastBufferRow = this._editorDiffExtender1.getEditor().getLastBufferRow();
        // insert new line if the chunk we want to copy will be below the last line of the other editor
        if (diffChunk.oldLineStart + offset > lastBufferRow) {
          this._editorDiffExtender1
            .getEditor()
            .setCursorBufferPosition([lastBufferRow, Infinity], { autoscroll: false });
          this._editorDiffExtender1.getEditor().insertNewline();
        }

        this._editorDiffExtender1.getEditor().setTextInBufferRange(
          [
            [diffChunk.oldLineStart + offset, 0],
            [diffChunk.oldLineEnd + offset, 0],
          ],
          textToCopy,
          { normalizeLineEndings: false },
        );
        // offset will be the amount of lines to be copied minus the amount of lines overwritten
        offset +=
          diffChunk.newLineEnd -
          diffChunk.newLineStart -
          (diffChunk.oldLineEnd - diffChunk.oldLineStart);
        // move the selection pointer back so the next diff chunk is not skipped
        if (this._editorDiffExtender1.hasSelection() || this._editorDiffExtender2.hasSelection()) {
          this._selectedChunkIndex--;
        }
      }
    }

    if (!foundSelection) {
      lumine.notifications.addWarning("Diff View", {
        detail: this._COPY_HELP_MESSAGE,
        dismissable: false,
        icon: "diff",
      });
    }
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
        dismissable: false,
        icon: "diff",
      });
    return current;
  }

  _copyLargeSelection(from, to) {
    const sourceEditor = this[`_editorDiffExtender${from}`].getEditor();
    const targetEditor = this[`_editorDiffExtender${to}`].getEditor();
    const source = sourceEditor.getBuffer(),
      target = targetEditor.getBuffer();
    const sourceKey = from === 1 ? "old" : "new",
      targetKey = to === 1 ? "old" : "new";
    const selected = this._chunks.filter((chunk) => chunk.isSelected);
    let units = 0;
    for (const chunk of selected)
      units +=
        source.characterIndexForPosition([chunk[`${sourceKey}LineEnd`], 0]) -
        source.characterIndexForPosition([chunk[`${sourceKey}LineStart`], 0]);
    if (units <= 1024 * 1024 && selected.length <= 128) return null;
    const chunks = this._chunks,
      sourceRevision = source.getTextRevision();
    const edits = selected.map((chunk) => {
      let text = source.getTextSnapshotInRange([
        [chunk[`${sourceKey}LineStart`], 0],
        [chunk[`${sourceKey}LineEnd`], 0],
      ]);
      if (chunk[`${targetKey}LineStart`] > target.getLastRow())
        text = text.replace(0, 0, target.getPreferredLineEnding() || "\n");
      return {
        range: target.clipRange([
          [chunk[`${targetKey}LineStart`], 0],
          [chunk[`${targetKey}LineEnd`], 0],
        ]),
        text,
      };
    });
    return target.applyTextEdits(edits, {
      expectedRevision: target.getTextRevision(),
      isCurrent: () =>
        !this._destroyed &&
        this._chunks === chunks &&
        !source.isDestroyed() &&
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
  handleCursorChange(cursor, oldBufferPosition, newBufferPosition) {
    var editorIndex = cursor.editor === this._editorDiffExtender1.getEditor() ? 1 : 2;
    var oldPositionChunkIndex = this._getChunkIndexByLineNumber(editorIndex, oldBufferPosition.row);
    var newPositionChunkIndex = this._getChunkIndexByLineNumber(editorIndex, newBufferPosition.row);

    if (oldPositionChunkIndex >= 0) {
      var diffChunk = this._chunks[oldPositionChunkIndex];
      diffChunk.isSelected = false;
      this._editorDiffExtender1.deselectLines(diffChunk.oldLineStart, diffChunk.oldLineEnd);
      this._editorDiffExtender2.deselectLines(diffChunk.newLineStart, diffChunk.newLineEnd);
    }
    if (newPositionChunkIndex >= 0) {
      this._selectChunk(newPositionChunkIndex, false);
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
      diffChunk.isSelected = true;

      if (isNextOrPrev) {
        // deselect previous next/prev highlights
        this._editorDiffExtender1.deselectAllLines();
        this._editorDiffExtender2.deselectAllLines();
        // Reveal the destination using the shared navigation zone.
        this._editorDiffExtender1
          .getEditor()
          .setCursorBufferPosition([diffChunk.oldLineStart, 0], { autoscroll: false });
        this._editorDiffExtender1
          .getEditor()
          .scrollToBufferPosition([diffChunk.oldLineStart, 0], { mode: "zone" });
        this._editorDiffExtender2
          .getEditor()
          .setCursorBufferPosition([diffChunk.newLineStart, 0], { autoscroll: false });
        if (!isSyncScrollEnabled) {
          this._editorDiffExtender2
            .getEditor()
            .scrollToBufferPosition([diffChunk.newLineStart, 0], { mode: "zone" });
        }
      }

      // highlight selection in both editors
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
  _getChunkIndexByLineNumber(editorIndex, lineNumber) {
    for (var i = 0; i < this._chunks.length; i++) {
      var diffChunk = this._chunks[i];
      if (editorIndex === 1) {
        if (diffChunk.oldLineStart <= lineNumber && diffChunk.oldLineEnd > lineNumber) {
          return i;
        }
      } else if (editorIndex === 2) {
        if (diffChunk.newLineStart <= lineNumber && diffChunk.newLineEnd > lineNumber) {
          return i;
        }
      }
    }

    return -1;
  }

  _highlightWordsInChunk(chunk, words) {
    const left = this._editorDiffExtender1;
    const right = this._editorDiffExtender2;
    const leftEditor = left.getEditor();
    const rightEditor = right.getEditor();
    const leftBuffer = leftEditor.getBuffer();
    const rightBuffer = rightEditor.getBuffer();
    const { leftHighlightType, rightHighlightType, isWhitespaceIgnored, deadline } = words;
    const count = Math.max(
      chunk.oldLineEnd - chunk.oldLineStart,
      chunk.newLineEnd - chunk.newLineStart,
    );

    for (let offset = 0; offset < count; offset++) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      const leftRow = chunk.oldLineStart + offset;
      const rightRow = chunk.newLineStart + offset;
      const leftLength = leftRow < chunk.oldLineEnd ? leftBuffer.lineLengthForRow(leftRow) : 0;
      const rightLength = rightRow < chunk.newLineEnd ? rightBuffer.lineLengthForRow(rightRow) : 0;
      if (leftLength > MAX_WORD_LINE_UNITS || rightLength > MAX_WORD_LINE_UNITS) continue;

      // A replacement against an empty or missing row changes the entire
      // populated side. Its marker needs only the length in buffer columns.
      if (!leftLength || !rightLength) {
        if (leftLength && (!isWhitespaceIgnored || !leftBuffer.isRowBlank(leftRow))) {
          left.addWordHighlight(leftRow, 0, leftLength, leftHighlightType);
        }
        if (rightLength && (!isWhitespaceIgnored || !rightBuffer.isRowBlank(rightRow))) {
          right.addWordHighlight(rightRow, 0, rightLength, rightHighlightType);
        }
        continue;
      }

      const oldText = leftEditor.lineTextForBufferRow(leftRow);
      const newText = rightEditor.lineTextForBufferRow(rightRow);
      if (oldText === newText) continue;
      const result = this._compareWordPair(oldText, newText, remaining, words);
      if (!result) return;
      if (result.rows) {
        result.rows.push([leftRow, rightRow]);
        continue;
      }
      for (const [start, end] of result.removed) {
        left.addWordHighlight(leftRow, start, end, leftHighlightType);
      }
      for (const [start, end] of result.added) {
        right.addWordHighlight(rightRow, start, end, rightHighlightType);
      }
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
