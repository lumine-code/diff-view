// A pane can move to another window and a file can move away and back
// while the comparison waits for a loader or a repository.
function captureTarget(editor, pane = lumine.workspace.paneForItem(editor)) {
  const buffer = editor.getBuffer();
  const pathRevision = buffer.getPathRevision();
  const textRevision = buffer.getTextRevision();
  const container = pane?.getContainer();
  const sameDocument = () =>
    !editor.isDestroyed() &&
    editor.getBuffer() === buffer &&
    buffer.getPathRevision() === pathRevision;
  const samePane = () =>
    lumine.workspace.paneForItem(editor) === pane && pane?.getContainer() === container;
  const unchanged = () => sameDocument() && buffer.getTextRevision() === textRevision;
  return {
    editor,
    pane,
    textRevision,
    isCurrent: () => sameDocument() && samePane(),
    unchanged: () => unchanged() && samePane(),
    // A generated snapshot still belongs to the comparison if moved to
    // another pane. A moved file tab, Save As or a user edit is independent.
    canRelease: () => unchanged() && (!buffer.getPath() || samePane()),
  };
}

function bindEditors(request, editors) {
  request.editors = editors;
  if (!editors) return;
  if (editors.createdEditor1 || (request.allowGitFallback && editors.editor1)) {
    request.source ??= captureTarget(editors.editor1);
  }
  if (editors.createdEditor2) request.target ??= captureTarget(editors.editor2);
  if (request.source) editors.source = request.source;
  if (request.target) editors.target = request.target;
}

function preserveEditor(editors, editor) {
  if (editors?.editor1 === editor) {
    editors.createdEditor1 = false;
    editors.cleanupEditor1 = false;
    editors.ownedPane1 = null;
  }
  if (editors?.editor2 === editor) {
    editors.createdEditor2 = false;
    editors.cleanupEditor2 = false;
    editors.ownedPane2 = null;
  }
}

// Observe the actual attachment. An opener can reuse an existing editor,
// and a did-open listener can move, edit or rename it before open resolves.
async function openComparisonTarget(filePath, options) {
  const workspace = lumine.workspace;
  const existing = new Map();
  if (filePath) {
    for (const editor of workspace.getTextEditorsForPath(filePath)) {
      existing.set(editor, captureTarget(editor));
    }
  }
  const added = new WeakMap();
  const panes = new WeakSet();
  const editorLease = workspace.onDidAddTextEditor(({ textEditor, pane }) => {
    if (!existing.has(textEditor) && !added.has(textEditor)) {
      added.set(textEditor, captureTarget(textEditor, pane));
    }
  });
  const paneLease = options.split ? workspace.onDidAddPane(({ pane }) => panes.add(pane)) : null;
  let editor;
  try {
    editor = await workspace.open(filePath, {
      ...options,
      opener: filePath ? "text-editor" : undefined,
      activateItem: false,
      activatePane: false,
    });
  } finally {
    editorLease.dispose();
    paneLease?.dispose();
  }
  if (!workspace.isTextEditor(editor) || editor.isDestroyed()) return null;
  const target = existing.get(editor) ?? added.get(editor);
  if (!target?.isCurrent() || (options.pane && target.pane !== options.pane)) return null;
  if (filePath ? !workspace.getTextEditorsForPath(filePath).includes(editor) : editor.getPath()) {
    return null;
  }
  target.created =
    added.has(editor) && target.unchanged() && editor.getFileState() === "unmodified";
  target.ownedPane = target.created && panes.has(target.pane) ? target.pane : null;
  return target;
}

function rightOf(sourcePane) {
  const panes = sourcePane.getContainer().getPanes();
  const index = panes.indexOf(sourcePane);
  if (index < 0) throw new Error("The current editor is no longer open in a workspace pane.");
  const sibling = panes[index + 1];
  return { pane: sibling ?? sourcePane.splitRight(), created: !sibling };
}

module.exports = { captureTarget, openComparisonTarget, rightOf, bindEditors, preserveEditor };
