const { CompositeDisposable } = require("lumine");

// Keep offsets on the row pair. Only rows near this editor's viewport need
// live markers. Use screen rows so a large fold cannot expand the window.
const RESERVE = 96;
const REFILL = 32;

module.exports = class WordWindow {
  constructor(extender, side, type, getRows) {
    this.extender = extender;
    this.side = side;
    this.getRows = getRows;
    this.editor = extender.getEditor();
    this.view = this.editor.getElement();
    this.ranges = new WeakMap();
    this.mounted = new Map();
    this.rows = new Set();
    this.subscriptions = new CompositeDisposable();
    this.decoration = extender.decorateWordLayer(type);
    this.subscriptions.add(
      this.view.onDidChangeScrollTop(() => this.refresh()),
      this.view.onDidChangeScrollGeometry(() => this.refresh(true)),
      this.view.onDidChangeVisibility((visible) => {
        if (visible) this.refresh(true);
      }),
    );
  }

  add(record, start, end) {
    let spans = this.ranges.get(record);
    if (!spans) {
      spans = [];
      this.ranges.set(record, spans);
    }
    spans.push(start, end);
    if (!this.rows.has(record[this.side])) return;
    let markers = this.mounted.get(record);
    if (!markers) this.mounted.set(record, (markers = []));
    markers.push(this.extender.markWord(record[this.side], start, end));
  }

  remove(record) {
    const markers = this.mounted.get(record);
    if (!markers) return;
    this.mounted.delete(record);
    for (const marker of markers) marker.destroy();
  }

  refresh(force = false) {
    if (this.updating || this.disposed || this.editor.isDestroyed() || !this.view.isVisible())
      return;
    const [first, last] = this.editor.getVisibleRowRange();
    if (!Number.isFinite(first) || !Number.isFinite(last) || last < first) return;
    if (!force && first >= this.start + REFILL && last <= this.end - REFILL) return;
    this.updating = true;
    try {
      this.start = first - RESERVE;
      this.end = last + RESERVE;
      const rows = new Set(
        this.editor.bufferRowsForScreenRows(
          Math.max(0, this.start),
          Math.min(this.editor.getLastScreenRow(), this.end),
        ),
      );
      this.rows = rows;
      const index = this.getRows();
      this.editor.batchDecorations(() => {
        for (const record of this.mounted.keys()) {
          if (!rows.has(record[this.side]) || index.get(record[this.side]) !== record)
            this.remove(record);
        }
        for (const row of rows) {
          const record = index.get(row);
          if (!record || this.mounted.has(record)) continue;
          const spans = this.ranges.get(record);
          if (!spans) continue;
          const markers = [];
          this.mounted.set(record, markers);
          for (let i = 0; i < spans.length; i += 2) {
            markers.push(this.extender.markWord(row, spans[i], spans[i + 1]));
          }
        }
      });
    } finally {
      this.updating = false;
    }
  }

  dispose() {
    this.disposed = true;
    this.subscriptions.dispose();
    this.decoration.destroy();
    this.mounted.clear();
    this.rows.clear();
  }
};
