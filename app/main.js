'use strict';

const { app, BrowserWindow, ipcMain, dialog, Menu, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const { version: APP_VERSION } = require('./package.json');

// 触控板手感：窗口失焦、被别的窗口遮住或闲置一会儿之后，Chromium 默认会把渲染
// 和定时器降级（甚至把页面标成 hidden），回到窗口时就会「等一下才跟上」。
// 这个应用是常驻阅读工作台，直接关掉这些降级，保证任何时刻第一笔手势都立刻响应。
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

const SMOKE = process.argv.includes('--smoke');
const HIDDEN = process.argv.includes('--hidden');
const BENCH = process.argv.includes('--bench-only');
const HEAVY = process.argv.includes('--heavy');
const ROOT = __dirname;
const APP_NAME = '无限工作台';

// 判断是不是在 .app 里跑：Electron 45 在本机实测 app.isPackaged 会误报 false
// （从 …/Contents/MacOS/Electron 启动时），所以直接看代码路径，更可靠。
const PACKAGED = /\.app\/Contents\/Resources\/[^/]+\/?$/.test(ROOT + '/');

if (PACKAGED) {
  // 打包态：userData 固定为 ~/Library/Application Support/无限工作台。
  // 显式 setName + setPath，不依赖 app.name 的解析时机（菜单栏显示的也是这个名字）。
  app.setName(APP_NAME);
  app.setPath('userData', path.join(app.getPath('appData'), APP_NAME));
} else {
  // 开发态沿用改名前的 userData 目录，避免改 productName 后 localStorage 里的 AI 设置丢失。
  app.setPath('userData', path.join(app.getPath('appData'), 'canvas-pdf-workbench'));
}

// WB_DATA_DIR 只在开发/自测时用：换一个画布数据目录，避免测试覆盖真实 board.json。
// 打包成 .app 后 Resources 里是只读的，画布数据必须写到 userData（见 README「安装为桌面应用」）。
const DATA_DIR = process.env.WB_DATA_DIR
  ? path.resolve(process.env.WB_DATA_DIR)
  : PACKAGED
    ? path.join(app.getPath('userData'), 'data')
    : path.join(ROOT, '.data');
const BOARD_FILE = path.join(DATA_DIR, 'board.json');
// 打包时会把开发机现有的 board.json 放进 seed/，打包版首次启动搬到 userData 里（只搬一次），
// 这样换到 .app 打开时画布、窗口布局和高亮都还在。
const SEED_BOARD = path.join(ROOT, 'seed', 'board.json');
console.log('[app] packaged=%s isPackaged=%s name=%s data=%s', PACKAGED, app.isPackaged, app.name, DATA_DIR);

function seedBoardIfNeeded() {
  if (!PACKAGED || process.env.WB_DATA_DIR) return;
  try {
    if (fs.existsSync(BOARD_FILE) || !fs.existsSync(SEED_BOARD)) return;
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.copyFileSync(SEED_BOARD, BOARD_FILE);
    console.log('[board] seeded from packaged development board:', BOARD_FILE);
  } catch (err) {
    console.error('[board] seed failed', err);
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.pdf': 'application/pdf',
  '.wasm': 'application/wasm',
  '.bcmap': 'application/octet-stream',
  '.pfb': 'application/octet-stream',
  '.ttf': 'font/ttf',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.map': 'application/json; charset=utf-8',
};

// 页面走内置静态服务器（http://127.0.0.1:端口），localStorage 按 origin 隔离。
// 端口如果每次随机，AI 设置 / 手势快捷键这些存在 localStorage 里的东西每次启动
// 都会「消失」——所以优先用固定端口；被占用时才退回随机端口保证还能启动。
const PREFERRED_PORT = 49321;

function startStaticServer() {
  const handler = (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      let pathname = decodeURIComponent(url.pathname);
      if (pathname === '/') pathname = '/renderer/index.html';
      if (pathname.startsWith('/vendor/')) {
        pathname = '/node_modules/pdfjs-dist/' + pathname.slice('/vendor/'.length);
      }
      const file = path.normalize(path.join(ROOT, pathname));
      if (!file.startsWith(ROOT + path.sep) && file !== ROOT) {
        res.writeHead(403).end('forbidden');
        return;
      }
      fs.stat(file, (err, stat) => {
        if (err || !stat.isFile()) {
          res.writeHead(404).end('not found');
          return;
        }
        const ext = path.extname(file).toLowerCase();
        res.writeHead(200, {
          'Content-Type': MIME[ext] || 'application/octet-stream',
          'Cache-Control': 'no-store',
        });
        fs.createReadStream(file).pipe(res);
      });
    } catch (e) {
      res.writeHead(500).end(String(e));
    }
  };
  const listen = (port) => new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve(server);
    });
  });
  return listen(PREFERRED_PORT).catch((err) => {
    console.log(`[server] 端口 ${PREFERRED_PORT} 被占用（${err.code || err.message}），改用随机端口；本次启动的 AI 设置不会延续`);
    return listen(0);
  });
}

let mainWindow = null;
let server = null;

function sendMenu(action) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('menu:action', action);
  }
}

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac ? [{
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { label: '设置 AI…', accelerator: 'CmdOrCtrl+,', click: () => sendMenu('settings') },
        { type: 'separator' },
        { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' },
        { type: 'separator' }, { role: 'quit' },
      ],
    }] : []),
    {
      label: '文件',
      submenu: [
        { label: '新建窗口', accelerator: 'CmdOrCtrl+T', click: () => sendMenu('new-window') },
        { label: '打开 PDF…（加到当前窗口的标签页）', accelerator: 'CmdOrCtrl+O', click: () => sendMenu('open') },
        { label: '在新窗口打开…', accelerator: 'CmdOrCtrl+Shift+O', click: () => sendMenu('open-new-window') },
        { type: 'separator' },
        { label: '关闭标签页', accelerator: 'CmdOrCtrl+W', click: () => sendMenu('close-tab') },
        {
          label: '关闭窗口',
          accelerator: 'CmdOrCtrl+Shift+W',
          click: () => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close(); },
        },
        ...(isMac ? [] : [{ type: 'separator' }, { role: 'quit' }]),
      ],
    },
    {
      label: '视图',
      submenu: [
        { label: '适应窗口', accelerator: 'CmdOrCtrl+1', click: () => sendMenu('fit') },
        { label: '实际大小 100%', accelerator: 'CmdOrCtrl+0', click: () => sendMenu('reset-zoom') },
        { type: 'separator' },
        { label: '下一个标签页', accelerator: 'Control+Tab', click: () => sendMenu('next-tab') },
        { label: '上一个标签页', accelerator: 'Control+Shift+Tab', click: () => sendMenu('prev-tab') },
        { type: 'separator' },
        { label: '切换 AI 对话', accelerator: 'CmdOrCtrl+J', click: () => sendMenu('toggle-chat') },
        { label: '全屏', accelerator: 'Ctrl+Cmd+F', click: () => sendMenu('toggle-fullscreen') },
        { type: 'separator' },
        { role: 'reload' }, { role: 'toggleDevTools' },
      ],
    },
    { role: 'editMenu' },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function createWindow() {
  server = await startStaticServer();
  const port = server.address().port;

  const options = {
    width: 1600,
    height: 1000,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#fcfcfa',
    title: '无限工作台 · PDF 阅读',
    show: false,
    ...(process.platform === 'darwin' ? {
      titleBarStyle: 'hidden',
      trafficLightPosition: { x: 25, y: 26 },
    } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      backgroundThrottling: false,
      offscreen: SMOKE,
    },
  };

  mainWindow = new BrowserWindow(options);
  if (!SMOKE && !HIDDEN) {
    mainWindow.once('ready-to-show', () => mainWindow.show());
    mainWindow.webContents.on('did-finish-load', () => mainWindow.show());
  }
  if (BENCH) {
    mainWindow.once('ready-to-show', () => mainWindow.show());
    mainWindow.webContents.on('did-finish-load', () => mainWindow.show());
    setTimeout(() => { console.log('[bench] timeout'); app.quit(); }, 60000);
  }

  mainWindow.webContents.on('console-message', (event) => {
    const level = event.level !== undefined ? event.level : '';
    const message = event.message !== undefined ? event.message : '';
    console.log(`[renderer:${level}] ${message}`);
  });
  mainWindow.webContents.on('did-fail-load', (_e, code, desc, url) => {
    console.error('[did-fail-load]', code, desc, url);
  });
  mainWindow.webContents.on('preload-error', (_e, preloadPath, error) => {
    console.error('[preload-error]', preloadPath, error);
  });
  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    console.error('[renderer gone]', details);
  });

  const query = SMOKE ? ('?smoke=1' + (process.env.WB_SMOKE_TAB ? '&tab=' + encodeURIComponent(process.env.WB_SMOKE_TAB) : ''))
    : (BENCH ? (HEAVY ? '?bench=heavy' : '?bench=1') : (process.env.WB_TRACE === '1' ? '?trace=1' : ''));
  await mainWindow.loadURL(`http://127.0.0.1:${port}/renderer/index.html${query}`);

  if (SMOKE) {
    let polls = 0;
    const timer = setInterval(async () => {
      polls++;
      try {
        const dump = await mainWindow.webContents.executeJavaScript(`(async () => {
          const status = async (u) => { try { const r = await fetch(u); return r.status + ' ' + (r.headers.get('content-type') || ''); } catch (e) { return String(e); } };
          return JSON.stringify({
            boot: window.__boot || null,
            bootError: window.__bootError || null,
            debug: window.__debug ? window.__debug() : null,
            appJs: await status('/renderer/app.js'),
            pdfJs: await status('/vendor/build/pdf.mjs'),
            worker: await status('/vendor/build/pdf.worker.mjs'),
            scripts: Array.from(document.scripts).map((s) => s.src || s.type),
          });
        })()`);
        console.log('[smoke:debug]', dump);
      } catch (err) {
        console.log('[smoke:debug] error', String(err));
      }
      if (polls > 14) clearInterval(timer);
    }, 2500);
  }
}

// ---------------------------------------------------------------- IPC

ipcMain.handle('app:path', async () => ROOT);
ipcMain.handle('app:version', () => APP_VERSION);

ipcMain.handle('app:gpu-status', async () => {
  let info = null;
  try { info = await app.getGPUInfo('basic'); } catch {}
  return { features: app.getGPUFeatureStatus(), info };
});

ipcMain.on('bench:result', async (_e, result) => {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(path.join(DATA_DIR, 'perf.json'), JSON.stringify(result, null, 2));
    console.log('[bench] result', JSON.stringify(result));
  } catch (err) {
    console.error('[bench] write failed', err);
  }
  setTimeout(() => app.quit(), 300);
});

ipcMain.handle('pdf:open-dialog', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: '打开 PDF',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'PDF', extensions: ['pdf'] }],
  });
  if (result.canceled) return [];
  return result.filePaths.map((p) => {
    const data = fs.readFileSync(p);
    return { path: p, name: path.basename(p), data: new Uint8Array(data) };
  });
});

ipcMain.handle('pdf:read', async (_e, filePath) => {
  try {
    const data = fs.readFileSync(filePath);
    return { path: filePath, name: path.basename(filePath), data: new Uint8Array(data) };
  } catch (err) {
    return { error: String(err && err.message ? err.message : err) };
  }
});

ipcMain.handle('board:load', async () => {
  try {
    return JSON.parse(fs.readFileSync(BOARD_FILE, 'utf8'));
  } catch {
    return null;
  }
});

ipcMain.handle('board:save', async (_e, board) => {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    // 版本升级时（v1 单画布 → v2 顶栏标签页 → v3 窗口自带标签页）先备份旧画布，避免迁移出问题丢数据
    try {
      const prev = JSON.parse(fs.readFileSync(BOARD_FILE, 'utf8'));
      if (prev && Number(prev.version) !== Number(board && board.version)) {
        const backup = BOARD_FILE.replace(/\.json$/, `.v${Number(prev.version) || 1}.json`);
        if (!fs.existsSync(backup)) fs.copyFileSync(BOARD_FILE, backup);
        console.log('[board] backup saved', backup);
      }
    } catch {}
    fs.writeFileSync(BOARD_FILE, JSON.stringify(board, null, 2), 'utf8');
    return true;
  } catch (err) {
    console.error('save board failed', err);
    return false;
  }
});

ipcMain.handle('window:toggle-fullscreen', () => {
  if (!mainWindow) return false;
  const next = !mainWindow.isFullScreen();
  mainWindow.setFullScreen(next);
  return next;
});

ipcMain.on('smoke:ready', async (_e, info) => {
  if (!SMOKE) return;
  console.log('[smoke] ready', JSON.stringify({ ...info, shot: info.shot ? info.shot.slice(0, 40) + '…(' + info.shot.length + ')' : null }));
  if (info.shot && info.shot.startsWith('data:image/')) {
    try {
      const base64 = info.shot.split(',')[1];
      const outShot = path.join(ROOT, '..', 'assets', 'v0.1-viewshot.jpg');
      fs.writeFileSync(outShot, Buffer.from(base64, 'base64'));
      console.log('[smoke] viewshot saved:', outShot);
    } catch (err) {
      console.error('[smoke] viewshot save failed', err);
    }
  }
  await new Promise((r) => setTimeout(r, 1200));
  try {
    const image = await mainWindow.webContents.capturePage();
    const out = process.env.SMOKE_OUT || path.join(ROOT, '..', 'assets', 'v0.1-smoke.png');
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, image.toPNG());
    console.log('[smoke] screenshot saved:', out, image.getSize());
  } catch (err) {
    console.error('[smoke] capture failed', err);
  }
  app.quit();
});

// ---------------------------------------------------------------- lifecycle

app.whenReady().then(async () => {
  try {
    console.log('[gpu] feature-status', JSON.stringify(app.getGPUFeatureStatus()));
    app.getGPUInfo('basic').then((info) => console.log('[gpu] info', JSON.stringify(info))).catch(() => {});
  } catch (err) {
    console.log('[gpu] unavailable', String(err));
  }
  buildMenu();
  seedBoardIfNeeded();
  await createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (server) server.close();
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  if (server) server.close();
});
