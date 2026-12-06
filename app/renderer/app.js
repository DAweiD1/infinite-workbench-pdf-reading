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
const worldEl = document.getElementById('world');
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
  view: { tx: 96, ty: 110, scale: 1 },
  keys: loadGestureKeys(),
  canvasMode: false,
  holdCanvas: false,
  cards: [],
  highlights: [],
  quotes: [],
  history: [],
  selection: null,
  activeCardId: null,
  smoke: new URLSearchParams(location.search).has('smoke'),
  bench: new URLSearchParams(location.search).has('bench'),
  streaming: false,
  abortController: null,
};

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

/* ------------------------------------------------------------------ view */

let applyFrame = 0;
function applyView() {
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

// 手势期间临时隐藏文本层；手势停止 180ms 后恢复
let gestureTimer = 0;
function markGesture() {
  viewportEl.classList.add('gesturing');
  clearTimeout(gestureTimer);
  gestureTimer = setTimeout(() => viewportEl.classList.remove('gesturing'), 180);
}

function zoomAt(clientX, clientY, factor) {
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
  scheduleApplyView();
  scheduleQualityRerender();
}

function zoomBy(factor) {
  const rect = viewportEl.getBoundingClientRect();
  zoomAt(rect.left + rect.width / 2, rect.top + rect.height / 2, factor);
}

const scheduleQualityRerender = debounce(() => {
  for (const card of app.cards) card.rerenderVisible();
}, 300);

function fitToCards() {
  if (!app.cards.length) return;
  const pad = 90;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const c of app.cards) {
    minX = Math.min(minX, c.rect.x);
    minY = Math.min(minY, c.rect.y);
    maxX = Math.max(maxX, c.rect.x + c.rect.w);
    maxY = Math.max(maxY, c.rect.y + c.rect.h);
  }
  const chatOpen = chatEl.classList.contains('open');
  const vw = viewportEl.clientWidth - (chatOpen ? 420 : 0);
  const vh = viewportEl.clientHeight;
  const bw = Math.max(1, maxX - minX);
  const bh = Math.max(1, maxY - minY);
  const scale = clamp(Math.min((vw - pad * 2) / bw, (vh - pad * 2) / bh), 0.1, 2);
  app.view.scale = scale;
  app.view.tx = (vw - bw * scale) / 2 - minX * scale;
  app.view.ty = (vh - bh * scale) / 2 - minY * scale;
  applyView();
  scheduleQualityRerender();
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

let zTop = 1;

function setActiveCard(card) {
  app.activeCardId = card ? card.id : null;
  for (const c of app.cards) c.el.classList.toggle('active', Boolean(card) && c === card);
  // 只调层级，不重新 append：重新插入 DOM 会让卡片内部的 scrollTop 归零
  if (card) card.el.style.zIndex = String(++zTop);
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
  const pill = document.getElementById('gesture-pill');
  if (!pill) return;
  let text;
  if (app.holdCanvas) text = '手势：画布（按住）';
  else if (app.canvasMode) text = '手势：画布（锁定）';
  else text = '手势：PDF';
  if (pill.textContent !== text) pill.textContent = text;
  pill.classList.toggle('canvas', app.canvasMode || app.holdCanvas);
  pill.title = `PDF 手势：指针在任意 PDF 上时，双指滑动/捏合作用于该 PDF；画布手势：作用于整个画面。按住 ${keyLabel(app.keys.hold)} 临时改用画布手势；按 ${keyLabel(app.keys.toggle)} 切换模式。快捷键可在设置里修改。`;
}

/* --------------------------------------------------------------- input */

viewportEl.addEventListener('wheel', (event) => {
  const cardEl = event.target.closest && event.target.closest('.card');
  const card = cardEl ? app.cards.find((c) => c.id === cardEl.dataset.cardId) : null;
  const inDocBody = event.target.closest && event.target.closest('.doc-body');

  // PDF 手势下作用于指针下的任意 PDF 卡片，不需要先点击选中
  const hoverCard = card && inDocBody ? card : null;
  const forceCanvas = gesturesForCanvas();
  markGesture();

  // 捏合 / ⌘+滚轮：强制画布模式下永远缩放整个画面；否则缩放指针下的 PDF
  if (event.ctrlKey || event.metaKey) {
    event.preventDefault();
    const factor = Math.exp(-event.deltaY * 0.012);
    if (!forceCanvas && hoverCard) {
      zoomCardAt(hoverCard, factor, event.clientX, event.clientY);
    } else {
      zoomAt(event.clientX, event.clientY, factor);
    }
    return;
  }

  // 强制画布模式下，双指滑动永远平移整块画布；
  // 否则只要指针在 PDF 上，双指滚动就交给该文档内部（与是否选中无关）。
  if (!forceCanvas && hoverCard) return;

  event.preventDefault();
  app.view.tx -= event.deltaX;
  app.view.ty -= event.deltaY;
  scheduleApplyView();
}, { passive: false });

let panState = null;
viewportEl.addEventListener('pointerdown', (event) => {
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
  if (event.code === app.keys.hold && app.holdCanvas) {
    app.holdCanvas = false;
    updateGestureUI();
  }
});
window.addEventListener('blur', () => {
  if (app.holdCanvas) {
    app.holdCanvas = false;
    updateGestureUI();
  }
});

let gestureRecording = false;

document.addEventListener('keydown', (event) => {
  const typing = event.target.closest('input, textarea, [contenteditable="true"]');
  const mod = event.metaKey || event.ctrlKey;

  if (!typing && !gestureRecording) {
    if (event.code === app.keys.hold) {
      if (!app.holdCanvas) { app.holdCanvas = true; updateGestureUI(); }
      event.preventDefault();
      return;
    }
    if (event.code === app.keys.toggle) {
      if (!event.repeat) {
        app.canvasMode = !app.canvasMode;
        updateGestureUI();
        toast(app.canvasMode ? '手势已切到画布：双指捏合/滑动作用于整个画布' : '手势已切回 PDF：双指操作作用于指针下的 PDF', 2400);
      }
      event.preventDefault();
      return;
    }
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
  constructor({ id, path, name, x, y, w, h, scrollTop = 0, zoom = 1 }) {
    this.id = id || uid();
    this.path = path || '';
    this.name = name || '未命名.pdf';
    this.rect = { x, y, w, h };
    this.scrollTop = scrollTop;
    this.zoom = clamp(Number(zoom) || 1, 0.4, 4);
    this.pdf = null;
    this.numPages = 0;
    this.pageAspects = [];
    this.pages = [];
    this.rendering = new Set();
    this.observer = null;
    this.el = this.buildElement();
    this.layoutDebounced = debounce(() => this.layoutPages(), 120);
    this.scrollSaveDebounced = debounce(() => scheduleSave(), 500);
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
      <div class="doc-body"></div>
      <div class="handles">
        <div class="handle nw" data-dir="nw"></div>
        <div class="handle ne" data-dir="ne"></div>
        <div class="handle sw" data-dir="sw"></div>
        <div class="handle se" data-dir="se"></div>
      </div>`;
    this.el = el;
    this.docBody = el.querySelector('.doc-body');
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
        const dx = (ev.clientX - start.x) / app.view.scale;
        const dy = (ev.clientY - start.y) / app.view.scale;
        this.rect.x = start.rx + dx;
        this.rect.y = start.ry + dy;
        this.applyTransform();
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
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
      this.scrollTop = this.docBody.scrollTop;
      this.scrollSaveDebounced();
    });

    new ResizeObserver(() => this.layoutDebounced()).observe(this.docBody);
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
    this.numPages = this.pdf.numPages;
    this.pagesLabel.textContent = this.numPages + ' 页';
    for (let i = 1; i <= this.numPages; i++) {
      const page = await this.pdf.getPage(i);
      const vp = page.getViewport({ scale: 1 });
      this.pageAspects.push(vp.height / vp.width);
    }
    this.buildPages();
    this.docBody.scrollTop = this.scrollTop;
    this.observePages();
    this.layoutPages();
    return this;
  }

  buildPages() {
    if (!this.pageAspects.length) return;
    for (let i = 0; i < this.numPages; i++) {
      const pageEl = document.createElement('div');
      pageEl.className = 'page';
      pageEl.dataset.page = String(i);
      pageEl.innerHTML = '<canvas></canvas><div class="hl-layer"></div><div class="text-layer"></div>';
      this.docBody.appendChild(pageEl);
      this.pages.push({
        el: pageEl,
        index: i,
        canvas: pageEl.querySelector('canvas'),
        hlLayer: pageEl.querySelector('.hl-layer'),
        textLayer: pageEl.querySelector('.text-layer'),
        renderTask: null,
        rendered: false,
        textScale: 0,
      });
    }
    this.paintAllHighlights();
  }

  layoutPages() {
    const base = Math.max(120, this.docBody.clientWidth - 28);
    const width = Math.max(120, Math.round(base * this.zoom));
    for (const st of this.pages) {
      st.el.style.width = width + 'px';
      st.el.style.height = Math.round(width * this.pageAspects[st.index]) + 'px';
      st.textScale = 0; // force text rebuild at new width
    }
    this.updateZoomLabel();
    // 布局完成后再重渲染可见页（带动画时不会每帧重渲染）
    clearTimeout(this._layoutTimer);
    this._layoutTimer = setTimeout(() => this.rerenderVisible(), 260);
  }

  updateZoomLabel() {
    if (this.zoomLabelEl) this.zoomLabelEl.textContent = Math.round(this.zoom * 100) + '%';
  }

  observePages() {
    this.observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const index = Number(entry.target.dataset.page);
        this.renderPage(index);
      }
    }, { root: this.docBody, rootMargin: '900px 0px' });
    for (const st of this.pages) this.observer.observe(st.el);
  }

  rerenderVisible() {
    const bodyRect = this.docBody.getBoundingClientRect();
    if (!bodyRect.height) return;
    const margin = Math.max(240, bodyRect.height * 0.8);
    const jobs = [];
    for (const st of this.pages) {
      if (!st.el.clientWidth) continue;
      const r = st.el.getBoundingClientRect();
      if (r.bottom < bodyRect.top - margin || r.top > bodyRect.bottom + margin) continue;
      jobs.push(st.index);
    }
    const token = (this._renderToken || 0) + 1;
    this._renderToken = token;
    const run = async () => {
      for (const index of jobs) {
        if (this._renderToken !== token) return;
        await this.renderPage(index);
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
    };
    run();
  }

  async renderPage(index) {
    if (this.rendering.has(index)) return;
    window.__renderCount = (window.__renderCount || 0) + 1;
    if (viewportEl.classList.contains('gesturing')) {
      clearTimeout(this._gestureRenderTimer);
      this._gestureRenderTimer = setTimeout(() => this.rerenderVisible(), 340);
      return;
    }
    const st = this.pages[index];
    if (!st || !st.el.clientWidth) return;
    this.rendering.add(index);
    try {
      const page = await this.pdf.getPage(index + 1);
      const base = page.getViewport({ scale: 1 });
      const cssScale = st.el.clientWidth / base.width;
      const quality = clamp(app.view.scale, 1, 2) * clamp(window.devicePixelRatio || 1, 1, 2);
      let renderScale = cssScale * quality;
      const maxWidthPx = 4096;
      if (renderScale * base.width > maxWidthPx) renderScale = maxWidthPx / base.width;
      const viewport = page.getViewport({ scale: renderScale });
      const canvas = st.canvas;
      const targetW = Math.max(1, Math.floor(viewport.width));
      const targetH = Math.max(1, Math.floor(viewport.height));

      // 已有位图足够清晰时只补文本层，不重画 canvas（避免缩放后大面积重绘）
      if (st.rendered && canvas.width >= targetW * 0.95 && canvas.height >= targetH * 0.95) {
        if (Math.abs(st.textScale - cssScale) > 0.001 || !st.textLayer.childElementCount) {
          await this.buildTextLayer(st, page, cssScale);
        }
        return;
      }

      canvas.width = targetW;
      canvas.height = targetH;
      if (st.renderTask) {
        try { st.renderTask.cancel(); } catch {}
      }
      const ctx = canvas.getContext('2d', { alpha: false });
      st.renderTask = page.render({ canvasContext: ctx, viewport, canvas });
      await st.renderTask.promise;
      st.rendered = true;
      st.renderTask = null;
      if (Math.abs(st.textScale - cssScale) > 0.001 || !st.textLayer.childElementCount) {
        await this.buildTextLayer(st, page, cssScale);
      }
    } catch (err) {
      if (err && err.name !== 'RenderingCancelledException') {
        console.warn('render failed', this.name, index, err);
      }
    } finally {
      this.rendering.delete(index);
    }
  }

  async buildTextLayer(st, page, cssScale) {
    // 使用 PDF.js 官方 TextLayer：字体度量、行高、字符宽度都由 PDF.js 计算，
    // 选区精度接近系统 PDF 阅读器（之前简化版的自绘文本层会上下偏移、横向拉伸）。
    const viewport = page.getViewport({ scale: cssScale });
    st.el.style.setProperty('--total-scale-factor', String(cssScale));
    st.el.style.setProperty('--scale-round-x', '1px');
    st.el.style.setProperty('--scale-round-y', '1px');
    const textContent = await page.getTextContent();
    st.textLayer.replaceChildren();
    try {
      if (st.textLayerTask && st.textLayerTask.cancel) st.textLayerTask.cancel();
    } catch {}
    const textLayer = new pdfjsLib.TextLayer({
      textContentSource: textContent,
      container: st.textLayer,
      viewport,
    });
    st.textLayerTask = textLayer;
    await textLayer.render();
    st.textScale = cssScale;
    this.paintAllHighlights();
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
    if (app.activeCardId === this.id) app.activeCardId = null;
    if (this.observer) this.observer.disconnect();
    try { this.pdf && this.pdf.destroy(); } catch {}
    this.el.remove();
    app.cards = app.cards.filter((c) => c !== this);
    app.highlights = app.highlights.filter((h) => h.cardId !== this.id);
    scheduleSave();
  }
}

/* -------------------------------------------- per-card zoom */

function zoomCardTo(card, targetZoom, anchorClientX, anchorClientY) {
  if (!card) return;
  const body = card.docBody;
  const rect = body.getBoundingClientRect();
  const px = clamp(anchorClientX === undefined ? rect.width / 2 : anchorClientX - rect.left, 0, rect.width);
  const py = clamp(anchorClientY === undefined ? rect.height / 2 : anchorClientY - rect.top, 0, rect.height);
  const next = clamp(targetZoom, 0.4, 4);
  if (Math.abs(next - card.zoom) < 0.001) return;
  const contentX = (body.scrollLeft + px) / card.zoom;
  const contentY = (body.scrollTop + py) / card.zoom;
  card.zoom = next;
  card.layoutPages();
  void body.offsetWidth;
  body.scrollLeft = Math.max(0, contentX * next - px);
  body.scrollTop = Math.max(0, contentY * next - py);
  scheduleSave();
}

function zoomCardAt(card, factor, clientX, clientY) {
  zoomCardTo(card, card.zoom * factor, clientX, clientY);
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
    app.canvasMode = false;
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
    app.canvasMode = !app.canvasMode;
    updateGestureUI();
    toast(app.canvasMode ? '手势已切到画布' : '手势已切回 PDF', 1600);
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
    version: 1,
    savedAt: Date.now(),
    view: { ...app.view },
    cards: app.cards.map((c) => ({
      id: c.id,
      path: c.path,
      name: c.name,
      x: c.rect.x,
      y: c.rect.y,
      w: c.rect.w,
      h: c.rect.h,
      scrollTop: c.docBody.scrollTop,
      zoom: c.zoom,
    })),
    highlights: app.highlights,
  };
}

async function saveBoard() {
  if (app.smoke) return;
  try { await window.workbench.saveBoard(serializeBoard()); } catch (err) { console.warn('save failed', err); }
}

async function restoreBoard() {
  let board = null;
  try { board = await window.workbench.loadBoard(); } catch {}
  if (!board || !Array.isArray(board.cards) || !board.cards.length) {
    console.log('board: nothing to restore');
    return false;
  }
  console.log('board: restoring', board.cards.length, 'card(s)');
  if (board.view) {
    app.view = {
      tx: Number(board.view.tx) || 0,
      ty: Number(board.view.ty) || 0,
      scale: clamp(Number(board.view.scale) || 1, 0.1, 8),
    };
    applyView();
  }
  app.highlights = Array.isArray(board.highlights) ? board.highlights : [];
  let missing = 0;
  for (const saved of board.cards) {
    if (!saved.path) { missing++; continue; }
    const file = await window.workbench.readPdf(saved.path);
    if (!file || file.error) { missing++; continue; }
    const card = new Card({
      id: saved.id, path: saved.path, name: saved.name,
      x: saved.x, y: saved.y, w: saved.w, h: saved.h, scrollTop: saved.scrollTop || 0,
      zoom: saved.zoom || 1,
    });
    card.el.style.zIndex = String(++zTop);
    worldEl.appendChild(card.el);
    app.cards.push(card);
    try {
      await card.load(file.data);
      card.paintAllHighlights();
    } catch (err) {
      console.warn('restore pdf failed', saved.path, err);
      missing++;
    }
  }
  if (missing) toast(`${missing} 个 PDF 无法恢复（文件可能被移动或删除）`, 3200);
  console.log('board: restored', app.cards.length, 'card(s), missing', missing);
  return app.cards.length > 0;
}

/* ------------------------------------------------------- open files */

async function openPdfFiles() {
  let files = [];
  try { files = await window.workbench.openPdfDialog(); } catch (err) { toast('打开失败：' + err); return; }
  if (!files || !files.length) return;
  const center = worldCenter();
  const width = 640;
  const height = Math.min(900, Math.max(560, viewportEl.clientHeight * 0.82));
  files.forEach((file, i) => {
    const x = center.x - width / 2 + i * (width + 28);
    const y = center.y - height / 2;
    addCard(file, { x, y, w: width, h: height });
  });
}

const placeNewCard = (i) => {
  const center = worldCenter();
  const width = 640;
  const height = Math.min(900, Math.max(560, viewportEl.clientHeight * 0.82));
  const offset = app.cards.length + i;
  return {
    x: center.x - width / 2 + (offset % 2) * (width + 28),
    y: center.y - height / 2 + Math.floor(offset / 2) * 40,
    w: width,
    h: height,
  };
};

async function addCard(file, rect) {
  window.__initStep = 'addCard:' + (file.name || '?') + ':create';
  const r = rect || placeNewCard(0);
  const card = new Card({
    path: file.path || '',
    name: file.name || 'PDF',
    x: r.x, y: r.y, w: r.w, h: r.h,
  });
  card.el.style.zIndex = String(++zTop);
  worldEl.appendChild(card.el);
  app.cards.push(card);
  try {
    window.__initStep = 'addCard:' + (file.name || '?') + ':load';
    await card.load(file.data);
    window.__initStep = 'addCard:' + (file.name || '?') + ':loaded';
    scheduleSave();
  } catch (err) {
    console.error(err);
    toast('PDF 打开失败：' + (err.message || err), 3200);
    card.dispose();
  }
  return card;
}

document.getElementById('btn-open').addEventListener('click', openPdfFiles);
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
  for (const file of files) {
    const path = window.workbench.getPathForFile(file);
    const data = await readFileAsArrayBuffer(file);
    await addCard({ path, name: file.name, data });
  }
  if (files.length) fitToCards();
});

/* -------------------------------------------------------- menu / init */

if (window.workbench && window.workbench.onMenu) {
  window.workbench.onMenu((action) => {
    if (action === 'open') openPdfFiles();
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
  window.__initStep = 'smoke:fetch';
  const [en, zh] = await Promise.all([
    fetch('/samples/sample-en.pdf').then((r) => r.arrayBuffer()),
    fetch('/samples/sample-zh.pdf').then((r) => r.arrayBuffer()),
  ]);
  const width = 620;
  const height = Math.min(900, Math.max(560, viewportEl.clientHeight - 180));
  window.__initStep = 'smoke:add-en';
  await addCard({ path: '', name: 'sample-en.pdf', data: new Uint8Array(en) }, { x: 0, y: 0, w: width, h: height });
  window.__initStep = 'smoke:add-zh';
  await addCard({ path: '', name: 'sample-zh.pdf', data: new Uint8Array(zh) }, { x: width + 28, y: 0, w: width, h: height });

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
      viewportEl.classList.remove('gesturing');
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

    interactionTest = {
      canvasStayedWhenInactive, activatedByClick, canvasStayedWhenActive,
      cardZoomed, canvasScaleUnchanged,
      cardZoomedWhenUnfocused, canvasStayedWhenUnfocused, pinchTargetsHoveredCard,
      scrollSet, scrollPreservedAfterSwitch,
      canvasModeOverridesCard, holdKeyOverridesCard,
      textHitTesting, selectionKeepsCanvasMode, selectionKeepsPdfMode, charSelectionPrecision,
    };
    console.log('INTERACTION_TEST ' + JSON.stringify(interactionTest));
  } catch (err) {
    console.warn('interaction test failed', err);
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
        if (card) zoomCardTo(card, 1 + 0.3 * Math.abs(Math.sin(i / 9)), rectToClient(card.docBody, 0.5, 0.4).x, rectToClient(card.docBody, 0.5, 0.4).y);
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