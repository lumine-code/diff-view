# diff-view

A split pane diff tool.

Compare files side-by-side with synchronized scrolling, soft-wrap support, git integration, and context menus.

Quick line comparisons finish in the window. Comparisons within the text and line limits that exceed the quick pass run in a worker and keep the window responsive during exact alignment. Large comparisons use immutable text snapshots and yield during normalization and comparison. Shared prefixes and suffixes narrow detailed comparison to the changed region. When that region exceeds the detail budget, the footer labels a grouped difference covering all changed text. Copying the group remains exact and undoable. Expensive word comparisons run in the worker after line highlights appear. Word detail is omitted for grouped regions, lines longer than 65,536 UTF-16 units and comparisons that exceed the remaining timeout. EOL style and trailing newline differences remain ignored, and Ignore Whitespace retains line-trimming semantics. Superseded comparisons stop before publishing results. Copy preserves the source fragment's line endings without converting it into a single string.

## Features

- **Side-by-side diff**: highlights added, removed, and changed lines in two editors.
- **Word diff**: highlights the changed words within each modified line.
- **Git integration**: diff the active file against its git HEAD or a previous commit.
- **Saved-file comparison**: diff the current buffer against the version on disk, including externally changed or removed files.
- **Soft-wrap support**: diff works correctly with soft wrap enabled, including proper line offsets and scroll synchronization.
- **Buffer-based scroll sync**: uses buffer line positions for proper alignment across different soft-wrap settings.
- **Quick toggle buttons**: footer buttons for soft-wrap toggle and equalizing pane widths.
- **Context menus**: right-click on tree-view files to "Diff with Active File".
- **Scrollbar markers**: shows the diff chunks on the scrollbar and minimap via the marker hub.

![Compare the current file with its committed version side by side.](.github/demo.png)

## Installation

To install `diff-view` search for it in the Install pane of the Lumine settings, or run the command `lumine --install lumine-code/diff-view`.

## Commands

Commands available in `lumine-workspace`:

- `diff-view:enable`: start a diff between two panes,
- `diff-view:toggle`: toggle diff on/off,
- `diff-view:disable`: stop the current diff and close editors created for it,
- `diff-view:close`: stop the current diff and leave both editors open,
- `diff-view:next-diff`: jump to next difference,
- `diff-view:prev-diff`: jump to previous difference,
- `diff-view:copy-to-right`: copy current diff chunk to right editor,
- `diff-view:copy-to-left`: copy current diff chunk to left editor,
- `diff-view:git-head`: diff active file with git HEAD,
- `diff-view:git-commit`: diff active file with previous commit,
- `diff-view:diff-with-saved-file`: diff the current buffer with the version saved on disk,
- `diff-view:toggle-soft-wrap`: toggle soft wrap during diff,
- `diff-view:equalize-widths`: equalize pane widths,
- `diff-view:toggle-center-line`: toggle center line indicator,
- `diff-view:set-ignore-whitespace`: toggle ignore whitespace,
- `diff-view:set-auto-diff`: toggle auto diff.

## Customization

The diff highlights follow `--syntax-color-added` and `--syntax-color-removed`. Override their package-specific aliases in your stylesheet, e.g. in `styles.css`:

```css
lumine-text-editor {
  --diff-view-added-color: #4caf50;
  --diff-view-removed-color: #f44336;
}
```

## Services

- [`diff-view`](docs/diff-view.md): provided to let other packages programmatically start, control, and inspect diffs — exposes `diffEditors(editor1, editor2, options)`, `getMarkerLayers()`, and `disable()`.
- [`diff-view`](docs/diff-view.md): provided to scrollbar-marker consumers — exposes `getDiffView()` with the current diff chunks and editors, plus an `onDidUpdate(callback)` subscription.
- `marker.layer`: provided to draw the diff chunks on the editor's overview maps (scrollbar, minimap).
- `tree-view.selection`: consumed to resolve the file under a Tree View command target.

## Contributing

Got ideas to make this package better, found a bug, or want to help add new features? Just drop your thoughts on GitHub. Any feedback is welcome!
