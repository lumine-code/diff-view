const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
describe("active comparison command availability", () => {
  it("requires a comparison and a writable copy destination while preserving mode toggles", async () => {
    const main = (await lumine.packages.activatePackage("diff-view")).mainModule;
    const available = (action) =>
      lumine.commands.canDispatch(lumine.workspace.getElement(), "diff-view:" + action);
    try {
      assert.equal(available("copy-to-right"), false);
      assert.equal(available("toggle-soft-wrap"), false);
      assert.equal(available("set-auto-diff"), true);
      const left = await lumine.workspace.open();
      left.setText("left");
      lumine.workspace.getActivePane().splitRight();
      const right = await lumine.workspace.open();
      right.setText("right");
      await main.diffPanes(null, null, { autoDiff: false, muteNotifications: true });
      assert.equal(available("copy-to-right"), true);
      assert.equal(available("toggle-soft-wrap"), true);
      right.setReadOnly(true);
      assert.equal(available("copy-to-right"), false);
      assert.equal(available("copy-to-left"), true);
      main.close();
      assert.equal(available("copy-to-left"), false);
    } finally {
      main.disable();
      await lumine.packages.deactivatePackage("diff-view");
    }
  });
});
