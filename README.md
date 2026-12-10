# 无限工作台 · PDF 阅读工作台

**Infinite Workbench for PDF** — 在无限画布上平铺 PDF，划词、高亮、引用；提问时，AI 会「看一眼」当前画面再回答。

![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)
![Status: v0.1.3 alpha](https://img.shields.io/badge/status-v0.1.3%20alpha-orange.svg)
![Electron 45](https://img.shields.io/badge/Electron-45-47848F?logo=electron&logoColor=white)
![PDF.js 6.5](https://img.shields.io/badge/PDF.js-6.5-E44D26.svg)
![Platform: macOS tested](https://img.shields.io/badge/platform-macOS%20%28tested%29-lightgrey.svg)

---

## English summary

**Infinite Workbench for PDF** is an open-source desktop reading workspace. Open PDFs as tabs on the PDF window itself (the tab strip sits right above the page), lay several windows out side by side on a full-screen canvas, select text to copy, highlight or cite, and ask an AI that looks at the current tab **only when you send a message** — no screen-recording permission, no constant screenshots. It uses Electron 45 + PDF.js 6.5 and plain DOM (no UI framework), and works with any OpenAI-compatible endpoint (OpenAI, DeepSeek, Ollama, a proxy, …). macOS is tested; Windows and Linux should work but are untested. A locally built, ad-hoc-signed macOS `.app` (and its Dock icon) is produced with `pnpm run dist` in `app/`. MIT licensed, v0.1.3 prototype — see the [roadmap](#项目规划与预期) below.

---

## 截图

<p align="center">
  <img src="assets/v0.1-smoke.png" alt="白板 + 双 PDF + 高亮 + 带截图的 AI 问答" width="900">
  <br>
  <sub>白板 + 双窗口（左边那扇带两个标签页）+ 高亮 + 带截图的 AI 问答</sub>
</p>

<p align="center">
  <img src="assets/v0.1-tabs.png" alt="点第二个标签，同一个窗口换成中文文档" width="900">
  <br>
  <sub>同一个窗口里点第二个标签：内容换成中文文档，窗口位置和大小没动</sub>
</p>

<p align="center">
  <img src="assets/v0.1-tab-drag.png" alt="拖着标签去另一扇窗口：整页预览跟着指针，目标标签条亮出插入位置" width="900">
  <br>
  <sub>拖着标签去另一扇窗口：这份 PDF 当前页的缩略图跟着指针走；目标窗口亮起，蓝色竖线就是落点</sub>
</p>

<p align="center">
  <img src="assets/v0.1-viewshot.jpg" alt="提问时真正发给模型的画面" width="760">
  <br>
  <sub>提问时真正发给模型的那张图：当前视口的离屏合成，不含聊天窗</sub>
</p>

<p align="center">
  <img src="assets/architecture.png" alt="推荐架构图" width="860">
</p>

## 已实现

- **macOS 窗口**：从 v0.1.1 起，画布延伸到窗口上沿，关闭、最小化和全屏按钮与工作台工具栏同排。
- **窗口自带标签页**：标签条长在 PDF 窗口的页面上沿，一份 PDF 一个标签页，点标签就在同一个窗口里换文档（窗口位置、大小不动）；标签可以在标签条里左右拖动**调整顺序**，拖到别的窗口即**并进去**（拖动时整页缩略图跟着指针走，标签条会亮出插入位置），拖出窗口放到空白画布即拆成并排窗口；`⌘O` / 标签条 `＋` 往当前窗口加标签页，`⌘W` / `Ctrl+Tab` 关闭与切换
- **全屏白板**：触控板捏合缩放整个画面（以指针为锚点），双指平移
- **两块 PDF 卡片**：拖拽移动、拖角调大小、卡片内向下连续滚动直到最后一页
- **划词**：选中文字 → 复制 / 黄绿粉三色高亮 / 作为引用放进对话（带文档名和页码）
- **手势模式**：点击顶栏按钮或单按 `C` 可在红色「手势：PDF」和白色「手势：工作台」之间切换。选文字、`⌘C` 复制、滚动和拖动卡片时保持当前模式。
- **按需「看画面」**：发送问题时把当前视口离屏合成为一张图（约 160KB、长边 1536px）随问题发出；不需要录屏权限，不提问完全不截图
- **AI 对话**：兼容 OpenAI 格式的任意服务，流式输出
- **持久化**：保存画布位置、缩放、每个窗口的位置大小与其中的标签页、各自滚动位置，高亮也存在本机，下次打开自动恢复；旧的 v2（顶栏标签页）/ v1（单画布）画布自动迁移成「一份 PDF 一个窗口」并备份
- **零框架**：原生 DOM + CSS 合成层，目标 Retina 屏 60–120fps

完整的交互与性能细节见 [app/README.md](app/README.md)。

## 安装为桌面应用（macOS）

不想每次开终端跑 `run.command`？打包成本地 `.app` 之后，它就是一个普通 Mac 应用：双击启动、出现在程序坞（Dock），可以拖进「应用程序」，也能从 Launchpad / 聚焦搜索打开。

```bash
cd app
pnpm install
pnpm run dist          # 生成 app/dist/无限工作台.app（本机打包，不依赖 electron-builder）
open "dist/无限工作台.app"
```

- 打包脚本直接用 `node_modules` 里已装好的 Electron，复制、换上应用代码和图标、改 `Info.plist`，再做 ad-hoc 签名，所以不需要联网（除了 `pnpm install` 下载 Electron 那一次）。
- 本机打包出来的 `.app` 没有 quarantine 属性，双击就能开；从别处下载的 zip 才需要右键 → 打开。
- 想让它常驻程序坞：启动后右键 Dock 图标 → 选项 → 在程序坞中保留；或把 `.app` 拖进「应用程序」文件夹。
- 数据位置：`.app` 内部是只读的，打包版的画布状态写到 `~/Library/Application Support/无限工作台/data/board.json`。打包时会把开发机现有的 `app/.data/board.json` 一起放进包里，首次启动自动迁移一次，所以之前的画布、窗口布局和高亮能接着用。
- 签名：脚本做的是 **ad-hoc 签名**，本机自用足够。要装到别人的 Mac 上，需要 Apple Developer ID 签名 + 公证（v1.0 计划）。
- 开发时照旧：`./run.command`、`pnpm start`、`pnpm smoke` 都不受影响。

## 快速运行（开发）

需要 **Node.js ≥ 20**。

```bash
git clone https://github.com/DAweiD1/infinite-workbench-pdf-reading.git
cd infinite-workbench-pdf-reading/app
pnpm install        # 或 npm install，会下载 Electron 二进制（约 100MB）
./run.command       # 也可以：pnpm start / npx electron .
```

- **macOS**：首次双击 `run.command` 若提示「无法打开」，在 Finder 里右键 → 打开，或先 `chmod +x run.command`。`run.command` 在缺少依赖时会自动安装，无需手动准备 Electron。
- **Windows / Linux**：没有在真机上测试过。进 `app/` 后执行 `pnpm install && pnpm start` 即可；快捷键里的 ⌘ 对应 Ctrl。
- 若环境里设置了 `ELECTRON_RUN_AS_NODE=1`，请先 `unset ELECTRON_RUN_AS_NODE`，否则 Electron 会以 Node 模式启动。

## AI 设置

点右上角 ⚙︎，填三样：

- **Base URL**：例如 `https://api.deepseek.com/v1`、`https://api.openai.com/v1`、本地 `http://127.0.0.1:11434/v1`
- **API Key**
- **模型**：需要「附带当前画面」时请填支持图片输入的视觉模型；否则取消勾选「附带当前画面」即可只用文字

密钥只存在本机 `localStorage`，不上传、不进仓库。打包版的内置服务端口固定，重开应用后设置还在。

## 隐私

- 只在**你按下发送**时截取当前白板视口并随请求发给模型；不提问时完全不截图。
- 不需要系统录屏权限（不做实时观察）。
- 高亮和画布状态只存本机：开发版在 `app/.data/board.json`，打包版在 `~/Library/Application Support/无限工作台/data/board.json`（不进仓库）。

## 项目规划与预期

这个项目的目标是**自己每天愿意用的精读工作台**，而不是功能最多的白板：优先解决「两块 PDF 对照读、随时问 AI」这条主线上的真实摩擦，用每天读 3–5 篇文档的体验来决定下一个版本做什么。

**非目标**：不做 PDF 正文编辑、不做云同步与账号体系、不做通用白板与绘图、不替代 Acrobat。

### v0.1 系列 — 可运行原型（当前 v0.1.3）

上面「已实现」列出的能力全部可用，重点验证了画布手感、PDF 渲染与「按需看一眼」这一条 AI 链路。

- **桌面应用（已完成）**：`pnpm run dist` 打出 ad-hoc 签名的 `无限工作台.app`，可以从程序坞 / Launchpad / 聚焦搜索直接打开，不再需要终端和 `run.command`（跨平台分发、Developer ID 签名与公证留给 v1.0）。

### v0.2 — 让它每天可用（下一步，约 2–3 个月）

- **标签页（已完成）**：标签条长在 PDF 窗口上，一份 PDF 一个标签页，点标签在同一个窗口里换文档；标签可拖出窗口拆成并排窗口，也可拖进别的窗口合并
- **接入 DSH**：用 `dsh --profile acp` 作为子进程走 ACP 协议，替换现在的直连 API（保留 OpenAI 兼容作为兜底）
- **标注写回 / 导出**：sidecar JSON 始终是真源；新增扁平化导出与写回 PDF，并做 Acrobat / Preview / Edge / Chrome 兼容性矩阵
- **画布增强**：卡片内页码指示、目录跳转、多页缩略图、跨卡片的引用跳转
- **桌面化**：无边框全屏、全局快捷键，评估 macOS 壁纸层（只读态）

### v0.3 — 多后端与检索

- Codex / Claude Code / Gemini CLI 的 ACP / CLI 适配（官方只维护 DSH + OpenAI 兼容 + Codex 三条，其余交给社区）
- 全文搜索与标注检索、翻译对照层、笔记卡片
- 多显示器支持

### v1.0 — 可分发

- 跨平台打包、代码签名与公证、自动更新
- 稳定的标注文件格式与迁移工具
- 工具 / 插件 API，让 agent 能读写画布

### 长期（可选）

协作（CRDT）、移动端或网页版、webhook / MCP 工具生态。

> 版本号在 v0.x 阶段允许破坏性变更（`board.json` 格式可能调整，届时会提供迁移）。路线图会随真实使用反馈调整，issue 里优先处理「每天用得到」的问题。

## 目录结构

```
.
├── app/                     Electron 应用
│   ├── main.js              主进程：窗口、内置静态服务器、IPC、冒烟测试
│   ├── preload.js           contextBridge 暴露的有限 API
│   ├── renderer/            画布引擎、PDF 卡片、选区/高亮、对话、离屏合成
│   ├── samples/             两份对照示例文档（英文原版 + 中文翻译）
│   ├── build/               应用图标（make-icon.py → icon.icns）
│   ├── dist/                打包产物（git 忽略）：无限工作台.app
│   ├── tools/               示例 PDF 生成、本地 mock 模型、.app 打包与验收脚本
│   └── README.md            交互、快捷键、性能与已知限制
├── assets/                  架构图与运行截图
├── THIRD_PARTY_NOTICES.md   第三方组件许可（Electron / Chromium / PDF.js）
├── LICENSE                  MIT
└── README.md
```

## 开发 / 自测

```bash
cd app
node tools/mock-llm.js &                         # 本地 mock 模型（带截图请求验证）
node node_modules/electron/cli.js . --smoke      # 冒烟：开两块示例 PDF、加高亮、发带截图提问
# 截图输出到 ../assets/v0.1-smoke.png 与 ../assets/v0.1-viewshot.jpg

pnpm run dist && node tools/verify-app.js        # 打 .app，并按双击方式启动验收
# 验收项：Info.plist / 图标 / 渲染 / PDF 恢复 / userData 持久化 / 正常退出，截图到 app/dist/verify.png
```

示例 PDF 可重新生成：`python3 tools/make_samples.py`（需要 `reportlab`）。

## 许可

本项目以 **MIT License** 发布，全文见 [LICENSE](LICENSE)。运行与分发时包含的 Electron、Chromium、PDF.js 等第三方组件，其版权与许可声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

本项目与 LiquidText、Heptabase、Apple 等公司及其产品无任何关联。
