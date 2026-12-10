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

window.workbench?.getVersion?.().then((version) => {
  const label = document.querySelector('.brand .ver');
  label.textContent = `v${version}`;
  label.hidden = false;
}).catch((error) => console.warn('app version:', error));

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
  // 一块画布 + 上面若干「PDF 窗口」；标签页长在每个窗口的页面上方，
  // 点标签就在同一个窗口里换文档（不再有顶栏那排浏览器式标签）。
  board: null,
  windows: [],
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

// 画布只有一块。view / cards / activeCardId 都代理到这块画布上，
// 画布、卡片、选区、AI 截图等既有代码不用改读写方式。
function activeTab() {
  return app.board;
}
Object.defineProperties(app, {
  view: {
    get() {
      return app.board ? app.board.view : { tx: 96, ty: 110, scale: 1 };
    },
    set(v) {
      if (app.board) app.board.view = v;
    },
  },
  cards: {
    get() {
      return app.board ? app.board.cards : [];
    },
  },
  activeCardId: {
    get() {
      return app.board ? app.board.activeCardId : null;
    },
    set(v) {
      if (app.board) app.board.activeCardId = v;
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

/* ------------------------------------------------------ 画布 / PDF 窗口 */

// 标签条、状态条高度，必须和 styles.css 里的 .win-tabs / .win-status 同高。
const WIN_TABS_H = 36;
const WIN_STATUS_H = 26;

function createBoard({ view } = {}) {
  const root = document.createElement('div');
  root.className = 'world';
  const grid = document.createElement('div');
  grid.className = 'grid-plane';
  root.appendChild(grid);
  worldsEl.replaceChildren(root);
  const board = {
    view: view
      ? {
        tx: Number(view.tx) || 0,
        ty: Number(view.ty) || 0,
        scale: clamp(Number(view.scale) || 1, 0.1, 8),
      }
      : { tx: 96, ty: 110, scale: 1 },
    windows: [],
    cards: [],
    activeCardId: null,
    activeWinId: null,
    zTop: 1,
    worldEl: root,
  };
  app.board = board;
  worldEl = root;
  return board;
}

function updateEmptyState() {
  if (!emptyTabEl) return;
  emptyTabEl.hidden = Boolean(app.board && app.board.windows.length);
}

function winById(id) {
  return app.board ? app.board.windows.find((w) => w.id === id) || null : null;
}

/* 一个 PDF 窗口 = 画布上的一块卡片，标签条长在页面正上方。
   一份 PDF 一个标签页，点标签就在这个窗口里换文档；窗口位置、大小不动。 */
class Win {
  constructor({ id, x = 0, y = 0, w = 660, h = 820 } = {}) {
    this.id = id || uid();
    this.rect = {
      x: Number(x) || 0,
      y: Number(y) || 0,
      w: Math.max(360, Number(w) || 660),
      h: Math.max(300, Number(h) || 820),
    };
    this.docs = [];
    this.activeId = null;
    this.disposed = false;
    this.el = this.buildElement();
    this.applyTransform();
  }

  buildElement() {
    const el = document.createElement('div');
    el.className = 'win';
    el.dataset.winId = this.id;
    el.innerHTML = `
      <div class="win-tabs">
        <div class="wtab-list" role="tablist"></div>
        <button class="win-add" title="在这个窗口里再打开一份 PDF">＋</button>
        <span class="win-spacer"></span>
        <button class="win-close" title="关闭窗口">×</button>
      </div>
      <div class="win-stage">
        <div class="win-empty" hidden>
          <div class="win-empty-icon">▤</div>
          <p>这个窗口还没有文档</p>
          <p class="win-empty-sub">点上面的 ＋ 打开 PDF，或直接把文件拖进来</p>
        </div>
      </div>
      <div class="win-status">
        <span class="win-pages"></span>
        <span class="win-zoom" title="这份 PDF 的内部缩放">
          <button class="zbtn" data-z="out" title="缩小">−</button>
          <button class="zval" title="点击回到 100%">100%</button>
          <button class="zbtn" data-z="in" title="放大">＋</button>
        </span>
      </div>
      <div class="handles">
        <div class="handle nw" data-dir="nw"></div>
        <div class="handle ne" data-dir="ne"></div>
        <div class="handle sw" data-dir="sw"></div>
        <div class="handle se" data-dir="se"></div>
      </div>`;
    this.tabsBar = el.querySelector('.win-tabs');
    this.listEl = el.querySelector('.wtab-list');
    this.stage = el.querySelector('.win-stage');
    this.pagesEl = el.querySelector('.win-pages');
    this.zoomLabelEl = el.querySelector('.zval');
    this.emptyEl = el.querySelector('.win-empty');

    el.addEventListener('pointerdown', () => {
      bringToFront(this);
      const active = this.activeDoc();
      if (active) setActiveCard(active);
    }, true);

    el.querySelector('.win-add').addEventListener('click', (event) => {
      event.stopPropagation();
      openPdfFiles({ winId: this.id });
    });
    el.querySelector('.win-close').addEventListener('click', (event) => {
      event.stopPropagation();
      closeWindow(this);
    });

    // 拖窗口：抓标签条的空白处
    this.tabsBar.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      if (event.target.closest('.wtab, button')) return;
      event.preventDefault();
      event.stopPropagation();
      const start = { x: event.clientX, y: event.clientY, rx: this.rect.x, ry: this.rect.y };
      const onMove = (ev) => {
        noteInputActivity();
        this.rect.x = start.rx + (ev.clientX - start.x) / app.view.scale;
        this.rect.y = start.ry + (ev.clientY - start.y) / app.view.scale;
        this.applyTransform();
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        for (const d of this.docs) d.rerenderVisible();
        scheduleSave();
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });

    // 四角缩放
    for (const handle of el.querySelectorAll('.handle')) {
      handle.addEventListener('pointerdown', (event) => {
        if (event.button !== 0) return;
        event.stopPropagation();
        const dir = handle.dataset.dir;
        const start = { x: event.clientX, y: event.clientY, ...this.rect };
        const onMove = (ev) => {
          noteInputActivity();
          const dx = (ev.clientX - start.x) / app.view.scale;
          const dy = (ev.clientY - start.y) / app.view.scale;
          let { x, y, w, h } = start;
          if (dir.includes('e')) w = Math.max(360, start.w + dx);
          if (dir.includes('w')) { w = Math.max(360, start.w - dx); x = start.x + (start.w - w); }
          if (dir.includes('s')) h = Math.max(300, start.h + dy);
          if (dir.includes('n')) { h = Math.max(300, start.h - dy); y = start.y + (start.h - h); }
          this.rect = { x, y, w, h };
          this.applyTransform();
        };
        const onUp = () => {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          this.layoutDocs();
          scheduleSave();
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
      });
    }

    // 状态条上的文档缩放（作用于当前标签页）
    el.querySelector('.win-zoom').addEventListener('pointerdown', (e) => e.stopPropagation());
    const zoomStep = (factor) => {
      const card = this.activeDoc();
      if (!card) return;
      const r = card.docBody.getBoundingClientRect();
      zoomCardAt(card, factor, r.left + r.width / 2, r.top + r.height / 2);
    };
    el.querySelector('[data-z="in"]').addEventListener('click', (e) => { e.stopPropagation(); zoomStep(1.25); });
    el.querySelector('[data-z="out"]').addEventListener('click', (e) => { e.stopPropagation(); zoomStep(1 / 1.25); });
    this.zoomLabelEl.addEventListener('click', (e) => {
      e.stopPropagation();
      const card = this.activeDoc();
      if (card) zoomCardTo(card, 1);
    });
    return el;
  }

  activeDoc() {
    return this.docs.find((d) => d.id === this.activeId) || null;
  }

  applyTransform() {
    this.el.style.transform = `translate3d(${this.rect.x}px, ${this.rect.y}px, 0)`;
    this.el.style.width = this.rect.w + 'px';
    this.el.style.height = this.rect.h + 'px';
    for (const card of this.docs) {
      card.rect = {
        x: this.rect.x,
        y: this.rect.y + WIN_TABS_H,
        w: this.rect.w,
        h: Math.max(1, this.rect.h - WIN_TABS_H - WIN_STATUS_H),
      };
    }
  }

  layoutDocs() {
    this.applyTransform();
    const card = this.activeDoc();
    if (card) card.layoutPages();
  }

  addDoc(card, index = this.docs.length) {
    card.win = this;
    const at = Math.max(0, Math.min(index, this.docs.length));
    this.docs.splice(at, 0, card);
    // 新文档先藏起来，由 activateDoc 负责显示：一个窗口同一时刻只露出一份
    card.el.hidden = true;
    this.stage.appendChild(card.el);
    card.rect = {
      x: this.rect.x,
      y: this.rect.y + WIN_TABS_H,
      w: this.rect.w,
      h: Math.max(1, this.rect.h - WIN_TABS_H - WIN_STATUS_H),
    };
  }

  removeDoc(card) {
    this.docs = this.docs.filter((d) => d !== card);
    card.el.remove();
    if (this.activeId === card.id) this.activeId = null;
    updateWindowChrome(this);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.el.remove();
    const index = app.board.windows.indexOf(this);
    if (index >= 0) app.board.windows.splice(index, 1);
    if (app.board.activeWinId === this.id) app.board.activeWinId = null;
  }
}

function bringToFront(win) {
  if (!win || !app.board) return;
  if (app.board.activeWinId === win.id) return;
  app.board.activeWinId = win.id;
  win.el.style.zIndex = String(++app.board.zTop);
  for (const w of app.board.windows) w.el.classList.toggle('active', w === win);
}

function updateWindowChrome(win) {
  if (!win) return;
  renderWindowTabs(win);
  updateWindowStatus(win);
}

function updateWindowStatus(win) {
  const card = win.activeDoc();
  const pages = card ? card.numPages + ' 页' : '';
  if (win.pagesEl.textContent !== pages) win.pagesEl.textContent = pages;
  const zoom = Math.round((card ? card.zoom : 1) * 100) + '%';
  if (win.zoomLabelEl.textContent !== zoom) win.zoomLabelEl.textContent = zoom;
  win.emptyEl.hidden = win.docs.length > 0;
  win.el.classList.toggle('has-doc', win.docs.length > 0);
}

function renderWindowTabs(win) {
  if (!win || win.disposed) return;
  const frag = document.createDocumentFragment();
  for (const card of win.docs) {
    const active = card.id === win.activeId;
    const el = document.createElement('div');
    el.className = 'wtab' + (active ? ' active' : '');
    el.dataset.docId = card.id;
    el.setAttribute('role', 'tab');
    el.setAttribute('aria-selected', active ? 'true' : 'false');
    el.title = card.name;

    const icon = document.createElement('span');
    icon.className = 'wtab-icon';
    icon.textContent = '▤';
    const titleEl = document.createElement('span');
    titleEl.className = 'wtab-title';
    titleEl.textContent = card.name;
    const close = document.createElement('button');
    close.className = 'wtab-close';
    close.title = '关闭这个标签页';
    close.textContent = '×';
    close.addEventListener('click', (event) => {
      event.stopPropagation();
      closeDoc(card);
    });
    el.append(icon, titleEl, close);

    el.addEventListener('click', (event) => {
      if (event.target.closest('.wtab-close')) return;
      if (performance.now() - lastTabDragAt < 120) return;
      if (card.win !== win) return;
      activateDoc(win, card.id);
    });
    el.addEventListener('pointerdown', (event) => {
      if (event.button === 1) {
        event.preventDefault();
        closeDoc(card);
        return;
      }
      startTabDrag(event, win, card);
    });

    frag.appendChild(el);
  }
  win.listEl.replaceChildren(frag);
}

/* 点标签：在同一个窗口里换文档，窗口本身不挪位置。 */
function activateDoc(win, id) {
  if (!win || win.disposed) return false;
  const card = win.docs.find((d) => d.id === id) || win.docs[0] || null;
  if (!card) {
    win.activeId = null;
    updateWindowChrome(win);
    return false;
  }
  const prev = win.activeDoc();
  if (prev && prev !== card) {
    prev.finishZoom();
    if (prev.docBody.clientHeight) prev.scrollTop = prev.docBody.scrollTop;
    prev.el.hidden = true;
    prev.el.classList.remove('active');
  }
  win.activeId = card.id;
  card.el.hidden = false;
  card.el.classList.add('active');
  app.board.activeCardId = card.id;
  bringToFront(win);
  updateWindowChrome(win);
  document.title = card.name + ' · 无限工作台';

  // 选区属于上一份文档：切走就清掉，避免引用/高亮打到看不见的那一页
  if (app.selection && app.selection.cardId !== card.id) {
    app.selection = null;
    selToolbar.hidden = true;
    const selection = window.getSelection();
    if (selection) selection.removeAllRanges();
  }

  requestAnimationFrame(() => {
    if (win.disposed || win.activeId !== card.id) return;
    card.layoutPages();
    if (Math.abs(card.docBody.scrollTop - card.scrollTop) > 1) {
      card.docBody.scrollTop = card.scrollTop;
    }
    card.rerenderVisible();
  });
  scheduleSave();
  return true;
}

function closeDoc(card) {
  if (!card || card.disposed) return;
  const win = card.win;
  if (!win) { card.dispose(); return; }
  const index = win.docs.indexOf(card);
  const wasActive = win.activeId === card.id;
  card.dispose();
  if (!win.docs.length) {
    closeWindow(win);
    return;
  }
  if (wasActive) activateDoc(win, win.docs[Math.min(index, win.docs.length - 1)].id);
  else updateWindowChrome(win);
}

function closeWindow(win) {
  if (!win || win.disposed) return;
  for (const card of win.docs.slice()) card.dispose();
  win.dispose();
  updateWindowChrome(win);
  updateEmptyState();
  document.title = '无限工作台 · PDF 阅读';
  scheduleSave();
}

function cycleDoc(dir) {
  const win = winById(app.board && app.board.activeWinId);
  if (!win || win.docs.length < 2) return;
  const index = win.docs.findIndex((d) => d.id === win.activeId);
  const next = win.docs[(index + dir + win.docs.length) % win.docs.length];
  activateDoc(win, next.id);
}

function moveDocToWindow(card, target, index) {
  const from = card.win;
  if (!card || !target || target === from) return;
  const wasActive = from && from.activeId === card.id;
  if (from) from.removeDoc(card);
  // index = 落在目标标签条第几个位置；不给就接在最后
  target.addDoc(card, typeof index === 'number' ? index : target.docs.length);
  activateDoc(target, card.id);
  if (from && from.docs.length) {
    if (wasActive) activateDoc(from, from.docs[0].id);
    else updateWindowChrome(from);
  } else if (from) {
    from.dispose();
  }
  updateEmptyState();
  scheduleSave();
}

/* 在同一个窗口的标签条里拖动 = 调整标签顺序（不动窗口、不切当前文档） */
function reorderDoc(win, card, index) {
  if (!win || win.disposed || !card) return false;
  const from = win.docs.indexOf(card);
  if (from < 0) return false;
  const to = Math.max(0, Math.min(index, win.docs.length - 1));
  if (to === from) return false;
  win.docs.splice(from, 1);
  win.docs.splice(to, 0, card);
  renderWindowTabs(win);
  scheduleSave();
  return true;
}

function detachDoc(card, clientX, clientY) {
  const from = card.win;
  if (!from) return;
  const at = clientToWorld(clientX, clientY);
  const win = createWindowAt({
    x: at.x - 70,
    y: at.y - 20,
    w: from.rect.w,
    h: from.rect.h,
  });
  moveDocToWindow(card, win);
}

let lastTabDragAt = -1e9;

/* 拖标签时跟着指针走的预览：上面是标签，下面是这份 PDF 当前那一页的缩略图，
   这样从一扇窗口拖到另一扇时，拖的是「这份 PDF」而不只是一个名字。 */
function buildTabDragPreview(card) {
  const box = document.createElement('div');
  box.className = 'tab-drag-preview';

  const tab = document.createElement('div');
  tab.className = 'tdp-tab';
  const icon = document.createElement('span');
  icon.className = 'tdp-icon';
  icon.textContent = '▤';
  const title = document.createElement('span');
  title.className = 'tdp-title';
  title.textContent = card.name;
  tab.append(icon, title);
  box.appendChild(tab);

  // 优先用当前视口里正在看的那一页；没渲染过的后台标签，就先画占位、再补一张现渲的小图
  const rendered = card.pages.filter((st) => st.rendered && st.canvas && st.canvas.width > 10 && st.canvas.height > 10);
  const visibleIndex = card.visiblePages && card.visiblePages.size ? [...card.visiblePages][0] : -1;
  const pageState = (card.pages[visibleIndex] && rendered.includes(card.pages[visibleIndex]) ? card.pages[visibleIndex] : null)
    || rendered[0]
    || null;
  const aspect = pageState
    ? (pageState.canvas.height / pageState.canvas.width) || 1.414
    : (card.pageAspects[0] || 1.414);
  const thumb = document.createElement('canvas');
  thumb.width = 360; // 2× 宽，Retina 上不糊
  thumb.height = Math.max(1, Math.round(thumb.width * Math.max(0.25, Math.min(aspect, 2.2))));
  const ctx = thumb.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, thumb.width, thumb.height);
  if (pageState) {
    try { ctx.drawImage(pageState.canvas, 0, 0, thumb.width, thumb.height); } catch {}
  } else {
    ctx.fillStyle = '#f4f2ed';
    ctx.fillRect(1, 1, thumb.width - 2, thumb.height - 2);
    ctx.fillStyle = '#c9c3b6';
    ctx.font = '64px -apple-system, BlinkMacSystemFont, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('▤', thumb.width / 2, thumb.height / 2);
    if (card.pdf) {
      (async () => {
        try {
          const page = await card.pdf.getPage(1);
          const base = page.getViewport({ scale: 1 });
          const viewport = page.getViewport({ scale: thumb.width / base.width });
          const off = document.createElement('canvas');
          off.width = Math.max(1, Math.round(viewport.width));
          off.height = Math.max(1, Math.round(viewport.height));
          await page.render({ canvasContext: off.getContext('2d'), viewport, canvas: off }).promise;
          if (!thumb.isConnected) return;
          const c2 = thumb.getContext('2d');
          c2.fillStyle = '#fff';
          c2.fillRect(0, 0, thumb.width, thumb.height);
          c2.drawImage(off, 0, 0, thumb.width, thumb.height);
        } catch {}
      })();
    }
  }
  box.appendChild(thumb);

  const badge = document.createElement('div');
  badge.className = 'tdp-badge';
  badge.textContent = '拖到标签条里调整顺序';
  box.appendChild(badge);
  box._badge = badge;
  document.body.appendChild(box);
  return box;
}

/* 拖标签：
   · 在同一个窗口的标签条里左右拖 = 调整标签顺序
   · 拖到别的窗口的标签条上 = 并进那个窗口，并按插入位置排好
   · 拖到空白画布 = 拆成一个新窗口
   拖动过程中整页缩略图跟着指针走，标签条里会亮出插入位置。 */
function startTabDrag(event, win, card) {
  if (event.button !== 0) return;
  const startX = event.clientX;
  const startY = event.clientY;
  let dragging = false;
  let preview = null;
  let caret = null;
  let targetWin = null;
  let sorting = false;

  const tabsOf = (w) => [...w.listEl.querySelectorAll('.wtab')];

  // 插入位置：数一数有多少个（除自己之外的）标签的中线在指针左边
  const indexIn = (w, x) => {
    let index = 0;
    for (const el of tabsOf(w)) {
      if (el.dataset.docId === card.id) continue;
      const r = el.getBoundingClientRect();
      if (x > r.left + r.width / 2) index++;
    }
    return index;
  };

  const hoverAt = (x, y) => {
    const hit = document.elementFromPoint(x, y);
    if (!hit || !hit.closest) return null;
    const winEl = hit.closest('.win');
    if (!winEl) return null;
    const target = winById(winEl.dataset.winId);
    if (!target || target.disposed) return null;
    // 标签条那一行（纵向放宽几像素，好落）
    const strip = target.tabsBar.getBoundingClientRect();
    const inStrip = Boolean(hit.closest('.win-tabs'))
      || (y >= strip.top - 4 && y <= strip.bottom + 4 && x >= strip.left && x <= strip.right);
    return { win: target, inStrip, index: inStrip ? indexIn(target, x) : null };
  };

  const setCaret = (w, index) => {
    if (!w) {
      if (caret) caret.remove();
      return;
    }
    if (!caret) {
      caret = document.createElement('span');
      caret.className = 'wtab-caret';
    }
    const list = w.listEl;
    if (caret.parentNode !== list) list.appendChild(caret);
    const tabs = tabsOf(w).filter((el) => el.dataset.docId !== card.id);
    const listRect = list.getBoundingClientRect();
    let left;
    if (!tabs.length) left = 6;
    else if (index >= tabs.length) left = tabs[tabs.length - 1].getBoundingClientRect().right - listRect.left + 1;
    else left = tabs[index].getBoundingClientRect().left - listRect.left - 2;
    caret.style.left = Math.max(0, Math.min(left, list.clientWidth - 2)) + 'px';
  };

  const setTargetWin = (w) => {
    if (targetWin === w) return;
    if (targetWin) targetWin.el.classList.remove('drop-target', 'tab-drop');
    targetWin = w;
    if (targetWin) targetWin.el.classList.add('drop-target', 'tab-drop');
  };

  const placePreview = (x, y) => {
    if (!preview) return;
    const w = preview.offsetWidth || 176;
    const h = preview.offsetHeight || 260;
    let left = x + 16;
    let top = y + 14;
    if (left + w > innerWidth - 8) left = Math.max(8, x - w - 16);
    if (top + h > innerHeight - 8) top = Math.max(8, innerHeight - 8 - h);
    preview.style.left = left + 'px';
    preview.style.top = top + 'px';
  };

  const onMove = (ev) => {
    if (!dragging) {
      if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 7) return;
      dragging = true;
      document.body.classList.add('tab-dragging');
      preview = buildTabDragPreview(card);
    }
    placePreview(ev.clientX, ev.clientY);
    const hover = hoverAt(ev.clientX, ev.clientY);
    const isOther = Boolean(hover && hover.win !== win);
    setTargetWin(isOther ? hover.win : null);
    const isSorting = Boolean(hover && hover.win === win && hover.inStrip);
    if (isSorting !== sorting) {
      sorting = isSorting;
      win.el.classList.toggle('tab-sorting', sorting);
    }
    if (hover && hover.inStrip) setCaret(hover.win, hover.index);
    else setCaret(null);
    if (preview && preview._badge) {
      if (!hover) preview._badge.textContent = '空白处松手 = 拆成新窗口';
      else if (isOther) preview._badge.textContent = hover.inStrip ? '松手并入，插到这里' : '松手并入这个窗口';
      else preview._badge.textContent = hover.inStrip ? '松手调整标签顺序' : '拖到别的窗口标签条上可并入';
    }
  };

  const onUp = (ev) => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    if (!dragging) return;
    lastTabDragAt = performance.now();
    document.body.classList.remove('tab-dragging');
    win.el.classList.remove('tab-sorting');
    setTargetWin(null);
    setCaret(null);
    if (preview) preview.remove();
    preview = null;
    const hover = hoverAt(ev.clientX, ev.clientY);
    if (hover) {
      if (hover.win === win) {
        if (hover.inStrip) reorderDoc(win, card, hover.index);
      } else {
        moveDocToWindow(card, hover.win, hover.inStrip ? hover.index : undefined);
      }
      return;
    }
    detachDoc(card, ev.clientX, ev.clientY);
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
}

function createWindowAt(rect) {
  const win = new Win(rect || {});
  app.board.windows.push(win);
  worldEl.appendChild(win.el);
  bringToFront(win);
  updateEmptyState();
  return win;
}

function newWindow(rect) {
  const defaultRect = rect || (() => {
    const center = worldCenter();
    const { w, h } = defaultCardSize();
    const n = app.board ? app.board.windows.length : 0;
    return { x: center.x - w / 2 + n * 44, y: center.y - h / 2 + n * 18, w, h };
  })();
  const win = createWindowAt(defaultRect);
  updateWindowChrome(win);
  scheduleSave();
  return win;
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

function fitToCards() {
  if (!app.board || !app.board.windows.length) return;
  app.view = computeFitView(app.board.windows);
  applyView();
  scheduleQualityRerender();
  for (const win of app.board.windows) win.layoutDocs();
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

// 屏幕坐标 → 画布坐标（拆标签、拖放定位新窗口时用）
function clientToWorld(clientX, clientY) {
  const rect = viewportEl.getBoundingClientRect();
  return {
    x: (clientX - rect.left - app.view.tx) / app.view.scale,
    y: (clientY - rect.top - app.view.ty) / app.view.scale,
  };
}

function setActiveCard(card) {
  const board = app.board;
  if (!board) return;
  board.activeCardId = card ? card.id : null;
  for (const c of board.cards) c.el.classList.toggle('active', Boolean(card) && c === card);
  if (card) {
    bringToFront(card.win);
    card.win.el.classList.add('active');
  }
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
  const workbenchMode = gesturesForCanvas();
  const text = workbenchMode ? '手势：工作台' : '手势：PDF';
  if (pill.textContent !== text) pill.textContent = text;
  pill.classList.toggle('canvas', workbenchMode);
  pill.title = `点击此按钮或单按 ${keyLabel(app.keys.toggle)} 切换手势。按住 ${keyLabel(app.keys.hold)} 可临时改用工作台手势，松手恢复。快捷键可在设置里修改。`;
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
      ? '手势已切到工作台，双指捏合或滑动作用于整个画布'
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
  // .win 里的一切（标签条、标签、状态条、文档页）都不归画布管；
  // 否则拖标签时画布会跟着指针平移，窗口始终罩在指针下面，拖到别的窗口永远算「还在自己窗口里」。
  if (event.target.closest('.win, #topbar, #chat, #sel-toolbar, #settings')) return;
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
    cycleDoc(event.shiftKey ? -1 : 1);
    return;
  }
  if (mod && event.shiftKey && event.key.toLowerCase() === 'o') {
    event.preventDefault();
    openPdfFiles({ newWindow: true });
    return;
  }
  if (mod && !event.shiftKey && event.key.toLowerCase() === 't') {
    event.preventDefault();
    newWindow();
    return;
  }
  if (mod && !event.shiftKey && event.key.toLowerCase() === 'w') {
    event.preventDefault();
    const win = winById(app.board && app.board.activeWinId);
    if (win && win.activeId) closeDoc(win.activeDoc());
    else if (win) closeWindow(win);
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
  constructor({ id, path, name, rect, scrollTop = 0, zoom = 1, win }) {
    this.id = id || uid();
    this.tab = app.board; // 画布（world / view 从这里取）
    this.win = win || null;
    this.disposed = false;
    this.path = path || '';
    this.name = name || '未命名.pdf';
    this.rect = rect || { x: 0, y: 0, w: 640, h: 760 };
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

  // 文档本身只填满窗口的页面区：标签条和状态条都归窗口所有。
  buildElement() {
    const el = document.createElement('div');
    el.className = 'card';
    el.dataset.cardId = this.id;
    el.innerHTML = '<div class="doc-body"><div class="page-extent"><div class="page-stack"></div></div></div>';
    this.el = el;
    this.docBody = el.querySelector('.doc-body');
    this.pageExtent = el.querySelector('.page-extent');
    this.pageStack = el.querySelector('.page-stack');

    el.addEventListener('pointerdown', () => {
      setActiveCard(this);
      if (this.win) bringToFront(this.win);
    });

    this.docBody.addEventListener('scroll', () => {
      if (this.disposed || this.el.hidden) return;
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
    if (this.win) updateWindowStatus(this.win);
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
    if (this.win && this.win.activeId === this.id) updateWindowStatus(this.win);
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
    if (this.disposed || this.el.hidden || !this.onScreen || this.pageJob || !this.pendingPages.size) return;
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
        if (this.disposed || this.el.hidden) return;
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
    if (app.board) {
      app.board.cards = app.board.cards.filter((c) => c !== this);
      if (app.board.activeCardId === this.id) app.board.activeCardId = null;
      if (this.win) this.win.removeDoc(this);
    }
    app.highlights = app.highlights.filter((h) => h.cardId !== this.id);
    updateEmptyState();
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
    const from = app.canvasMode ? '工作台' : 'PDF';
    if (setGestureMode(app.canvasMode ? GESTURE_MODE.PDF : GESTURE_MODE.CANVAS)) {
      toast(app.canvasMode ? `手势已从${from}切到工作台` : `手势已从${from}切回 PDF`, 1600);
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
    version: 3,
    savedAt: Date.now(),
    view: { ...app.view },
    activeWinId: app.board ? app.board.activeWinId : null,
    windows: (app.board ? app.board.windows : []).map((win) => ({
      id: win.id,
      x: win.rect.x,
      y: win.rect.y,
      w: win.rect.w,
      h: win.rect.h,
      activeDocId: win.activeId,
      docs: win.docs.map((c) => ({
        id: c.id,
        path: c.path,
        name: c.name,
        scrollTop: c.scrollTop,
        zoom: c.zoom,
      })),
    })),
    highlights: app.highlights,
  };
}

// 旧版画布（v2 顶栏标签页 / v1 单画布）→ v3：每份 PDF 还原成一个自带标签页的窗口。
// 画布位置、窗口大小、文档内滚动与缩放、高亮都不变。
function migrateLegacyBoard(board) {
  const view = { ...(board.view || {}) };
  const groups = [];
  if (Array.isArray(board.tabs)) {
    for (const tab of board.tabs) {
      if (tab.view && !view.tx && !view.ty) Object.assign(view, tab.view);
      groups.push(Array.isArray(tab.cards) ? tab.cards : []);
    }
  } else if (Array.isArray(board.cards)) {
    groups.push(board.cards);
  }
  const windows = [];
  groups.forEach((cards, groupIndex) => {
    // 旧版每个标签页都有自己的坐标，叠到一块画布上时错开一点，别正好压在一起
    const shift = groupIndex * 34;
    for (const c of cards) {
      const id = c.id || uid();
      windows.push({
        id: 'win-' + id,
        x: (Number(c.x) || 0) + shift,
        y: (Number(c.y) || 0) + shift,
        w: Number(c.w) || 660,
        h: Number(c.h) || 820,
        activeDocId: id,
        docs: [{
          id,
          path: c.path,
          name: c.name,
          scrollTop: c.scrollTop || 0,
          zoom: c.zoom || 1,
        }],
      });
    }
  });
  return {
    version: 3,
    savedAt: board.savedAt || Date.now(),
    view: {
      tx: Number(view.tx) || 0,
      ty: Number(view.ty) || 0,
      scale: clamp(Number(view.scale) || 1, 0.1, 8),
    },
    activeWinId: null,
    windows,
    highlights: Array.isArray(board.highlights) ? board.highlights : [],
  };
}

function normalizeBoard(board) {
  if (!board || typeof board !== 'object') return null;
  if (board.version >= 3 && Array.isArray(board.windows)) return board;
  if (Array.isArray(board.tabs) || Array.isArray(board.cards)) return migrateLegacyBoard(board);
  return null;
}

async function saveBoard() {
  if (app.smoke || !app.ready || app.cards.some((card) => card.zoomPreview)) return;
  try { await window.workbench.saveBoard(serializeBoard()); } catch (err) { console.warn('save failed', err); }
}

// 清空画布上的所有窗口（恢复画布 / 测试复用）
function disposeAllWindows() {
  for (const win of (app.board ? app.board.windows.slice() : [])) closeWindow(win);
  if (app.board) {
    app.board.windows = [];
    app.board.cards = [];
    app.board.activeWinId = null;
    app.board.activeCardId = null;
  }
  updateEmptyState();
}

// 把 v3 画布模型加载成窗口 + 标签页（恢复 / 测试共用）
async function applyBoardModel(board) {
  app.highlights = Array.isArray(board.highlights) ? board.highlights : [];
  let missing = 0;
  let wantedWin = null;
  for (const savedWin of board.windows) {
    const win = createWindowAt({
      id: savedWin.id,
      x: Number(savedWin.x) || 0,
      y: Number(savedWin.y) || 0,
      w: Number(savedWin.w) || 660,
      h: Number(savedWin.h) || 820,
    });
    for (const saved of savedWin.docs || []) {
      if (!saved.path) { missing++; continue; }
      const file = await window.workbench.readPdf(saved.path);
      if (!file || file.error) { missing++; continue; }
      const card = await addDocToWindow(win, { path: saved.path, name: saved.name, data: file.data }, {
        id: saved.id,
        scrollTop: saved.scrollTop || 0,
        zoom: saved.zoom || 1,
        activate: false,
      });
      if (!card) missing++;
    }
    if (!win.docs.length) continue;
    const wanted = savedWin.activeDocId && win.docs.some((d) => d.id === savedWin.activeDocId)
      ? savedWin.activeDocId
      : win.docs[0].id;
    activateDoc(win, wanted);
    if (board.activeWinId === win.id) wantedWin = win;
  }
  // 文档文件被移走/删除后，对应该文档的高亮已无处可画，顺手清掉
  const cardIds = new Set(app.cards.map((c) => c.id));
  const keptHighlights = app.highlights.filter((h) => cardIds.has(h.cardId));
  if (keptHighlights.length !== app.highlights.length) {
    console.log('board: pruned', app.highlights.length - keptHighlights.length, 'orphan highlight(s)');
    app.highlights = keptHighlights;
  }
  app.view = {
    tx: Number(board.view && board.view.tx) || 0,
    ty: Number(board.view && board.view.ty) || 0,
    scale: clamp(Number(board.view && board.view.scale) || 1, 0.1, 8),
  };
  applyView();
  const first = wantedWin || app.board.windows[0] || null;
  if (first) {
    bringToFront(first);
    if (first.activeId) activateDoc(first, first.activeId);
  }
  updateEmptyState();
  if (missing) toast(`${missing} 个 PDF 无法恢复（文件可能被移动或删除）`, 3200);
  console.log('board: applied', board.windows.length, 'window(s), missing', missing);
  return { windows: board.windows.length, missing };
}

async function restoreBoard() {
  let raw = null;
  try { raw = await window.workbench.loadBoard(); } catch {}
  const board = normalizeBoard(raw);
  if (!board || !board.windows.length) {
    console.log('board: nothing to restore');
    return false;
  }
  console.log('board: restoring', board.windows.length, 'window(s)', raw.version !== 3 ? '(migrating)' : '');
  disposeAllWindows();
  await applyBoardModel(board);
  return true;
}

/* ------------------------------------------------------- open files */

// 打开 PDF：默认变成「当前窗口」里的一张新标签页；没窗口就开一个。
// options.newWindow = true 时另开一个新窗口（并排看两份时用）。
async function openPdfFiles(options = {}) {
  let files = [];
  try { files = await window.workbench.openPdfDialog(); } catch (err) { toast('打开失败：' + err); return; }
  if (!files || !files.length) return;
  const win = options.winId ? winById(options.winId) : null;
  await addFiles(files, { win, newWindow: Boolean(options.newWindow) });
}

function defaultCardSize() {
  return {
    w: 660,
    h: Math.min(900, Math.max(560, viewportEl.clientHeight * 0.82)),
  };
}

async function addFiles(files, { win = null, newWindow = false, at = null } = {}) {
  let target = win;
  let created = false;
  if (!target && !newWindow) target = winById(app.board && app.board.activeWinId);
  if (!target) {
    const { w, h } = defaultCardSize();
    let rect;
    if (at) rect = { x: at.x - w / 2, y: at.y - h / 2, w, h };
    else {
      const center = worldCenter();
      // 已经有窗口时往右边错开，别把新窗口正好压在旧窗口上
      const n = app.board ? app.board.windows.length : 0;
      rect = { x: center.x - w / 2 + n * 44, y: center.y - h / 2 + n * 18, w, h };
    }
    target = createWindowAt(rect);
    created = true;
  }
  for (const file of files) await addDocToWindow(target, file);
  // 只有新窗口才把画布重新适应一下；往已有窗口加标签页时不动画布，免得看一半被拉走
  if (created) fitToCards();
  return target;
}

async function addDocToWindow(win, file, extra = {}) {
  if (!win || win.disposed) return null;
  const card = new Card({
    win,
    id: extra.id,
    path: file.path || '',
    name: file.name || 'PDF',
    scrollTop: extra.scrollTop || 0,
    zoom: extra.zoom || 1,
  });
  win.addDoc(card);
  app.board.cards.push(card);
  const activate = extra.activate !== false;
  if (activate) activateDoc(win, card.id);
  else updateWindowChrome(win);
  try {
    await card.load(file.data);
    if (win.disposed) return null;
    if (activate) activateDoc(win, card.id);
    else updateWindowChrome(win);
    scheduleSave();
  } catch (err) {
    console.error(err);
    toast('PDF 打开失败：' + (err.message || err), 3200);
    card.dispose();
    if (!win.docs.length) closeWindow(win);
    return null;
  }
  return card;
}

// 便捷：一份 PDF 单独开一个窗口（首次启动、基准测试、自测用）
async function addDocInNewWindow(file, rect) {
  const { w, h } = defaultCardSize();
  const win = createWindowAt(rect || { x: 0, y: 0, w, h });
  const card = await addDocToWindow(win, file);
  return card ? { win, card } : null;
}

document.getElementById('btn-open').addEventListener('click', () => openPdfFiles());
document.getElementById('btn-new-window').addEventListener('click', () => {
  const win = newWindow();
  toast('新窗口：点 ＋ 或把 PDF 拖进去（⌘T）', 2600);
  return win;
});
document.getElementById('btn-fit').addEventListener('click', fitToCards);
document.getElementById('btn-zoom-in').addEventListener('click', () => zoomBy(1.2));
document.getElementById('btn-zoom-out').addEventListener('click', () => zoomBy(1 / 1.2));

/* --------------------------------------------------------- drag&drop */

document.addEventListener('dragover', (event) => {
  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy';
  const winEl = event.target.closest && event.target.closest('.win');
  for (const w of app.board ? app.board.windows : []) w.el.classList.toggle('drop-target', Boolean(winEl) && w.el === winEl);
});
document.addEventListener('dragleave', (event) => {
  if (event.relatedTarget) return;
  for (const w of app.board ? app.board.windows : []) w.el.classList.remove('drop-target');
});
document.addEventListener('drop', async (event) => {
  event.preventDefault();
  for (const w of app.board ? app.board.windows : []) w.el.classList.remove('drop-target');
  const files = Array.from(event.dataTransfer.files || []).filter((f) => /\.pdf$/i.test(f.name));
  if (!files.length) return;
  const entries = [];
  for (const file of files) {
    const path = window.workbench.getPathForFile(file);
    const data = await readFileAsArrayBuffer(file);
    entries.push({ path, name: file.name, data });
  }
  // 拖到某个窗口上 = 全都变成这个窗口的标签页；拖到空白画布 = 开新窗口
  const winEl = event.target.closest && event.target.closest('.win');
  const win = winEl ? winById(winEl.dataset.winId) : null;
  if (win) {
    for (const entry of entries) await addDocToWindow(win, entry);
  } else {
    const at = clientToWorld(event.clientX, event.clientY);
    await addFiles(entries, { newWindow: true, at });
  }
});

/* -------------------------------------------------------- menu / init */

if (window.workbench && window.workbench.onMenu) {
  window.workbench.onMenu((action) => {
    if (action === 'open') openPdfFiles();
    else if (action === 'open-new-window') openPdfFiles({ newWindow: true });
    else if (action === 'new-window') newWindow();
    else if (action === 'close-tab') {
      const win = winById(app.board && app.board.activeWinId);
      if (win && win.activeDoc()) closeDoc(win.activeDoc());
    } else if (action === 'next-tab') cycleDoc(1);
    else if (action === 'prev-tab') cycleDoc(-1);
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
    const card = app.cards.find((c) => !c.el.hidden) || app.cards[0];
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
  activeWinId: app.board && app.board.activeWinId,
  windows: (app.board ? app.board.windows : []).map((w) => ({
    id: w.id,
    active: w.id === app.board.activeWinId,
    docs: w.docs.map((d) => d.name),
    activeDoc: w.activeDoc() ? w.activeDoc().name : null,
    visibleDocs: w.docs.filter((d) => !d.el.hidden).length,
  })),
  tabs: app.cards.map((c) => ({
    id: c.id,
    title: c.name,
    win: c.win ? c.win.id : null,
    active: Boolean(c.win) && c.win.activeId === c.id,
    visible: !c.el.hidden,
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
  if (!app.board) createBoard();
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
      const width = 660;
      const height = Math.min(880, Math.max(560, viewportEl.clientHeight * 0.84));
      // 一个窗口里开两个标签页：正好演示「点标签就在同一个窗口里换文档」
      const win = createWindowAt({ x: 0, y: 0, w: width, h: height });
      await addDocToWindow(win, { path: appRoot + '/samples/sample-en.pdf', name: 'sample-en.pdf', data: new Uint8Array(en) });
      await addDocToWindow(win, { path: appRoot + '/samples/sample-zh.pdf', name: 'sample-zh.pdf', data: new Uint8Array(zh), activate: false });
      activateDoc(win, win.docs[0].id);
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
    await addDocInNewWindow({ path: '', name: files[0], data: new Uint8Array(buffers[0]) }, { x: 0, y: 0, w: width, h: height });
    await addDocInNewWindow({ path: '', name: files[1], data: new Uint8Array(buffers[1]) }, { x: width + 28, y: 0, w: width, h: height });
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
  const tabTest = {};
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // 冒烟开头：如果磁盘上有真实画布，走一遍「读取 → 迁移/恢复 → 全部关闭」。
  // 冒烟模式不写盘，不会动用户的 board.json。
  window.__initStep = 'smoke:restore';
  try {
    const raw = await window.workbench.loadBoard().catch(() => null);
    if (raw) {
      const restored = await restoreBoard();
      const isV3 = raw.version >= 3 && Array.isArray(raw.windows);
      const legacyCards = Array.isArray(raw.tabs)
        ? raw.tabs.reduce((n, t) => n + (Array.isArray(t.cards) ? t.cards.length : 0), 0)
        : (Array.isArray(raw.cards) ? raw.cards.length : 0);
      const expectedWindows = isV3 ? raw.windows.length : legacyCards;
      const expectedDocs = isV3
        ? raw.windows.reduce((n, w) => n + (Array.isArray(w.docs) ? w.docs.length : 0), 0)
        : legacyCards;
      tabTest.restoreFromDisk = {
        version: raw.version || 1,
        restored,
        windows: app.board.windows.length,
        expectedWindows,
        docs: app.cards.length,
        expectedDocs,
        highlights: app.highlights.length,
        expectedHighlights: Array.isArray(raw.highlights) ? raw.highlights.length : 0,
      };
      // 文件被移动/删除时数量会少，属正常；结构、高亮、当前文档必须一致
      const docIds = new Set(app.cards.map((c) => c.id));
      const orphanHighlights = app.highlights.filter((h) => !docIds.has(h.cardId)).length;
      tabTest.restoreFromDiskOk = restored
        && app.board.windows.length <= expectedWindows
        && app.cards.length <= expectedDocs
        && orphanHighlights === 0
        && tabTest.restoreFromDisk.highlights <= tabTest.restoreFromDisk.expectedHighlights;
      for (const win of app.board.windows.slice()) closeWindow(win);
    } else {
      tabTest.restoreFromDiskOk = null;
    }
  } catch (err) {
    console.error('restore test failed', err);
    tabTest.restoreFromDiskOk = false;
    tabTest.restoreError = String(err);
  }

  // 准备：左边一个「双标签页」窗口，右边一个单标签页窗口
  window.__initStep = 'smoke:fetch';
  const appRoot = await window.workbench.getAppPath();
  // PDF.js 会把传进去的 ArrayBuffer 转移给 worker，同一份字节要复用时必须先拷贝
  const enBytes = new Uint8Array(await fetch('/samples/sample-en.pdf').then((r) => r.arrayBuffer()));
  const zhBytes = new Uint8Array(await fetch('/samples/sample-zh.pdf').then((r) => r.arrayBuffer()));
  const enCopy = () => enBytes.slice();
  const zhCopy = () => zhBytes.slice();
  const width = 620;
  const height = Math.min(900, Math.max(560, viewportEl.clientHeight - 250));
  window.__initStep = 'smoke:windows';
  const winA = createWindowAt({ x: 0, y: 0, w: width, h: height });
  const cardEn = await addDocToWindow(winA, {
    path: appRoot + '/samples/sample-en.pdf', name: 'sample-en.pdf', data: enCopy(),
  });
  const cardZh = await addDocToWindow(winA, {
    path: appRoot + '/samples/sample-zh.pdf', name: 'sample-zh.pdf', data: zhCopy(),
  });
  const winB = createWindowAt({ x: width + 28, y: 0, w: width, h: height });
  const cardZh2 = await addDocToWindow(winB, {
    path: appRoot + '/samples/sample-zh.pdf', name: 'sample-zh.pdf', data: zhCopy(),
  });
  activateDoc(winA, cardEn.id);

  window.__initStep = 'smoke:fit';
  toggleChat(true);
  fitToCards();
  await sleep(1600);

  // 标签页长在窗口上：点标签在同一个窗口里换文档，窗口本身不动
  window.__initStep = 'smoke:tabs';
  try {
    tabTest.tabsRenderedOnWindow = winA.el.querySelectorAll('.wtab').length === 2
      && Boolean(winA.el.querySelector('.win-tabs'))
      && document.querySelector('#topbar .tab') === null
      && document.querySelectorAll('.win').length === 2;
    const rectBefore = { ...winA.rect };
    const tabsA = winA.listEl.querySelectorAll('.wtab');

    tabsA[1].dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await sleep(300);
    tabTest.clickTabSwitchesInPlace = winA.activeId === cardZh.id
      && !cardZh.el.hidden
      && cardEn.el.hidden
      && winA.el.isConnected
      && JSON.stringify(winA.rect) === JSON.stringify(rectBefore);
    tabTest.oneVisibleDocPerWindow = winA.docs.filter((d) => !d.el.hidden).length === 1
      && winB.docs.filter((d) => !d.el.hidden).length === 1;
    tabTest.activeTabHighlighted = winA.listEl.querySelectorAll('.wtab')[1].classList.contains('active');

    // 每份文档各自记住滚动位置
    cardZh.docBody.scrollTop = 240;
    await sleep(80);
    winA.listEl.querySelectorAll('.wtab')[0].dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await sleep(300);
    cardEn.docBody.scrollTop = 90;
    await sleep(80);
    winA.listEl.querySelectorAll('.wtab')[1].dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await sleep(300);
    const zhScrollKept = Math.abs(cardZh.docBody.scrollTop - 240) < 6;
    winA.listEl.querySelectorAll('.wtab')[0].dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await sleep(300);
    const enScrollKept = Math.abs(cardEn.docBody.scrollTop - 90) < 6;
    tabTest.scrollKeptPerTab = zhScrollKept && enScrollKept;
    cardEn.docBody.scrollTop = 0;
    cardZh.docBody.scrollTop = 0;
  } catch (err) {
    console.warn('tab test failed', err);
    tabTest.error = String(err);
  }

  // 标签页可以在窗口之间搬家；最后一个标签关掉，窗口跟着关
  window.__initStep = 'smoke:tab-move';
  try {
    moveDocToWindow(cardZh, winB);
    await sleep(220);
    tabTest.moveTabBetweenWindows = winA.docs.length === 1
      && winB.docs.length === 2
      && cardZh.win === winB
      && winB.activeId === cardZh.id
      && !cardZh.el.hidden;

    // 把标签拖到空白画布 = 拆成一个新窗口（并排读两份）
    const tabsBefore = app.board.windows.length;
    const tabEl = winB.listEl.querySelectorAll('.wtab')[0];
    const tr = tabEl.getBoundingClientRect();
    tabEl.dispatchEvent(new PointerEvent('pointerdown', {
      bubbles: true, button: 0, clientX: tr.left + 18, clientY: tr.top + 12,
    }));
    window.dispatchEvent(new PointerEvent('pointermove', {
      bubbles: true, clientX: tr.left + 140, clientY: tr.top + 220,
    }));
    window.dispatchEvent(new PointerEvent('pointerup', {
      bubbles: true, clientX: 80, clientY: 760,
    }));
    await sleep(260);
    tabTest.dragTabOutOpensWindow = app.board.windows.length === tabsBefore + 1
      && winB.docs.length === 1;
    const spawned = app.board.windows[app.board.windows.length - 1];
    closeWindow(spawned);
    await sleep(80);

    // 拖着标签时画布不能跟着平移：真实指针的 pointermove 会先落到 #viewport 上。
    // 旧版把「按在标签上」也当成按在画布上，指针一动整块画布就跟着走，
    // 源窗口永远罩在指针下面，于是拖到哪个窗口都算「还在自己窗口里」，拖不出去。
    const viewBeforeTabDrag = JSON.stringify(app.view);
    const tabEn = winA.listEl.querySelector('.wtab');
    const trEn = tabEn.getBoundingClientRect();
    tabEn.dispatchEvent(new PointerEvent('pointerdown', {
      bubbles: true, button: 0, clientX: trEn.left + 18, clientY: trEn.top + 12,
    }));
    viewportEl.dispatchEvent(new PointerEvent('pointermove', {
      bubbles: true, button: 0, clientX: trEn.left + 200, clientY: trEn.top + 60,
    }));
    viewportEl.dispatchEvent(new PointerEvent('pointerup', {
      bubbles: true, button: 0, clientX: trEn.left + 200, clientY: trEn.top + 60,
    }));
    tabTest.tabDragDoesNotPanCanvas = JSON.stringify(app.view) === viewBeforeTabDrag;
    await sleep(80);

    // 把标签拖到另一个窗口的标签条上 = 并进那个窗口
    const winD = createWindowAt({ x: width + 28, y: height + 40, w: 420, h: 320 });
    const cardD = await addDocToWindow(winD, { path: '', name: 'merge-me.pdf', data: enCopy() });
    await sleep(140);
    const tabD = winD.listEl.querySelector('.wtab');
    const trD = tabD.getBoundingClientRect();
    const hostStrip = winA.el.querySelector('.win-tabs').getBoundingClientRect();
    const docsABefore = winA.docs.length;
    tabD.dispatchEvent(new PointerEvent('pointerdown', {
      bubbles: true, button: 0, clientX: trD.left + 18, clientY: trD.top + 12,
    }));
    window.dispatchEvent(new PointerEvent('pointermove', {
      bubbles: true, button: 0, clientX: hostStrip.left + 40, clientY: hostStrip.top + 16,
    }));
    window.dispatchEvent(new PointerEvent('pointerup', {
      bubbles: true, button: 0, clientX: hostStrip.left + 40, clientY: hostStrip.top + 16,
    }));
    await sleep(260);
    tabTest.dragTabOntoTargetTabs = !winD.el.isConnected
      && !app.board.windows.includes(winD)
      && winA.docs.length === docsABefore + 1
      && cardD.win === winA;

    // 标签可以在标签条里拖动排序；拖动过程中整页缩略图跟着指针走
    const orderBefore = winA.docs.map((d) => d.id);
    const tabsNow = [...winA.listEl.querySelectorAll('.wtab')];
    const movingTab = tabsNow[tabsNow.length - 1];
    const movingRect = movingTab.getBoundingClientRect();
    const firstRect = tabsNow[0].getBoundingClientRect();
    movingTab.dispatchEvent(new PointerEvent('pointerdown', {
      bubbles: true, button: 0, clientX: movingRect.left + 18, clientY: movingRect.top + 12,
    }));
    window.dispatchEvent(new PointerEvent('pointermove', {
      bubbles: true, button: 0, clientX: firstRect.left + 4, clientY: firstRect.top + 12,
    }));
    tabTest.tabDragShowsPagePreview = Boolean(document.querySelector('.tab-drag-preview canvas'))
      && Boolean(document.querySelector('.wtab-caret'));
    window.dispatchEvent(new PointerEvent('pointerup', {
      bubbles: true, button: 0, clientX: firstRect.left + 4, clientY: firstRect.top + 12,
    }));
    await sleep(160);
    tabTest.reorderTabsInRow = winA.docs[0].id === orderBefore[orderBefore.length - 1]
      && winA.docs.length === orderBefore.length
      && !document.querySelector('.tab-drag-preview');

    const winC = createWindowAt({ x: 0, y: height + 40, w: 420, h: 320 });
    const tmp = await addDocToWindow(winC, { path: '', name: 'tmp.pdf', data: enCopy() });
    closeDoc(tmp);
    await sleep(150);
    tabTest.closeLastTabClosesWindow = !winC.el.isConnected && !app.board.windows.includes(winC);

    // 拖窗口：抓标签条空白处，窗口整体跟手
    const strip = winA.el.querySelector('.win-tabs');
    const sr = strip.getBoundingClientRect();
    const rectBeforeDrag = { ...winA.rect };
    strip.dispatchEvent(new PointerEvent('pointerdown', {
      bubbles: true, button: 0, clientX: sr.right - 46, clientY: sr.top + 18,
    }));
    window.dispatchEvent(new PointerEvent('pointermove', {
      bubbles: true, clientX: sr.right - 26, clientY: sr.top + 58,
    }));
    window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: sr.right - 26, clientY: sr.top + 58 }));
    await sleep(60);
    tabTest.dragWindowMovesIt = winA.rect.x > rectBeforeDrag.x + 10
      && winA.rect.y > rectBeforeDrag.y + 30;
    winA.rect = rectBeforeDrag;
    winA.applyTransform();
    winA.layoutDocs();
    await sleep(60);
    for (const win of app.board.windows.slice()) closeWindow(win);
    await sleep(100);
    tabTest.closeAllShowsEmptyState = app.board.windows.length === 0 && !emptyTabEl.hidden;
  } catch (err) {
    console.warn('tab move test failed', err);
    tabTest.moveTabBetweenWindows = false;
  }

  // 重建演示画布（截图用）：左边双标签窗口，右边单标签窗口
  window.__initStep = 'smoke:rebuild';
  const demoA = createWindowAt({ x: 0, y: 0, w: width, h: height });
  const demoEn = await addDocToWindow(demoA, {
    path: appRoot + '/samples/sample-en.pdf', name: 'sample-en.pdf', data: enCopy(),
  });
  await addDocToWindow(demoA, {
    path: appRoot + '/samples/sample-zh.pdf', name: 'sample-zh.pdf', data: zhCopy(),
  });
  const demoB = createWindowAt({ x: width + 28, y: 0, w: width, h: height });
  const demoZh = await addDocToWindow(demoB, {
    path: appRoot + '/samples/sample-zh.pdf', name: 'sample-zh.pdf', data: zhCopy(),
  });
  activateDoc(demoA, demoEn.id);
  fitToCards();
  await sleep(1200);

  window.__initStep = 'smoke:highlight';
  try { demoHighlight(demoEn, demoZh); } catch (err) { console.warn('demo highlight failed', err); }

  // 验证窗口内连续滚动：滚到下一页再滚回来
  window.__initStep = 'smoke:scroll';
  let scrollTest = null;
  try {
    demoEn.docBody.scrollTop = 420;
    await sleep(500);
    scrollTest = {
      scrollTop: demoEn.docBody.scrollTop,
      rendered: demoEn.pages.filter((p) => p.rendered).length,
      scrollHeight: demoEn.docBody.scrollHeight,
      clientHeight: demoEn.docBody.clientHeight,
    };
    demoEn.docBody.scrollTop = 0;
    await sleep(500);
  } catch (err) {
    console.warn('scroll test failed', err);
  }

  // 交互自测：PDF 手势下滚轮/捏合作用于指针下的 PDF，不需要先选中
  let interactionTest = null;
  window.__initStep = 'smoke:interaction';
  try {
    const card = demoEn;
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

    // 聚焦 A 文档时，捏合指针下的另一窗口文档应缩放它自己
    let pinchTargetsHoveredCard = false;
    const other = demoZh;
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

    // 复原，避免影响截图
    zoomCardTo(card, 1);
    app.view = { ...viewSnapshot };
    applyView();

    // 回归：滚动到某处后切换标签再回来，滚动位置不能被重置
    const cardA = demoEn;
    const cardB = demoZh;
    activateDoc(demoA, cardA.id);
    cardA.docBody.scrollTop = 300;
    const scrollSet = Math.abs(cardA.docBody.scrollTop - 300) < 2;
    activateDoc(demoB, cardB.id);
    await sleep(80);
    activateDoc(demoA, cardA.id);
    await sleep(80);
    const scrollPreservedAfterSwitch = Math.abs(cardA.docBody.scrollTop - 300) < 2;
    cardA.docBody.scrollTop = 0;
    setActiveCard(null);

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

    // 复原
    zoomCardTo(card, 1);
    app.view = { ...viewSnapshot };
    applyView();
    setActiveCard(null);

    // 文本层命中
    let textHitTesting = false;
    try {
      const span = card.pages[0].textLayer.querySelector('span');
      if (span) {
        const r = span.getBoundingClientRect();
        const el = document.elementFromPoint(r.left + Math.min(8, r.width / 2), r.top + r.height / 2);
        textHitTesting = Boolean(el && el.closest && el.closest('.text-layer'));
      }
    } catch {}

    // 字符级选区精度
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

    // PDF 手势下选内容，手势应继续保持 PDF 模式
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
        await sleep(30);
        selectionKeepsPdfMode = app.canvasMode === false
          && app.holdCanvas === false
          && pill.textContent === '手势：PDF';
      }
    } catch {}
    window.getSelection().removeAllRanges();
    app.canvasMode = false;
    updateGestureUI();

    // 回归：⌘C / Ctrl+C 是「复制」，任何情况下都不能切换手势模式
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
        app.canvasMode = true;
        updateGestureUI();
        window.getSelection().removeAllRanges();
        pressKey(spanK, 'KeyC', { metaKey: true });
        copyKeyKeepsCanvasMode = app.canvasMode === true;

        app.canvasMode = false;
        updateGestureUI();
        pressKey(spanK, 'KeyC', { ctrlKey: true });
        copyKeyKeepsPdfMode = app.canvasMode === false;

        pressKey(spanK, 'KeyC');
        plainKeyTogglesMode = app.canvasMode === true;
        pressKey(spanK, 'KeyC');
        plainKeyTogglesMode = plainKeyTogglesMode && app.canvasMode === false;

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

  // 序列化 v3 + 旧版（v2 顶栏标签页 / v1 单画布）迁移
  window.__initStep = 'smoke:serialize';
  try {
    const serialized = serializeBoard();
    tabTest.serializeV3 = serialized.version === 3
      && Array.isArray(serialized.windows)
      && serialized.windows.length === app.board.windows.length
      && serialized.windows.every((w) => Array.isArray(w.docs) && w.docs.length > 0);
    const legacy = migrateLegacyBoard({
      version: 2,
      tabs: [
        { view: { tx: 5, ty: 6, scale: 1.1 }, cards: [{ id: 'c1', path: 'a.pdf', name: 'a.pdf', x: 1, y: 2, w: 300, h: 400 }] },
        { cards: [{ id: 'c2', path: 'b.pdf', name: 'b.pdf', x: 0, y: 0, w: 320, h: 420 }] },
      ],
      highlights: [{ id: 'h1', cardId: 'c1', pageIndex: 0, rects: [], color: '#ffe45c', text: 'x' }],
    });
    tabTest.migrateLegacyToWindows = legacy.version === 3
      && legacy.windows.length === 2
      && legacy.windows[0].docs[0].id === 'c1'
      && legacy.windows[1].docs[0].name === 'b.pdf'
      && legacy.highlights.length === 1
      && Math.abs(legacy.view.scale - 1.1) < 0.001;
  } catch (err) {
    console.warn('serialize test failed', err);
    tabTest.serializeV3 = false;
  }

  // v3 内存往返：序列化 → 清空 → 重新加载
  window.__initStep = 'smoke:roundtrip';
  try {
    if (demoEn.docBody) demoEn.docBody.scrollTop = 180;
    if (demoZh.docBody) zoomCardTo(demoZh, 1.25);
    await sleep(200);
    const beforeScroll = demoEn.scrollTop;
    const beforeZoom = demoZh.zoom;
    const snapshot = serializeBoard();
    const before = {
      windows: app.board.windows.length,
      docs: app.cards.length,
      pages: app.cards.reduce((n, c) => n + c.numPages, 0),
      highlights: app.highlights.length,
      view: { ...app.view },
      activeWinId: app.board.activeWinId,
    };
    disposeAllWindows();
    await applyBoardModel(snapshot);
    await sleep(600);
    const firstDoc = app.cards[0];
    const zoomedDoc = app.cards.find((c) => Math.abs(c.zoom - beforeZoom) < 0.001);
    const after = {
      windows: app.board.windows.length,
      docs: app.cards.length,
      pages: app.cards.reduce((n, c) => n + c.numPages, 0),
      highlights: app.highlights.length,
      scroll: firstDoc ? firstDoc.scrollTop : 0,
      view: { ...app.view },
      activeWinId: app.board.activeWinId,
    };
    tabTest.v3RoundTrip = snapshot.version === 3
      && after.windows === before.windows
      && after.docs === before.docs
      && after.pages === before.pages
      && after.highlights === before.highlights
      && Math.abs(after.scroll - beforeScroll) < 4
      && Boolean(zoomedDoc)
      && Math.abs(after.view.tx - before.view.tx) < 0.001
      && Math.abs(after.view.ty - before.view.ty) < 0.001
      && Math.abs(after.view.scale - before.view.scale) < 0.001;
    console.log('ROUNDTRIP ' + JSON.stringify({ before, after, beforeScroll, beforeZoom }));
  } catch (err) {
    console.warn('roundtrip test failed', err);
    tabTest.v3RoundTrip = false;
  }

  // 截图前把状态收拾干净：左边窗口显示英文、右边窗口显示中文
  window.__initStep = 'smoke:final';
  try {
    const winL = app.board.windows[0];
    const winR = app.board.windows[1];
    // ?tab=2 时截「切到第二个标签」的画面，用来对照同一个窗口里的两份文档
    const wantedTab = Math.max(1, Math.min(9, Number(new URLSearchParams(location.search).get('tab')) || 1));
    if (winL && winL.docs.length) activateDoc(winL, (winL.docs[wantedTab - 1] || winL.docs[0]).id);
    if (winR && winR.docs.length) activateDoc(winR, winR.docs[0].id);
    for (const doc of app.cards) {
      if (doc.zoomPreview) doc.finishZoom();
      if (Math.abs(doc.zoom - 1) > 0.001) zoomCardTo(doc, 1);
      if (doc.docBody && doc.docBody.clientHeight) doc.docBody.scrollTop = 0;
      doc.scrollTop = 0;
    }
    fitToCards();
    await sleep(900);
  } catch (err) {
    console.warn('final layout failed', err);
  }

  // 性能基准：连续平移 / 画布缩放 / 单文档缩放各若干帧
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
  await sleep(500);

  selToolbar.hidden = true;
  const leftoverSel = window.getSelection();
  if (leftoverSel) leftoverSel.removeAllRanges();

  window.__initStep = 'smoke:done';
  const info = {
    windows: app.board.windows.map((w) => ({
      docs: w.docs.map((d) => d.name),
      active: w.activeDoc() ? w.activeDoc().name : null,
    })),
    docs: app.cards.map((c) => ({ name: c.name, pages: c.numPages })),
    highlights: app.highlights.length,
    quotes: app.quotes.length,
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
  const dragWin = app.board && app.board.windows[0];
  const dragBase = dragWin ? { ...dragWin.rect } : null;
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
        if (dragWin) {
          dragWin.rect.x = dragBase.x + Math.sin(i / 12) * 90;
          dragWin.rect.y = dragBase.y + Math.cos(i / 15) * 60;
          dragWin.applyTransform();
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
  if (dragWin && dragBase && !dragWin.disposed) {
    dragWin.rect = { ...dragBase };
    dragWin.applyTransform();
  }
  if (app.cards[0]) {
    zoomCardTo(app.cards[0], 1);
    app.cards[0].docBody.scrollTop = 0;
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

function demoHighlight(targetCard, zhCard) {
  const card = targetCard || app.cards[0];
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
  const zh = zhCard || app.cards[1];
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
