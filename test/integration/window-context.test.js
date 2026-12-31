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
  function guide() {
    const main = lumine.packages.getActivePackage("diff-view").mainModule;
    lumine.workspace.getElement().style.cssText =
      "position:fixed;left:0;top:0;width:720px;height:420px";
    main._addCenterLineElement();
    const element = document.querySelector(".diff-view-center-line");
    const box = main._getCenterContainer(document).getBoundingClientRect();
    assert.ok(box.height > 100);
    const mouse = (type, y, button, buttons) =>
      element.dispatchEvent(new MouseEvent(type, { bubbles: true, clientY: y, button, buttons }));
    return { main, element, box, mouse };
  }

  it("enlarges the guide without animating its layout height", () => {
    const { element } = guide();
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    assert.equal(element.offsetHeight, 3);
    assert.equal(
      getComputedStyle(element).transitionProperty,
      reduced ? "none" : "opacity, transform",
    );
  });

  it("only starts on the primary button and retires a lost release before the next motion", () => {
    const { main, mouse, box } = guide();
    const original = main.centerLinePosition;
    mouse("mousedown", box.top + 10, 2, 2);
    assert.ok(!main._centerLineDragCleanup);
    mouse("mousedown", box.top + 10, 0, 1);
    mouse("mousemove", box.top + 45, 0, 0);
    assert.ok(!main._centerLineDragCleanup);
    mouse("mousemove", box.top + 20, 0, 1);
    assert.equal(main.centerLinePosition, original);
  });

  it("coalesces guide motion and uses the primary release even if bubbling stops", async (t) => {
    const { main, element, mouse, box } = guide();
    const update = t.mock.method(main, "_updateCenterLinePositions");
    mouse("mousedown", box.top + 10, 0, 1);
    for (let i = 0; i < 60; i++) mouse("mousemove", box.top + 20 + i, 0, 1);
    assert.equal(update.mock.callCount(), 0);
    mouse("mouseup", box.top + 30, 2, 1);
    assert.ok(main._centerLineDragCleanup);
    const y = Math.floor(box.top + box.height * 0.75);
    element.addEventListener("mouseup", (event) => event.stopPropagation(), { once: true });
    mouse("mouseup", y, 0, 0);
    assert.ok(!main._centerLineDragCleanup);
    assert.equal(update.mock.callCount(), 1);
    assert.equal(main.centerLinePosition, (y - box.top) / box.height);
    await new Promise(requestAnimationFrame);
    assert.equal(main.centerLinePosition, (y - box.top) / box.height);
  });

  it("applies a return to the press point before the queued frame", async () => {
    const { main, mouse, box } = guide();
    const start = Math.floor(box.top + box.height * 0.5);
    mouse("mousedown", start, 0, 1);
    mouse("mousemove", start + 35, 0, 1);
    await globalThis.waitForFrames(
      () => main.centerLinePosition === (start + 35 - box.top) / box.height,
      { description: "the guide to leave the original press point" },
    );
    mouse("mousemove", start, 0, 1);
    mouse("mouseup", start, 0, 0);
    assert.equal(main.centerLinePosition, (start - box.top) / box.height);
    await new Promise(requestAnimationFrame);
    assert.equal(main.centerLinePosition, (start - box.top) / box.height);
  });

  it("cancels a pending guide frame on window blur and on removal", async () => {
    const { main, mouse, box } = guide();
    const original = main.centerLinePosition;
    mouse("mousedown", box.top + 10, 0, 1);
    mouse("mousemove", box.top + 72, 0, 1);
    window.dispatchEvent(new FocusEvent("blur"));
    assert.ok(!main._centerLineDragCleanup);
    mouse("mousedown", box.top + 40, 0, 1);
    mouse("mousemove", box.top + 71, 0, 1);
    main._removeCenterLineElements();
    await new Promise(requestAnimationFrame);
    assert.equal(main.centerLinePosition, original);
    assert.ok(!main._centerLineDragCleanup);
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
    extra
      .getDocument()
      .dispatchEvent(new nativeWindow.MouseEvent("mousemove", { clientY: 100, buttons: 1 }));
    extra.getDocument().dispatchEvent(new nativeWindow.MouseEvent("mouseup", { clientY: 100 }));
    assert.ok(moved.mock.callCount() > 0);
    assert.ok(!main._centerLineDragCleanup);
    await lumine.workspace.attachWindow(extra);
    assert.equal(line.isConnected, false);
  });
});
