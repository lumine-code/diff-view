const { CompositeDisposable } = require("lumine");

const VERTICAL = 1;
const HORIZONTAL = 2;

/**
 * Synchronizes scrolling between two editors with soft-wrap and view zone support.
 * Uses direct scrollTop positioning since view zones ensure both editors have
 * equal total content heights.
 */
class SyncScroll {
  constructor(editor1, editor2, syncHorizontalScroll) {
    this._axes = syncHorizontalScroll ? VERTICAL | HORIZONTAL : VERTICAL;
    this._subscriptions = new CompositeDisposable();
    this._activeSync = null;
    this._editors = [editor1, editor2].map((editor) => ({
      editor,
      view: lumine.views.getView(editor),
    }));

    this._editors.forEach(({ view }, index) => {
      if (!view) return;
      this._subscriptions.add(view.onDidChangeScrollTop(() => this._syncFrom(index, VERTICAL)));
      if (syncHorizontalScroll) {
        this._subscriptions.add(
          view.onDidChangeScrollLeft(() => this._syncFrom(index, HORIZONTAL)),
        );
      }
    });
  }

  /**
   * The follower goes through the component rather than the element: the
   * element's setters defer rendering to the scheduler's next animation
   * frame, which trails the scrolled editor's own synchronous paint by one
   * frame for the whole glide. Apply the pending axes and render synchronously.
   */
  _syncFrom(index, axes) {
    if (!this._subscriptions) return;
    if (this._activeSync) {
      // Follower events echo our own offsets. Changes triggered on the leader
      // during that notification still belong to this update.
      if (this._activeSync.index === index) this._activeSync.axes |= axes;
      return;
    }

    const leader = this._editors[index];
    const follower = this._editors[1 - index];
    if (leader.editor.isDestroyed?.() || follower.editor.isDestroyed?.()) return;
    const request = (this._activeSync = { index, axes });
    try {
      const source = leader.view?.getComponent?.();
      if (!source || !this._subscriptions) return;
      const target = follower.view?.getComponent?.();
      if (!target) return;

      let changed = false;
      while (this._subscriptions && request.axes) {
        const pending = request.axes;
        request.axes = 0;
        if (pending & VERTICAL) {
          const top = source.getScrollTop();
          if (!this._subscriptions) return;
          changed = target.setScrollTop(top) || changed;
        }
        if (this._subscriptions && (pending & HORIZONTAL) !== 0) {
          const left = source.getScrollLeft();
          if (!this._subscriptions) return;
          changed = target.setScrollLeft(left) || changed;
        }
        if (this._subscriptions && changed && !request.axes) {
          changed = false;
          target.updateSync();
        }
      }
    } finally {
      this._activeSync = null;
    }
  }

  dispose() {
    const subscriptions = this._subscriptions;
    this._subscriptions = null;
    subscriptions?.dispose();
  }

  syncPositions() {
    if (!this._subscriptions) return;
    const activeEditor = lumine.workspace.getActiveTextEditor();
    // When neither diff editor is active, align from the left editor.
    this._syncFrom(activeEditor === this._editors[1].editor ? 1 : 0, this._axes);
  }
}

module.exports = SyncScroll;
