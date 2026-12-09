#!/usr/bin/env node
'use strict';

/**
 * 验证打包出来的 macOS .app 真的能启动、能渲染、能持久化。
 *
 * 做法：用 `open` 按双击的方式启动 .app（同时打开一个本地 CDP 调试端口），
 * 连上去检查页面标题 / 应用路径 / 画布恢复情况，抓一张渲染截图，再看
 * Info.plist 和 userData 里的 board.json，最后退出应用。
 *
 * 用法（在 app/ 下）：
 *   node tools/verify-app.js                       # 默认验证 dist/无限工作台.app
 *   node tools/verify-app.js --app dist/xxx.app
 *   node tools/verify-app.js --keep                # 验完不退出（留着看窗口）
 *   node tools/verify-app.js --port 9444
 *
 * 退出码：0 = 全部通过；1 = 有检查项失败。
 */

const { execFileSync, spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const APP_DIR = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const argValue = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const APP_PATH = path.resolve(APP_DIR, argValue('--app', path.join('dist', '无限工作台.app')));
const PORT = Number(argValue('--port', '9333'));
const EXPECT_BUNDLE_ID = argValue('--bundle-id', 'com.daweid1.infinite-workbench');
const KEEP = args.includes('--keep');

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
function plistValue(plist, key) {
  try {
    return execFileSync('/usr/libexec/PlistBuddy', ['-c', `Print :${key}`, plist], { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

// 极简 CDP 客户端（Node 22+ 自带 WebSocket）
async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve());
    ws.addEventListener('error', () => reject(new Error('WebSocket 连接失败')));
  });
  let seq = 0;
  const pending = new Map();
  ws.addEventListener('message', (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    }
  });
  ws.addEventListener('error', () => {});
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const out = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (out.exceptionDetails) {
      throw new Error(out.exceptionDetails.exception?.description || out.exceptionDetails.text || 'JS 异常');
    }
    return out.result.value;
  };
  return { send, evaluate, close: () => ws.close() };
}

async function waitForPage(timeoutMs) {
  const started = Date.now();
  let lastError = '';
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const targets = await res.json();
      const page = targets.find((t) => t.type === 'page' && String(t.url).includes('/renderer/index.html'));
      if (page && page.webSocketDebuggerUrl) return page;
      lastError = `targets=${targets.map((t) => t.type).join(',') || 'none'}`;
    } catch (err) {
      lastError = err.message;
    }
    await sleep(500);
  }
  throw new Error(`等待应用渲染进程超时（${lastError}）`);
}

function runningPids(bundlePath) {
  try {
    // 用 pgrep（ps 在受限环境里可能被拒绝）；-f 匹配完整命令行
    const out = execFileSync('pgrep', ['-f', bundlePath + '/Contents/MacOS/'], { encoding: 'utf8' });
    return out
      .split('\n')
      .map((line) => Number(line.trim()))
      .filter((pid) => pid && pid !== process.pid);
  } catch {
    return [];
  }
}

async function quitApp(bundlePath) {
  // 先试 CDP 的 Browser.close（相当于正常退出），再退化为发信号
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/json/version`);
    const info = await res.json();
    if (info.webSocketDebuggerUrl) {
      const browser = await connect(info.webSocketDebuggerUrl);
      browser.send('Browser.close').catch(() => {});
      await sleep(400);
      browser.close();
    }
  } catch {}
  for (let i = 0; i < 20; i++) {
    if (runningPids(bundlePath).length === 0) return true;
    await sleep(250);
  }
  for (const pid of runningPids(bundlePath)) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {}
  }
  await sleep(1500);
  return runningPids(bundlePath).length === 0;
}

async function main() {
  console.log(`[verify] 应用：${APP_PATH}`);
  if (!fs.existsSync(APP_PATH)) {
    check('应用存在', false, APP_PATH);
    finish();
    return;
  }
  check('应用存在', true, path.basename(APP_PATH));

  // 1. 包结构 / Info.plist
  const contents = path.join(APP_PATH, 'Contents');
  const plist = path.join(contents, 'Info.plist');
  check('Info.plist 存在', fs.existsSync(plist));
  const name = plistValue(plist, 'CFBundleName');
  const displayName = plistValue(plist, 'CFBundleDisplayName');
  const bundleId = plistValue(plist, 'CFBundleIdentifier');
  const iconFile = plistValue(plist, 'CFBundleIconFile');
  const uiElement = plistValue(plist, 'LSUIElement');
  check('应用名正确', name === '无限工作台' && displayName === '无限工作台', `${name} / ${displayName}`);
  check('Bundle ID 正确', bundleId === EXPECT_BUNDLE_ID, bundleId || '(空)');
  check('图标已设置', Boolean(iconFile) && fs.existsSync(path.join(contents, 'Resources', iconFile)), iconFile || '(空)');
  check('不在 Dock 中隐藏（LSUIElement 未设置）', uiElement !== '1' && uiElement !== 'true', uiElement || '未设置');
  const payload = path.join(contents, 'Resources', 'app');
  check('应用代码已内置', fs.existsSync(path.join(payload, 'main.js')) && fs.existsSync(path.join(payload, 'node_modules', 'pdfjs-dist', 'build', 'pdf.mjs')));
  check('示例 PDF 已内置', fs.existsSync(path.join(payload, 'samples', 'sample-en.pdf')));

  // 2. 按双击的方式启动（LaunchServices，环境干净）
  for (const pid of runningPids(APP_PATH)) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {}
  }
  await sleep(500);
  const opened = spawnSync('open', ['-n', '-a', APP_PATH, '--args', `--remote-debugging-port=${PORT}`], { encoding: 'utf8' });
  check('已通过 LaunchServices 启动', opened.status === 0, (opened.stderr || '').trim() || `端口 ${PORT}`);
  if (opened.status !== 0) {
    finish();
    return;
  }

  let page = null;
  try {
    page = await waitForPage(15_000);
  } catch {}
  if (!page) {
    // 有的 macOS / 启动方式下 `open --args` 不会把调试参数交给 app。
    // 退化：直接跑 .app 里的可执行文件（--hidden 不弹窗，调试端口一定生效）。
    console.log('[verify] LaunchServices 启动成功但调试端口没开，改用直接执行（隐藏窗口）…');
    for (const pid of runningPids(APP_PATH)) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {}
    }
    await sleep(1000);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const bin = path.join(APP_PATH, 'Contents', 'MacOS', 'Electron');
    const child = spawn(bin, ['--hidden', `--remote-debugging-port=${PORT}`], { detached: true, stdio: 'ignore', env });
    child.unref();
    try {
      page = await waitForPage(40_000);
    } catch (err) {
      check('渲染进程加载页面', false, err.message);
      finish();
      return;
    }
  }
  check('渲染进程加载页面', true, page.title || page.url);
  const cdp = await connect(page.webSocketDebuggerUrl);

  // 3. 页面级检查
  // 页面 target 出现时脚本可能还在加载（尤其是恢复大画布），先等 inline 脚本跑完
  let bootState = null;
  for (let i = 0; i < 60; i++) {
    bootState = await cdp.evaluate('({ boot: window.__boot || null, title: document.title, ready: document.readyState })');
    if (bootState && bootState.boot === 'inline-ok') break;
    await sleep(500);
  }
  check('窗口标题', String(bootState && bootState.title).includes('无限工作台'), bootState && bootState.title);
  check('页面脚本执行完成', Boolean(bootState) && bootState.boot === 'inline-ok', bootState && String(bootState.boot));
  const appPath = await cdp.evaluate('(async () => (await window.workbench.getAppPath()))()');
  check('preload 桥接可用', typeof appPath === 'string' && appPath.endsWith('Resources/app'), appPath);
  const platform = await cdp.evaluate('window.workbench.platform');
  check('运行平台', platform === 'darwin', platform);
  const pagePort = await cdp.evaluate('location.port');
  check('固定端口（localStorage 里的 AI 设置可跨启动保留）', pagePort === '49321', pagePort || '(随机端口)');

  // 等首次渲染完成：画布恢复 + PDF.js 解析并画出第一页（大文档可能要几秒）
  let debug = null;
  let docHits = null;
  for (let i = 0; i < 60; i++) {
    debug = await cdp.evaluate('window.__debug ? window.__debug() : null');
    docHits = await cdp.evaluate(`(() => {
      const worlds = Array.from(document.querySelectorAll('.world')).filter((w) => !w.hidden);
      const body = worlds[0] && worlds[0].querySelector('.doc-body');
      return {
        scrollHeight: body ? body.scrollHeight : 0,
        pages: document.querySelectorAll('.page').length,
        canvases: document.querySelectorAll('.page canvas').length,
      };
    })()`);
    if (debug && debug.cards > 0 && !debug.error && docHits && docHits.pages > 0) break;
    await sleep(500);
  }
  check('画布已恢复/渲染出卡片', Boolean(debug) && debug.cards > 0, debug ? `cards=${debug.cards} view=${JSON.stringify(debug.view)}` : 'null');
  check('渲染无报错', Boolean(debug) && !debug.error, debug ? String(debug.error) : 'null');
  check('PDF 页已渲染', Boolean(docHits) && docHits.pages > 0, JSON.stringify(docHits));

  // 4. 截图（用 CDP，不需要系统录屏权限）
  let shotPath = null;
  try {
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    shotPath = path.join(APP_DIR, 'dist', 'verify.png');
    fs.mkdirSync(path.dirname(shotPath), { recursive: true });
    fs.writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));
    check('整窗渲染截图', true, shotPath);
  } catch (err) {
    check('整窗渲染截图', false, err.message);
  }

  // 5. 持久化：打包后数据必须写到 userData，而不是只读的 .app 内部
  const userData = path.join(os.homedir(), 'Library', 'Application Support', '无限工作台', 'data', 'board.json');
  let board = null;
  if (fs.existsSync(userData)) {
    try {
      board = JSON.parse(fs.readFileSync(userData, 'utf8'));
    } catch {}
  }
  check('画布数据写入 userData', Boolean(board), userData);
  check('画布数据结构正常', Boolean(board && board.version >= 3 && Array.isArray(board.windows)), board ? `version=${board.version} windows=${board.windows.length}` : 'null');
  const insideBundle = path.join(payload, '.data', 'board.json');
  check('.app 内部没有被写入数据', !fs.existsSync(insideBundle));

  // 6. 仍在运行（Dock 里的应用）
  const pids = runningPids(APP_PATH);
  check('应用进程存活', pids.length > 0, pids.join(','));

  // 7. 正常退出
  if (KEEP) {
    console.log('[verify] --keep：应用保持运行，端口 ' + PORT);
  } else {
    const clean = await quitApp(APP_PATH);
    check('可以正常退出', clean);
  }
  cdp.close();
  finish(shotPath);
}

function finish(shotPath) {
  const failed = results.filter((r) => !r.ok);
  console.log('');
  console.log(`[verify] ${results.length - failed.length}/${results.length} 项通过` + (shotPath ? `，截图：${shotPath}` : ''));
  if (failed.length) {
    console.log('[verify] 失败项：');
    for (const f of failed) console.log(`  - ${f.name}${f.detail ? `: ${f.detail}` : ''}`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('[verify] 未捕获错误：', err);
  process.exitCode = 1;
});