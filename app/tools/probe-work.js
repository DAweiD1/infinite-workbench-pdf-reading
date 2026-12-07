// Dev probe: measure main-thread availability around gestures (no OS input needed).
// Slow main-thread task right when a gesture starts is what makes the first
// motion feel delayed. Run: pnpm probe:work
'use strict';
// 测量需要 renderer 里的 ?trace=1 埋点，这里自动打开。
process.env.WB_TRACE = '1';
const { app, powerSaveBlocker } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-work-'));
app.setPath('userData', dir);
process.env.WB_DATA_DIR = dir;
fs.copyFileSync(path.resolve(__dirname, '../.data/board.json'), path.join(dir, 'board.json'));

function scenario() {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const tStart = performance.now();
  const out = { windows: [], spans: [], rawSpans: [], framesPerSecond: 0, visibility: document.visibilityState };
  const longtasks = [];
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) longtasks.push({ start: +e.startTime.toFixed(1), dur: +e.duration.toFixed(1) });
    }).observe({ type: 'longtask', buffered: true });
  } catch {}
  const frames = [];
  let framesOn = true;
  const frameLoop = (ts) => { frames.push(ts); if (framesOn) requestAnimationFrame(frameLoop); };
  requestAnimationFrame(frameLoop);

  const body = () => document.querySelector('.world:not([hidden]) .doc-body');
  const card = () => document.querySelector('.world:not([hidden]) .card');
  const pointOf = (el) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; };
  const wheelAt = (p, init) => {
    const target = document.elementFromPoint(p.x, p.y) || body();
    target.dispatchEvent(new WheelEvent('wheel', {
      bubbles: true, cancelable: true, clientX: p.x, clientY: p.y, ...init,
    }));
  };
  const gesture = async (p, init, n = 14, gap = 8) => {
    for (let i = 0; i < n; i++) { wheelAt(p, init); await sleep(gap); }
  };
  // A window of observation: hrtime availability (setTimeout(0) latency), frame gaps, long tasks
  async function observe(ms, during) {
    const delaySamples = [];
    let sampling = true;
    (function sample() {
      const t = performance.now();
      setTimeout(() => {
        delaySamples.push(performance.now() - t);
        if (sampling) sample();
      }, 0);
    })();
    const f0 = frames.length;
    const l0 = longtasks.length;
    const r0 = window.__renderCount || 0;
    const t0 = performance.now();
    if (during) await during();
    while (performance.now() - t0 < ms) await sleep(16);
    sampling = false;
    const f = frames.slice(f0);
    const gaps = f.slice(1).map((t, i) => t - f[i]);
    const sorted = delaySamples.slice().sort((a, b) => a - b);
    const sortedGaps = gaps.slice().sort((a, b) => a - b);
    return {
      ms,
      at: +(t0 - tStart).toFixed(0),
      until: +(performance.now() - tStart).toFixed(0),
      mainThreadMaxMs: +Math.max(0, ...delaySamples).toFixed(1),
      mainThreadP95Ms: +(sorted[Math.floor(sorted.length * 0.95)] || 0).toFixed(1),
      over16: delaySamples.filter((d) => d > 16).length,
      frameMaxGapMs: +(sortedGaps[sortedGaps.length - 1] || 0).toFixed(1),
      frameP95GapMs: +(sortedGaps[Math.floor(sortedGaps.length * 0.95)] || 0).toFixed(1),
      frames: gaps.length,
      longTasks: longtasks.slice(l0).map((x) => x.dur),
      renders: (window.__renderCount || 0) - r0,
    };
  }

  const B = body();
  const C = card();
  const docP = pointOf(B);
  const canvasP = { x: 40, y: Math.round(B.getBoundingClientRect().top + 60) };

  return (async () => {
    await sleep(400);
    out.windows.push({ name: 'idle-cold', ...(await observe(700)) });
    // scroll PDF
    await gesture(docP, { deltaY: 70, deltaX: 0 });
    out.windows.push({ name: 'after-scroll', ...(await observe(700)) });
    // pinch PDF (ctrl+wheel)
    await gesture(docP, { deltaY: -3, deltaX: 0, ctrlKey: true });
    out.windows.push({ name: 'after-pdf-pinch', ...(await observe(900)) });
    // canvas pan
    await gesture(canvasP, { deltaY: 4, deltaX: 0 });
    out.windows.push({ name: 'after-canvas-pan', ...(await observe(700)) });
    // canvas pinch
    await gesture(canvasP, { deltaY: -3, deltaX: 0, ctrlKey: true });
    out.windows.push({ name: 'after-canvas-pinch', ...(await observe(900)) });
    // second round: rapid restart of gestures, no idle
    await gesture(docP, { deltaY: -70, deltaX: 0 });
    await gesture(docP, { deltaY: 70, deltaX: 0 });
    out.windows.push({ name: 'after-scroll-back', ...(await observe(700)) });
    await gesture(docP, { deltaY: 3, deltaX: 0, ctrlKey: true });
    await gesture(docP, { deltaY: -3, deltaX: 0, ctrlKey: true });
    out.windows.push({ name: 'after-pdf-pinch-back', ...(await observe(900)) });

    // 关键场景：上一次手势刚结束、后台高清补绘还没跑完时又开始新的一笔。
    // 这段时间主线程越空，起手就越跟手。
    for (const pause of [80, 200, 400]) {
      await gesture(docP, { deltaY: 60, deltaX: 0 });
      await gesture(docP, { deltaY: -60, deltaX: 0 });
      await sleep(pause);
      out.windows.push({
        name: 'restart-' + pause,
        ...(await observe(700, () => gesture(docP, { deltaY: -3, deltaX: 0, ctrlKey: true }))),
      });
    }
    // 温和捏合（真实触控板一次约 1.1-1.2x）：在 80% 宽容度下应尽量不触发高清补绘。
    await gesture(docP, { deltaY: -1, deltaX: 0, ctrlKey: true });
    out.windows.push({ name: 'after-mild-pinch', ...(await observe(900)) });

    // 补绘正在进行时又开始新的一笔（最容易卡起手的窗口）
    await gesture(docP, { deltaY: -4, deltaX: 0, ctrlKey: true });
    await sleep(800);
    out.windows.push({
      name: 'restart-during-refine',
      ...(await observe(800, () => gesture(docP, { deltaY: -1, deltaX: 0, ctrlKey: true }))),
    });
    framesOn = false;
    const tr = window.__trace;
    if (tr) {
      out.rawSpans = tr.spans.filter(x => x.dur >= 1.5)
        .map(x => ({ name: x.name, at: +(x.start - tStart).toFixed(0), dur: +x.dur.toFixed(1) }));
      out.loafs = (tr.loafs || []).filter(x => x.start >= 0)
        .map(x => ({ ...x, at: +(x.start - tStart).toFixed(0) }));
      const by = new Map();
      for (const s of tr.spans) {
        if (s.name.startsWith('pageJobWait')) continue;
        const cur = by.get(s.name) || { name: s.name, n: 0, total: 0, max: 0 };
        cur.n++; cur.total += s.dur; cur.max = Math.max(cur.max, s.dur);
        by.set(s.name, cur);
      }
      out.spans = [...by.values()].map((x) => ({ name: x.name, n: x.n, avg: +(x.total / x.n).toFixed(1), max: +x.max.toFixed(1) }))
        .sort((a, b) => b.max - a.max).slice(0, 24);
    }
    out.visibility = document.visibilityState;
    return out;
  })();
}

async function run(win) {
  powerSaveBlocker.start('prevent-display-sleep');
  powerSaveBlocker.start('prevent-app-suspension');
  const wc = win.webContents;
  win.setBounds({ x: 0, y: 25, width: 1512, height: 838 });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.setFocusable(false);
  win.showInactive();
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const ready = await wc.executeJavaScript(`(() => {
      const d = window.__debug && window.__debug();
      return d && d.cards > 0 && document.visibilityState === 'visible' && d.sizes.every(s => s.rendered > 0)
        ? { sizes: d.sizes, vis: document.visibilityState } : null;
    })()`, true).catch(() => null);
    if (ready) { console.log('PROBE ready', JSON.stringify({ gpu: app.getGPUFeatureStatus().gpu_compositing, sizes: ready.sizes, vis: ready.vis })); break; }
    await delay(150);
  }
  await delay(1200);
  const result = await wc.executeJavaScript('(' + scenario.toString() + ')()', true);
  console.log('WORK_RESULT ' + JSON.stringify(result));
  app.exit(0);
}

app.once('browser-window-created', (_, win) => {
  win.webContents.once('did-finish-load', async () => {
    try { await run(win); } catch (err) { console.error(err); app.exit(1); }
  });
});
require('../main');
