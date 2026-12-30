// View zones balance the editors' content heights, so matching pixel offsets
// also aligns the text when either side wraps.
class SyncScroll {
  constructor(editor1, editor2, syncHorizontalScroll) {
    this.left = editor1;
    this.right = editor2;
    this.horizontal = syncHorizontalScroll;
    this.first = editor1.getElement();
    this.second = editor2.getElement();
    this.link = this.first.linkScroll
      ? this.first.linkScroll(this.second, { horizontal: syncHorizontalScroll })
      : linkOffsets(this.first, this.second, syncHorizontalScroll);
  }

  dispose() {
    this.link?.dispose();
    this.link = null;
  }

  matches(left, right, horizontal) {
    return (
      !!this.link && left === this.left && right === this.right && horizontal === this.horizontal
    );
  }

  syncPositions() {
    const active = lumine.workspace.getActiveTextEditor();
    this.link?.syncFrom(active === this.right ? this.second : this.first);
  }
}

// Compatibility for Core revisions that only provide one-shot synchronization.
function linkOffsets(first, second, horizontal) {
  const { CompositeDisposable } = require("lumine");
  const subscriptions = new CompositeDisposable();
  const controller = new AbortController();
  const { signal } = controller;
  const both = { horizontal, signal };
  const top = { signal };
  const side = { vertical: false, horizontal: true, signal };
  const shown = new Set([first, second].filter((view) => view.isVisible()));
  const syncFrom = (source, axes = both) => {
    const other = source === first ? second : first;
    if (!signal.aborted && shown.size === 2) other.syncScrollFrom(source, axes);
  };
  for (const view of [first, second]) {
    subscriptions.add(
      view.onDidChangeScrollTop(() => syncFrom(view, top)),
      view.onDidChangeVisibility((visible) => {
        if (!visible) return shown.delete(view);
        shown.add(view);
        syncFrom(view === first ? second : first);
      }),
    );
    if (horizontal) subscriptions.add(view.onDidChangeScrollLeft(() => syncFrom(view, side)));
  }
  return {
    syncFrom,
    dispose() {
      controller.abort();
      subscriptions.dispose();
    },
  };
}

module.exports = SyncScroll;
