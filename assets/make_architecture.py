#!/usr/bin/env python3
"""生成《无限工作台 · PDF 阅读工作台》推荐架构图。"""
import os
from PIL import Image, ImageDraw, ImageFont

FONT_PATHS = [
    "/System/Library/Fonts/Hiragino Sans GB.ttc",
    "/System/Library/Fonts/STHeiti Medium.ttc",
]
FONT = FONT_PATHS[0]


def f(size):
    return ImageFont.truetype(FONT, size)


W, H = 2200, 1320
BG = "#FBFAF7"
INK = "#1F2328"
MUTED = "#6B7280"
LINE = "#D8D3C8"
ACCENT = "#C2410C"
BLUE = "#1D4ED8"
GREEN = "#047857"

img = Image.new("RGB", (W, H), BG)
d = ImageDraw.Draw(img)


def text(xy, s, size=22, fill=INK, anchor="la", weight=None):
    d.text(xy, s, font=f(size), fill=fill, anchor=anchor)


def round_box(x, y, w, h, fill, outline=LINE, radius=18, width=2):
    d.rounded_rectangle([x, y, x + w, y + h], radius=radius, fill=fill, outline=outline, width=width)


def band(y, h, label, color="#000000"):
    d.rounded_rectangle([60, y, W - 60, y + h], radius=24, fill="#F3F0E9", outline="#E4DFD3", width=2)
    text((92, y + 18), label, 25, color)


def arrow(x1, y1, x2, y2, label="", color=MUTED):
    d.line([x1, y1, x2, y2], fill=color, width=3)
    # 箭头
    if y2 > y1:
        d.polygon([(x2, y2), (x2 - 9, y2 - 14), (x2 + 9, y2 - 14)], fill=color)
    else:
        d.polygon([(x2, y2), (x2 - 9, y2 + 14), (x2 + 9, y2 + 14)], fill=color)
    if label:
        text(((x1 + x2) / 2 + 12, (y1 + y2) / 2 - 14), label, 18, color)


def card(x, y, w, h, title, sub, color, fill="#FFFFFF"):
    round_box(x, y, w, h, fill, "#E0DACD")
    d.rounded_rectangle([x, y, x + 8, y + h], radius=4, fill=color)
    text((x + 26, y + 22), title, 26, INK)
    ty = y + 64
    for line in sub:
        text((x + 26, ty), line, 18, MUTED)
        ty += 28


# ── 标题 ──────────────────────────────────────────────
text((60, 40), "无限工作台 · PDF 阅读工作台 · 推荐架构（v1）", 44, INK)
text((60, 96), "一个 Electron 主控进程 + 两个协议接缝：ACP 接成品 Agent，MCP 把画布变成 Agent 的工具", 21, MUTED)

# ── ① 渲染层 ───────────────────────────────────────────
band(150, 260, "① 渲染层  ·  Electron Renderer (React)", BLUE)
card(90, 205, 460, 170, "无限画布", ["pan / zoom / 视口裁剪", "卡片布局、多显示器"], BLUE)
card(580, 205, 500, 170, "PDF 卡片", ["PDF.js 渲染 + 文本层", "懒渲染 / 虚拟化 / DPI 上限"], ACCENT)
card(1110, 205, 420, 170, "标注层", ["高亮 / 下划线 / 墨迹 / 便签", "SVG 覆盖，坐标随页变换"], GREEN)
card(1560, 205, 550, 170, "AI 悬浮窗", ["引用 chip / 流式回答", "工具审批 / 会话历史"], "#7C3AED")

# ── ② 主进程 ───────────────────────────────────────────
band(450, 400, "② 主进程服务层  ·  Electron Main (Node)", ACCENT)
card(90, 505, 660, 140, "文件库与标注存储", ["SQLite 全文索引 + sidecar JSON（.canvas.json）"], ACCENT)
card(780, 505, 640, 140, "写回 / 导出", ["pdf-lib 追加 annotation（副本）", "或扁平化导出"], ACCENT)
card(1450, 505, 660, 140, "截图与画布状态导出", ["webContents.capturePage()（免录屏权限）", "scene graph / 选区 / 视口 JSON"], ACCENT)

card(90, 680, 660, 140, "选区 → 上下文", ["页码 + 坐标 + 原文 + 邻近段落", "token 预算与裁剪"], "#B45309")
card(780, 680, 640, 140, "AgentAdapter", ["ACP / CLI-JSON / OpenAI 兼容 API", "统一 thread→turn→event"], "#B45309")
card(1450, 680, 660, 140, "Canvas MCP Server", ["canvas.screenshot / pdf.search /", "annotation.create / canvas.focus"], "#B45309")

# ── ③ Agent 后端 ──────────────────────────────────────
band(880, 240, "③ Agent 后端  ·  子进程或 HTTP", "#047857")
card(90, 935, 480, 160, "DSH", ["dsh --profile acp", "ACP v1 · stdio · MCP 挂载"], GREEN)
card(600, 935, 760, 160, "Codex / Claude Code / Gemini / WorkBuddy / ZCode", ["CLI 事件流 · ACP · 官方 SDK", "能力探测 + 版本矩阵"], GREEN)
card(1390, 935, 720, 160, "云端 / 本地模型 API", ["OpenAI 兼容 / Anthropic / DeepSeek", "Ollama 本地模型"], GREEN)

# ── ④ 平台 ────────────────────────────────────────────
band(1160, 100, "④ 平台层", MUTED)
text((260, 1178), "macOS / Windows 打包  ·  代码签名与公证  ·  自动更新  ·  全局快捷键  ·  多显示器  ·  崩溃上报", 22, MUTED)

# ── 连接箭头 ───────────────────────────────────────────
arrow(660, 415, 660, 500, "IPC")
arrow(1720, 415, 1720, 500, "IPC")
arrow(1400, 820, 1400, 930, "stdio / MCP")
arrow(1050, 820, 760, 930, "spawn")
text((60, 1288), "说明：v1 用全屏无边框窗口替代“桌面层”；桌面层（macOS NSWindow level / Windows WorkerW）作为 v2 可选的原生薄层。", 19, MUTED)

img.save(os.path.join(os.path.dirname(os.path.abspath(__file__)), "architecture.png"))
print("saved", img.size)