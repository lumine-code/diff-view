const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("comparison guides in editor windows", () => {
  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("diff-view");
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("diff-view");
    await lumine.workspace.discardEditorWindows();
  });
  it("creates local guide geometry and pointer listeners in future windows", async (t) => {
    const main = lumine.packages.getActivePackage("diff-view").mainModule;
    main._addCenterLineElement();
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    const line = extra.getElement().querySelector(".diff-view-center-line");
    assert.notEqual(line, null);
    assert.equal(line.ownerDocument, extra.getDocument());
    const moved = t.mock.method(main, "_updateCenterLinePositions");
    const nativeWindow = extra.getDocument().defaultView;
    line.dispatchEvent(new nativeWindow.MouseEvent("mousedown", { bubbles: true }));
    extra.getDocument().dispatchEvent(new nativeWindow.MouseEvent("mousemove", { clientY: 100 }));
    assert.ok(moved.mock.callCount() > 0);
    extra.getDocument().dispatchEvent(new nativeWindow.MouseEvent("mouseup"));
    await lumine.workspace.attachWindow(extra);
    assert.equal(line.isConnected, false);
  });
});
