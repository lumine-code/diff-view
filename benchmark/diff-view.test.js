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
  const changes = rows / 3 - 1;
  // Line markers cover the file. Word detail should cover just the window.
  for (const index of [0, 3]) {
    assert.equal(counts[index], changes);
    assert.ok(counts[index + 1] > 0 && counts[index + 1] < 128);
    assert.equal(counts[index + 2], 0);
  }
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
  const large = {};
  for (const size of [10000, 100000]) {
    const middle = size / 2;
    for (const [editor, name] of [
      [left, "before"],
      [right, "after"],
    ]) {
      editor.setText(
        Array.from({ length: size }, (_, i) => {
          if (i % 4 === 0) return `function f${i}() {`;
          if (i % 4 === 1) return `  return ${Math.abs(i - middle) < 3000 ? name : "value"}(${i});`;
          return i % 4 === 2 ? "}" : "";
        }).join("\n"),
      );
      editor.setCursorBufferPosition([middle, 0]);
      editor.scrollToCursorPosition({ mode: "center" });
    }
    await frame();
    await frame();
    const start = performance.now();
    await main.diffEditors(left, right, {
      autoDiff: true,
      computeTimeout: 0,
      scrollSyncType: "Vertical",
    });
    large[`open${size}Ms`] = performance.now() - start;
    const current = main.diffView;
    assert.equal(current.getNumDifferences(), 1500);
    const words = [
      current._editorDiffExtender1._wordMarkerLayer,
      current._editorDiffExtender2._wordMarkerLayer,
    ];
    const link = main.syncScroll;
    const times = [];
    let peak = 0;
    for (let i = 0; i < 5; i++) {
      published = 0;
      const edit = performance.now();
      left.setTextInBufferRange(
        [
          [middle + 1, 9],
          [middle + 1, 10],
        ],
        i % 2 ? "b" : "B",
      );
      for (const delta of [0, 1800, -1800, 0]) {
        const row = middle + delta;
        a.setScrollTop(row * left.getLineHeightInPixels());
        await frame();
        assert.equal(a.getScrollTop(), b.getScrollTop());
        assert.ok(main.syncScroll === link, "retained the scroll controller");
        for (const layer of words) {
          assert.equal(layer.findMarkers({ startBufferRow: row + 5 }).length, 1);
        }
        peak = Math.max(peak, words[0].getMarkerCount() + words[1].getMarkerCount());
      }
      while (!published) {
        assert.ok(performance.now() - edit < 10000, "large refresh timed out");
        await frame();
      }
      times.push(published - edit);
    }
    assert.ok(peak < 256);
    large[`wordMarkers${size}`] = peak;
    large[`refresh${size}MedianMs`] = stats(times)[0];
    large[`refresh${size}MaxMs`] = stats(times)[2];
    main.disable();
    assert.ok(words.every((layer) => layer.isDestroyed()));
  }
  // Dense word differences cost more than a single changed word every
  // few lines. Cross both tile and word-window boundaries in both directions.
  const denseSteps = 96;
  const denseLine = (name, row) => `if (${name} === v${row}) ${name}(x); else ${name}(y);`;
  for (const [editor, name] of [
    [left, "before"],
    [right, "after"],
  ]) {
    editor.setText(Array.from({ length: rows }, (_, i) => denseLine(name, i)).join("\n"));
    editor.setCursorBufferPosition([0, 0]);
  }
  await main.diffEditors(left, right, {
    autoDiff: false,
    computeTimeout: 0,
    scrollSyncType: "Vertical",
  });
  const dense = main.diffView;
  const wordLayers = [
    dense._editorDiffExtender1._wordMarkerLayer,
    dense._editorDiffExtender2._wordMarkerLayer,
  ];
  const height = left.getLineHeightInPixels();
  a.setScrollTop(height * 600);
  await frame();
  const denseFrames = [],
    denseReady = [];
  last = await frame();
  for (let i = 0; i < denseSteps; i++) {
    const forward = i < denseSteps / 2;
    const row = 600 + 12 * (forward ? i + 1 : denseSteps - i - 1);
    const input = performance.now();
    (forward ? a : b).setScrollTop(height * row);
    const now = await frame();
    denseFrames.push(now - last);
    last = now;
    assert.equal(a.getScrollTop(), row * height);
    assert.equal(b.getScrollTop(), row * height);
    assert.equal(line(left, row + 4)?.textContent, denseLine("before", row + 4));
    assert.equal(line(right, row + 4)?.textContent, denseLine("after", row + 4));
    denseReady.push(performance.now() - input);
    for (const layer of wordLayers)
      assert.equal(layer.findMarkers({ startBufferRow: row + 4 }).length, 3);
  }
  const denseRegions =
    a.querySelectorAll(".diff-view-word-added .region").length +
    b.querySelectorAll(".diff-view-word-removed .region").length;
  assert.ok(denseRegions >= 2);
  main.disable();
  const [denseFrameMedianMs, denseFrameP95Ms, denseFrameMaxMs] = stats(denseFrames);
  const [denseReadyMedianMs, denseReadyP95Ms, denseReadyMaxMs] = stats(denseReady);
  const denseMissed = denseFrames.reduce(
    (n, dt) => n + Math.max(0, Math.round(dt / cadenceMs) - 1),
    0,
  );
  const [inputMedianMs, inputP95Ms, inputMaxMs] = stats(latencies);
  const [refreshMedianMs, refreshP95Ms, refreshMaxMs] = stats(refresh);
  const [frameMedianMs, frameP95Ms, frameMaxMs] = stats(intervals);
  const [scrollMedianMs, scrollP95Ms, scrollMaxMs] = stats(scroll);
  const missed = intervals.reduce((n, dt) => n + Math.max(0, Math.round(dt / cadenceMs) - 1), 0);
  console.log(
    "LUMINE_PERF=" +
      JSON.stringify({
        scenario: "diff-view",
        parameters: {
          rows,
          edits,
          scrollSteps,
          denseSteps,
          repeatedRows: "10000,100000",
          repeatedEdits: 5,
        },
        metrics: {
          ...large,
          denseRegions,
          denseFrameMedianMs,
          denseFrameP95Ms,
          denseFrameMaxMs,
          denseReadyMedianMs,
          denseReadyP95Ms,
          denseReadyMaxMs,
          denseMissed,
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
