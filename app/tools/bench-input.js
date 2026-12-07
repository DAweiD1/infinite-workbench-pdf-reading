// Run with Electron. Exercise the normal renderer using trusted Chromium wheel input.
'use strict';
const { app, powerSaveBlocker } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-input-'));
app.setPath('userData', dir);
process.env.WB_DATA_DIR = dir;
const fixture = {
  version: 2, activeTabId: 'bench', highlights: [],
  tabs: [{ id: 'bench', view: { scale: 0.85, tx: 100, ty: 135 },
    cards: [0, 1].map(i => ({
      id: 'doc-' + i, name: 'stress-30p.pdf', path: path.resolve(__dirname, '../samples/stress-30p.pdf'),
      x: 620 * i, y: 0, w: 600, h: 560, zoom: 1, scrollTop: 0,
    })) }],
};

// Installed after the documents open. No animation loop runs during the idle interval.
function prepare(mode) {
  const body = document.querySelector('.world:not([hidden]) .doc-body');
  const page = body.querySelector('.page');
  const world = body.closest('.world');
  const value = () => {
    if (mode === 'scroll') return body.scrollTop;
    if (mode === 'pdfZoom') return page.getBoundingClientRect().width;
    return world.style.transform;
  };
  const original = value();
  const changes = [];
  let firstEvent, firstDispatch, frame, wheelCount = 0;
  let lastValue = original;
  function sample() {
    const current = value();
    if (current !== lastValue) {
      changes.push(performance.now());
      lastValue = current;
    }
    frame = requestAnimationFrame(sample);
  }
  function onWheel(e) {
    if (!e.isTrusted) throw Error('Expected trusted wheel input');
    if (!wheelCount++) {
      firstEvent = e.timeStamp;
      firstDispatch = performance.now();
      frame = requestAnimationFrame(sample);
    }
  }
  window.addEventListener('wheel', onWheel, { passive: true });
  window.finishInputSample = () => {
    window.removeEventListener('wheel', onWheel);
    cancelAnimationFrame(frame);
    if (!changes.length) throw Error('No visual response for ' + mode + ', events=' + wheelCount);
    const intervals = changes.slice(1).map((t, i) => t - changes[i]).sort((a, b) => a - b);
    return {
      firstFrameMs: +(changes[0] - firstEvent).toFixed(1),
      dispatchDelayMs: +(firstDispatch - firstEvent).toFixed(1),
      p95Ms: +intervals[Math.ceil(intervals.length * 0.95) - 1]?.toFixed(1),
      over50ms: intervals.filter(ms => ms > 50).length,
      changedFrames: changes.length, wheelCount,
    };
  };
  const r = body.getBoundingClientRect();
  return mode === 'pan' || mode === 'boardZoom'
    ? { x: 40, y: Math.round(r.top + 60) }
    : { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
}

async function run(win) {
  powerSaveBlocker.start('prevent-display-sleep');
  const wc = win.webContents;
  wc.debugger.attach('1.3');
  const results = {};
  const board = path.join(dir, 'board.json');
  for (const mode of ['scroll', 'pdfZoom', 'pan', 'boardZoom']) {
    fs.writeFileSync(board, JSON.stringify(fixture));
    const loaded = new Promise(resolve => wc.once('did-finish-load', resolve));
    wc.reload();
    await loaded;
    const deadline = Date.now() + 12000;
    while (!await wc.executeJavaScript("document.querySelectorAll('.world:not([hidden]) .page').length === 60")) {
      if (Date.now() > deadline) throw Error('Document load timed out');
      await delay(10);
    }
    win.focus();
    results[mode] = {};
    for (const phase of ['open', 'idle10s', 'reverse']) {
      if (phase === 'idle10s') await delay(10000);
      const point = await wc.executeJavaScript('(' + prepare.toString() + ')(' + JSON.stringify(mode) + ')');
      const zoom = mode === 'pdfZoom' || mode === 'boardZoom';
      const delta = (phase === 'reverse' ? -1 : 1) * (zoom ? -1 : mode === 'scroll' ? 70 : 2);
      // Feed the wheel stream exposed to the renderer by a trackpad. A separate
      // check below exercises Chromium's native pinch recognizer end to end.
      const pending = [];
      let lastSent = performance.now(), producerGap = 0;
      for (let i = 0; i < 32; i++) {
        const now = performance.now();
        producerGap = Math.max(producerGap, now - lastSent);
        lastSent = now;
        pending.push(wc.debugger.sendCommand('Input.dispatchMouseEvent', {
          type: 'mouseWheel', ...point, deltaX: 0, deltaY: delta, modifiers: zoom ? 2 : 0,
        }));
        await delay(9);
      }
      await Promise.all(pending);
      await delay(30);
      results[mode][phase] = await wc.executeJavaScript('window.finishInputSample()');
      results[mode][phase].maxSendGapMs = +producerGap.toFixed(1);
      console.log('[input]', mode, phase, JSON.stringify(results[mode][phase]));
    }
  }
  console.log('INPUT_RESULT ' + JSON.stringify(results));
  console.log('GPU', app.getGPUFeatureStatus().gpu_compositing);
  await verifyPinch(wc);
}

// Exercise a trackpad pinch through Chromium's gesture recognizer, including the
// preview-to-final handoff on a later page at a non-unit workbench scale.
async function verifyPinch(wc) {
  const point = await wc.executeJavaScript(`(() => {
    const body = document.querySelector('.world:not([hidden]) .doc-body');
    const r = body.getBoundingClientRect();
    window.coldPages = new Set([...body.querySelectorAll('.page')].filter(page =>
      !page.querySelector('canvas').hasAttribute('width')));
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  })()`);
  const wheel = deltaY => wc.debugger.sendCommand('Input.dispatchMouseEvent', {
    type: 'mouseWheel', ...point, deltaY, deltaX: 0,
  });
  await wheel(5800);
  for (let i = 0; i < 28; i++) {
    await wheel(2);
    await delay(8);
  }
  const coldPaint = await wc.executeJavaScript(`(() => {
    const page = document.elementFromPoint(${point.x}, ${point.y}).closest('.page');
    if (!page || !coldPages.has(page)) return false;
    const canvas = page.querySelector('canvas');
    return canvas.hasAttribute('width') && canvas.getContext('2d')
      .getImageData(0, 0, canvas.width, canvas.height).data.some((v, i, data) =>
        i % 4 === 0 && v < 200 && data[i + 3] === 255);
  })()`);
  if (!coldPaint) throw Error('Newly visible page was blank during continuous scrolling');
  await delay(250);
  const anchor = await wc.executeJavaScript(`(() => {
    const body = document.querySelector('.world:not([hidden]) .doc-body');
    const r = body.getBoundingClientRect();
    const x = Math.round(r.left + r.width * 0.6), y = Math.round(r.top + r.height * 0.4);
    const page = document.elementFromPoint(x, y).closest('.page');
    if (!page) throw Error('Anchor missed PDF');
    const initial = page.getBoundingClientRect();
    const fx = (x - initial.left) / initial.width, fy = (y - initial.top) / initial.height;
    window.anchorPage = page;
    window.pinchDrift = () => {
      const b = page.getBoundingClientRect();
      return Math.hypot(b.left + fx * b.width - x, b.top + fy * b.height - y);
    };
    return { x, y };
  })()`);
  const before = await wc.executeJavaScript('__debug().cardZooms[0]');
  await wc.debugger.sendCommand('Input.synthesizePinchGesture', {
    ...anchor, scaleFactor: 1.35, gestureSourceType: 'mouse',
  });
  const preview = await wc.executeJavaScript('pinchDrift()');
  await delay(250);
  const final = await wc.executeJavaScript('pinchDrift()');
  const zoom = await wc.executeJavaScript('__debug().cardZooms[0]');
  if (zoom <= before || Math.max(preview, final) > 2) {
    throw Error('Pinch anchor drift: ' + JSON.stringify({ before, zoom, preview, final }));
  }
  console.log('PINCH_ANCHOR', { preview, final, zoom });
  const textDeadline = Date.now() + 4000;
  while (!await wc.executeJavaScript("!!anchorPage.querySelector('.text-layer span')") && Date.now() < textDeadline) {
    await delay(30);
  }
  const saved = await wc.executeJavaScript(`(() => {
    const body = document.querySelector('.world:not([hidden]) .doc-body');
    const text = [...anchorPage.querySelectorAll('.text-layer span')].find(span => span.textContent.trim());
    if (!text) throw Error('No selectable text on the zoomed page');
    text.scrollIntoView({ block: 'center', inline: 'nearest', container: 'nearest' });
    const range = document.createRange();
    range.selectNodeContents(text);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    text.dispatchEvent(new MouseEvent('mouseup', {bubbles: true}));
    return { top: body.scrollTop, page: text.closest('.page').dataset.page };
  })()`);
  await delay(40);
  await wc.executeJavaScript("document.querySelector('#sel-toolbar .sw').click()");
  const highlight = '[data-card-id="doc-0"] .page[data-page="' + saved.page + '"] .hl';
  if (!await wc.executeJavaScript('!!document.querySelector(' + JSON.stringify(highlight) + ')')) {
    throw Error('Highlight missing after selection');
  }
  await delay(1300);
  const loaded = new Promise(resolve => wc.once('did-finish-load', resolve));
  wc.reload();
  await loaded;
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    const restored = await wc.executeJavaScript(`(() => {
      const body = document.querySelector('[data-card-id="doc-0"] .doc-body');
      return body && Math.abs(body.scrollTop - ${saved.top}) <= 1 &&
        Math.abs(window.__debug().cardZooms[0] - ${zoom}) < 0.001 &&
        !!document.querySelector(${JSON.stringify(highlight)});
    })()`);
    if (restored) {
      console.log('READING_STATE restored scroll, zoom and highlight');
      return;
    }
    await delay(40);
  }
  throw Error('Reading state changed after reload');
}

fs.writeFileSync(path.join(dir, 'board.json'), JSON.stringify(fixture));
app.once('browser-window-created', (_, win) => {
  win.webContents.once('did-finish-load', async () => {
    try {
      await run(win);
      app.exit(0);
    } catch (err) {
      console.error(err);
      app.exit(1);
    }
  });
});
require('../main');
