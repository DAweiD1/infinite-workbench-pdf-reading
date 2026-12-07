// Dev probe: measure wheel gesture-start latency on the real board and name the
// main-thread work that was running when the first event arrived.
// Run: WB_TRACE=1 node node_modules/electron/cli.js tools/probe-input.js
'use strict';
const { app, powerSaveBlocker } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-probe-'));
app.setPath('userData', dir);
process.env.WB_DATA_DIR = dir;
fs.copyFileSync(path.resolve(__dirname, '../.data/board.json'), path.join(dir, 'board.json'));

const PAUSES = (process.env.PROBE_PAUSES || '0,120,250,400,700,1200,2500,5000').split(',').map(Number);
const MODES = (process.env.PROBE_MODES || 'pdfScroll,pdfPinch,canvasPan,canvasPinch').split(',');
const SLOW = Number(process.env.PROBE_SLOW || 0);

const withTimeout = (p, ms, label) => Promise.race([
  p,
  delay(ms).then(() => { throw Error('timeout: ' + label); }),
]);

async function exec(wc, js, label, ms = 8000) {
  return withTimeout(wc.executeJavaScript(js, true), ms, label || 'exec');
}

const RESET_JS = `(() => {
  const d = window.__debug();
  for (const body of document.querySelectorAll('.world:not([hidden]) .doc-body')) body.scrollTop = 0;
  const label = document.querySelector('.world:not([hidden]) .card .zval');
  if (label) label.click();
  document.dispatchEvent(new KeyboardEvent('keydown', { key: '0', code: 'Digit0', metaKey: true, ctrlKey: true, bubbles: true, cancelable: true }));
  return d && { view: d.view };
})()`;

const MARK_JS = `(() => {
  const d = window.__debug();
  const body = document.querySelector('.world:not([hidden]) .doc-body');
  const card = document.querySelector('.world:not([hidden]) .card');
  const page = card && card.querySelector('.page');
  const world = body && body.closest('.world');
  const mode = MODE_NAME;
  const read = () => {
    if (mode === 'pdfScroll') return body ? body.scrollTop : 0;
    if (mode === 'pdfPinch') return page ? Math.round(page.getBoundingClientRect().width * 10) : 0;
    if (mode === 'canvasPan') return world ? world.style.transform : '';
    return world ? world.style.transform : '';
  };
  const M = window.__m = {
    t0: performance.now(), wheels: [], frames: [], changes: [],
    traceLen: window.__trace ? window.__trace.spans.length : 0,
    value: read(),
  };
  M.onWheel = (e) => M.wheels.push({ ts: e.timeStamp, now: performance.now(), dy: e.deltaY, ctrl: e.ctrlKey || e.metaKey });
  window.addEventListener('wheel', M.onWheel, { capture: true, passive: true });
  M.raf = (ts) => {
    M.frames.push(ts);
    const v = read();
    if (v !== M.value) { M.value = v; M.changes.push({ ts, sinceEvent: M.wheels.length ? ts - M.wheels[0].ts : null }); }
    if (M.running) M.rafId = requestAnimationFrame(M.raf);
  };
  M.running = true;
  M.rafId = requestAnimationFrame(M.raf);
  return { t0: M.t0, value: M.value };
})()`;

const STOP_JS = `(() => {
  const M = window.__m;
  M.running = false;
  cancelAnimationFrame(M.rafId);
  window.removeEventListener('wheel', M.onWheel, { capture: true });
  const tr = window.__trace || { spans: [] };
  const newSpans = tr.spans.slice(M.traceLen || 0);
  return JSON.stringify({
    t0: M.t0, wheels: M.wheels, frames: M.frames, changes: M.changes,
    spans: newSpans, renders: window.__renderCount || 0,
  });
})()`;

async function sendWheel(wc, point, opts) {
  return withTimeout(wc.debugger.sendCommand('Input.dispatchMouseEvent', {
    type: 'mouseWheel', x: point.x, y: point.y,
    deltaX: opts.deltaX || 0, deltaY: opts.deltaY || 0, modifiers: opts.modifiers || 0,
  }), 5000, 'wheel');
}

async function burst(wc, point, n, gapMs, opts) {
  const pending = [];
  for (let i = 0; i < n; i++) {
    pending.push(sendWheel(wc, point, opts));
    await delay(gapMs);
  }
  await Promise.all(pending);
}

async function waitStable(wc, label) {
  let last = '';
  let stable = 0;
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    const sig = await exec(wc, `(() => {
      const d = window.__debug && window.__debug();
      return d ? JSON.stringify({ r: window.__renderCount || 0, s: d.sizes.map(x => x.rendered) }) : '';
    })()`, 'waitStable ' + label);
    if (sig && sig === last) { if (++stable >= 6) return; } else { stable = 0; last = sig; }
    await delay(100);
  }
  throw Error('waitStable timeout ' + label);
}

function findBlockers(data) {
  const w = data.wheels[0];
  if (!w) return { blockers: [], waiting: [] };
  const blockers = [];
  const waiting = [];
  for (const s of data.spans) {
    const end = s.start + s.dur;
    if (s.start <= w.ts && end > w.ts) blockers.push({ name: s.name, dur: +s.dur.toFixed(1), into: +(end - w.ts).toFixed(1) });
    else if (s.start > w.ts - 400 && s.start <= w.now) waiting.push({ name: s.name, start: +(s.start - w.ts).toFixed(1), dur: +s.dur.toFixed(1) });
  }
  blockers.sort((a, b) => b.into - a.into);
  waiting.sort((a, b) => a.start - b.start);
  return { blockers: blockers.slice(0, 5), waiting: waiting.slice(0, 6) };
}

async function measure(wc, point, mode, pauseMs) {
  const delta = mode === 'pdfScroll' ? 65 : mode.startsWith('canvas') ? 2 : -2;
  const modifiers = mode.includes('Pinch') ? 2 : 0;
  await exec(wc, RESET_JS, 'reset');
  await waitStable(wc, 'before-burst');
  await burst(wc, point, 10, 9, { deltaY: delta, modifiers });
  await delay(pauseMs);
  await exec(wc, 'MODE_NAME=' + JSON.stringify(mode) + ';' + MARK_JS, 'mark');
  const pending = [];
  for (let i = 0; i < 3; i++) { pending.push(sendWheel(wc, point, { deltaY: delta, modifiers })); await delay(10); }
  await Promise.all(pending);
  await delay(500);
  const raw = JSON.parse(await exec(wc, STOP_JS, 'stop'));
  const res = summarize(raw, pauseMs, mode);
  if (SLOW) await delay(SLOW);
  return res;
}

function summarize(data, pauseMs, mode) {
  const w = data.wheels[0];
  if (!w) return { mode, pauseMs, error: 'no wheel event' };
  const firstChange = data.changes[0] || null;
  const sendGaps = data.frames.slice(1).map((t, i) => t - data.frames[i]).sort((a, b) => a - b);
  const blockers = findBlockers(data);
  return {
    mode, pauseMs,
    dispatchMs: +(w.now - w.ts).toFixed(1),
    firstFrameMs: firstChange ? +(firstChange.ts - w.ts).toFixed(1) : null,
    frames: data.frames.length,
    frameP95: sendGaps.length ? +sendGaps[Math.floor(sendGaps.length * 0.95)].toFixed(1) : null,
    blockers: blockers.blockers,
    waiting: blockers.waiting,
  };
}

async function probePoint(wc, mode) {
  return exec(wc, `(() => {
    const body = document.querySelector('.world:not([hidden]) .doc-body');
    const r = body.getBoundingClientRect();
    if (${JSON.stringify(mode)}.includes('pdf')) {
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    }
    return { x: 40, y: Math.round(r.top + 90) };
  })()`, 'point');
}

async function run(win) {
  powerSaveBlocker.start('prevent-display-sleep');
  powerSaveBlocker.start('prevent-app-suspension');
  const wc = win.webContents;
  wc.debugger.attach('1.3');
  await waitStable(wc, 'load');
  await exec(wc, `(() => {
    window.__debug();
    return true;
  })()`, 'boot');
  await delay(800);
  const info = await exec(wc, `(() => ({ sizes: window.__debug().sizes, tabs: window.__debug().tabs, trace: !!window.__trace }))()`, 'info');
  console.log('PROBE start', JSON.stringify({ pauses: PAUSES, modes: MODES, gpu: app.getGPUFeatureStatus().gpu_compositing, info }));
  win.focus();
  await exec(wc, 'window.focus(); true');
  const results = {};
  for (const mode of MODES) {
    results[mode] = [];
    const point = await probePoint(wc, mode);
    for (const pauseMs of PAUSES) {
      let r;
      try { r = await measure(wc, point, mode, pauseMs); } catch (err) {
        r = { mode, pauseMs, error: String(err && err.message || err) };
      }
      results[mode].push(r);
      console.log('[probe]', JSON.stringify(r));
    }
  }
  console.log('PROBE_ALL ' + JSON.stringify(results));
  app.exit(0);
}

app.once('browser-window-created', (_, win) => {
  win.webContents.once('did-finish-load', async () => {
    try {
      win.show();
      await run(win);
    } catch (err) {
      console.error(err);
      app.exit(1);
    }
  });
});
require('../main');
