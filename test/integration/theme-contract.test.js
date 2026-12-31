const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

describe("diff toggle theme colors", () => {
  it("keeps the loading rings inside a fixed scroll range throughout their turn", () => {
    const stylesheet = lumine.themes.requireStylesheet(
      path.join(__dirname, "../..", "styles", "diff-view.css"),
    );
    const port = document.createElement("div");
    port.style.cssText = "width:24px;height:24px;font-size:24px;overflow:auto";
    const spinner = document.createElement("span");
    spinner.className = "diff-view-loading-icon";
    spinner.style.display = "block";
    port.append(spinner);
    globalThis.attachToDOM(port);
    try {
      assert.equal(spinner.offsetWidth, 24);
      assert.equal(spinner.offsetHeight, 24);
      const rings = spinner.getAnimations({ subtree: true });
      assert.equal(rings.length, matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 2);
      for (const ring of rings) ring.pause();
      for (const time of [0, 150, 300, 450, 600, 750, 900, 1050]) {
        for (const ring of rings) ring.currentTime = time;
        assert.equal(port.scrollWidth, port.clientWidth);
        assert.equal(port.scrollHeight, port.clientHeight);
      }
    } finally {
      port.remove();
      stylesheet.dispose();
    }
  });

  it("pairs the selected button foreground with its filled background", () => {
    const stylesheet = lumine.themes.requireStylesheet(
      path.join(__dirname, "../..", "styles", "diff-view.css"),
    );
    const container = document.createElement("div");
    container.className = "diff-view-ui";
    container.style.cssText =
      "--button-background-color-selected: rgb(10,20,30); --button-text-color-selected: rgb(240,230,220); --text-color-selected: rgb(100,110,120);";
    container.innerHTML =
      '<button class="btn ignore-whitespace selected">Ignore Whitespace</button>';
    globalThis.attachToDOM(container);
    try {
      const style = getComputedStyle(container.firstElementChild);
      assert.equal(style.backgroundColor, "rgb(10, 20, 30)");
      assert.equal(style.color, "rgb(240, 230, 220)");
    } finally {
      container.remove();
      stylesheet.dispose();
    }
  });
});
