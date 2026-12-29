const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Copying a difference at end of file", () => {
  let main, left, right, service;

  beforeEach(async (t) => {
    for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
      t.mock.method(lumine.shell, method, async () => {});
    const openWindowResult = Promise.resolve();
    t.mock.method(lumine.application, "openWindow", () => openWindowResult);
    globalThis.attachToDOM(lumine.workspace.getElement());
    main = (await lumine.packages.activatePackage("diff-view")).mainModule;
    service = main.provideDiffView();
    left = await lumine.workspace.open();
    right = await lumine.workspace.open(null, { split: "right" });
  });

  afterEach(() => {
    service.disable();
    left?.destroy();
    right?.destroy();
    main = left = right = service = null;
  });

  async function compare(leftText, rightText) {
    left.setText(leftText);
    right.setText(rightText);
    await service.diffEditors(left, right, { autoDiff: false, muteNotifications: true });
    assert.equal(service.getDiffView().chunks.length, 1);
    lumine.commands.dispatch(lumine.workspace.getElement(), "diff-view:next-diff");
  }

  it("appends the left chunk after the right editor's existing final text", async () => {
    await compare("same\nadded", "same");
    lumine.commands.dispatch(lumine.workspace.getElement(), "diff-view:copy-to-right");
    assert.equal(right.getText(), "same\nadded");
  });

  it("appends the right chunk after the left editor's existing final text", async () => {
    await compare("same", "same\nadded");
    lumine.commands.dispatch(lumine.workspace.getElement(), "diff-view:copy-to-left");
    assert.equal(left.getText(), "same\nadded");
  });

  it("uses an existing final newline without inserting another one", async () => {
    await compare("same\nadded\n", "same\n");
    lumine.commands.dispatch(lumine.workspace.getElement(), "diff-view:copy-to-right");
    assert.equal(right.getText(), "same\nadded\n");
  });

  it("appends with the destination line ending and undoes the separator together with the text", async () => {
    await compare("a\r\nb\r\nadded", "a\r\nb");
    right.getBuffer().clearUndoStack();
    await main.copyToRight();
    assert.equal(right.getText(), "a\r\nb\r\nadded");
    right.undo();
    assert.equal(right.getText(), "a\r\nb");
    assert.equal(right.getBuffer().undo(), false);
  });

  it("drops the clipped final selection marker on leaving the last change", async () => {
    await compare("same\nold", "same\nnew");
    const layer = main.diffView.getMarkerLayers().editor1.selectionMarkerLayer;
    assert.equal(layer.getMarkerCount(), 1);
    left.setCursorBufferPosition([1, 2]);
    assert.equal(layer.getMarkerCount(), 1);
    left.setCursorBufferPosition([0, 0]);
    assert.equal(layer.getMarkerCount(), 0);
  });

  async function twoChanges() {
    left.setText("start\nold\nshared\nother\nend\n");
    right.setText("start\nnew\nshared\nsecond\nend\n");
    await service.diffEditors(left, right, { autoDiff: false, muteNotifications: true });
    assert.equal(service.getDiffView().chunks.length, 2);
    left.setCursorBufferPosition([1, 0]);
    return left.addCursorAtBufferPosition([3, 0]);
  }

  it("does not copy an extra difference after removing a cursor", async () => {
    const second = await twoChanges();
    second.destroy();
    assert.equal(left.getCursors().length, 1);
    await main.copyToRight();
    assert.equal(right.getText(), "start\nold\nshared\nsecond\nend\n");
  });

  it("copies both selected changes from one snapshot and restores them in a single undo", async () => {
    await twoChanges();
    const original = right.getText();
    right.getBuffer().clearUndoStack();
    await main.copyToRight();
    assert.equal(right.getText(), left.getText());
    right.undo();
    assert.equal(right.getText(), original);
    assert.equal(right.getBuffer().undo(), false);
  });

  it("copies only the navigated change after leaving a multiple selection", async () => {
    await twoChanges();
    lumine.commands.dispatch(lumine.workspace.getElement(), "diff-view:next-diff");
    await main.copyToLeft();
    assert.equal(left.getText(), "start\nnew\nshared\nother\nend\n");
  });

  it("aligns the rendered content heights when the changed final line has no newline", async () => {
    await compare("same\nadded", "same");
    for (let frame = 0; frame < 3; frame++) {
      left.getElement().getComponent().updateSync();
      right.getElement().getComponent().updateSync();
      await new Promise(requestAnimationFrame);
    }
    const leftHeight = left.getElement().getComponent().getContentHeight();
    const rightHeight = right.getElement().getComponent().getContentHeight();
    assert.ok(leftHeight > 0);
    assert.equal(rightHeight, leftHeight);
  });
});
