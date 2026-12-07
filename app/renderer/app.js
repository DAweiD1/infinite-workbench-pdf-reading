import * as pdfjsLib from '/vendor/build/pdf.mjs';

console.log('app.js module loaded');
window.__initStep = 'module-loaded';
window.addEventListener('error', (event) => {
  window.__lastError = String(event.error && event.error.stack || event.message);
  console.error('window error:', window.__lastError);
});
window.addEventListener('unhandledrejection', (event) => {
  window.__lastError = String(event.reason && event.reason.stack || event.reason);
  console.error('unhandled rejection:', window.__lastError);
});

pdfjsLib.GlobalWorkerOptions.workerSrc = '/vendor/build/pdf.worker.mjs';

const CMAP_URL = '/vendor/cmaps/';
const STANDARD_FONTS_URL = '/vendor/standard_fonts/';
const WASM_URL = '/vendor/wasm/';

const viewportEl = document.getElementById('viewport');
const worldsEl = document.getElementById('worlds');
const tabsEl = document.getElementById('tabs');
const emptyTabEl = document.getElementById('empty-tab');
let worldEl = null;
const zoomLabel = document.getElementById('zoom-label');
const hintEl = document.getElementById('hint');
const toastEl = document.getElementById('toast');
const chatEl = document.getElementById('chat');
const messagesEl = document.getElementById('messages');
const promptEl = document.getElementById('prompt');
const quoteBarEl = document.getElementById('quote-bar');
const selToolbar = document.getElementById('sel-toolbar');
const settingsEl = document.getElementById('settings');

const DEFAULT_GESTURE_KEYS = { hold: 'Space', toggle: 'KeyC' };

function loadGestureKeys() {
  try {
    const saved = JSON.parse(localStorage.getItem('wb.keys') || '{}');
    return { ...DEFAULT_GESTURE_KEYS, ...(saved || {}) };
  } catch {
    return { ...DEFAULT_GESTURE_KEYS };
  }
}

const app = {
  keys: loadGestureKeys(),
  canvasMode: false,
  holdCanvas: false,
  tabs: [],
  activeTabId: null,
  highlights: [],
  quotes: [],
  history: [],
  selection: null,
  ready: false,
  smoke: new URLSearchParams(location.search).has('smoke'),
  bench: new URLSearchParams(location.search).has('bench'),
  streaming: false,
  abortController: null,
};

/* --------------------------------------------------------------- input trace */

// 开发用：URL 带 ?trace=1 时，记录每个输入事件和每个主线程工作跨度，
// 用来定位「触控板起手要等一小下」到底是哪段工作在占主线程。
// 不开启时只是几个空函数，不影响正常使用。
const traceEnabled = (() => {
  try { return new URLSearchParams(location.search).has('trace'); } catch { return false; }
})();
const trace = traceEnabled ? (window.__trace = { spans: [], wheels: [], pointers: [], loafs: [] }) : null;

// 最近一次用户输入的时间：所有后台重活都必须让开它，保证起手立即有反应。
let lastInputAt = -1e9;
function noteInputActivity() {
  lastInputAt = performance.now();
}
function inputQuietFor(ms) {
  return performance.now() - lastInputAt >= ms;
}

function traceSpan(name) {
  return trace ? { name, start: performance.now(), dur: 0 } : null;
}
function traceEnd(span) {
  if (!span) return;
  span.dur = performance.now() - span.start;
  if (span.dur >= 0.4) {
    trace.spans.push(span);
    if (trace.spans.length > 8000) trace.spans.splice(0, 4000);
  }
}
function traceRecord(list, item, max, drop) {
  if (!trace) return;
  list.push(item);
  if (list.length > max) list.splice(0, drop);
}

if (traceEnabled) {
  window.addEventListener('wheel', (event) => {
    traceRecord(trace.wheels, {
      ts: event.timeStamp, now: performance.now(),
      dx: event.deltaX, dy: event.deltaY, ctrl: event.ctrlKey || event.metaKey,
    }, 3000, 1500);
  }, { capture: true, passive: true });
  const recordPointer = (event) => {
    traceRecord(trace.pointers, { ts: event.timeStamp, now: performance.now(), type: event.type }, 2000, 1000);
  };
  window.addEventListener('pointerdown', recordPointer, { capture: true, passive: true });
  window.addEventListener('pointermove', recordPointer, { capture: true, passive: true });
  // Long Animation Frame：把超过 50ms 的帧拆成脚本/样式布局/绘制，定位卡顿来自哪一层。
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        traceRecord(trace.loafs, {
          start: +e.startTime.toFixed(0),
          dur: +e.duration.toFixed(1),
          styleLayout: e.styleAndLayoutStart ? +(e.startTime + e.duration - e.styleAndLayoutStart).toFixed(1) : null,
          render: e.renderStart ? +(e.startTime + e.duration - e.renderStart).toFixed(1) : null,
          block: +e.blockingDuration.toFixed(1),
          scripts: (e.scripts || []).map((x) => ({
            invoker: x.invoker, fn: x.sourceFunctionName || '', dur: +x.duration.toFixed(1),
          })),
        }, 400, 200);
      }
    }).observe({ type: 'long-animation-frame', buffered: true });
  } catch {}
}

/* ------------------------------------------------------- 后台重活调度 */

// 触控板手感的关键：后台重活（高清重绘、文本层、布局）只在输入停手一小段时间后
// 才启动；手势一开始就把剩下的分片让出去。这样「先给反馈、后补清晰度」，
// 每一笔输入都不用排在绘制后面等。
const BACKGROUND_QUIET_MS = 420; // 输入停手多久后才允许启动后台重活
const RESUME_QUIET_MS = 200;     // 重绘分片之间：有新输入就让出主线程
const RESUME_RETRY_MS = 180;
const DEEP_IDLE_MS = 1800;       // 视口外的页要等更长的空闲才补高清
const CANVAS_ENOUGH_RATIO = 0.8; // 已有位图达到目标的 80% 就先不重画（空闲再补）
const REFINE_GAP_MS = 64;        // 高清补绘每片之间留的空档，让输入更容易插进来
const TEXT_LAYER_CHUNK = 48;     // 文本层每片创建的 span 数（越小单片越短）
const TEXT_LAYER_SETTLE_MS = 1200; // 刚打开的文档先让画面出来，文本层稍后再建

function gestureBusy() {
  return viewMoving || zoomModifierDown;
}

function backgroundWorkAllowed() {
  if (gestureBusy()) return false;
  if (!inputQuietFor(BACKGROUND_QUIET_MS)) return false;
  for (const card of app.cards) {
    if (card.zoomPreview || card.scrolling) return false;
  }
  return true;
}

// 标签页 = 一块可独立平移/缩放的画布。view / cards / activeCardId 都代理到
// 当前标签页，这样画布、卡片、选区、AI 截图等既有代码不用改读写方式。
function activeTab() {
  return app.tabs.find((t) => t.id === app.activeTabId) || app.tabs[0] || null;
}
function tabById(id) {
  return app.tabs.find((t) => t.id === id) || null;
}
Object.defineProperties(app, {
  view: {
    get() {
      const t = activeTab();
      return t ? t.view : { tx: 96, ty: 110, scale: 1 };
    },
    set(v) {
      const t = activeTab();
      if (t) t.view = v;
    },
  },
  cards: {
    get() {
      const t = activeTab();
      return t ? t.cards : [];
    },
  },
  activeCardId: {
    get() {
      const t = activeTab();
      return t ? t.activeCardId : null;
    },
    set(v) {
      const t = activeTab();
      if (t) t.activeCardId = v;
    },
  },
});

/* ------------------------------------------------------------------ utils */

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const uid = () =>
  crypto.randomUUID ? crypto.randomUUID() : 'id-' + Math.random().toString(36).slice(2, 10);

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

let toastTimer = null;
function toast(message, ms = 2000) {
  toastEl.textContent = message;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.hidden = true; }, ms);
}

function debounce(fn, ms) {
  let t = null;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

function readFileAsArrayBuffer(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(file);
  });
}

/* ----------------------------------------------------------------- tabs */

function tabTitle(tab) {
  if (!tab || !tab.cards.length) return '新标签页';
  const active = tab.cards.find((c) => c.id === tab.activeCardId) || tab.cards[0];
  return active.name;
}

function makeWorldEl(tabId) {
  const el = document.createElement('div');
  el.className = 'world';
  el.dataset.tabId = tabId;
  el.hidden = true;
  const grid = document.createElement('div');
  grid.className = 'grid-plane';
  el.appendChild(grid);
  worldsEl.appendChild(el);
  return el;
}

function createTab({ id, title, view, activate = true } = {}) {
  const tabId = id || uid();
  const tab = {
    id: tabId,
    title: title || '新标签页',
    view: view
      ? {
        tx: Number(view.tx) || 0,
        ty: Number(view.ty) || 0,
        scale: clamp(Number(view.scale) || 1, 0.1, 8),
      }
      : { tx: 96, ty: 110, scale: 1 },
    cards: [],
    activeCardId: null,
    zTop: 1,
    worldEl: makeWorldEl(tabId),
  };
  app.tabs.push(tab);
  renderTabs();
  if (activate) activateTab(tabId);
  return tab;
}

function updateEmptyState() {
  if (!emptyTabEl) return;
  const tab = activeTab();
  emptyTabEl.hidden = !tab || tab.cards.length > 0;
}

function renderTabs() {
  if (!tabsEl) return;
  const savedScroll = tabsEl.scrollLeft;
  const frag = document.createDocumentFragment();
  for (const tab of app.tabs) {
    const active = tab.id === app.activeTabId;
    const el = document.createElement('div');
    el.className = 'tab' + (active ? ' active' : '');
    el.dataset.tabId = tab.id;
    el.setAttribute('role', 'tab');
    el.setAttribute('aria-selected', active ? 'true' : 'false');
    const label = tabTitle(tab);
    el.title = label;

    const icon = document.createElement('span');
    icon.className = 'tab-icon';
    icon.textContent = '▤';
    const titleEl = document.createElement('span');
    titleEl.className = 'tab-title';
    titleEl.textContent = label;
    el.appendChild(icon);
    el.appendChild(titleEl);
    if (tab.cards.length > 1) {
      const count = document.createElement('span');
      count.className = 'tab-count';
      count.textContent = '+' + (tab.cards.length - 1);
      el.appendChild(count);
    }
    const close = document.createElement('button');
    close.className = 'tab-close';
    close.title = '关闭标签页';
    close.textContent = '×';
    close.addEventListener('click', (event) => {
      event.stopPropagation();
      closeTab(tab.id);
    });
    el.appendChild(close);

    el.addEventListener('click', (event) => {
      if (event.target.closest && event.target.closest('.tab-close')) return;
      activateTab(tab.id);
    });
    el.addEventListener('pointerdown', (event) => {
      if (event.button !== 1) return;
      event.preventDefault();
      closeTab(tab.id);
    });
    frag.appendChild(el);
  }
  tabsEl.replaceChildren(frag);
  tabsEl.scrollLeft = savedScroll;

  const activeEl = tabsEl.querySelector('.tab.active');
  if (activeEl) {
    // 让当前标签页始终落在可视范围内（#tabs 可横向滚动）
    const elRect = activeEl.getBoundingClientRect();
    const box = tabsEl.getBoundingClientRect();
    if (elRect.left < box.left) tabsEl.scrollLeft -= (box.left - elRect.left) + 6;
    else if (elRect.right > box.right) tabsEl.scrollLeft += (elRect.right - box.right) + 6;
  }
  const tab = activeTab();
  document.title = tab ? tabTitle(tab) + ' · 大画布 PDF 工作台' : '大画布 PDF 工作台';
}

function activateTab(id) {
  const tab = tabById(id);
  if (!tab) return false;
  if (app.activeTabId === tab.id) {
    updateEmptyState();
    return true;
  }
  const prev = activeTab();
  if (prev) {
    for (const card of prev.cards) {
      card.finishZoom();
      if (card.docBody && card.docBody.clientHeight) card.scrollTop = card.docBody.scrollTop;
    }
    prev.worldEl.hidden = true;
  }
  app.activeTabId = tab.id;
  worldEl = tab.worldEl;
  worldEl.hidden = false;

  // 选区属于旧标签页的卡片，切换时清掉，避免引用/高亮打到隐藏文档上
  app.selection = null;
  selToolbar.hidden = true;
  const selection = window.getSelection();
  if (selection) selection.removeAllRanges();

  applyView();
  renderTabs();
  updateEmptyState();
  scheduleSave();

  requestAnimationFrame(() => {
    if (app.activeTabId !== tab.id) return;
    for (const card of tab.cards) {
      card.el.classList.toggle('active', card.id === tab.activeCardId);
      card.layoutPages();
    }
    for (const card of tab.cards) {
      if (Math.abs(card.docBody.scrollTop - card.scrollTop) > 1) {
        card.docBody.scrollTop = card.scrollTop;
      }
    }
    for (const card of tab.cards) card.rerenderVisible();
    updateEmptyState();
  });
  return true;
}

function closeTab(id) {
  const tab = tabById(id);
  if (!tab) return;
  const wasActive = app.activeTabId === tab.id;
  const index = app.tabs.indexOf(tab);
  for (const card of tab.cards.slice()) card.dispose();
  tab.worldEl.remove();
  app.tabs.splice(index, 1);

  if (!app.tabs.length) {
    app.activeTabId = null;
    worldEl = null;
    createTab({ activate: true });
  } else if (wasActive) {
    const next = app.tabs[Math.min(index, app.tabs.length - 1)];
    app.activeTabId = null;
    activateTab(next.id);
  }
  renderTabs();
  updateEmptyState();
  scheduleSave();
}

function cycleTab(dir) {
  if (app.tabs.length < 2) return;
  const index = app.tabs.findIndex((t) => t.id === app.activeTabId);
  if (index < 0) return;
  const next = app.tabs[(index + dir + app.tabs.length) % app.tabs.length];
  activateTab(next.id);
}

function newTab() {
  return createTab({ activate: true });
}

/* ------------------------------------------------------------------ view */

let applyFrame = 0;
function applyView() {
  if (!worldEl) return;
  const { tx, ty, scale } = app.view;
  worldEl.style.transform = `translate3d(${tx}px, ${ty}px, 0) scale(${scale})`;
  const pct = Math.round(scale * 100) + '%';
  if (zoomLabel.textContent !== pct) zoomLabel.textContent = pct;
}

// 每帧最多写一次 transform：滚轮/触控板一帧会发很多事件
function scheduleApplyView() {
  if (applyFrame) return;
  applyFrame = requestAnimationFrame(() => {
    applyFrame = 0;
    applyView();
  });
}

// Heavy refinements resume after the last input, including direction changes.
let viewMoving = false;
const finishViewGesture = debounce(() => {
  viewMoving = false;
  for (const card of app.cards) card.rerenderVisible();
  scheduleSave();
}, 120);

function markGesture() {
  const starting = !viewMoving;
  viewMoving = true;
  finishViewGesture();
  return starting;
}

function zoomAt(clientX, clientY, factor, immediate = false) {
  const rect = viewportEl.getBoundingClientRect();
  const fx = clientX - rect.left;
  const fy = clientY - rect.top;
  const s0 = app.view.scale;
  const s1 = clamp(s0 * factor, 0.1, 8);
  if (s1 === s0) return;
  const k = s1 / s0;
  app.view.tx = fx - (fx - app.view.tx) * k;
  app.view.ty = fy - (fy - app.view.ty) * k;
  app.view.scale = s1;
  if (immediate) applyView();
  else scheduleApplyView();
  if (!viewMoving) scheduleQualityRerender();
}

function zoomBy(factor) {
  const rect = viewportEl.getBoundingClientRect();
  zoomAt(rect.left + rect.width / 2, rect.top + rect.height / 2, factor);
}

const scheduleQualityRerender = debounce(() => {
  for (const card of app.cards) card.rerenderVisible();
}, 300);

function computeFitView(cards, pad = 90) {
  const chatOpen = chatEl.classList.contains('open');
  const vw = viewportEl.clientWidth - (chatOpen ? 420 : 0);
  const vh = viewportEl.clientHeight;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const c of cards) {
    minX = Math.min(minX, c.rect.x);
    minY = Math.min(minY, c.rect.y);
    maxX = Math.max(maxX, c.rect.x + c.rect.w);
    maxY = Math.max(maxY, c.rect.y + c.rect.h);
  }
  const bw = Math.max(1, maxX - minX);
  const bh = Math.max(1, maxY - minY);
  const scale = clamp(Math.min((vw - pad * 2) / bw, (vh - pad * 2) / bh), 0.1, 2);
  return {
    scale,
    tx: (vw - bw * scale) / 2 - minX * scale,
    ty: (vh - bh * scale) / 2 - minY * scale,
  };
}

function fitTabToCards(tab) {
  if (!tab || !tab.cards.length) return;
  tab.view = computeFitView(tab.cards);
  if (tab.id === app.activeTabId) {
    applyView();
    scheduleQualityRerender();
  }
}

function fitToCards() {
  if (!app.cards.length) return;
  fitTabToCards(activeTab());
}

function resetZoom() {
  const vw = viewportEl.clientWidth;
  const vh = viewportEl.clientHeight;
  const cx = (vw / 2 - app.view.tx) / app.view.scale;
  const cy = (vh / 2 - app.view.ty) / app.view.scale;
  app.view.scale = 1;
  app.view.tx = vw / 2 - cx;
  app.view.ty = vh / 2 - cy;
  applyView();
  scheduleQualityRerender();
}

function worldCenter() {
  return {
    x: (viewportEl.clientWidth / 2 - app.view.tx) / app.view.scale,
    y: (viewportEl.clientHeight / 2 - app.view.ty) / app.view.scale,
  };
}

function setActiveCard(card) {
  const tab = card ? card.tab : activeTab();
  if (!tab) return;
  const prevId = tab.activeCardId;
  tab.activeCardId = card ? card.id : null;
  for (const c of tab.cards) c.el.classList.toggle('active', Boolean(card) && c === card);
  // 只调层级，不重新 append：重新插入 DOM 会让卡片内部的 scrollTop 归零
  if (card) card.el.style.zIndex = String(++tab.zTop);
  if (prevId !== tab.activeCardId) renderTabs();
  updateGestureUI();
}

function gesturesForCanvas() {
  return app.canvasMode || app.holdCanvas;
}

function keyLabel(code) {
  const map = {
    Space: '空格', Escape: 'Esc', Tab: 'Tab', Backspace: '⌫', Delete: 'Delete',
    Enter: 'Enter', ShiftLeft: 'Shift', ShiftRight: 'Shift', ControlLeft: 'Ctrl',
    ControlRight: 'Ctrl', AltLeft: 'Option', AltRight: 'Option',
    MetaLeft: '⌘', MetaRight: '⌘', ArrowUp: '↑', ArrowDown: '↓',
    ArrowLeft: '←', ArrowRight: '→', Backquote: '`', Minus: '-', Equal: '=',
    BracketLeft: '[', BracketRight: ']', Semicolon: ';', Quote: "'",
    Comma: ',', Period: '.', Slash: '/',
  };
  if (map[code]) return map[code];
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  return code;
}

function updateGestureUI() {
  updateWheelListener();
  const pill = document.getElementById('gesture-pill');
  if (!pill) return;
  let text;
  if (app.holdCanvas) text = '手势：画布（按住）';
  else if (app.canvasMode) text = '手势：画布（锁定）';
  else text = '手势：PDF';
  if (pill.textContent !== text) pill.textContent = text;
  pill.classList.toggle('canvas', app.canvasMode || app.holdCanvas);
  pill.title = `当前手势模式已锁定：只有按 ${keyLabel(app.keys.toggle)}（不带修饰键）或点击此标签才能切换；选文字、复制（⌘/Ctrl+C）、滚动、拖动卡片等任何操作都不会改变模式。按住 ${keyLabel(app.keys.hold)} 可临时改用画布手势，松手恢复。快捷键可在设置里修改。`;
}

/* 手势模式只允许「显式切换」：顶栏标签点击、切换快捷键。
   选文字、⌘C 复制、滚动、拖动卡片、开关设置等任何其它操作都不得修改 app.canvasMode。
   按住快捷键只是临时覆盖（app.holdCanvas），松手即恢复，不算切换模式。 */
const GESTURE_MODE = { PDF: 'pdf', CANVAS: 'canvas' };

function setGestureMode(mode) {
  const next = mode === GESTURE_MODE.CANVAS;
  if (app.canvasMode === next) return false;
  app.canvasMode = next;
  updateGestureUI();
  return true;
}

function toggleGestureMode() {
  const changed = setGestureMode(app.canvasMode ? GESTURE_MODE.PDF : GESTURE_MODE.CANVAS);
  if (changed) {
    toast(app.canvasMode
      ? '手势已切到画布：双指捏合/滑动作用于整个画布'
      : '手势已切回 PDF：双指操作作用于指针下的 PDF', 2400);
  }
}

/* --------------------------------------------------------------- input */

// Trackpad pinch supplies ctrlKey on the wheel event without a physical keydown.
// Electron disables browser-level visual zoom, so a passive listener can handle it.
let zoomModifierDown = false;
let wheelBlocking;
function updateWheelListener() {
  const blocking = gesturesForCanvas() || zoomModifierDown;
  if (blocking === wheelBlocking) return;
  wheelBlocking = blocking;
  viewportEl.removeEventListener('wheel', handleWheel);
  viewportEl.addEventListener('wheel', handleWheel, { passive: !blocking });
}

function trackZoomModifier(event) {
  const down = event.ctrlKey || event.metaKey;
  if (down === zoomModifierDown) return;
  zoomModifierDown = down;
  updateWheelListener();
}

function handleWheel(event) {
  noteInputActivity();
  const body = event.target.closest('.doc-body');
  const zooming = event.ctrlKey || event.metaKey;
  const local = body && !gesturesForCanvas();
  if (local && !zooming) return; // Native scrolling, including momentum.

  if (wheelBlocking && event.cancelable) event.preventDefault();
  if (zooming) {
    const factor = Math.exp(-event.deltaY * 0.012);
    if (local) {
      const card = app.cards.find(c => c.docBody === body);
      if (card) zoomCardAt(card, factor, event.clientX, event.clientY, true);
    } else {
      zoomAt(event.clientX, event.clientY, factor, markGesture());
    }
    return;
  }
  const starting = markGesture();
  app.view.tx -= event.deltaX;
  app.view.ty -= event.deltaY;
  if (starting) applyView();
  else scheduleApplyView();
}

updateWheelListener();
viewportEl.addEventListener('pointerenter', trackZoomModifier);

let panState = null;
viewportEl.addEventListener('pointerdown', (event) => {
  noteInputActivity();
  if (event.button !== 0 && event.button !== 1) return;
  if (event.target.closest('.card, #topbar, #chat, #sel-toolbar, #settings')) return;
  if (event.button === 0 && event.altKey) return;
  setActiveCard(null);
  markGesture();
  panState = { x: event.clientX, y: event.clientY, tx: app.view.tx, ty: app.view.ty };
  viewportEl.classList.add('panning');
  viewportEl.setPointerCapture(event.pointerId);
});
viewportEl.addEventListener('pointermove', (event) => {
  if (!panState) return;
  noteInputActivity();
  markGesture();
  app.view.tx = panState.tx + (event.clientX - panState.x);
  app.view.ty = panState.ty + (event.clientY - panState.y);
  scheduleApplyView();
});
function endPan() {
  if (!panState) return;
  panState = null;
  viewportEl.classList.remove('panning');
  applyView();
}
viewportEl.addEventListener('pointerup', endPan);
viewportEl.addEventListener('pointercancel', endPan);

document.addEventListener('keyup', (event) => {
  trackZoomModifier(event);
  if (event.code === app.keys.hold && app.holdCanvas) {
    app.holdCanvas = false;
    updateGestureUI();
  }
});
window.addEventListener('blur', () => {
  zoomModifierDown = false;
  updateWheelListener();
  if (app.holdCanvas) {
    app.holdCanvas = false;
    updateGestureUI();
  }
});

let gestureRecording = false;

document.addEventListener('keydown', (event) => {
  noteInputActivity();
  trackZoomModifier(event);
  if (event.isComposing) return;
  const target = event.target;
  const typing = target && typeof target.closest === 'function'
    ? target.closest('input, textarea, [contenteditable="true"]')
    : null;
  const mod = event.metaKey || event.ctrlKey;
  // 手势快捷键只认「不带修饰键」的单键：⌘C / Ctrl+C 是复制，绝不能顺手把模式切走
  const plainKey = !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;

  if (!typing && !gestureRecording && plainKey) {
    if (event.code === app.keys.hold) {
      if (!app.holdCanvas) { app.holdCanvas = true; updateGestureUI(); }
      event.preventDefault();
      return;
    }
    if (event.code === app.keys.toggle) {
      if (!event.repeat) toggleGestureMode();
      event.preventDefault();
      return;
    }
  }

  // 标签页快捷键（与菜单 accelerator 同一套动作，防止菜单未拦截时失效）
  if (event.ctrlKey && event.key === 'Tab') {
    event.preventDefault();
    cycleTab(event.shiftKey ? -1 : 1);
    return;
  }
  if (mod && event.shiftKey && event.key.toLowerCase() === 'o') {
    event.preventDefault();
    openPdfFiles({ toCurrentTab: true });
    return;
  }
  if (mod && !event.shiftKey && event.key.toLowerCase() === 't') {
    event.preventDefault();
    newTab();
    return;
  }
  if (mod && !event.shiftKey && event.key.toLowerCase() === 'w') {
    event.preventDefault();
    closeTab(app.activeTabId);
    return;
  }

  if (mod && event.key === '0') { event.preventDefault(); resetZoom(); }
  else if (mod && event.key === '1') { event.preventDefault(); fitToCards(); }
  else if (mod && event.key.toLowerCase() === 'j') { event.preventDefault(); toggleChat(); }
  else if (mod && event.key.toLowerCase() === 'o') { event.preventDefault(); openPdfFiles(); }
  else if (mod && event.key.toLowerCase() === 'z' && !typing) { event.preventDefault(); undoLastHighlight(); }
  else if (event.key === 'Escape' && !typing) { setActiveCard(null); selToolbar.hidden = true; }
});

/* --------------------------------------------------------------- cards */

class Card {
  constructor({ id, path, name, x, y, w, h, scrollTop = 0, zoom = 1, tab }) {
    this.id = id || uid();
    this.tab = tab || null;
    this.disposed = false;
    this.path = path || '';
    this.name = name || '未命名.pdf';
    this.rect = { x, y, w, h };
    this.scrollTop = scrollTop;
    this.zoom = clamp(Number(zoom) || 1, 0.4, 4);
    this.pdf = null;
    this.numPages = 0;
    this.pageAspects = [];
    this.pages = [];
    this.nearPages = new Set();
    this.pendingPages = new Set();
    this.visiblePages = new Set();
    this.layoutWidth = 0;
    this.stackHeight = 0;
    this.zoomPreview = null;
    this.onScreen = false;
    this.scrolling = false;
    this.pageRetryTimer = 0;
    this.resumeTimer = 0;
    this.textRetryTimer = 0;
    this.observer = null;
    this.el = this.buildElement();
    this.layoutDebounced = debounce(() => this.layoutPages(), 120);
    this.scrollSaveDebounced = debounce(() => scheduleSave(), 500);
    this.refineLater = debounce(() => this.rerenderVisible(), 180);
  }

  buildElement() {
    const el = document.createElement('div');
    el.className = 'card';
    el.dataset.cardId = this.id;
    el.style.transform = `translate3d(${this.rect.x}px, ${this.rect.y}px, 0)`;
    el.style.width = this.rect.w + 'px';
    el.style.height = this.rect.h + 'px';
    el.innerHTML = `
      <div class="card-head">
        <span class="title">${escapeHtml(this.name)}</span>
        <span class="pages"></span>
        <span class="card-zoom" title="这个 PDF 的内部缩放">
          <button class="zbtn" data-z="out">−</button>
          <button class="zval" title="点击恢复 100%">100%</button>
          <button class="zbtn" data-z="in">＋</button>
        </span>
        <button class="close" title="关闭">×</button>
      </div>
      <div class="doc-body"><div class="page-extent"><div class="page-stack"></div></div></div>
      <div class="handles">
        <div class="handle nw" data-dir="nw"></div>
        <div class="handle ne" data-dir="ne"></div>
        <div class="handle sw" data-dir="sw"></div>
        <div class="handle se" data-dir="se"></div>
      </div>`;
    this.el = el;
    this.docBody = el.querySelector('.doc-body');
    this.pageExtent = el.querySelector('.page-extent');
    this.pageStack = el.querySelector('.page-stack');
    this.pagesLabel = el.querySelector('.pages');

    el.addEventListener('pointerdown', () => {
      setActiveCard(this);
    });
    el.querySelector('.close').addEventListener('click', (e) => {
      e.stopPropagation();
      this.dispose();
    });

    // 单个 PDF 的内部缩放按钮
    this.zoomLabelEl = el.querySelector('.zval');
    el.querySelector('.card-zoom').addEventListener('pointerdown', (e) => e.stopPropagation());
    el.querySelector('[data-z="in"]').addEventListener('click', (e) => {
      e.stopPropagation();
      const r = this.docBody.getBoundingClientRect();
      zoomCardAt(this, 1.25, r.left + r.width / 2, r.top + r.height / 2);
    });
    el.querySelector('[data-z="out"]').addEventListener('click', (e) => {
      e.stopPropagation();
      const r = this.docBody.getBoundingClientRect();
      zoomCardAt(this, 1 / 1.25, r.left + r.width / 2, r.top + r.height / 2);
    });
    this.zoomLabelEl.addEventListener('click', (e) => {
      e.stopPropagation();
      zoomCardTo(this, 1);
    });
    this.updateZoomLabel();

    // drag to move
    const head = el.querySelector('.card-head');
    head.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      if (event.target.closest('button')) return;
      event.stopPropagation();
      const start = { x: event.clientX, y: event.clientY, rx: this.rect.x, ry: this.rect.y };
      const onMove = (ev) => {
        noteInputActivity();
        const dx = (ev.clientX - start.x) / app.view.scale;
        const dy = (ev.clientY - start.y) / app.view.scale;
        this.rect.x = start.rx + dx;
        this.rect.y = start.ry + dy;
        this.applyTransform();
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        this.rerenderVisible();
        scheduleSave();
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });

    // resize
    for (const handle of el.querySelectorAll('.handle')) {
      handle.addEventListener('pointerdown', (event) => {
        event.stopPropagation();
        if (event.button !== 0) return;
        const dir = handle.dataset.dir;
        const start = {
          x: event.clientX, y: event.clientY,
          rx: this.rect.x, ry: this.rect.y, rw: this.rect.w, rh: this.rect.h,
        };
        handle.setPointerCapture(event.pointerId);
        const onMove = (ev) => {
          noteInputActivity();
          const dx = (ev.clientX - start.x) / app.view.scale;
          const dy = (ev.clientY - start.y) / app.view.scale;
          let { rx, ry, rw, rh } = start;
          if (dir.includes('e')) rw = Math.max(300, start.rw + dx);
          if (dir.includes('w')) { rw = Math.max(300, start.rw - dx); rx = start.rx + (start.rw - rw); }
          if (dir.includes('s')) rh = Math.max(240, start.rh + dy);
          if (dir.includes('n')) { rh = Math.max(240, start.rh - dy); ry = start.ry + (start.rh - rh); }
          this.rect = { x: rx, y: ry, w: rw, h: rh };
          this.applyTransform();
          this.el.style.width = rw + 'px';
          this.el.style.height = rh + 'px';
        };
        const onUp = () => {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          this.layoutPages();
          scheduleSave();
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
      });
    }

    this.docBody.addEventListener('scroll', () => {
      if (this.disposed || this.tab.worldEl.hidden) return;
      this.scrolling = true;
      clearTimeout(this.scrollTimer);
      this.scrollTimer = setTimeout(() => {
        this.scrolling = false;
        this.rerenderVisible();
      }, 120);
      this.scrollTop = this.docBody.scrollTop;
      this.scrollSaveDebounced();
    });

    this.resizeObserver = new ResizeObserver(() => this.layoutDebounced());
    this.resizeObserver.observe(this.docBody);
    return el;
  }

  applyTransform() {
    this.el.style.transform = `translate3d(${this.rect.x}px, ${this.rect.y}px, 0)`;
  }

  async load(data) {
    this.pdf = await pdfjsLib.getDocument({
      data,
      cMapUrl: CMAP_URL,
      cMapPacked: true,
      standardFontDataUrl: STANDARD_FONTS_URL,
      wasmUrl: WASM_URL,
      isEvalSupported: false,
    }).promise;
    if (this.disposed) {
      try { this.pdf.destroy(); } catch {}
      return this;
    }
    this.numPages = this.pdf.numPages;
    this.pagesLabel.textContent = this.numPages + ' 页';
    for (let i = 1; i <= this.numPages; i++) {
      if (this.disposed) break;
      const page = await this.pdf.getPage(i);
      const vp = page.getViewport({ scale: 1 });
      this.pageAspects.push(vp.height / vp.width);
    }
    if (this.disposed) return this;
    this.buildPages();
    this.layoutPages();
    this.loadedAt = performance.now();
    // 隐藏标签页里 docBody 没有尺寸，滚动位置等激活标签页时再恢复
    if (this.docBody.clientHeight) this.docBody.scrollTop = this.scrollTop;
    this.observePages();
    return this;
  }

  buildPages() {
    if (!this.pageAspects.length) return;
    for (let i = 0; i < this.numPages; i++) {
      const pageEl = document.createElement('div');
      pageEl.className = 'page';
      pageEl.dataset.page = String(i);
      pageEl.innerHTML = '<canvas></canvas><div class="hl-layer"></div><div class="text-layer"></div>';
      this.pageStack.appendChild(pageEl);
      this.pages.push({
        el: pageEl,
        index: i,
        canvas: pageEl.querySelector('canvas'),
        hlLayer: pageEl.querySelector('.hl-layer'),
        textLayer: pageEl.querySelector('.text-layer'),
        renderTask: null,
        rendered: false,
        textReady: false,
      });
    }
    this.paintAllHighlights();
  }

  layoutPages() {
    if (this.disposed || !this.pages.length || !this.docBody.clientWidth) return;
    const __t = traceSpan('layoutPages');
    if (this.zoomPreview) return; // finishZoom also picks up a resize during a pinch.
    const base = Math.max(120, this.docBody.clientWidth - 28);
    const width = Math.max(120, Math.round(base * this.zoom));
    if (this.layoutWidth === width) return;
    this.layoutWidth = width;
    // 尺寸变了：正在进行的（可能已被让出主线程暂停的）重绘是旧尺寸的，直接取消，
    // 让它按新尺寸重来，避免旧任务把暂停期间的新布局挡住、画面停在旧的清晰度上。
    for (const st of this.pages) {
      if (st.renderTask) {
        try { st.renderTask.cancel(); } catch {}
        st.renderTask = null;
      }
      if (st.resumeTimer) { clearTimeout(st.resumeTimer); st.resumeTimer = 0; }
    }
    let top = 0;
    for (const st of this.pages) {
      st.top = top;
      st.height = Math.round(width * this.pageAspects[st.index]);
      st.el.style.height = st.height + 'px';
      top += st.height + 14;
    }
    this.stackHeight = top;
    this.pageStack.style.width = width + 'px';
    // 不要在这里改会被整棵子树继承的 CSS 变量：那会让上百个文本 span 重算样式。
    // 只给每页的文本层单独设 scale（不继承、只影响它自己的绘制）。
    for (const st of this.pages) this.applyTextLayerScale(st);
    this.setExtent(width, top);
    this.updateZoomLabel();
    traceEnd(__t);
    this.rerenderVisible();
  }

  previewZoom(next, clientX, clientY) {
    if (!this.layoutWidth || next === this.zoom) return;
    const __t = traceSpan('previewZoom');
    const body = this.docBody;
    const rect = body.getBoundingClientRect();
    if (!rect.width) return;
    const viewScale = this.tab.view.scale;
    const width = body.clientWidth;
    const height = body.clientHeight;
    const px = clamp(clientX === undefined ? width / 2 : (clientX - rect.left) / viewScale, 0, width);
    const py = clamp(clientY === undefined ? height / 2 : (clientY - rect.top) / viewScale, 0, height);
    const starting = !this.zoomPreview;
    if (starting) {
      this.zoomPreview = { width: this.layoutWidth, frame: 0, left: body.scrollLeft, top: body.scrollTop };
      this.pageStack.style.willChange = 'transform';
    }
    const preview = this.zoomPreview;
    if (!preview.frame) {
      // Keep subpixel precision across frames while honoring independent native scrolling.
      if (Math.abs(preview.left - body.scrollLeft) > 1) preview.left = body.scrollLeft;
      if (Math.abs(preview.top - body.scrollTop) > 1) preview.top = body.scrollTop;
    }
    // The stack is centered below fit-width and left-aligned above it.
    const inset = w => Math.max(14, (width - w) / 2);
    const target = Math.max(120, Math.max(120, width - 28) * next);
    const ratio = target / preview.width;
    const totalHeight = this.stackHeight * target / this.layoutWidth;
    preview.left = clamp(inset(target) + (preview.left + px - inset(preview.width)) * ratio - px,
      0, Math.max(0, target + 28 - width));
    preview.top = clamp(12 + (preview.top + py - 12) * ratio - py,
      0, Math.max(0, totalHeight + 34 - height));
    preview.width = target;
    preview.py = py;
    preview.px = px;
    this.zoom = next;
    if (starting) this.applyZoomPreview();
    else if (!preview.frame) preview.frame = requestAnimationFrame(() => this.applyZoomPreview());
    clearTimeout(preview.timer);
    preview.timer = setTimeout(() => this.finishZoom(), 120);
    traceEnd(__t);
  }

  applyZoomPreview() {
    const __t = traceSpan('applyZoomPreview');
    const preview = this.zoomPreview;
    const ratio = preview.width / this.layoutWidth;
    preview.frame = 0;
    this.setExtent(preview.width, this.stackHeight * ratio);
    this.pageStack.style.transform = 'scale(' + ratio + ')';
    this.docBody.scrollTo(preview.left, preview.top);
    this.updateZoomLabel();
    traceEnd(__t);
  }

  cancelZoomPreview() {
    if (!this.zoomPreview) return;
    cancelAnimationFrame(this.zoomPreview.frame);
    clearTimeout(this.zoomPreview.timer);
    this.zoomPreview = null;
  }

  finishZoom() {
    const preview = this.zoomPreview;
    if (!preview) return;
    const __t = traceSpan('finishZoom');
    const body = this.docBody;
    const left = preview.frame ? preview.left : body.scrollLeft;
    const top = preview.frame ? preview.top : body.scrollTop;
    const ratio = preview.width / this.layoutWidth;
    const y = (top + preview.py - 12) / ratio;
    // Remember a point on the actual page. Committed inter-page gaps are fixed at 14px.
    const page = this.pages.findLast(st => st.top <= y) || this.pages[0];
    const fraction = (y - page.top) / page.height;
    const gap = Math.max(0, y - page.top - page.height);
    const inset = Math.max(14, (body.clientWidth - preview.width) / 2);
    const x = (left + preview.px - inset) / preview.width;
    const __commit = traceSpan('zoomCommit');
    this.cancelZoomPreview();
    this.pageStack.style.transform = '';
    this.pageStack.style.willChange = '';
    this.layoutPages();
    this.setExtent(this.layoutWidth, this.stackHeight);
    const pageY = page.top + Math.min(fraction, 1) * page.height + Math.min(gap * ratio, 14);
    body.scrollTo(Math.max(14, (body.clientWidth - this.layoutWidth) / 2) + x * this.layoutWidth - preview.px,
      12 + pageY - preview.py);
    traceEnd(__commit);
    this.scrollTop = body.scrollTop;
    this.updateZoomLabel();
    this.rerenderVisible();
    scheduleSave();
    traceEnd(__t);
  }

  setExtent(width, height) {
    this.pageExtent.style.width = width + 'px';
    this.pageExtent.style.height = height + 'px';
  }

  updateZoomLabel() {
    const label = Math.round(this.zoom * 100) + '%';
    if (this.zoomLabelEl.textContent !== label) this.zoomLabelEl.textContent = label;
  }

  observePages() {
    this.cardObserver = new IntersectionObserver(([entry]) => {
      this.onScreen = entry.isIntersecting;
      if (this.onScreen) this.rerenderVisible();
    });
    this.cardObserver.observe(this.docBody);
    this.observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const index = Number(entry.target.dataset.page);
        if (entry.isIntersecting) {
          this.nearPages.add(index);
          this.pendingPages.add(index);
        } else {
          this.nearPages.delete(index);
          this.pendingPages.delete(index);
        }
      }
      this.schedulePage();
    }, { root: this.docBody, rootMargin: '900px 0px' });
    for (const st of this.pages) this.observer.observe(st.el);
    // 0 边距：真正在视口里（而不是预加载边距里）的页，优先补高清。
    this.visibleObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const index = Number(entry.target.dataset.page);
        if (entry.isIntersecting) this.visiblePages.add(index);
        else this.visiblePages.delete(index);
      }
    }, { root: this.docBody });
    for (const st of this.pages) this.visibleObserver.observe(st.el);
  }

  rerenderVisible() {
    const __t = traceSpan('rerenderVisible');
    try {
      for (const index of this.nearPages) this.pendingPages.add(index);
      this.schedulePage();
    } finally { traceEnd(__t); }
  }

  retryPageLater() {
    if (this.pageRetryTimer) return;
    this.pageRetryTimer = setTimeout(() => {
      this.pageRetryTimer = 0;
      this.schedulePage();
    }, RESUME_RETRY_MS);
  }

  schedulePage() {
    if (this.disposed || !this.onScreen || this.tab.worldEl.hidden || this.pageJob || !this.pendingPages.size) return;
    // 待办分三档：空白页（随时补，滚动时不至于看到空洞）、视口内的高清补绘
    // （等输入停手后补）、视口外的高清补绘（等更长的空闲再补，别在操作时抢主线程）。
    const deepIdle = !gestureBusy() && inputQuietFor(DEEP_IDLE_MS);
    const allowed = new Set();
    let hasBlank = false;
    for (const index of this.pendingPages) {
      const st = this.pages[index];
      if (!st) continue;
      if (!st.rendered) { allowed.add(index); hasBlank = true; continue; }
      if (this.visiblePages.has(index) || deepIdle) allowed.add(index);
    }
    if (!allowed.size) { this.retryPageLater(); return; }
    if (!hasBlank && !backgroundWorkAllowed()) { this.retryPageLater(); return; }
    this.pageJob = true;
    const __queued = performance.now();
    this.idleJob = requestIdleCallback(async () => {
      const __t = traceSpan('pageJob');
      if (trace) traceRecord(trace.spans, { name: 'pageJobWait', start: __queued, dur: performance.now() - __queued }, 8000, 4000);
      try {
        if (this.disposed || this.tab.worldEl.hidden) return;
        // 排队等待 idle 的这段时间里用户可能又开始操作了：重活再让一让。
        if (!hasBlank && (this.deferQuality || !backgroundWorkAllowed())) return;
        const rect = this.docBody.getBoundingClientRect();
        const top = Math.max(0, rect.top), bottom = Math.min(innerHeight, rect.bottom);
        if (top >= bottom || rect.right <= 0 || rect.left >= innerWidth) {
          this.pendingPages.clear();
          return;
        }
        let nearest, minGap = Infinity, minDistance = Infinity;
        for (const index of allowed) {
          const page = this.pages[index].el.getBoundingClientRect();
          const gap = Math.max(0, top - page.bottom, page.top - bottom);
          const distance = Math.abs((page.top + page.bottom - top - bottom) / 2);
          if (gap < minGap || (gap === minGap && distance < minDistance)) {
            nearest = index;
            minGap = gap;
            minDistance = distance;
          }
        }
        if (nearest === undefined) return;
        this.pendingPages.delete(nearest);
        await this.renderPage(nearest);
      } finally {
        traceEnd(__t);
        this.pageJob = false;
        this.schedulePage();
      }
    }, { timeout: hasBlank ? 50 : 250 });
  }

  get deferQuality() {
    return viewMoving || this.zoomPreview || this.scrolling;
  }

  async renderPage(index) {
    const st = this.pages[index];
    if (!this.layoutWidth) return;
    if (st.rendered && (this.deferQuality || !backgroundWorkAllowed())) return;
    if (st.renderTask) return; // 这张还在画（可能正让出主线程），别开第二个
    if (st.rendered && !inputQuietFor(RESUME_QUIET_MS)) return; // 刚有输入，高清补绘让位
    const __t = traceSpan('renderPage#' + index);
    try {
      const page = await this.pdf.getPage(index + 1);
      const base = page.getViewport({ scale: 1 });
      if (this.disposed || !this.nearPages.has(index)) return;
      const cssScale = this.layoutWidth / base.width;
      const quality = clamp(app.view.scale, 1, 2) * clamp(window.devicePixelRatio || 1, 1, 2);
      const finalScale = Math.min(cssScale * quality, 4096 / base.width);
      // Show the first bitmap at reading size before spending a Retina-sized paint.
      const renderScale = st.rendered ? finalScale : Math.min(cssScale, finalScale);
      const firstPass = renderScale < finalScale * 0.95;
      const viewport = page.getViewport({ scale: renderScale });
      let canvas = st.canvas;
      const targetW = Math.max(1, Math.floor(viewport.width));
      const targetH = Math.max(1, Math.floor(viewport.height));

      // 已有位图够用就不重画 canvas（80% 的宽容度足以撑到空闲时再补），
      // 文本层也改到后台排队，绝不卡在输入路径上。
      if (st.rendered && canvas.width >= targetW * CANVAS_ENOUGH_RATIO && canvas.height >= targetH * CANVAS_ENOUGH_RATIO) {
        this.scheduleTextLayer(st, page, cssScale);
        return;
      }

      const __setup = traceSpan('renderSetup#' + index);
      if (st.rendered) canvas = document.createElement('canvas');
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext('2d', { alpha: false });
      st.renderTask = page.render({ canvasContext: ctx, viewport, canvas });
      traceEnd(__setup);
      window.__renderCount = (window.__renderCount || 0) + 1;
      const task = st.renderTask;
      const qualityPass = st.rendered;
      task.onContinue = resume => {
        const run = () => {
          if (st.renderTask !== task) return; // 已被新的重绘取代
          if (this.disposed || !this.onScreen || !this.nearPages.has(index) || (qualityPass && this.deferQuality)) {
            task.cancel();
            return;
          }
          // 高清补绘不跟手势抢主线程：用户又开始操作，就先让出这一片。
          if (qualityPass && !inputQuietFor(RESUME_QUIET_MS)) {
            if (!st.resumeTimer) {
              st.resumeTimer = setTimeout(() => {
                st.resumeTimer = 0;
                run();
              }, RESUME_RETRY_MS);
            }
            return;
          }
          const __c = traceSpan('renderChunk#' + index);
          try { resume(); } finally { traceEnd(__c); }
        };
        if (qualityPass) {
          // 补绘分片之间留一点空档：即使正在补高清，下一笔输入也大概率落在空档里，
          // 至多等一个（本就短）的分片就开始响应。
          if (st.resumeTimer) return;
          st.resumeTimer = setTimeout(() => {
            st.resumeTimer = 0;
            run();
          }, REFINE_GAP_MS);
        } else {
          run();
        }
      };
      await st.renderTask.promise;
      if (this.disposed) return;
      if (canvas !== st.canvas) {
        const __swap = traceSpan('canvasSwap#' + index);
        st.canvas.replaceWith(canvas);
        st.canvas = canvas;
        traceEnd(__swap);
      }
      st.rendered = true;
      st.renderTask = null;
      if (firstPass) this.refineLater();
      this.scheduleTextLayer(st, page, cssScale);
    } catch (err) {
      if (err && err.name !== 'RenderingCancelledException') {
        console.warn('render failed', this.name, index, err);
      }
    } finally {
      traceEnd(__t);
      st.renderTask = null;
    }
  }

  applyTextLayerScale(st) {
    if (!st.textLayerWidth || !this.layoutWidth) return;
    st.textLayer.style.scale = String(this.layoutWidth / st.textLayerWidth);
  }

  // 文本层要建，但不在输入路径上建：等输入停手，并用 PDF.js 的流式文本内容
  // 分片处理，避免一次性创建几百个 span 占住一整帧。
  scheduleTextLayer(st, page, cssScale) {
    if (st.textReady || st.textBuilding || !st.textLayer || !st.textLayer.isConnected) return;
    // 文档刚打开时先保证画面出来，文本层稍后再建（否则首帧会和文本层抢主线程）。
    if (performance.now() - (this.loadedAt || 0) < TEXT_LAYER_SETTLE_MS) {
      if (!st.textRetryTimer) {
        st.textRetryTimer = setTimeout(() => {
          st.textRetryTimer = 0;
          this.scheduleTextLayer(st, page, cssScale);
        }, TEXT_LAYER_SETTLE_MS);
      }
      return;
    }
    if (this.deferQuality || !backgroundWorkAllowed()) {
      if (!st.textRetryTimer) {
        st.textRetryTimer = setTimeout(() => {
          st.textRetryTimer = 0;
          this.scheduleTextLayer(st, page, cssScale);
        }, RESUME_RETRY_MS * 2);
      }
      return;
    }
    this.buildTextLayer(st, page, cssScale).catch(() => {});
  }

  async buildTextLayer(st, page, cssScale) {
    if (st.textReady || st.textBuilding) return;
    st.textBuilding = true;
    const __t = traceSpan('buildTextLayer#' + st.index);
    try {
      // 使用 PDF.js 官方 TextLayer：字体度量、行高、字符宽度都由 PDF.js 计算，
      // 选区精度接近系统 PDF 阅读器。
      const viewport = page.getViewport({ scale: cssScale });
      const textContent = await page.getTextContent();
      if (this.disposed || !this.nearPages.has(st.index)) return;
      // 自己把文本内容切片成小流：每片之间让出事件循环，输入/绘制可以插队，
      // 不会因为一次性创建几百个 span 占住一整帧（也不用 worker 流，避免取消时报错）。
      const items = textContent.items || [];
      const styles = textContent.styles || Object.create(null);
      const lang = textContent.lang || null;
      const CHUNK = TEXT_LAYER_CHUNK;
      let cursor = 0;
      let cancelled = false;
      const source = new ReadableStream({
        async pull(controller) {
          if (cancelled) return;
          if (cursor >= items.length) { controller.close(); return; }
          const slice = items.slice(cursor, cursor + CHUNK);
          cursor += slice.length;
          controller.enqueue({ items: slice, styles, lang });
          await new Promise((resolve) => setTimeout(resolve, 0));
        },
        cancel() { cancelled = true; },
      });
      // Keep the native selection and its glyph metrics across later bitmap refinements.
      st.textLayer.style.setProperty('--total-scale-factor', cssScale);
      st.textLayerWidth = viewport.width;
      this.applyTextLayerScale(st);
      st.textLayer.replaceChildren();
      const textLayer = new pdfjsLib.TextLayer({
        textContentSource: source,
        container: st.textLayer,
        viewport,
      });
      st.textLayerTask = textLayer;
      await textLayer.render();
      if (this.disposed) return;
      st.textReady = true;
    } catch (err) {
      if (err && err.name !== 'AbortException') {
        console.warn('text layer failed', this.name, st.index, err);
      }
    } finally {
      st.textBuilding = false;
      st.textLayerTask = null;
      traceEnd(__t);
    }
  }

  paintAllHighlights() {
    for (const st of this.pages) this.paintHighlightsFor(st);
  }

  paintHighlightsFor(st) {
    st.hlLayer.replaceChildren();
    const list = app.highlights.filter((h) => h.cardId === this.id && h.pageIndex === st.index);
    for (const hl of list) {
      for (const r of hl.rects) {
        const div = document.createElement('div');
        div.className = 'hl';
        div.style.left = r.x * 100 + '%';
        div.style.top = r.y * 100 + '%';
        div.style.width = r.w * 100 + '%';
        div.style.height = r.h * 100 + '%';
        div.style.background = hl.color;
        st.hlLayer.appendChild(div);
      }
    }
  }

  setActive() {
    for (const c of app.cards) c.el.classList.remove('active');
    this.el.classList.add('active');
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.resizeObserver.disconnect();
    this.cardObserver?.disconnect();
    this.visibleObserver?.disconnect();
    if (this.observer) this.observer.disconnect();
    cancelIdleCallback(this.idleJob);
    clearTimeout(this.scrollTimer);
    clearTimeout(this.pageRetryTimer);
    clearTimeout(this.resumeTimer);
    clearTimeout(this.textRetryTimer);
    for (const st of this.pages) {
      try { st.textLayerTask?.cancel(); } catch {}
    }
    this.cancelZoomPreview();
    try { this.pdf && this.pdf.destroy(); } catch {}
    this.el.remove();
    const tab = this.tab;
    if (tab) {
      tab.cards = tab.cards.filter((c) => c !== this);
      if (tab.activeCardId === this.id) tab.activeCardId = null;
    }
    app.highlights = app.highlights.filter((h) => h.cardId !== this.id);
    updateEmptyState();
    renderTabs();
    scheduleSave();
  }
}

/* -------------------------------------------- per-card zoom */

function zoomCardTo(card, targetZoom, anchorClientX, anchorClientY) {
  if (!card) return;
  card.previewZoom(clamp(targetZoom, 0.4, 4), anchorClientX, anchorClientY);
  card.finishZoom();
}

function zoomCardAt(card, factor, clientX, clientY, continuous = false) {
  card.previewZoom(clamp(card.zoom * factor, 0.4, 4), clientX, clientY);
  if (!continuous) card.finishZoom();
}

/* -------------------------------------------------------- selection */

document.addEventListener('mouseup', (event) => {
  if (event.target.closest('#sel-toolbar')) return;
  setTimeout(pickSelection, 10);
});
document.addEventListener('mousedown', (event) => {
  if (!event.target.closest('#sel-toolbar')) selToolbar.hidden = true;
});

function pickSelection() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) {
    app.selection = null;
    selToolbar.hidden = true;
    return;
  }
  const text = sel.toString().trim();
  if (!text) {
    app.selection = null;
    return;
  }
  const anchor = sel.anchorNode && (sel.anchorNode.nodeType === 3 ? sel.anchorNode.parentElement : sel.anchorNode);
  const pageEl = anchor && anchor.closest ? anchor.closest('.page') : null;
  if (!pageEl) {
    app.selection = null;
    selToolbar.hidden = true;
    return;
  }
  const cardEl = pageEl.closest('.card');
  const card = app.cards.find((c) => c.id === cardEl.dataset.cardId);
  if (!card) return;
  const pageIndex = Number(pageEl.dataset.page);
  const pageRect = pageEl.getBoundingClientRect();
  const range = sel.getRangeAt(0);
  const rects = [];
  let lastRect = null;
  for (const rect of range.getClientRects()) {
    const x = Math.max(rect.left, pageRect.left);
    const y = Math.max(rect.top, pageRect.top);
    const right = Math.min(rect.right, pageRect.right);
    const bottom = Math.min(rect.bottom, pageRect.bottom);
    const w = right - x;
    const h = bottom - y;
    if (w < 2 || h < 2) continue;
    rects.push({
      x: (x - pageRect.left) / pageRect.width,
      y: (y - pageRect.top) / pageRect.height,
      w: w / pageRect.width,
      h: h / pageRect.height,
    });
    lastRect = { x, y, w, h };
  }
  if (!rects.length || !lastRect) return;
  app.selection = { cardId: card.id, pageIndex, rects, text, lastRect };
  showSelectionToolbar(lastRect);
}

function showSelectionToolbar(rect) {
  selToolbar.hidden = false;
  const width = selToolbar.offsetWidth || 240;
  const left = clamp(rect.x + rect.w / 2 - width / 2, 12, window.innerWidth - width - 12);
  const top = Math.max(12, rect.y - 46);
  selToolbar.style.left = left + 'px';
  selToolbar.style.top = top + 'px';
}

// 在 PDF 文字上按下/拖选不会改变手势模式：锁定画布时保持锁定画布，PDF 手势时保持 PDF 手势。
// 选区、高亮、引用、复制照常可用。
selToolbar.addEventListener('mousedown', (e) => e.preventDefault());

for (const btn of selToolbar.querySelectorAll('.sw')) {
  btn.addEventListener('click', () => {
    if (!app.selection) return;
    addHighlight(btn.dataset.color);
  });
}

selToolbar.querySelector('[data-action="quote"]').addEventListener('click', () => {
  if (!app.selection) return;
  const card = app.cards.find((c) => c.id === app.selection.cardId);
  app.quotes.push({
    id: uid(),
    text: app.selection.text,
    docName: card ? card.name : 'PDF',
    page: app.selection.pageIndex + 1,
  });
  renderQuotes();
  selToolbar.hidden = true;
  promptEl.focus();
});

selToolbar.querySelector('[data-action="copy"]').addEventListener('click', async () => {
  if (!app.selection) return;
  try {
    await navigator.clipboard.writeText(app.selection.text);
    toast('已复制');
  } catch {
    toast('复制失败');
  }
  selToolbar.hidden = true;
});

function addHighlight(color) {
  const info = app.selection;
  if (!info) return;
  const card = app.cards.find((c) => c.id === info.cardId);
  app.highlights.push({
    id: uid(),
    cardId: info.cardId,
    pageIndex: info.pageIndex,
    rects: info.rects,
    color,
    text: info.text,
    createdAt: Date.now(),
  });
  if (card) {
    for (const st of card.pages) card.paintHighlightsFor(st);
  }
  window.getSelection().removeAllRanges();
  selToolbar.hidden = true;
  app.selection = null;
  scheduleSave();
}

function undoLastHighlight() {
  const last = app.highlights[app.highlights.length - 1];
  if (!last) return;
  app.highlights.pop();
  const card = app.cards.find((c) => c.id === last.cardId);
  if (card) for (const st of card.pages) card.paintHighlightsFor(st);
  scheduleSave();
  toast('已撤销上一个高亮');
}

function renderQuotes() {
  quoteBarEl.hidden = app.quotes.length === 0;
  quoteBarEl.replaceChildren();
  for (const q of app.quotes) {
    const chip = document.createElement('span');
    chip.className = 'quote-chip';
    chip.innerHTML = `<span class="q-text">${escapeHtml(q.text.slice(0, 120))}</span>
      <span class="q-meta">${escapeHtml(q.docName)} · p.${q.page}</span>
      <button title="移除">×</button>`;
    chip.querySelector('button').addEventListener('click', () => {
      app.quotes = app.quotes.filter((x) => x.id !== q.id);
      renderQuotes();
    });
    quoteBarEl.appendChild(chip);
  }
}

/* ------------------------------------------------------------- chat */

const settings = {
  baseURL: localStorage.getItem('wb.baseURL') || 'https://api.deepseek.com/v1',
  apiKey: localStorage.getItem('wb.apiKey') || '',
  model: localStorage.getItem('wb.model') || 'deepseek-chat',
};

function openSettings() {
  document.getElementById('set-base').value = settings.baseURL;
  document.getElementById('set-key').value = settings.apiKey;
  document.getElementById('set-model').value = settings.model;
  settingsEl.hidden = false;
}
function closeSettings() { settingsEl.hidden = true; }

document.getElementById('set-cancel').addEventListener('click', closeSettings);
document.getElementById('set-save').addEventListener('click', () => {
  settings.baseURL = document.getElementById('set-base').value.trim().replace(/\/+$/, '');
  settings.apiKey = document.getElementById('set-key').value.trim();
  settings.model = document.getElementById('set-model').value.trim();
  localStorage.setItem('wb.baseURL', settings.baseURL);
  localStorage.setItem('wb.apiKey', settings.apiKey);
  localStorage.setItem('wb.model', settings.model);
  closeSettings();
  toast('设置已保存');
});
settingsEl.addEventListener('mousedown', (e) => { if (e.target === settingsEl) closeSettings(); });

document.getElementById('btn-diag').addEventListener('click', async () => {
  const out = document.getElementById('diag-output');
  out.textContent = '正在测量…（窗口会轻微移动/缩放，属正常现象）';
  try {
    const gpu = await window.workbench.getGpuStatus();
    const perf = {
      pan: await benchFrames('pan', 60),
      zoom: await benchFrames('zoom', 60),
      cardzoom: await benchFrames('cardzoom', 40),
    };
    const line = (name, r) => `${name}: 平均 ${r.avg}ms / p95 ${r.p95}ms / 最长 ${r.max}ms / 慢帧(>25ms) ${r.over25ms}/${r.frames}`;
    out.textContent = [
      `窗口 ${window.innerWidth}×${window.innerHeight} @${window.devicePixelRatio}x`,
      line('平移画布', perf.pan),
      line('缩放画布', perf.zoom),
      line('缩放单个 PDF', perf.cardzoom),
      `GPU: ${JSON.stringify(gpu.features)}`,
      '',
      '解读：接近 16.7ms = 60fps；p95 明显高于 20ms 或慢帧多，说明有掉帧。',
    ].join('\n');
  } catch (err) {
    out.textContent = '自检失败：' + (err.message || err);
  }
});
document.getElementById('btn-settings').addEventListener('click', openSettings);

function renderKeyButtons() {
  const holdBtn = document.getElementById('key-hold');
  const toggleBtn = document.getElementById('key-toggle');
  if (holdBtn) holdBtn.textContent = keyLabel(app.keys.hold);
  if (toggleBtn) toggleBtn.textContent = keyLabel(app.keys.toggle);
}

function bindKeyRecorder(buttonId, name) {
  const btn = document.getElementById(buttonId);
  if (!btn) return;
  btn.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (gestureRecording) return;
    gestureRecording = true;
    const previous = btn.textContent;
    btn.classList.add('recording');
    btn.textContent = '按下按键…';
    const cleanup = () => {
      gestureRecording = false;
      btn.classList.remove('recording');
      document.removeEventListener('keydown', handler, true);
      renderKeyButtons();
      updateGestureUI();
    };
    const handler = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (ev.code === 'Escape') {
        btn.textContent = previous;
        cleanup();
        return;
      }
      // 手势快捷键必须是「不带修饰键」的单键，否则会和 ⌘C/Ctrl+C 这类编辑快捷键打架
      const isModifierKey = /^(Meta|Control|Alt|Shift)/.test(ev.code);
      if (isModifierKey || ev.metaKey || ev.ctrlKey || ev.altKey || ev.shiftKey) {
        toast('手势快捷键只能是单个按键，不能带 ⌘/Ctrl/Alt/Shift 等修饰键');
        btn.textContent = previous;
        cleanup();
        return;
      }
      const other = name === 'hold' ? app.keys.toggle : app.keys.hold;
      if (ev.code === other) {
        toast('不能和另一个手势快捷键相同');
        btn.textContent = previous;
        cleanup();
        return;
      }
      app.keys[name] = ev.code;
      localStorage.setItem('wb.keys', JSON.stringify(app.keys));
      cleanup();
      toast('手势快捷键已更新', 1600);
    };
    document.addEventListener('keydown', handler, true);
  });
}

bindKeyRecorder('key-hold', 'hold');
bindKeyRecorder('key-toggle', 'toggle');
renderKeyButtons();

const resetKeysBtn = document.getElementById('keys-reset');
if (resetKeysBtn) {
  resetKeysBtn.addEventListener('click', () => {
    app.keys = { ...DEFAULT_GESTURE_KEYS };
    // 注意：只恢复快捷键，不切换手势模式（模式只能由显式切换改变）
    app.holdCanvas = false;
    localStorage.setItem('wb.keys', JSON.stringify(app.keys));
    renderKeyButtons();
    updateGestureUI();
    toast('已恢复默认手势快捷键');
  });
}

const gesturePill = document.getElementById('gesture-pill');
if (gesturePill) {
  gesturePill.addEventListener('click', () => {
    const from = app.canvasMode ? '画布' : 'PDF';
    if (setGestureMode(app.canvasMode ? GESTURE_MODE.PDF : GESTURE_MODE.CANVAS)) {
      toast(app.canvasMode ? `手势已从${from}切到画布` : `手势已从${from}切回 PDF`, 1600);
    }
  });
}

function toggleChat(force) {
  const open = typeof force === 'boolean' ? force : !chatEl.classList.contains('open');
  chatEl.classList.toggle('open', open);
}
document.getElementById('btn-chat').addEventListener('click', () => toggleChat());
document.getElementById('btn-chat-close').addEventListener('click', () => toggleChat(false));

function addMessage(role, text, { refs = [] } = {}) {
  const empty = messagesEl.querySelector('.empty-state');
  if (empty) empty.remove();
  const wrap = document.createElement('div');
  wrap.className = 'msg ' + role;
  const who = document.createElement('div');
  who.className = 'who';
  who.textContent = role === 'user' ? '你' : 'AI';
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  bubble.textContent = text;
  wrap.appendChild(who);
  if (refs.length) {
    const refsEl = document.createElement('div');
    refsEl.className = 'refs';
    for (const r of refs) {
      const chip = document.createElement('span');
      chip.className = 'ref-chip';
      chip.textContent = `${r.docName} · p.${r.page}`;
      refsEl.appendChild(chip);
    }
    wrap.appendChild(refsEl);
  }
  wrap.appendChild(bubble);
  messagesEl.appendChild(wrap);
  messagesEl.scrollTop = messagesEl.scrollHeight;
  return { wrap, bubble };
}

function systemPrompt() {
  return '你是一个阅读工作台的助手。用户正在一块画布上并排阅读 PDF，可能会引用选中的原文并向你提问。'
    + '如果用户附带了画布截图，请结合截图中的版式和文字回答；注意截图可能较小，优先依据引用文字。'
    + '回答用中文，简洁、具体，必要时引用页码或原文。不要编造截图中不存在的内容。';
}

async function sendMessage() {
  if (app.streaming) {
    if (app.abortController) app.abortController.abort();
    return;
  }
  const text = promptEl.value.trim();
  if (!text) return;
  if (!settings.apiKey) {
    toast('先配置一下 AI（右上角 ⚙︎）');
    openSettings();
    return;
  }
  const quotes = app.quotes.slice();
  const refs = quotes.map((q) => ({ docName: q.docName, page: q.page }));
  let userText = text;
  if (quotes.length) {
    userText = quotes
      .map((q) => `【引用：${q.docName} 第 ${q.page} 页】\n${q.text}`)
      .join('\n\n') + '\n\n' + text;
  }

  promptEl.value = '';
  app.quotes = [];
  renderQuotes();
  addMessage('user', text, { refs });
  const { wrap, bubble } = addMessage('assistant', '');
  wrap.classList.add('pending');

  let imageUrl = null;
  if (document.getElementById('attach-image').checked) {
    try {
      imageUrl = composeViewportImage();
    } catch (err) {
      console.warn('compose screenshot failed', err);
    }
  }

  const messages = [
    { role: 'system', content: systemPrompt() },
    ...app.history.slice(-10),
    {
      role: 'user',
      content: imageUrl
        ? [{ type: 'text', text: userText }, { type: 'image_url', image_url: { url: imageUrl } }]
        : userText,
    },
  ];

  app.streaming = true;
  app.abortController = new AbortController();
  const sendBtn = document.getElementById('btn-send');
  sendBtn.textContent = '停止';
  let answer = '';
  try {
    const response = await fetch(`${settings.baseURL}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${settings.apiKey}`,
      },
      body: JSON.stringify({ model: settings.model, stream: true, messages }),
      signal: app.abortController.signal,
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`HTTP ${response.status} ${detail.slice(0, 300)}`);
    }
    if (!response.body) throw new Error('当前服务没有返回流式响应');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        try {
          const json = JSON.parse(payload);
          const delta = json.choices?.[0]?.delta?.content;
          if (typeof delta === 'string' && delta) {
            answer += delta;
            bubble.textContent = answer;
            wrap.classList.remove('pending');
            messagesEl.scrollTop = messagesEl.scrollHeight;
          }
        } catch {}
      }
    }
    if (!answer) bubble.textContent = '（空回复，可能是模型不支持图片输入，试着取消「附带当前画面」）';
    else {
      app.history.push({ role: 'user', content: userText });
      app.history.push({ role: 'assistant', content: answer });
    }
  } catch (err) {
    if (err.name === 'AbortError') {
      bubble.textContent = answer ? answer + '\n\n（已停止）' : '（已停止）';
    } else {
      bubble.textContent = '请求失败：' + (err.message || String(err));
      wrap.classList.remove('pending');
    }
  } finally {
    app.streaming = false;
    app.abortController = null;
    sendBtn.textContent = '发送';
    wrap.classList.remove('pending');
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }
}

document.getElementById('btn-send').addEventListener('click', sendMessage);
promptEl.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    sendMessage();
  }
});

/* --------------------------------------------- viewport screenshot */

function composeViewportImage() {
  const vw = viewportEl.clientWidth;
  const vh = viewportEl.clientHeight;
  const scale = 2;
  const out = document.createElement('canvas');
  out.width = Math.round(vw * scale);
  out.height = Math.round(vh * scale);
  const ctx = out.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, out.width, out.height);
  const origin = viewportEl.getBoundingClientRect();
  let drew = 0;

  for (const card of app.cards) {
    const body = card.docBody;
    const bodyRect = body.getBoundingClientRect();
    if (bodyRect.right < origin.left || bodyRect.left > origin.right) continue;
    if (bodyRect.bottom < origin.top || bodyRect.top > origin.bottom) continue;

    ctx.save();
    ctx.beginPath();
    ctx.rect(
      (bodyRect.left - origin.left) * scale,
      (bodyRect.top - origin.top) * scale,
      bodyRect.width * scale,
      bodyRect.height * scale,
    );
    ctx.clip();

    for (const st of card.pages) {
      const pageRect = st.el.getBoundingClientRect();
      if (pageRect.bottom < origin.top || pageRect.top > origin.bottom) continue;
      const dx = (pageRect.left - origin.left) * scale;
      const dy = (pageRect.top - origin.top) * scale;
      const dw = pageRect.width * scale;
      const dh = pageRect.height * scale;
      if (st.canvas.width > 0) {
        try { ctx.drawImage(st.canvas, dx, dy, dw, dh); drew++; } catch {}
      }
      for (const hl of app.highlights.filter((h) => h.cardId === card.id && h.pageIndex === st.index)) {
        ctx.fillStyle = hl.color;
        ctx.globalAlpha = 0.42;
        for (const r of hl.rects) {
          ctx.fillRect(dx + r.x * dw, dy + r.y * dh, r.w * dw, r.h * dh);
        }
        ctx.globalAlpha = 1;
      }
      ctx.strokeStyle = 'rgba(0,0,0,0.10)';
      ctx.lineWidth = 2;
      ctx.strokeRect(dx, dy, dw, dh);
    }
    ctx.restore();
    drew++;
  }

  if (!drew) throw new Error('nothing visible');

  const maxEdge = 1536;
  let final = out;
  if (Math.max(out.width, out.height) > maxEdge) {
    const k = maxEdge / Math.max(out.width, out.height);
    const scaled = document.createElement('canvas');
    scaled.width = Math.round(out.width * k);
    scaled.height = Math.round(out.height * k);
    const sctx = scaled.getContext('2d');
    sctx.imageSmoothingQuality = 'high';
    sctx.drawImage(out, 0, 0, scaled.width, scaled.height);
    final = scaled;
  }
  return final.toDataURL('image/jpeg', 0.86);
}

/* ------------------------------------------------------ persistence */

const scheduleSave = debounce(() => { saveBoard(); }, 600);

function serializeBoard() {
  return {
    version: 2,
    savedAt: Date.now(),
    activeTabId: app.activeTabId,
    tabs: app.tabs.map((tab) => ({
      id: tab.id,
      title: tabTitle(tab),
      view: { ...tab.view },
      activeCardId: tab.activeCardId,
      cards: tab.cards.map((c) => ({
        id: c.id,
        path: c.path,
        name: c.name,
        x: c.rect.x,
        y: c.rect.y,
        w: c.rect.w,
        h: c.rect.h,
        scrollTop: c.scrollTop,
        zoom: c.zoom,
      })),
    })),
    highlights: app.highlights,
  };
}

// v1（单一画布）→ v2（多标签页）：旧卡片全部保留在同一个标签页里，
// 画布位置、文档内缩放、滚动位置、高亮都不变。
function migrateBoardV1(board) {
  const cards = Array.isArray(board.cards) ? board.cards : [];
  const view = board.view || {};
  const tabId = 'tab-v1';
  return {
    version: 2,
    savedAt: board.savedAt || Date.now(),
    activeTabId: tabId,
    tabs: [{
      id: tabId,
      title: cards[0] ? cards[0].name : '新标签页',
      view: {
        tx: Number(view.tx) || 0,
        ty: Number(view.ty) || 0,
        scale: clamp(Number(view.scale) || 1, 0.1, 8),
      },
      activeCardId: null,
      cards: cards.map((c) => ({
        id: c.id, path: c.path, name: c.name,
        x: c.x, y: c.y, w: c.w, h: c.h,
        scrollTop: c.scrollTop || 0, zoom: c.zoom || 1,
      })),
    }],
    highlights: Array.isArray(board.highlights) ? board.highlights : [],
  };
}

function normalizeBoard(board) {
  if (!board || typeof board !== 'object') return null;
  if (board.version >= 2 && Array.isArray(board.tabs)) return board;
  if (Array.isArray(board.cards)) return migrateBoardV1(board);
  return null;
}

async function saveBoard() {
  if (app.smoke || !app.ready || app.cards.some(card => card.zoomPreview)) return;
  try { await window.workbench.saveBoard(serializeBoard()); } catch (err) { console.warn('save failed', err); }
}

// 清空所有标签页（不自动补空标签页），供恢复画布 / 测试复用
function disposeAllTabs() {
  for (const tab of app.tabs.slice()) {
    for (const card of tab.cards.slice()) card.dispose();
    tab.worldEl.remove();
  }
  app.tabs = [];
  app.activeTabId = null;
  worldEl = null;
  renderTabs();
  updateEmptyState();
}

// 把 v2 画布模型加载成标签页（恢复 / 测试共用）
async function applyBoardModel(board) {
  app.highlights = Array.isArray(board.highlights) ? board.highlights : [];
  let missing = 0;
  for (const savedTab of board.tabs) {
    const tab = createTab({
      id: savedTab.id,
      title: savedTab.title,
      view: savedTab.view,
      activate: false,
    });
    for (const saved of savedTab.cards || []) {
      if (!saved.path) { missing++; continue; }
      const file = await window.workbench.readPdf(saved.path);
      if (!file || file.error) { missing++; continue; }
      const card = await addCardToTab(tab, { path: saved.path, name: saved.name, data: file.data }, {
        x: Number(saved.x) || 0,
        y: Number(saved.y) || 0,
        w: Number(saved.w) || 640,
        h: Number(saved.h) || 760,
      }, { id: saved.id, scrollTop: saved.scrollTop || 0, zoom: saved.zoom || 1 });
      if (!card) missing++;
    }
    if (savedTab.activeCardId && tab.cards.some((c) => c.id === savedTab.activeCardId)) {
      tab.activeCardId = savedTab.activeCardId;
    }
    tab.title = tabTitle(tab);
  }
  // 卡片文件被移走/删除后，对应该卡片的高亮已无处可画，顺手清掉
  const cardIds = new Set(app.tabs.flatMap((t) => t.cards.map((c) => c.id)));
  const keptHighlights = app.highlights.filter((h) => cardIds.has(h.cardId));
  if (keptHighlights.length !== app.highlights.length) {
    console.log('board: pruned', app.highlights.length - keptHighlights.length, 'orphan highlight(s)');
    app.highlights = keptHighlights;
  }
  const wanted = board.activeTabId && tabById(board.activeTabId) ? board.activeTabId : app.tabs[0].id;
  app.activeTabId = null;
  activateTab(wanted);
  renderTabs();
  if (missing) toast(`${missing} 个 PDF 无法恢复（文件可能被移动或删除）`, 3200);
  console.log('board: applied', board.tabs.length, 'tab(s), missing', missing);
  return { tabs: board.tabs.length, missing };
}

async function restoreBoard() {
  let raw = null;
  try { raw = await window.workbench.loadBoard(); } catch {}
  const board = normalizeBoard(raw);
  if (!board || !board.tabs.length) {
    console.log('board: nothing to restore');
    return false;
  }
  console.log('board: restoring', board.tabs.length, 'tab(s)', raw.version !== 2 ? '(migrating v1)' : '');
  disposeAllTabs();
  await applyBoardModel(board);
  return true;
}

/* ------------------------------------------------------- open files */

async function openPdfFiles(options = {}) {
  const toCurrentTab = Boolean(options && options.toCurrentTab);
  let files = [];
  try { files = await window.workbench.openPdfDialog(); } catch (err) { toast('打开失败：' + err); return; }
  if (!files || !files.length) return;
  if (toCurrentTab) await addFilesToActiveTab(files);
  else await openFilesAsTabs(files);
}

function defaultCardSize() {
  return {
    w: 640,
    h: Math.min(900, Math.max(560, viewportEl.clientHeight * 0.82)),
  };
}

// 「添加到当前画布」：把选中的 PDF 并排铺到当前标签页，然后适应视图
async function addFilesToActiveTab(files) {
  const tab = activeTab();
  const { w: width, h: height } = defaultCardSize();
  const center = worldCenter();
  let placed = 0;
  for (const file of files) {
    const offset = tab.cards.length + placed;
    const x = center.x - width / 2 + (offset % 2) * (width + 28);
    const y = center.y - height / 2 + Math.floor(offset / 2) * (height + 24);
    const card = await addCardToTab(tab, file, { x, y, w: width, h: height });
    if (card) placed++;
  }
  fitToCards();
}

// 浏览器式打开：每份 PDF 一个标签页；当前标签页为空时复用第一个
async function openFilesAsTabs(files) {
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const reuseEmptyTab = i === 0 && app.cards.length === 0;
    const tab = reuseEmptyTab ? activeTab() : createTab({ activate: true });
    const card = await addCardToTab(tab, file);
    if (!card) {
      // 新标签页里的文件打不开：别留下一串空标签页
      if (!reuseEmptyTab && app.tabs.length > 1) closeTab(tab.id);
      continue;
    }
    fitTabToCards(tab);
  }
}

const placeNewCard = (i = 0, tab = activeTab()) => {
  const center = worldCenter();
  const { w: width, h: height } = defaultCardSize();
  const offset = tab.cards.length + i;
  return {
    x: center.x - width / 2 + (offset % 2) * (width + 28),
    y: center.y - height / 2 + Math.floor(offset / 2) * 40,
    w: width,
    h: height,
  };
};

async function addCardToTab(tab, file, rect, extra = {}) {
  window.__initStep = 'addCard:' + (file.name || '?') + ':create';
  const r = rect || placeNewCard(0, tab);
  const card = new Card({
    tab,
    id: extra.id,
    path: file.path || '',
    name: file.name || 'PDF',
    x: r.x, y: r.y, w: r.w, h: r.h,
    scrollTop: extra.scrollTop || 0,
    zoom: extra.zoom || 1,
  });
  card.el.style.zIndex = String(++tab.zTop);
  tab.worldEl.appendChild(card.el);
  tab.cards.push(card);
  try {
    window.__initStep = 'addCard:' + (file.name || '?') + ':load';
    await card.load(file.data);
    window.__initStep = 'addCard:' + (file.name || '?') + ':loaded';
    tab.title = tabTitle(tab);
    renderTabs();
    updateEmptyState();
    scheduleSave();
  } catch (err) {
    console.error(err);
    toast('PDF 打开失败：' + (err.message || err), 3200);
    card.dispose();
    return null;
  }
  return card;
}

function addCard(file, rect, tab = activeTab()) {
  return addCardToTab(tab, file, rect);
}

document.getElementById('btn-open').addEventListener('click', () => openPdfFiles());
document.getElementById('btn-new-tab').addEventListener('click', () => newTab());
document.getElementById('btn-fit').addEventListener('click', fitToCards);
document.getElementById('btn-zoom-in').addEventListener('click', () => zoomBy(1.2));
document.getElementById('btn-zoom-out').addEventListener('click', () => zoomBy(1 / 1.2));

/* --------------------------------------------------------- drag&drop */

document.addEventListener('dragover', (event) => {
  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy';
});
document.addEventListener('drop', async (event) => {
  event.preventDefault();
  const files = Array.from(event.dataTransfer.files || []).filter((f) => /\.pdf$/i.test(f.name));
  if (!files.length) return;
  // 拖到标签栏 = 每份一个标签页；拖到画布 = 加到当前画布
  const onTabbar = Boolean(event.target.closest && event.target.closest('#tabbar'));
  const entries = [];
  for (const file of files) {
    const path = window.workbench.getPathForFile(file);
    const data = await readFileAsArrayBuffer(file);
    entries.push({ path, name: file.name, data });
  }
  if (onTabbar) {
    for (const entry of entries) {
      const tab = createTab({ activate: true });
      const card = await addCardToTab(tab, entry);
      if (!card) {
        if (app.tabs.length > 1) closeTab(tab.id);
      } else {
        fitTabToCards(tab);
      }
    }
  } else {
    for (const entry of entries) await addCardToTab(activeTab(), entry);
    fitToCards();
  }
});

/* -------------------------------------------------------- menu / init */

if (window.workbench && window.workbench.onMenu) {
  window.workbench.onMenu((action) => {
    if (action === 'open') openPdfFiles();
    else if (action === 'open-add') openPdfFiles({ toCurrentTab: true });
    else if (action === 'new-tab') newTab();
    else if (action === 'close-tab') closeTab(app.activeTabId);
    else if (action === 'next-tab') cycleTab(1);
    else if (action === 'prev-tab') cycleTab(-1);
    else if (action === 'fit') fitToCards();
    else if (action === 'reset-zoom') resetZoom();
    else if (action === 'toggle-chat') toggleChat();
    else if (action === 'settings') openSettings();
    else if (action === 'toggle-fullscreen') window.workbench.toggleFullscreen();
  });
}

setTimeout(() => hintEl.classList.add('fade'), 6000);

window.__debug = () => ({
  ready: document.readyState,
  cards: app.cards.length,
  smoke: app.smoke,
  step: window.__initStep,
  error: window.__lastError || null,
  view: { ...app.view },
  cardZooms: app.cards.map((c) => c.zoom),
  geom: (() => {
    const pick = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
    };
    const card = app.cards[0];
    const body = card && card.docBody;
    const page = card && card.pages[0] && card.pages[0].el;
    const tl = card && card.pages[0] && card.pages[0].textLayer;
    return {
      topbar: pick(document.getElementById('topbar')),
      card: pick(card && card.el),
      body: pick(body),
      bodyClient: body ? [body.clientWidth, body.clientHeight, body.scrollWidth, body.scrollHeight] : null,
      page: pick(page),
      textLayer: pick(tl),
      tlCss: tl ? getComputedStyle(tl).width + ' x ' + getComputedStyle(tl).height : null,
      tlSpans: tl ? tl.childElementCount : 0,
      win: [innerWidth, innerHeight, devicePixelRatio],
      pageZoom: window.visualViewport ? window.visualViewport.scale : null,
    };
  })(),
  activeCardId: app.activeCardId,
  activeTabId: app.activeTabId,
  tabs: app.tabs.map((t) => ({
    id: t.id,
    title: tabTitle(t),
    cards: t.cards.length,
    active: t.id === app.activeTabId,
    visible: !t.worldEl.hidden,
  })),
  sizes: app.cards.map((c) => ({
    pages: c.pages.length,
    w: c.rect.w,
    h: c.rect.h,
    zoom: c.zoom,
    rendered: c.pages.filter((p) => p.rendered).length,
    scrollable: c.docBody.scrollHeight > c.docBody.clientHeight,
    scrollTop: c.docBody.scrollTop,
  })),
});

async function init() {
  window.__initStep = 'init';
  if (!app.tabs.length) createTab({ activate: true });
  applyView();
  updateGestureUI();
  if (app.bench) {
    await runBenchOnly();
    return;
  }
  if (app.smoke) {
    await runSmoke();
    return;
  }
  const restored = await restoreBoard();
  if (!restored) {
    // first run: open the bundled demo documents so the board is not empty
    try {
      const [en, zh] = await Promise.all([
        fetch('/samples/sample-en.pdf').then((r) => r.arrayBuffer()),
        fetch('/samples/sample-zh.pdf').then((r) => r.arrayBuffer()),
      ]);
      const appRoot = await window.workbench.getAppPath();
      const width = 620;
      const height = Math.min(880, Math.max(560, viewportEl.clientHeight * 0.84));
      await addCard({ path: appRoot + '/samples/sample-en.pdf', name: 'sample-en.pdf', data: new Uint8Array(en) }, { x: 0, y: 0, w: width, h: height });
      await addCard({ path: appRoot + '/samples/sample-zh.pdf', name: 'sample-zh.pdf', data: new Uint8Array(zh) }, { x: width + 28, y: 0, w: width, h: height });
      app.highlights = [];
      fitToCards();
      console.log('board: opened bundled demo documents');
    } catch (err) {
      console.warn('demo docs failed', err);
    }
  }
  app.ready = true;
  scheduleSave();
}

async function runBenchOnly() {
  window.__initStep = 'bench:load';
  const heavy = new URLSearchParams(location.search).get('bench') === 'heavy';
  try {
    const files = heavy ? ['stress-30p.pdf', 'stress-30p.pdf'] : ['sample-en.pdf', 'sample-zh.pdf'];
    const buffers = await Promise.all(files.map((f) => fetch('/samples/' + f).then((r) => r.arrayBuffer())));
    const width = 620;
    const height = Math.min(900, Math.max(560, viewportEl.clientHeight - 180));
    await addCard({ path: '', name: files[0], data: new Uint8Array(buffers[0]) }, { x: 0, y: 0, w: width, h: height });
    await addCard({ path: '', name: files[1], data: new Uint8Array(buffers[1]) }, { x: width + 28, y: 0, w: width, h: height });
    fitToCards();
    await new Promise((r) => setTimeout(r, 2000));
    // 预渲染整个文档，避免滚动基准把首次渲染算进去
    if (app.cards[0]) {
      const body = app.cards[0].docBody;
      const max = body.scrollHeight - body.clientHeight;
      for (let k = 0; k <= 10; k++) {
        body.scrollTop = (max * k) / 10;
        await new Promise((r) => setTimeout(r, 160));
      }
      body.scrollTop = 0;
      await new Promise((r) => setTimeout(r, 500));
    }
    const gpu = await window.workbench.getGpuStatus();
    const perf = {
      pan: await benchFrames('pan', 90, 30),
      zoom: await benchFrames('zoom', 90, 30),
      drag: await benchFrames('drag', 90, 30),
      scroll: await benchFrames('scroll', 90, 30),
      cardzoom: await benchFrames('cardzoom', 60, 20),
    };
    const result = {
      when: new Date().toISOString(),
      window: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
      gpu,
      perf,
    };
    console.log('BENCH_RESULT ' + JSON.stringify(result));
    await window.workbench.reportBench(result);
  } catch (err) {
    console.error('bench failed', err);
    await window.workbench.reportBench({ error: String(err && err.stack || err) });
  }
}

async function runSmoke() {
  // 冒烟开头：if 磁盘上有真实 board.json，走一遍「读取 → 迁移/恢复 → 全部关闭」，
  // 冒烟模式不写盘，所以不会动用户的画布文件。
  const tabTest = {};
  window.__initStep = 'smoke:restore';
  try {
    const raw = await window.workbench.loadBoard().catch(() => null);
    if (raw) {
      const restored = await restoreBoard();
      const isV2 = raw.version >= 2 && Array.isArray(raw.tabs);
      const expectedTabs = isV2 ? raw.tabs.length : 1;
      const expectedCards = isV2
        ? raw.tabs.reduce((n, t) => n + (Array.isArray(t.cards) ? t.cards.length : 0), 0)
        : (Array.isArray(raw.cards) ? raw.cards.length : 0);
      const totalCards = app.tabs.reduce((n, t) => n + t.cards.length, 0);
      tabTest.restoreFromDisk = {
        version: raw.version || 1,
        restored,
        tabs: app.tabs.length,
        expectedTabs,
        cards: totalCards,
        expectedCards,
        missingCards: Math.max(0, expectedCards - totalCards),
        highlights: app.highlights.length,
        expectedHighlights: Array.isArray(raw.highlights) ? raw.highlights.length : 0,
      };
      // 文件被移动/删除时卡片数会少，属正常；标签页结构、高亮、当前标签页必须一致
      const cardIds = new Set(app.tabs.flatMap((t) => t.cards.map((c) => c.id)));
      const orphanHighlights = app.highlights.filter((h) => !cardIds.has(h.cardId)).length;
      tabTest.restoreFromDiskOk = restored
        && app.tabs.length === expectedTabs
        && orphanHighlights === 0
        && tabTest.restoreFromDisk.highlights <= tabTest.restoreFromDisk.expectedHighlights
        && Boolean(activeTab());
      for (const t of app.tabs.slice()) closeTab(t.id);
    } else {
      tabTest.restoreFromDiskOk = null;
    }
  } catch (err) {
    console.error('restore test failed', err);
    tabTest.restoreFromDiskOk = false;
    tabTest.restoreError = String(err);
  }

  // 标签页边界：空标签页、关闭空标签页、关闭唯一标签页
  window.__initStep = 'smoke:tab-edge';
  try {
    tabTest.initialSingleEmptyTab = app.tabs.length === 1 && app.cards.length === 0 && !emptyTabEl.hidden;
    const t2 = createTab({ activate: true });
    const twoTabs = app.tabs.length === 2 && t2.id === app.activeTabId;
    closeTab(t2.id);
    tabTest.closeEmptyTab = twoTabs && app.tabs.length === 1;
    const only = activeTab();
    closeTab(only.id);
    tabTest.closeLastCreatesEmptyTab = app.tabs.length === 1
      && app.cards.length === 0
      && !emptyTabEl.hidden
      && Boolean(activeTab());
  } catch (err) {
    console.error('tab edge test failed', err);
    tabTest.error = String(err);
  }

  window.__initStep = 'smoke:fetch';
  const appRoot = await window.workbench.getAppPath();
  const [en, zh] = await Promise.all([
    fetch('/samples/sample-en.pdf').then((r) => r.arrayBuffer()),
    fetch('/samples/sample-zh.pdf').then((r) => r.arrayBuffer()),
  ]);
  const width = 620;
  const height = Math.min(900, Math.max(560, viewportEl.clientHeight - 180));
  window.__initStep = 'smoke:add-en';
  await addCard({ path: appRoot + '/samples/sample-en.pdf', name: 'sample-en.pdf', data: new Uint8Array(en) }, { x: 0, y: 0, w: width, h: height });
  window.__initStep = 'smoke:add-zh';
  await addCard({ path: appRoot + '/samples/sample-zh.pdf', name: 'sample-zh.pdf', data: new Uint8Array(zh) }, { x: width + 28, y: 0, w: width, h: height });

  window.__initStep = 'smoke:fit';
  toggleChat(true);
  fitToCards();
  await new Promise((r) => setTimeout(r, 1600));

  window.__initStep = 'smoke:highlight';
  try { demoHighlight(); } catch (err) { console.warn('demo highlight failed', err); }

  // 验证卡片内连续滚动：滚到下一页再滚回来
  window.__initStep = 'smoke:scroll';
  let scrollTest = null;
  try {
    const card = app.cards[0];
    card.docBody.scrollTop = 420;
    await new Promise((r) => setTimeout(r, 500));
    scrollTest = {
      scrollTop: card.docBody.scrollTop,
      rendered: card.pages.filter((p) => p.rendered).length,
      scrollHeight: card.docBody.scrollHeight,
      clientHeight: card.docBody.clientHeight,
    };
    card.docBody.scrollTop = 0;
    await new Promise((r) => setTimeout(r, 500));
  } catch (err) {
    console.warn('scroll test failed', err);
  }

  // 交互自测：PDF 手势下滚轮/捏合作用于指针下的 PDF，不需要先选中
  let interactionTest = null;
  try {
    const card = app.cards[0];
    setActiveCard(null);
    const tyBefore = app.view.ty;
    card.docBody.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true }));
    const canvasStayedWhenInactive = Math.abs(app.view.ty - tyBefore) < 1;
    card.el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
    const activatedByClick = app.activeCardId === card.id;
    const tyAfterActivate = app.view.ty;
    card.docBody.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true }));
    const canvasStayedWhenActive = Math.abs(app.view.ty - tyAfterActivate) < 1;
    app.view.ty = tyBefore;
    applyView();

    // 单个 PDF 的内部缩放：选中后捏合应只放大这个 PDF，不影响画布
    const viewSnapshot = { ...app.view };
    const scaleBeforeCardZoom = app.view.scale;
    const br = card.docBody.getBoundingClientRect();
    card.docBody.dispatchEvent(new WheelEvent('wheel', {
      ctrlKey: true, deltaY: -140, bubbles: true, cancelable: true,
      clientX: br.left + br.width / 2, clientY: br.top + br.height / 2,
    }));
    const cardZoomed = card.zoom > 1.001;
    const canvasScaleUnchanged = Math.abs(app.view.scale - scaleBeforeCardZoom) < 0.001;

    // 未选中时，捏合指针下的 PDF 同样只缩放该 PDF，不影响画布
    setActiveCard(null);
    zoomCardTo(card, 1);
    const scaleBeforeHoverZoom = app.view.scale;
    card.docBody.dispatchEvent(new WheelEvent('wheel', {
      ctrlKey: true, deltaY: -140, bubbles: true, cancelable: true,
      clientX: br.left + br.width / 2, clientY: br.top + br.height / 2,
    }));
    const cardZoomedWhenUnfocused = card.zoom > 1.001;
    const canvasStayedWhenUnfocused = Math.abs(app.view.scale - scaleBeforeHoverZoom) < 0.001;

    // 聚焦 A 卡片时，捏合指针下的 B 卡片应缩放 B，而不是 A
    let pinchTargetsHoveredCard = false;
    const other = app.cards.find((c) => c !== card);
    if (other) {
      setActiveCard(card);
      zoomCardTo(card, 1);
      zoomCardTo(other, 1);
      const brOther = other.docBody.getBoundingClientRect();
      other.docBody.dispatchEvent(new WheelEvent('wheel', {
        ctrlKey: true, deltaY: -140, bubbles: true, cancelable: true,
        clientX: brOther.left + brOther.width / 2, clientY: brOther.top + brOther.height / 2,
      }));
      pinchTargetsHoveredCard = other.zoom > 1.001 && Math.abs(card.zoom - 1) < 0.001;
      zoomCardTo(other, 1);
    }

    // 复原，避免影响截图
    zoomCardTo(card, 1);
    app.view = { ...viewSnapshot };
    applyView();

    // 回归：滚动到某处后切换卡片再回来，滚动位置不能被重置
    const cardA = app.cards[0];
    const cardB = app.cards[1];
    cardA.docBody.scrollTop = 300;
    const scrollSet = Math.abs(cardA.docBody.scrollTop - 300) < 2;
    setActiveCard(cardB);
    setActiveCard(cardA);
    const scrollPreservedAfterSwitch = Math.abs(cardA.docBody.scrollTop - 300) < 2;
    setActiveCard(null);
    cardA.docBody.scrollTop = 0;

    // 强制画布模式：选中 PDF 时，捏合也应缩放整个画布而不是该 PDF
    setActiveCard(card);
    zoomCardTo(card, 1);
    const br2 = card.docBody.getBoundingClientRect();
    const scaleBeforeMode = app.view.scale;
    const cardZoomBeforeMode = card.zoom;
    app.canvasMode = true;
    updateGestureUI();
    card.docBody.dispatchEvent(new WheelEvent('wheel', {
      ctrlKey: true, deltaY: -140, bubbles: true, cancelable: true,
      clientX: br2.left + br2.width / 2, clientY: br2.top + br2.height / 2,
    }));
    const canvasModeOverridesCard = app.view.scale > scaleBeforeMode + 0.001
      && Math.abs(card.zoom - cardZoomBeforeMode) < 0.001;
    app.canvasMode = false;

    // 按住快捷键临时切到画布：同样应缩放画布
    const scaleBeforeHold = app.view.scale;
    app.holdCanvas = true;
    updateGestureUI();
    card.docBody.dispatchEvent(new WheelEvent('wheel', {
      ctrlKey: true, deltaY: -140, bubbles: true, cancelable: true,
      clientX: br2.left + br2.width / 2, clientY: br2.top + br2.height / 2,
    }));
    const holdKeyOverridesCard = app.view.scale > scaleBeforeHold + 0.001
      && Math.abs(card.zoom - cardZoomBeforeMode) < 0.001;
    app.holdCanvas = false;
    updateGestureUI();

    // 复原，避免影响截图
    zoomCardTo(card, 1);
    app.view = { ...viewSnapshot };
    applyView();
    setActiveCard(null);

    // 文本层命中：鼠标落在文字上时应命中 text-layer（决定选区能否精确起始）
    let textHitTesting = false;
    try {
      const span = card.pages[0].textLayer.querySelector('span');
      if (span) {
        const r = span.getBoundingClientRect();
        const el = document.elementFromPoint(r.left + Math.min(8, r.width / 2), r.top + r.height / 2);
        textHitTesting = Boolean(el && el.closest && el.closest('.text-layer'));
      }
    } catch {}

    // 字符级选区精度：选中 span 前半段字符时，选区宽度应接近整段的一半
    let charSelectionPrecision = false;
    try {
      const spans = Array.from(card.pages[0].textLayer.querySelectorAll('span'));
      const long = spans.find((el) => el.textContent && el.textContent.trim().length >= 20 && el.firstChild);
      if (long) {
        const full = long.getBoundingClientRect();
        const range = document.createRange();
        const len = long.firstChild.textContent.length;
        range.setStart(long.firstChild, 0);
        range.setEnd(long.firstChild, Math.max(1, Math.floor(len / 2)));
        const part = range.getBoundingClientRect();
        const ratio = full.width > 0 ? part.width / full.width : 0;
        charSelectionPrecision = ratio > 0.3 && ratio < 0.7;
      }
    } catch {}

    // 画布手势锁定中，点击/拖动文字选内容，手势模式应保持锁定画布
    let selectionKeepsCanvasMode = false;
    try {
      const span2 = card.pages[1] ? card.pages[1].textLayer.querySelector('span') : null;
      if (span2) {
        app.canvasMode = true;
        updateGestureUI();
        const r2 = span2.getBoundingClientRect();
        span2.dispatchEvent(new MouseEvent('mousedown', {
          bubbles: true, cancelable: true, clientX: r2.left + 4, clientY: r2.top + r2.height / 2,
        }));
        selectionKeepsCanvasMode = app.canvasMode === true;
      }
    } catch {}
    app.canvasMode = false;
    updateGestureUI();

    // PDF 手势下选内容，手势应继续保持 PDF 模式（顶栏标签也不变）
    let selectionKeepsPdfMode = false;
    try {
      app.canvasMode = false;
      app.holdCanvas = false;
      updateGestureUI();
      const pill = document.getElementById('gesture-pill');
      const span3 = card.pages[0].textLayer.querySelector('span');
      if (span3) {
        const r3 = span3.getBoundingClientRect();
        const at = { clientX: r3.left + 4, clientY: r3.top + r3.height / 2 };
        span3.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, ...at }));
        span3.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, ...at }));
        span3.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, ...at }));
        await new Promise((r) => setTimeout(r, 30));
        selectionKeepsPdfMode = app.canvasMode === false
          && app.holdCanvas === false
          && pill.textContent === '手势：PDF';
      }
    } catch {}
    window.getSelection().removeAllRanges();
    app.canvasMode = false;
    updateGestureUI();

    // 回归：⌘C / Ctrl+C 是「复制」，任何情况下都不能切换手势模式（选文字后复制最容易误触）
    let copyKeyKeepsCanvasMode = false;
    let copyKeyKeepsPdfMode = false;
    let plainKeyTogglesMode = false;
    let holdKeyIgnoresModifiers = false;
    try {
      const pressKey = (el, code, init = {}) => el.dispatchEvent(new KeyboardEvent('keydown', {
        code, key: code === 'KeyC' ? 'c' : ' ', bubbles: true, cancelable: true, ...init,
      }));
      const spanK = card.pages[0].textLayer.querySelector('span');
      const cardBody = card.docBody;
      if (spanK) {
        // 锁定画布时选中文字 + ⌘C
        app.canvasMode = true;
        updateGestureUI();
        window.getSelection().removeAllRanges();
        pressKey(spanK, 'KeyC', { metaKey: true });
        copyKeyKeepsCanvasMode = app.canvasMode === true;

        // PDF 模式时选中文字 + Ctrl+C
        app.canvasMode = false;
        updateGestureUI();
        pressKey(spanK, 'KeyC', { ctrlKey: true });
        copyKeyKeepsPdfMode = app.canvasMode === false;

        // 不带修饰键的 C 仍然可以显式切换（两下切回去）
        pressKey(spanK, 'KeyC');
        plainKeyTogglesMode = app.canvasMode === true;
        pressKey(spanK, 'KeyC');
        plainKeyTogglesMode = plainKeyTogglesMode && app.canvasMode === false;

        // 带修饰键的长按也不能进入临时画布手势（如 ⌘Space / Ctrl+Space）
        app.holdCanvas = false;
        updateGestureUI();
        pressKey(cardBody, app.keys.hold, { metaKey: true, ctrlKey: true });
        holdKeyIgnoresModifiers = app.holdCanvas === false;
      }
    } catch {}
    window.getSelection().removeAllRanges();
    app.canvasMode = false;
    app.holdCanvas = false;
    updateGestureUI();

    interactionTest = {
      canvasStayedWhenInactive, activatedByClick, canvasStayedWhenActive,
      cardZoomed, canvasScaleUnchanged,
      cardZoomedWhenUnfocused, canvasStayedWhenUnfocused, pinchTargetsHoveredCard,
      scrollSet, scrollPreservedAfterSwitch,
      canvasModeOverridesCard, holdKeyOverridesCard,
      textHitTesting, selectionKeepsCanvasMode, selectionKeepsPdfMode, charSelectionPrecision,
      copyKeyKeepsCanvasMode, copyKeyKeepsPdfMode, plainKeyTogglesMode, holdKeyIgnoresModifiers,
    };
    console.log('INTERACTION_TEST ' + JSON.stringify(interactionTest));
  } catch (err) {
    console.warn('interaction test failed', err);
  }

  // 多标签页：新建 / 切换 / 每个标签页独立的视图与滚动 / 关闭释放 / 序列化与 v1 迁移
  window.__initStep = 'smoke:tabs';
  try {
    const baseTab = activeTab();
    const baseCards = baseTab.cards.length;
    const baseView = { ...baseTab.view };
    baseTab.cards[0].docBody.scrollTop = 300;
    await new Promise((r) => setTimeout(r, 120));
    const baseScroll = baseTab.cards[0].scrollTop;

    const en2 = await fetch('/samples/sample-en.pdf').then((r) => r.arrayBuffer());
    const tabB = createTab({ activate: true });
    const cardB = await addCardToTab(tabB, { path: '', name: 'tab-test.pdf', data: new Uint8Array(en2) });
    tabTest.openCreatesNewTab = app.tabs.length === 2
      && app.activeTabId === tabB.id
      && tabB.cards.length === 1
      && Boolean(cardB);
    tabTest.onlyActiveWorldVisible = document.querySelectorAll('.world:not([hidden])').length === 1;
    tabTest.inactiveWorldHidden = baseTab.worldEl.hidden === true;

    // Ctrl+Tab 切回上一个标签页
    document.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Tab', code: 'Tab', ctrlKey: true, bubbles: true, cancelable: true,
    }));
    await new Promise((r) => setTimeout(r, 160));
    tabTest.ctrlTabSwitches = app.activeTabId === baseTab.id;
    tabTest.switchBackRestoresCards = app.cards.length === baseCards;
    tabTest.switchBackRestoresScroll = Math.abs(baseTab.cards[0].docBody.scrollTop - baseScroll) < 2;
    tabTest.switchBackRestoresView = ['tx', 'ty', 'scale'].every(
      (k) => Math.abs(baseTab.view[k] - baseView[k]) < 0.001,
    );

    // 每个标签页的 view 互相独立
    tabB.view.tx += 123;
    tabTest.tabViewsIndependent = Math.abs(baseTab.view.tx - baseView.tx) < 0.001;
    tabB.view.tx -= 123;

    // 序列化 v2 + v1 迁移
    const serialized = serializeBoard();
    tabTest.serializeV2 = serialized.version === 2
      && serialized.tabs.length === 2
      && serialized.activeTabId === baseTab.id;
    const legacy = migrateBoardV1({
      version: 1,
      view: { tx: 5, ty: 6, scale: 1.1 },
      cards: baseTab.cards.map((c) => ({
        id: c.id, path: c.path, name: c.name,
        x: c.rect.x, y: c.rect.y, w: c.rect.w, h: c.rect.h,
        scrollTop: c.scrollTop, zoom: c.zoom,
      })),
      highlights: app.highlights,
    });
    tabTest.migrateV1KeepsCardsInOneTab = legacy.version === 2
      && legacy.tabs.length === 1
      && legacy.tabs[0].cards.length === baseCards
      && legacy.tabs[0].view.tx === 5
      && legacy.highlights.length === app.highlights.length;

    // 关闭非当前标签页：释放 world / 文档，并清掉它的高亮
    const bWorld = tabB.worldEl;
    const bCardId = cardB ? cardB.id : null;
    if (bCardId) {
      app.highlights.push({
        id: uid(), cardId: bCardId, pageIndex: 0, rects: [], color: '#ffe45c', text: 'tab-test', createdAt: Date.now(),
      });
    }
    closeTab(tabB.id);
    await new Promise((r) => setTimeout(r, 100));
    tabTest.closeReleasesTab = app.tabs.length === 1
      && !bWorld.isConnected
      && !app.highlights.some((h) => h.cardId === bCardId);

    // 恢复截图前的状态
    if (baseTab.cards[0]) baseTab.cards[0].docBody.scrollTop = 0;
    app.activeTabId = null;
    activateTab(baseTab.id);
    console.log('TAB_TEST ' + JSON.stringify(tabTest));
  } catch (err) {
    console.warn('tab test failed', err);
    tabTest.error = String(err);
  }

  // 打开路径：openFilesAsTabs = 每份 PDF 新标签页；addFilesToActiveTab = 加到当前画布
  window.__initStep = 'smoke:open-flow';
  try {
    const tabsBefore = app.tabs.length;
    const cardsBefore = app.cards.length;
    const en3 = await fetch('/samples/sample-en.pdf').then((r) => r.arrayBuffer());
    await openFilesAsTabs([{
      path: appRoot + '/samples/sample-en.pdf', name: 'open-flow.pdf', data: new Uint8Array(en3),
    }]);
    const openedTab = activeTab();
    const openedNewTab = app.tabs.length === tabsBefore + 1
      && openedTab !== null
      && openedTab.cards.length === 1
      && tabTitle(openedTab) === 'open-flow.pdf'
      && openedTab.cards[0].numPages > 0
      && openedTab.view.scale > 0;
    closeTab(openedTab.id);

    const en4 = await fetch('/samples/sample-en.pdf').then((r) => r.arrayBuffer());
    await addFilesToActiveTab([{
      path: appRoot + '/samples/sample-en.pdf', name: 'added.pdf', data: new Uint8Array(en4),
    }]);
    const addedToCurrent = app.tabs.length === tabsBefore && app.cards.length === cardsBefore + 1;
    const added = app.cards[app.cards.length - 1];
    if (added) added.dispose();
    fitToCards();
    tabTest.openFlowAsTabs = openedNewTab;
    tabTest.openFlowToCurrentTab = addedToCurrent && app.cards.length === cardsBefore;
  } catch (err) {
    console.warn('open flow test failed', err);
    tabTest.openFlowAsTabs = false;
    tabTest.openFlowToCurrentTab = false;
  }

  // v2 内存往返：序列化 → 清空 → 重新加载，确认标签页/卡片/滚动/缩放/高亮都能还原
  window.__initStep = 'smoke:roundtrip';
  try {
    if (app.cards[0]) app.cards[0].docBody.scrollTop = 180;
    if (app.cards[1]) zoomCardTo(app.cards[1], 1.25);
    await new Promise((r) => setTimeout(r, 160));
    const beforeScroll = app.cards[0] ? app.cards[0].scrollTop : 0;
    const beforeZoom = app.cards[1] ? app.cards[1].zoom : 1;
    const snapshot = serializeBoard();
    const before = {
      tabs: app.tabs.length,
      cards: app.cards.length,
      pages: app.cards.reduce((n, c) => n + c.numPages, 0),
      highlights: app.highlights.length,
      view: { ...app.view },
      titles: app.tabs.map((t) => tabTitle(t)),
      activeTabId: app.activeTabId,
    };
    disposeAllTabs();
    await applyBoardModel(snapshot);
    await new Promise((r) => setTimeout(r, 500));
    const after = {
      tabs: app.tabs.length,
      cards: app.cards.length,
      pages: app.cards.reduce((n, c) => n + c.numPages, 0),
      highlights: app.highlights.length,
      scroll: app.cards[0] ? app.cards[0].scrollTop : 0,
      zoom: app.cards[1] ? app.cards[1].zoom : 1,
      view: { ...app.view },
      titles: app.tabs.map((t) => tabTitle(t)),
      activeTabId: app.activeTabId,
    };
    tabTest.v2RoundTrip = snapshot.version === 2
      && after.tabs === before.tabs
      && after.cards === before.cards
      && after.pages === before.pages
      && after.highlights === before.highlights
      && Math.abs(after.scroll - beforeScroll) < 2
      && Math.abs(after.zoom - beforeZoom) < 0.001
      && Math.abs(after.view.tx - before.view.tx) < 0.001
      && Math.abs(after.view.ty - before.view.ty) < 0.001
      && Math.abs(after.view.scale - before.view.scale) < 0.001
      && after.activeTabId === before.activeTabId;
    // 复位，保证后续基准与截图和改造前一致
    if (app.cards[0]) app.cards[0].docBody.scrollTop = 0;
    if (app.cards[1]) zoomCardTo(app.cards[1], 1);
    await new Promise((r) => setTimeout(r, 700));
    console.log('ROUNDTRIP ' + JSON.stringify({ before, after, beforeScroll, beforeZoom }));
  } catch (err) {
    console.warn('roundtrip test failed', err);
    tabTest.v2RoundTrip = false;
  }

  // 性能基准：连续平移 / 画布缩放 / 单卡缩放各 90 帧
  window.__initStep = 'smoke:bench';
  let perf = null;
  try {
    perf = {
      pan: await benchFrames('pan', 90),
      zoom: await benchFrames('zoom', 90),
      cardzoom: await benchFrames('cardzoom', 60),
    };
    console.log('PERF ' + JSON.stringify(perf));
  } catch (err) {
    console.warn('bench failed', err);
  }

  // 端到端验证：本地 mock 模型 + 附带当前画面
  window.__initStep = 'smoke:chat';
  try {
    settings.baseURL = 'http://127.0.0.1:8799/v1';
    settings.apiKey = 'mock';
    settings.model = 'mock-vision';
    promptEl.value = '这两段话的论证逻辑是什么？';
    await sendMessage();
  } catch (err) {
    console.warn('smoke chat failed', err);
  }
  await new Promise((r) => setTimeout(r, 500));

  // 截图前收起选区工具条与选中态，保持画面干净
  selToolbar.hidden = true;
  const leftoverSel = window.getSelection();
  if (leftoverSel) leftoverSel.removeAllRanges();

  window.__initStep = 'smoke:done';
  const info = {
    cards: app.cards.length,
    pages: app.cards.map((c) => c.numPages),
    highlights: app.highlights.length,
    quotes: app.quotes.length,
    tabs: app.tabs.map((t) => ({ title: tabTitle(t), cards: t.cards.length, active: t.id === app.activeTabId })),
    tabTest,
    scrollTest,
    interactionTest,
    perf,
    viewAtEnd: { ...app.view },
  };
  let shot = null;
  try { shot = composeViewportImage(); } catch (err) { console.warn('compose shot failed', err); }
  info.shot = shot;
  console.log('SMOKE_INFO ' + JSON.stringify({ ...info, shot: shot ? 'data-url(' + shot.length + ')' : null }));

  // 截图前把左边 PDF 单独放大到 140%，方便看出「单卡缩放 ≠ 画布缩放」
  try {
    if (app.cards[0]) {
      zoomCardTo(app.cards[0], 1.4);
      setActiveCard(app.cards[0]);
      await new Promise((r) => setTimeout(r, 900));
    }
  } catch (err) {
    console.warn('demo card zoom failed', err);
  }

  if (window.workbench && window.workbench.smokeReady) window.workbench.smokeReady(info);
}

function rectsInPage(range, pageEl) {
  const pageRect = pageEl.getBoundingClientRect();
  const rects = [];
  for (const rect of range.getClientRects()) {
    const x = Math.max(rect.left, pageRect.left);
    const y = Math.max(rect.top, pageRect.top);
    const right = Math.min(rect.right, pageRect.right);
    const bottom = Math.min(rect.bottom, pageRect.bottom);
    if (right - x < 2 || bottom - y < 2) continue;
    rects.push({
      x: (x - pageRect.left) / pageRect.width,
      y: (y - pageRect.top) / pageRect.height,
      w: (right - x) / pageRect.width,
      h: (bottom - y) / pageRect.height,
    });
  }
  return rects;
}

async function benchFrames(mode, frames = 90, warmup = 30) {
  const base = { ...app.view };
  const dragCard = app.cards[0];
  const dragBase = dragCard ? { ...dragCard.rect } : null;
  const deltas = [];
  let last = 0;
  let i = 0;
  const rendersBefore = window.__renderCount || 0;
  await new Promise((resolve) => {
    const step = (ts) => {
      if (last) deltas.push(ts - last);
      last = ts;
      i++;
      markGesture();
      if (mode === 'pan') {
        app.view.tx = base.tx - i * 4;
        app.view.ty = base.ty - i * 2;
      } else if (mode === 'zoom') {
        app.view.scale = base.scale * (1 + 0.22 * Math.sin(i / 9));
      } else if (mode === 'drag') {
        if (dragCard) {
          dragCard.rect.x = dragBase.x + Math.sin(i / 12) * 90;
          dragCard.rect.y = dragBase.y + Math.cos(i / 15) * 60;
          dragCard.applyTransform();
        }
      } else if (mode === 'scroll') {
        const body = app.cards[0] && app.cards[0].docBody;
        if (body) {
          const max = Math.max(1, body.scrollHeight - body.clientHeight);
          body.scrollTop = max * (0.5 + 0.45 * Math.sin(i / 14));
        }
      } else if (mode === 'cardzoom') {
        const card = app.cards[0];
        if (card) card.previewZoom(1 + 0.3 * Math.abs(Math.sin(i / 9)));
      }
      applyView();
      if (i >= frames + warmup) resolve();
      else requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
  app.view = base;
  applyView();
  if (app.cards[0]) {
    zoomCardTo(app.cards[0], 1);
    if (dragBase) {
      app.cards[0].rect = { ...dragBase };
      app.cards[0].applyTransform();
    }
    if (app.cards[0]) app.cards[0].docBody.scrollTop = 0;
  }
  const measured = deltas.slice(warmup);
  measured.sort((a, b) => a - b);
  const sum = measured.reduce((a, b) => a + b, 0);
  return {
    avg: +(sum / Math.max(1, measured.length)).toFixed(1),
    p95: +measured[Math.floor(measured.length * 0.95)]?.toFixed(1),
    max: +measured[measured.length - 1]?.toFixed(1),
    over25ms: measured.filter((d) => d > 25).length,
    frames: measured.length,
    renders: (window.__renderCount || 0) - rendersBefore,
  };
}

function rectToClient(el, fx, fy) {
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width * fx, y: r.top + r.height * fy };
}

function demoHighlight() {
  const card = app.cards[0];
  if (!card || !card.pages.length) return;
  const st = card.pages[0];
  const spans = Array.from(st.textLayer.querySelectorAll('span'));
  const startIdx = spans.findIndex((s) => s.textContent.includes('Paramount is betting'));
  let rects = [];
  let text = '';
  if (startIdx >= 0) {
    let endIdx = startIdx;
    for (let i = startIdx; i < Math.min(spans.length, startIdx + 4); i++) {
      endIdx = i;
      if (spans[i].textContent.includes('synergies')) break;
    }
    const range = document.createRange();
    const startNode = spans[startIdx].firstChild;
    const endNode = spans[endIdx].firstChild;
    if (startNode && endNode) {
      range.setStart(startNode, 0);
      range.setEnd(endNode, endNode.textContent.length);
      rects = rectsInPage(range, st.el);
    }
    text = range.toString();
  }
  if (!rects.length) {
    rects = [{ x: 0.08, y: 0.12, w: 0.75, h: 0.02 }];
    text = 'demo';
  }
  app.highlights.push({
    id: uid(), cardId: card.id, pageIndex: 0, rects,
    color: '#ffe45c', text, createdAt: Date.now(),
  });
  for (const p of card.pages) card.paintHighlightsFor(p);

  // 演示：选中一段文字并弹出工具条（验证文本层与工具条定位）
  const zh = app.cards[1];
  if (zh && zh.pages.length) {
    const zspans = Array.from(zh.pages[0].textLayer.querySelectorAll('span'));
    const target = zspans.find((s) => s.textContent.includes('派拉蒙'));
    if (target) {
      const range = document.createRange();
      range.selectNodeContents(target);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      pickSelection();
    }
  }

  app.quotes.push({
    id: uid(),
    text: text.slice(0, 160) || 'Paramount is betting heavily on the $6 billion in cost synergies.',
    docName: card.name,
    page: 1,
  });
  renderQuotes();
  promptEl.value = '这两段话的论证逻辑是什么？';
}

init().catch((err) => {
  console.error('init failed', err);
  toast('初始化失败：' + (err.message || err), 4000);
});