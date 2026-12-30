"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const frame = () => new Promise(requestAnimationFrame);
function stats(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  return [0.5, 0.95, 1].map((q) => sorted[Math.ceil(sorted.length * q) - 1]);
}

test("refreshes dense comparisons without blanking the next visible change", async (t) => {
  const rows = 3600,
    edits = 10,
    scrollSteps = 24;
  const host = lumine.workspace.getElement();
  const priorStyle = host.style.cssText;
  host.style.cssText = "position:fixed;inset:0;width:1000px;height:560px";
  globalThis.attachToDOM(host);
  await (
    await lumine.packages.activatePackage("language-text")
  ).resourceLoadPromise;
  const pack = await lumine.packages.activatePackage("diff-view");
  assert.equal(fs.realpathSync(pack.path), fs.realpathSync(path.resolve(__dirname, "..")));
  const main = pack.mainModule;
  const left = await lumine.workspace.open();
  const right = await lumine.workspace.open(null, { split: "right" });
  t.after(() => {
    main.disable();
    left.destroy();
    right.destroy();
    host.style.cssText = priorStyle;
  });
  const a = left.getElement(),
    b = right.getElement();
  const lines = Array.from({ length: rows }, (_, i) => (i % 3 ? "same " + i : "old " + i));
  left.setText(lines.join("\n"));
  right.setText(
    lines
      .slice(3)
      .map((text, i) => (i % 3 ? text : "new " + (i + 3)))
      .join("\n"),
  );
  for (const editor of [left, right]) {
    editor.getElement().setUpdatedSynchronously(false);
    editor.setSoftWrapped(false);
    lumine.grammars.assignGrammar(editor, lumine.grammars.grammarForScopeName("text.plain"));
    editor.setCursorBufferPosition([0, 0]);
    editor.getElement().setScrollTop(0);
  }
  const idle = [];
  let last = await frame();
  for (let i = 0; i < 16; i++) {
    const now = await frame();
    idle.push(now - last);
    last = now;
  }
  const cadenceMs = stats(idle)[0];
  const service = main.provideDiffView();
  let published = 0;
  let publications = 0;
  const subscription = service.onDidUpdate((data) => {
    if (data?.chunks.length) {
      publications++;
      published = performance.now();
    }
  });
  t.after(() => subscription.dispose());
  const open = performance.now();
  await main.diffEditors(left, right, {
    autoDiff: true,
    computeTimeout: 0,
    scrollSyncType: "Vertical",
  });
  const openMs = performance.now() - open,
    linesMs = published - open;
  await frame();
  await frame();
  assert.ok(a.clientHeight > 300 && b.clientHeight > 300);
  const view = main.diffView;
  const ext = [view._editorDiffExtender1, view._editorDiffExtender2];
  const layers = ext.flatMap((e) => [
    e.getLineMarkerLayer(),
    e._wordMarkerLayer,
    e.getSelectionMarkerLayer(),
  ]);
  const gap = ext[1].getViewZones()[0];
  assert.ok(gap?.element.isConnected);
  assert.equal(view.getNumDifferences(), rows / 3 - 1);
  const counts = layers.map((layer) => layer.getMarkerCount());
  // The first pair differs in both words, followed by three one-sided rows.
  const changes = rows / 3 - 1;
  assert.deepEqual(counts, [changes, changes + 4, 0, changes, changes + 1, 0]);
  const line = (ed, row) => ed.component.lineComponentForRow(row)?.element;
  const latencies = [],
    refresh = [],
    intervals = [];
  let missing = 0,
    replaced = 0,
    previous = await frame();
  const markers = layers[0].getMarkers().concat(layers[3].getMarkers());
  for (let i = 0; i < edits; i++) {
    const text = i % 2 ? "o" : "O";
    published = 0;
    const start = performance.now();
    left.setTextInBufferRange(
      [
        [6, 0],
        [6, 1],
      ],
      text,
    );
    let shown = false;
    do {
      const now = await frame();
      intervals.push(now - previous);
      previous = now;
      if (!shown && line(left, 6)?.textContent.startsWith(text)) {
        shown = true;
        latencies.push(performance.now() - start);
      }
      if (
        !line(left, 9)?.classList.contains("diff-view-line") ||
        !line(right, 6)?.classList.contains("diff-view-line") ||
        !gap.element.isConnected ||
        !main.syncScroll
      )
        missing++;
      assert.ok(performance.now() - start < 10000, "auto comparison never arrived");
    } while (!published || !shown);
    refresh.push(published - start);
    assert.deepEqual(
      layers.map((layer) => layer.getMarkerCount()),
      counts,
    );
  }
  for (const marker of markers) if (marker.isDestroyed()) replaced++;
  assert.equal(missing, 0);
  assert.equal(replaced, 0);
  assert.equal(publications, edits + 1);
  const scroll = [];
  last = await frame();
  for (let i = 0; i < scrollSteps; i++) {
    const down = i < scrollSteps / 2;
    const offset = (down ? i + 1 : scrollSteps - i - 1) * 67;
    (down ? a : b).setScrollTop(offset);
    const now = await frame();
    scroll.push(now - last);
    last = now;
    assert.equal(a.getScrollTop(), offset);
    assert.equal(b.getScrollTop(), offset);
    const row = Math.floor(offset / left.getLineHeightInPixels()) + 9;
    assert.equal(line(left, row)?.textContent, lines[row]);
    assert.equal(line(right, row - 3)?.textContent, lines[row].replace("old", "new"));
  }
  const close = performance.now();
  main.disable();
  const closeMs = performance.now() - close;
  assert.ok(layers.every((layer) => layer.isDestroyed()) && gap.marker.isDestroyed());
  const [inputMedianMs, inputP95Ms, inputMaxMs] = stats(latencies);
  const [refreshMedianMs, refreshP95Ms, refreshMaxMs] = stats(refresh);
  const [frameMedianMs, frameP95Ms, frameMaxMs] = stats(intervals);
  const [scrollMedianMs, scrollP95Ms, scrollMaxMs] = stats(scroll);
  const missed = intervals.reduce((n, dt) => n + Math.max(0, Math.round(dt / cadenceMs) - 1), 0);
  console.log(
    "LUMINE_PERF=" +
      JSON.stringify({
        scenario: "diff-view",
        parameters: { rows, edits, scrollSteps },
        metrics: {
          linesMs,
          openMs,
          closeMs,
          cadenceMs,
          inputMedianMs,
          inputP95Ms,
          inputMaxMs,
          refreshMedianMs,
          refreshP95Ms,
          refreshMaxMs,
          frameMedianMs,
          frameP95Ms,
          frameMaxMs,
          missed,
          scrollMedianMs,
          scrollP95Ms,
          scrollMaxMs,
          missing,
          replaced,
          markerCount: counts.reduce((sum, n) => sum + n, 0),
        },
      }),
  );
});
