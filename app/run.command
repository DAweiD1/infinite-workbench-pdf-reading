#!/bin/bash
# 双击启动「无限工作台 · PDF 阅读工作台」
set -e
cd "$(dirname "$0")"

NODE="$(command -v node || true)"
if [ -z "$NODE" ]; then
  echo "找不到 Node.js。请先安装 Node.js 20 或更高版本：https://nodejs.org" >&2
  if command -v osascript >/dev/null 2>&1; then
    osascript -e 'display dialog "找不到 Node.js。请先安装 Node.js 20 或更高版本（https://nodejs.org），再重新打开。" buttons {"好"} default button 1' || true
  fi
  exit 1
fi

if [ ! -f "node_modules/electron/cli.js" ]; then
  echo "首次运行：正在安装依赖（Electron、PDF.js）…"
  if command -v pnpm >/dev/null 2>&1; then
    pnpm install
  else
    npm install
  fi
fi

if [ ! -x "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron" ]; then
  echo "正在下载 Electron 二进制 …"
  env -u ELECTRON_RUN_AS_NODE "$NODE" node_modules/electron/install.js
fi

exec env -u ELECTRON_RUN_AS_NODE "$NODE" node_modules/electron/cli.js . "$@"