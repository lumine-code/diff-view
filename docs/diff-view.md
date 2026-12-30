# diff-view

Reports the current diff: its chunks, the two editors being compared, and which side is coloured as added.

|             |                                                         |
| ----------- | ------------------------------------------------------- |
| Version     | `1.0.0`                                                 |
| Provided by | `provideDiffView()` returning the query facade          |
| Consumed by | `consumeDiffView(service)`                              |
| Owner       | [`diff-view`](https://github.com/lumine-code/diff-view) |

For a package that wants to render the diff somewhere else — a scrollbar overview is the existing consumer — or to switch the comparison off while something else takes over the editors.

## Registration

In your `package.json`:

```json
{
  "consumedServices": {
    "diff-view": {
      "versions": { "^1.0.0": "consumeDiffView" }
    }
  }
}
```

## Contract

```ts
type DiffViewService = {
  getDiffView(): DiffState | null;
  getMarkerLayers(): Promise<DiffMarkerLayers | null>;
  diffEditors(
    editor1: TextEditor,
    editor2: TextEditor,
    options?: DiffOptions,
  ): Promise<{ editor1: TextEditor; editor2: TextEditor } | null>;
  disable(): void;
  onDidUpdate(callback: (state: DiffState | null) => void): Disposable;
};

type DiffMarkerLayers = {
  editor1?: EditorMarkerLayers;
  editor2?: EditorMarkerLayers;
};

type EditorMarkerLayers = {
  id: number;
  lineMarkerLayer: DisplayMarkerLayer;
  selectionMarkerLayer: DisplayMarkerLayer;
  highlightType: "added" | "removed";
};

type DiffOptions = {
  autoDiff?: boolean;
  diffWords?: boolean;
  ignoreWhitespace?: boolean;
  computeTimeout?: number;
  turnOffSoftWrap?: boolean;
  muteNotifications?: boolean;
  hideDocks?: boolean;
  scrollSyncType?: "Vertical + Horizontal" | "Vertical" | "None";
  addedColorSide?: "left" | "right";
};

type DiffState = {
  chunks: Chunk[];
  editor1: TextEditor | undefined;
  editor2: TextEditor | undefined;
  addedColorSide: "left" | "right";
};
```

| Member              | Description                                                     |
| ------------------- | --------------------------------------------------------------- |
| `getDiffView()`     | The current diff, or **`null` when no comparison is running**.  |
| `getMarkerLayers()` | Waits for the next comparison to publish its marker layers.     |
| `diffEditors(a, b)` | Starts a comparison of the two editors and resolves when ready. |
| `disable()`         | Turns comparison off and closes editors it created.             |
| `onDidUpdate(cb)`   | Fires when the diff is recomputed.                              |

## Minimal example

```js
const { CompositeDisposable, Disposable } = require("lumine");

module.exports = {
  consumeDiffView(service) {
    this.diffView = service;
    const disposables = new CompositeDisposable();
    disposables.add(
      service.onDidUpdate(() => this.redraw()),
      new Disposable(() => {
        this.diffView = null;
        this.redraw();
      }),
    );
    return disposables;
  },

  chunksFor(editor) {
    const state = this.diffView?.getDiffView();
    if (!state) return [];
    if (editor !== state.editor1 && editor !== state.editor2) return [];
    return state.chunks;
  },
};
```

## Behavior

`getDiffView()` returning `null` is the normal resting state — most of the time no comparison is running. Check it on every read rather than caching the state object.

`editor1` and `editor2` may each be `undefined` even when a diff exists, since the extenders are resolved independently. Guard both.

**`addedColorSide` matters if you draw colours.** It says which side is being treated as the additions, and it flips when the user swaps the comparison; drawing added/removed without reading it produces a diff whose colours are inverted half the time.

Chunks describe rows in the two editors' buffers. Re-read them after every `onDidUpdate` rather than holding them across edits.

During Auto Diff, unchanged word highlights and alignment gaps can stay visible while the next comparison runs. Navigation and copying require current buffer revisions. Large comparisons keep word offsets in memory and render word markers near each viewport. Use the service's chunks for a document-wide overview. The line and selection marker layers still cover the whole comparison.

Diff View aligns corresponding rows with block decorations and uses Core's `linkScroll()` for the two viewports. The editor receiving input drives the shared native animation when available. `Vertical` leaves horizontal offsets independent and `None` creates no link. Earlier Core versions use `syncScrollFrom()` on each changed axis.

`getDiffView().grouped` is true when detailed alignment exceeded its bounded refinement budget. Its larger chunks still cover every change, and copying uses the complete original snapshot ranges. Consumers may label this coarser presentation rather than interpreting each highlighted line as an independently changed line. Large comparisons are cooperative and revision-bound; a new comparison cancels obsolete publication. Large copy operations prepare source edits and publish atomically in one undo step.

Automatic recomputation pauses and clears chunks and synchronized scrolling while either editor uses None. It resumes with current source when both return to a real grammar and Auto Diff is enabled. Explicit `diffEditors()` comparisons remain available with None.

`diffEditors()` accepts existing editors and optional overrides for the listed settings. It resolves to the compared editors, or `null` when opening is cancelled or fails. `getMarkerLayers()` waits for the next comparison publication, rather than reading the current state; call it before starting a comparison when its layers are needed. Its object is keyed by `editor1` and `editor2`, and package deactivation resolves pending waiters with `null`.

`onDidUpdate` fires on recomputation, which includes the comparison being torn down — so a callback should handle `getDiffView()` answering `null`.

**An update can also carry no chunks for a comparison that is still running.** Small, difficult line comparisons run in a worker under the Compute Timeout budget. When the comparison exhausts that budget, the update reports empty chunks so consumers clear what they drew, and `getMarkerLayers()` resolves with the empty layers.

## Teardown

Return a `Disposable` that unsubscribes and clears what you drew. The marker layers belong to `diff-view`; do not destroy them, and do not call `disable()` as part of your own teardown — that turns off a feature the user asked for.

## Versioning

`1.0.0` provided, `^1.0.0` consumed. A change that breaks this shape gets a new service name rather than a new major version, and both sides move in the same release.
