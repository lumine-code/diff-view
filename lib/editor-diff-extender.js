module.exports = class EditorDiffExtender {
  _destroyed = false;

  constructor(editor) {
    this._editor = editor;
    this._lineMarkerLayer = this._editor.addMarkerLayer();
    this._wordMarkerLayer = this._editor.addMarkerLayer();
    this._selectionMarkerLayer = this._editor.addMarkerLayer();
    this._viewZones = [];
    this._oldPlaceholderText = editor.getPlaceholderText();
    editor.setPlaceholderText("Paste what you want to diff here!");
    // add diff-view css selector to editors for keybindings #73
    lumine.views.getView(this._editor).classList.add("diff-view");
  }

  syncLineHighlights(chunks, startKey, endKey, type) {
    return this._editor.batchDecorations(() => this._syncLines(chunks, startKey, endKey, type));
  }

  _syncLines(chunks, startKey, endKey, type) {
    // The buffer translates markers on edit. Match their live ranges, including
    // a final line whose exclusive end clips to the last buffer column.
    const previous = new Map();
    const layer = this._lineMarkerLayer;
    if (this._lineType !== type) {
      layer.clear();
      this._lineType = type;
      // The entire layer shares the same gutter color. One decoration
      // follows the layer lifetime instead of one subscription per chunk.
      const gutter = { type: "line-number", class: "diff-view-line diff-view-" + type };
      if (this._gutter) this._gutter.setProperties(gutter);
      else this._gutter = this._editor.decorateMarkerLayer(layer, gutter);
    } else {
      for (const marker of layer.getMarkers()) {
        const { start, end } = marker.getBufferRange();
        if (start.column || previous.has(start.row)) marker.destroy();
        else previous.set(start.row, { marker, end });
      }
    }

    const last = this._editor.getLastBufferRow();
    for (const chunk of chunks) {
      const start = chunk[startKey];
      const end = chunk[endKey];
      if (start === end) continue;
      const old = previous.get(start);
      if (
        old &&
        old.end.row === Math.min(last, end) &&
        old.end.column === (end > last ? this._editor.getBuffer().lineLengthForRow(last) : 0)
      ) {
        previous.delete(start);
      } else {
        this._createLineMarker(layer, start, end, "diff-view-line diff-view-" + type);
      }
    }
    for (const { marker } of previous.values()) marker.destroy();
  }

  /**
   * The line marker layer holds all added/removed line markers.
   *
   * @return The line marker layer.
   */
  getLineMarkerLayer() {
    return this._lineMarkerLayer;
  }

  /**
   * The selection marker layer holds all line highlight selection markers.
   *
   * @return The selection marker layer.
   */
  getSelectionMarkerLayer() {
    return this._selectionMarkerLayer;
  }

  _wordDecoration(type) {
    // Core can paint same-color single-row runs together. Earlier editors
    // ignore the hint and still render each highlight with the same class.
    return {
      type: "highlight",
      groupHighlights: true,
      class: "diff-view-word-" + type,
    };
  }

  decorateWordLayer(type) {
    return this._editor.decorateMarkerLayer(this._wordMarkerLayer, this._wordDecoration(type));
  }

  markWord(line, start, end) {
    return this._wordMarkerLayer.markBufferRange(
      [
        [line, start],
        [line, end],
      ],
      { invalidate: "never", exclusive: true },
    );
  }

  addWordHighlight(line, start, end, type) {
    const marker = this.markWord(line, start, end);
    this._editor.decorateMarker(marker, this._wordDecoration(type));
    return marker;
  }

  /**
   * Destroys the highlight markers added to this editor by diff-view.
   *
   * The view zones are deliberately left alone: a re-diff clears the
   * highlights and then reconciles the zones, and destroying them here would
   * drop the editor's content height until the new ones land.
   */
  destroyMarkers() {
    // Clear the old word highlights before a new diff is drawn. Deferring this
    // to a frame leaves two generations visible, even after diff is disabled.
    this.destroyWordMarkers();
    // Safely clear marker layers (may fail if editor is destroyed)
    try {
      this._lineMarkerLayer.clear();
    } catch {
      /* editor may be destroyed */
    }
    try {
      this._selectionMarkerLayer.clear();
    } catch {
      /* editor may be destroyed */
    }
  }

  destroyWordMarkers() {
    try {
      this._wordMarkerLayer.clear();
    } catch {
      /* editor may be destroyed */
    }
  }

  /**
   * Destroys the instance of the EditorDiffExtender and cleans up after itself.
   */
  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;

    this.destroyMarkers();
    this.destroyViewZones();

    // All highlight layers belong to this comparison, including selection.
    for (const layer of [
      this._lineMarkerLayer,
      this._wordMarkerLayer,
      this._selectionMarkerLayer,
    ]) {
      try {
        layer.destroy();
      } catch {
        /* editor may be destroyed */
      }
    }

    // Only restore placeholder and remove CSS if editor still exists
    try {
      if (this._editor && !this._editor.isDestroyed()) {
        this._editor.setPlaceholderText(this._oldPlaceholderText);
        var editorView = lumine.views.getView(this._editor);
        if (editorView) {
          editorView.classList.remove("diff-view");
        }
      }
    } catch {
      /* editor may be destroyed */
    }
  }

  /**
   * Selects lines.
   *
   * @param startLine The line number that the selection starts at.
   * @param endLine The line number that the selection ends at (non-inclusive).
   */
  selectLines(startLine, endLine) {
    // don't want to highlight if they are the same (same numbers means chunk is
    // just pointing to a location to copy-to-right/copy-to-left)
    if (startLine < endLine) {
      var selectionMarker = this._selectionMarkerLayer.findMarkers({
        startBufferRow: startLine,
        endBufferRow: Math.min(endLine, this._editor.getLastBufferRow()),
      })[0];
      if (!selectionMarker) {
        this._createLineMarker(
          this._selectionMarkerLayer,
          startLine,
          endLine,
          "diff-view-selected",
        );
      }
    }
  }

  deselectLines(startLine, endLine) {
    if (startLine >= endLine) return;
    var selectionMarker = this._selectionMarkerLayer.findMarkers({
      startBufferRow: startLine,
      endBufferRow: Math.min(endLine, this._editor.getLastBufferRow()),
    })[0];
    if (selectionMarker) {
      selectionMarker.destroy();
    }
  }

  /**
   * Destroy the selection markers.
   */
  deselectAllLines() {
    this._selectionMarkerLayer.clear();
  }

  /**
   * Used to test whether there is currently an active selection highlight in
   * the editor.
   *
   * @return A boolean signifying whether there is an active selection highlight.
   */
  hasSelection() {
    if (this._selectionMarkerLayer.getMarkerCount() > 0) {
      return true;
    }
    return false;
  }

  /**
   * Enable soft wrap for this editor.
   */
  enableSoftWrap() {
    try {
      this._editor.setSoftWrapped(true);
    } catch {
      //console.log('Soft wrap was enabled on a text editor that does not exist.');
    }
  }

  /**
   * Removes the text editor without prompting a save.
   */
  cleanUp() {
    // if the pane that this editor was in is now empty, we will destroy it
    var editorPane = lumine.workspace.paneForItem(this._editor);
    if (
      typeof editorPane !== "undefined" &&
      editorPane != null &&
      editorPane.getItems().length == 1
    ) {
      editorPane.destroy();
    } else {
      this._editor.destroy();
    }
  }

  /**
   * Used to get the Text Editor object for this view. Helpful for calling basic
   * Text editor functions.
   *
   * @return The Text Editor object for this view.
   */
  getEditor() {
    return this._editor;
  }

  // ----------------------------------------------------------------------- //
  // --------------------------- PRIVATE METHODS --------------------------- //
  // ----------------------------------------------------------------------- //

  /**
   * Creates a marker and decorates its line and line number.
   *
   * @param markerLayer The marker layer to put the marker in.
   * @param startLineNumber A buffer line number to start highlighting at.
   * @param endLineNumber A buffer line number to end highlighting at.
   * @param highlightClass The type of highlight to be applied to the line.
   *    Could be a value of: ['diff-view-insert', 'diff-view-delete',
   *    'diff-view-select'].
   * @return The created line marker.
   */
  _createLineMarker(markerLayer, startLineNumber, endLineNumber, highlightClass) {
    var marker = markerLayer.markBufferRange(
      [
        [startLineNumber, 0],
        [endLineNumber, 0],
      ],
      { invalidate: "never" },
    );

    if (markerLayer === this._selectionMarkerLayer) {
      this._editor.decorateMarker(marker, { type: "line-number", class: highlightClass });
    }
    this._editor.decorateMarker(marker, { type: "line", class: highlightClass });

    return marker;
  }

  /**
   * Counts the screen rows spanned by a range of buffer lines. Equals the
   * number of buffer lines exactly when nothing in the range wraps.
   *
   * Includes the whole final line at the end of the buffer:
   * screenRowForBufferRow of a row past the last one clips to the last screen
   * row rather than one past it, which would undercount the final line.
   *
   * @param startRow The starting buffer row (inclusive).
   * @param endRow The ending buffer row (exclusive).
   * @return The number of screen rows.
   */
  getBufferRangeScreenRowCount(startRow, endRow) {
    if (startRow >= endRow) {
      return 0;
    }

    var startScreenRow = this._editor.screenRowForBufferRow(startRow);
    var lastBufferRow = this._editor.getLastBufferRow();
    var endScreenRow =
      endRow > lastBufferRow
        ? this._editor.getLastScreenRow() + 1
        : this._editor.screenRowForBufferRow(endRow);

    return endScreenRow - startScreenRow;
  }

  translateViewZones(translate) {
    this._viewZones = this._viewZones.filter((zone) => {
      const next = translate(zone.lineNumber);
      if (next == null) {
        this._destroyViewZone(zone);
        return false;
      }
      zone.lineNumber = next;
      return true;
    });
  }

  /**
   * Brings the view zones in line with a desired set, keyed by the buffer line
   * each one sits after, with -1 for a zone before the first line.
   *
   * Reconciled rather than rebuilt, and this is the whole point of the method:
   * destroying every zone and creating it again drops the editor's content
   * height for as long as it takes the new ones to land, and both editors
   * re-anchor their scroll position independently while it is short. They
   * re-anchor onto different rows, so a rebuild on each re-diff walked the two
   * sides apart. A zone that is already the right height is now left untouched.
   *
   * @param desired A Map of buffer line number to height in pixels.
   */
  syncViewZones(desired) {
    var kept = [];
    var component = this._editor.component;

    for (var zone of this._viewZones) {
      var wantedHeight = desired.get(zone.lineNumber);
      if (wantedHeight === undefined) {
        this._destroyViewZone(zone);
        continue;
      }
      // An insertion at a boundary can leave the marker inside a wrapped
      // line. Preserve the block, but move it back to the outermost row.
      const row = Math.max(0, zone.lineNumber);
      const column = zone.lineNumber < 0 ? 0 : this._editor.getBuffer().lineLengthForRow(row);
      const point = zone.marker.getHeadBufferPosition();
      if (point.row !== row || point.column !== column) {
        zone.marker.setHeadBufferPosition([row, column]);
      }
      if (wantedHeight !== zone.pixelHeight) {
        zone.element.style.minHeight = wantedHeight + "px";
        zone.pixelHeight = wantedHeight;
        // The component only notices a block growing on its own when the
        // element is rendered — its resize observer skips anything not in the
        // DOM, and a zone outside the viewport is not. Invalidating routes the
        // new height through the component's own measure pass, which measures
        // off-screen elements in its measurement area and applies every change
        // under the scroll anchor, so the viewport holds still while the
        // content above it changes size.
        if (component && component.invalidateBlockDecorationDimensions) {
          component.invalidateBlockDecorationDimensions(zone.decoration);
        }
      }
      // Claimed, so the creation pass below does not add a second one here.
      desired.delete(zone.lineNumber);
      kept.push(zone);
    }
    this._viewZones = kept;

    for (var [lineNumber, height] of desired) {
      this._createViewZone(lineNumber, height);
    }
  }

  /**
   * Destroys every view zone in this editor.
   */
  destroyViewZones() {
    for (var zone of this._viewZones) {
      this._destroyViewZone(zone);
    }
    this._viewZones = [];
  }

  /**
   * The view zones currently placed, for specs and cross-editor checks.
   * @return Array of view zone info objects.
   */
  getViewZones() {
    return this._viewZones;
  }

  _createViewZone(lineNumber, heightInPixels) {
    if (!(heightInPixels > 0) || lineNumber < -1) {
      return;
    }

    // A line the buffer no longer has cannot carry a spacer: callers work from
    // diff chunks, which an edit can outdate before the next diff arrives.
    var beforeFirstLine = lineNumber === -1;
    var bufferRow = beforeFirstLine ? 0 : lineNumber;
    if (bufferRow > this._editor.getLastBufferRow()) {
      return;
    }

    var element = this._editor.getElement().ownerDocument.createElement("div");
    element.className = "diff-view-offset";
    element.style.minHeight = heightInPixels + "px";

    // Mark at the END of the line content so the view zone appears after the
    // last screen row of a wrapped line, not after the first. A leading zone
    // sits at column zero instead, before even the first wrapped screen row.
    var marker = this._editor.markBufferPosition(
      [bufferRow, beforeFirstLine ? 0 : this._editor.getBuffer().lineLengthForRow(bufferRow)],
      { invalidate: "never" },
    );
    var decoration = this._editor.decorateMarker(marker, {
      type: "block",
      heightDependsOnWidth: false,
      position: beforeFirstLine ? "before" : "after",
      item: element,
    });

    this._viewZones.push({
      element: element,
      lineNumber: lineNumber,
      pixelHeight: heightInPixels,
      marker: marker,
      decoration: decoration,
    });
  }

  _destroyViewZone(zone) {
    try {
      if (zone.decoration) {
        zone.decoration.destroy();
      }
      if (zone.marker) {
        zone.marker.destroy();
      }
    } catch {
      /* editor may be destroyed */
    }
  }
};
