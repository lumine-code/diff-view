const { CompositeDisposable } = require("lumine");

// View zones balance the editors' content heights, so matching pixel offsets
// also aligns the text when either side wraps.
class SyncScroll {
  constructor(editor1, editor2, syncHorizontalScroll) {
    this._subscriptions = new CompositeDisposable();
    this._controller = new AbortController();
    const { signal } = this._controller;
    this._both = { horizontal: syncHorizontalScroll, signal };
    this._editors = [editor1, editor2].map((editor) => ({
      editor,
      view: lumine.views.getView(editor),
    }));

    const vertical = { signal };
    const horizontal = { vertical: false, horizontal: true, signal };
    this._editors.forEach(({ view }, index) => {
      if (!view) return;
      this._editors[index].visible = view.isVisible();
      this._subscriptions.add(
        view.onDidChangeScrollTop(() => this._syncFrom(index, vertical)),
        view.onDidChangeVisibility((visible) => {
          // A returning tab may restore its old physical scroll position
          // before the visibility notification. The visible peer leads.
          this._editors[index].visible = visible;
          if (visible) this._syncFrom(1 - index, this._both);
        }),
      );
      if (syncHorizontalScroll) {
        this._subscriptions.add(
          view.onDidChangeScrollLeft(() => this._syncFrom(index, horizontal)),
        );
      }
    });
  }

  _syncFrom(index, options) {
    const leader = this._editors[index];
    const follower = this._editors[1 - index];
    if (
      options.signal.aborted ||
      !leader.visible ||
      !follower.visible ||
      leader.editor.isDestroyed() ||
      follower.editor.isDestroyed()
    )
      return;
    follower.view.syncScrollFrom(leader.view, options);
  }

  dispose() {
    this._controller.abort();
    this._subscriptions.dispose();
  }

  matches(left, right, horizontal) {
    return (
      !this._controller.signal.aborted &&
      this._editors[0].editor === left &&
      this._editors[1].editor === right &&
      this._both.horizontal === horizontal
    );
  }

  syncPositions() {
    if (this._controller.signal.aborted) return;
    const activeEditor = lumine.workspace.getActiveTextEditor();
    // When neither diff editor is active, align from the left editor.
    this._syncFrom(activeEditor === this._editors[1].editor ? 1 : 0, this._both);
  }
}

module.exports = SyncScroll;
