#!/usr/bin/env node
'use strict';

/**
 * 把 app/ 打包成 macOS 桌面应用：app/dist/无限工作台.app
 *
 * 不依赖 electron-builder、不需要联网：直接拿 node_modules 里已经装好的 Electron.app，
 * 换上我们的代码和图标，改好 Info.plist，再做 ad-hoc 签名（本地自用足够；对外分发
 * 仍需要 Developer ID 签名 + 公证，见 README「安装为桌面应用」）。
 *
 * 为什么先在临时目录构建再拷回来：仓库常在 iCloud 同步的「文稿」里，同步服务会给
 * 目录加 FinderInfo / fileprovider 扩展属性，codesign 见到这些会拒绝签名。在 /tmp
 * 干净地复制、签名，再拷回来就没事了。
 *
 * 用法（在 app/ 下执行）：
 *   pnpm run dist                 # 生成 app/dist/无限工作台.app
 *   pnpm run dist -- --no-sign    # 跳过 ad-hoc 签名（调试用）
 *   pnpm run dist -- --keep-work  # 保留 /tmp 里的中间产物
 *   open "dist/无限工作台.app"     # 双击效果
 *
 * 前置：pnpm install（需要 electron 45），图标 app/build/icon.icns
 * （由 build/make-icon.py 生成，已提交在仓库里，一般不用重新生成）。
 *
 * 打包会把开发机当前的 app/.data/board.json 作为 seed/board.json 放进 .app；
 * 打包版第一次启动会把它拷到 ~/Library/Application Support/无限工作台/data/，
 * 于是之前开发的画布、窗口布局和高亮能直接接上。个人数据不会进 git（dist/ 已忽略）。
 */

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const APP_DIR = path.resolve(__dirname, '..');
const argValue = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};
// 默认输出 app/dist；仓库放在 iCloud 同步目录里时，可以用 --out 指到不同步的位置，
// 例如直接装进当前用户的「应用程序」：pnpm run dist -- --out ~/Applications
const OUT_DIR = path.resolve(APP_DIR, argValue('--out', 'dist'));
const APP_NAME = '无限工作台';
const BUNDLE_ID = 'com.daweid1.infinite-workbench';
const OUT_APP = path.join(OUT_DIR, `${APP_NAME}.app`);
const SIGN = !process.argv.includes('--no-sign');
const KEEP_WORK = process.argv.includes('--keep-work');

function log(...args) {
  console.log('[package]', ...args);
}
function fail(message) {
  console.error(`[package] 错误：${message}`);
  process.exit(1);
}
function run(cmd, args, options = {}) {
  log('$', cmd, ...args);
  return execFileSync(cmd, args, { stdio: 'inherit', ...options });
}
function runQuiet(cmd, args) {
  return execFileSync(cmd, args, { encoding: 'utf8' });
}
// 复制时去掉扩展属性：iCloud 同步目录里的 FinderInfo / fileprovider 会让 codesign 报
// 「resource fork, Finder information, or similar detritus not allowed」。
const DITTO_CLEAN = ['--noextattr', '--norsrc'];

// 0. 前置检查 -------------------------------------------------------------

if (process.platform !== 'darwin') {
  fail('这个脚本只打包 macOS .app。Windows / Linux 请加 electron-builder。');
}
for (const file of ['main.js', 'preload.js', 'package.json']) {
  if (!fs.existsSync(path.join(APP_DIR, file))) fail(`缺少 ${file}，请在 app/ 目录里运行`);
}
if (!fs.existsSync(path.join(APP_DIR, 'renderer')) || !fs.existsSync(path.join(APP_DIR, 'samples'))) {
  fail('缺少 renderer/ 或 samples/，请在完整的 app/ 目录里运行');
}
const pkg = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'package.json'), 'utf8'));
const ICON = path.join(APP_DIR, 'build', 'icon.icns');
if (!fs.existsSync(ICON)) {
  fail('缺少 app/build/icon.icns，先运行：python3 build/make-icon.py');
}

// 1. 定位已经安装好的 Electron.app ---------------------------------------

let electronBin;
try {
  electronBin = require('electron');
} catch {
  fail('找不到 electron，请先在 app/ 下执行 pnpm install');
}
if (typeof electronBin !== 'string') {
  fail('请用普通 node 运行本脚本（pnpm run dist），不要在 electron 里运行');
}
const electronApp = path.resolve(path.dirname(electronBin), '..', '..');
if (!fs.existsSync(path.join(electronApp, 'Contents', 'Info.plist'))) {
  fail(`Electron.app 结构不对：${electronApp}`);
}
const electronVersion = JSON.parse(
  fs.readFileSync(path.join(APP_DIR, 'node_modules', 'electron', 'package.json'), 'utf8'),
).version;
log(`Electron ${electronVersion} → ${electronApp}`);

// 2. 在临时目录里拼出 .app（避免 iCloud 目录的扩展属性干扰签名） ---------------

const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-app-'));
const stagedApp = path.join(stageDir, `${APP_NAME}.app`);
log(`构建目录：${stageDir}`);
log(`复制 Electron.app → ${APP_NAME}.app`);
run('ditto', [...DITTO_CLEAN, electronApp, stagedApp]);

// 3. 放入应用代码（Electron 会优先加载 Resources/app/ 里的东西） -------------

const payloadDir = path.join(stagedApp, 'Contents', 'Resources', 'app');
fs.rmSync(payloadDir, { recursive: true, force: true });
fs.mkdirSync(payloadDir, { recursive: true });
for (const item of ['main.js', 'preload.js', 'renderer', 'samples']) {
  log(`打包 ${item}`);
  run('ditto', [...DITTO_CLEAN, path.join(APP_DIR, item), path.join(payloadDir, item)]);
}

// PDF.js 通过内置静态服务器的 /vendor/ 路径读取，必须原样放进来
// （pnpm 里是符号链接，先解析成真实目录再复制）
const pdfjsSrc = fs.realpathSync(path.join(APP_DIR, 'node_modules', 'pdfjs-dist'));
const pdfjsDest = path.join(payloadDir, 'node_modules', 'pdfjs-dist');
fs.mkdirSync(path.dirname(pdfjsDest), { recursive: true });
log('打包 node_modules/pdfjs-dist');
run('ditto', [...DITTO_CLEAN, pdfjsSrc, pdfjsDest]);

// 运行时 package.json：去掉 devDependencies / 打包脚本，加上 productName。
// app.name（菜单栏、userData 目录名）取自 productName。
const runtimePkg = {
  name: pkg.name,
  productName: APP_NAME,
  version: pkg.version,
  description: pkg.description,
  main: pkg.main,
  author: pkg.author,
  license: pkg.license,
  homepage: pkg.homepage,
  dependencies: { 'pdfjs-dist': pkg.dependencies && pkg.dependencies['pdfjs-dist'] },
};
fs.writeFileSync(
  path.join(payloadDir, 'package.json'),
  `${JSON.stringify(runtimePkg, null, 2)}\n`,
  'utf8',
);

// 开发机上已有的画布数据：作为 seed 带进 .app，首次启动时由 main.js 搬到 userData。
// 这是本机便利功能，不含 API Key（密钥在 localStorage），dist/ 也不进 git。
const seedSrc = path.join(APP_DIR, '.data', 'board.json');
if (fs.existsSync(seedSrc)) {
  const seedDir = path.join(payloadDir, 'seed');
  fs.mkdirSync(seedDir, { recursive: true });
  fs.copyFileSync(seedSrc, path.join(seedDir, 'board.json'));
  log('带上现有画布数据 seed/board.json（仅首次启动迁移）');
} else {
  log('没有现成的 app/.data/board.json，打包版将从示例文档开始');
}

// 4. 图标 ----------------------------------------------------------------

const iconDest = path.join(stagedApp, 'Contents', 'Resources', 'icon.icns');
run('ditto', [...DITTO_CLEAN, ICON, iconDest]);

// 5. Info.plist：名称、Bundle ID、版本、图标、分类 -------------------------

const plist = path.join(stagedApp, 'Contents', 'Info.plist');
function plistSet(key, value, type = 'string') {
  try {
    runQuiet('plutil', ['-replace', key, `-${type}`, value, plist]);
  } catch {
    runQuiet('plutil', ['-insert', key, `-${type}`, value, plist]);
  }
}
log('改写 Info.plist');
plistSet('CFBundleDisplayName', APP_NAME);
plistSet('CFBundleName', APP_NAME);
plistSet('CFBundleIdentifier', BUNDLE_ID);
plistSet('CFBundleShortVersionString', pkg.version);
plistSet('CFBundleVersion', pkg.version);
plistSet('CFBundleIconFile', 'icon.icns');
plistSet('LSApplicationCategoryType', 'public.app-category.productivity');
plistSet('NSHumanReadableCopyright', 'MIT License · DAweiD1');
runQuiet('plutil', ['-lint', plist]);

// 6. 签名 ----------------------------------------------------------------
// 本机自用的 ad-hoc 签名：Apple Silicon 上必须有有效签名才能启动；
// 从本地构建出来的 .app 没有 quarantine 属性，双击不会被 Gatekeeper 拦。
// 如果要分发给别人，需要 Developer ID：codesign --sign "Developer ID Application: ..." --options runtime + notarytool。

try {
  execFileSync('xattr', ['-cr', stagedApp]);
} catch {}
if (SIGN) {
  log('ad-hoc 签名（本机自用）');
  try {
    run('codesign', ['--force', '--deep', '--sign', '-', stagedApp]);
    runQuiet('codesign', ['--verify', '--deep', '--strict', stagedApp]);
    log('签名校验通过');
  } catch (err) {
    fail(`ad-hoc 签名失败：${err.message}\n提示：可以加 --no-sign 跳过（本地通常仍能启动，但不保证）`);
  }
} else {
  log('已跳过签名（--no-sign）');
}

// 7. 拷到 dist/ ----------------------------------------------------------

// 防呆：只允许删 dist/ 下面的产物，绝不误删别的东西
if (!OUT_APP.startsWith(OUT_DIR + path.sep)) fail(`输出路径异常：${OUT_APP}`);
fs.rmSync(OUT_APP, { recursive: true, force: true });
fs.mkdirSync(OUT_DIR, { recursive: true });
log(`拷贝构建结果 → ${OUT_APP}`);
run('ditto', [...DITTO_CLEAN, stagedApp, OUT_APP]);

// 拷回来后再校验一次签名（iCloud 目录只影响扩展属性，不应破坏签名）
if (SIGN) {
  try {
    runQuiet('codesign', ['--verify', '--deep', '--strict', OUT_APP]);
    log('最终签名校验通过');
  } catch (err) {
    try {
      // iCloud/File Provider 会给 .app 目录重新加上 FinderInfo 扩展属性，
      // codesign 的 strict 校验会因此报「resource fork, Finder information…」，
      // 但代码签名本身仍然有效，双击启动不受影响。
      runQuiet('codesign', ['--verify', '--deep', OUT_APP]);
      log('签名有效；输出目录在 iCloud 同步区，bundle 被加上了 FinderInfo 扩展属性（strict 校验会抱怨，不影响启动）');
      log('想要完全干净的产物：把输出目录移出 iCloud，例如 pnpm run dist -- --out ~/Applications');
    } catch (err2) {
      fail(`最终签名校验失败：${err2.message}`);
    }
  }
}

if (KEEP_WORK) {
  log(`已保留中间产物：${stageDir}`);
} else {
  fs.rmSync(stageDir, { recursive: true, force: true });
}

const size = runQuiet('du', ['-sh', OUT_APP]).split('\t')[0].trim();
log('完成 ✓');
console.log(`  应用：${OUT_APP}`);
console.log(`  大小：${size}   Bundle ID：${BUNDLE_ID}   版本：${pkg.version}`);
console.log('  启动：open ' + JSON.stringify(OUT_APP));
console.log('  安装：把 .app 拖进「应用程序」文件夹即可（或再执行一次本脚本后替换旧版）');