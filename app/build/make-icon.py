#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
make-icon.py — 「无限工作台 · PDF 阅读」macOS 应用图标生成器

用途
    从零程序化绘制 4096x4096 超采样图稿，LANCZOS 降到 1024x1024，
    再生成完整 .iconset 并打包成 icon.icns。
    画布 1024，圆角方形（squircle，约 10% 透明边距，边长 824，圆角约 22.5%）
    居中；深靛蓝→藏青对角渐变底 + 极淡点阵网格 + 两张叠放的米白 PDF 页面
    （后页约 -6°，前页约 +4°，带柔和投影，页面上有灰色文字线和一道黄色
    荧光笔高亮），不含任何文字。

用法
    # 需要 Python 3 + Pillow（>= 11）+ numpy
    python3 app/build/make-icon.py

输出（均写在脚本所在目录，即 app/build/）
    icon.png        1024x1024 RGBA 主图
    icon.icns       macOS 图标（含 16/32/128/256/512 及 @2x 共 10 个尺寸）
    icon.iconset/   iconutil 打包用的中间产物

脚本可重复运行：每次都会重建 icon.iconset 并覆盖 icon.png / icon.icns。
"""

import math
import shutil
import subprocess
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

# ---------------------------------------------------------------------------
# 基本参数
# ---------------------------------------------------------------------------
BUILD_DIR = Path(__file__).resolve().parent

BASE = 1024              # 最终图标边长
SS = 4                   # 超采样倍数 -> 4096x4096
CANVAS = BASE * SS       # 4096
MARGIN = 100.0           # 四周透明边距（1024 坐标）
SIDE = BASE - 2 * MARGIN  # squircle 边长 824
SQUIRCLE_N = 5.0         # 超椭圆指数（≈ Big Sur squircle）
SQUIRCLE_INSET = 1.7     # 边缘内高光圈的宽度（1024 坐标）

# 调色板
GRAD_STOPS = [0.00, 0.30, 0.62, 1.00]
GRAD_COLORS = [
    (0x4F, 0x53, 0xC6),  # 亮靛蓝
    (0x33, 0x38, 0x8F),
    (0x1B, 0x20, 0x55),
    (0x0A, 0x0E, 0x28),  # 深藏青
]
DOT_COLOR = (255, 255, 255)
SHADOW_COLOR = (6, 8, 24)

# 页面卡片（1024 坐标）
PAGE_W, PAGE_H = 396.0, 528.0
PAGE_RADIUS = 18.0
BACK_ANGLE, FRONT_ANGLE = -6.5, 4.5
BACK_CENTER = (479.0, 534.0)
FRONT_CENTER = (551.0, 487.0)

PAPER_BACK_TOP = (0xDE, 0xD9, 0xEE)
PAPER_BACK_BOTTOM = (0xC3, 0xBC, 0xDB)
PAPER_FRONT_TOP = (0xFF, 0xFF, 0xFC)
PAPER_FRONT_BOTTOM = (0xF7, 0xF2, 0xE9)

INK_TITLE = (44, 49, 80)
INK_META = (172, 177, 198)
INK_BODY = (191, 195, 212)
HIGHLIGHT_LEFT = (255, 214, 74)
HIGHLIGHT_RIGHT = (255, 235, 116)


def px(v):
    """1024 坐标 -> 4096 像素。"""
    return int(round(v * SS))


# ---------------------------------------------------------------------------
# squircle 几何：超椭圆 |x/a|^n + |y/a|^n = 1，边缘用解析距离做抗锯齿
# ---------------------------------------------------------------------------
def squircle_maps(inset=0.0):
    """返回 (coverage, F)。coverage: 0..1 覆盖度；F: 超椭圆隐函数值（边=0，中心=-1）。"""
    a = (SIDE - 2.0 * inset) / 2.0
    c = BASE / 2.0 - 0.5
    yy, xx = np.mgrid[0:BASE, 0:BASE].astype(np.float64)
    dx = (xx - c) / a
    dy = (yy - c) / a
    ax, ay = np.abs(dx), np.abs(dy)
    F = ax ** SQUIRCLE_N + ay ** SQUIRCLE_N - 1.0
    gx = SQUIRCLE_N * ax ** (SQUIRCLE_N - 1.0) / a
    gy = SQUIRCLE_N * ay ** (SQUIRCLE_N - 1.0) / a
    grad = np.sqrt(gx * gx + gy * gy)
    dist = np.where(grad > 1e-9, F / np.maximum(grad, 1e-9), -a)
    cov = np.clip(0.5 - dist, 0.0, 1.0)
    return cov.astype(np.float32), F.astype(np.float32)


def squircle_alpha_at(size):
    """任意输出尺寸下的 squircle 抗锯齿 alpha（0..1 的 float32 数组）。"""
    if size == BASE:
        cov, _ = squircle_maps()
        return cov
    margin = MARGIN * size / BASE
    a = (size - 2.0 * margin) / 2.0
    c = size / 2.0 - 0.5
    yy, xx = np.mgrid[0:size, 0:size].astype(np.float64)
    dx = (xx - c) / a
    dy = (yy - c) / a
    ax, ay = np.abs(dx), np.abs(dy)
    F = ax ** SQUIRCLE_N + ay ** SQUIRCLE_N - 1.0
    gx = SQUIRCLE_N * ax ** (SQUIRCLE_N - 1.0) / a
    gy = SQUIRCLE_N * ay ** (SQUIRCLE_N - 1.0) / a
    grad = np.sqrt(gx * gx + gy * gy)
    dist = np.where(grad > 1e-9, F / np.maximum(grad, 1e-9), -a)
    return np.clip(0.5 - dist, 0.0, 1.0).astype(np.float32)


def apply_squircle_alpha(img, size):
    """给缩放后的图重新套上解析 squircle alpha，消除 LANCZOS 在透明边缘的振铃。"""
    cov = squircle_alpha_at(size)
    arr = np.asarray(img).astype(np.float32)
    arr[..., 3] *= cov
    return Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8), "RGBA")


# ---------------------------------------------------------------------------
# 背景：对角渐变 + 左上柔光 + 顶部薄光 + 极淡点阵网格
# ---------------------------------------------------------------------------
def build_background():
    n = 1024
    t = np.linspace(0.0, 1.0, n, dtype=np.float32)
    yy, xx = np.meshgrid(t, t, indexing="ij")

    u = np.clip(0.60 * xx + 0.40 * yy, 0.0, 1.0)
    rgb = np.empty((n, n, 3), dtype=np.float32)
    for k in range(3):
        rgb[..., k] = np.interp(
            u, GRAD_STOPS, [c[k] for c in GRAD_COLORS]
        ).astype(np.float32)

    # 左上柔光（screen 提亮，让深色底有空间感）
    d = np.sqrt((xx - 0.27) ** 2 + (yy - 0.20) ** 2)
    glow = np.exp(-((d / 0.52) ** 2)) * 0.16
    rgb = rgb + (255.0 - rgb) * glow[..., None]

    # 顶部一层很淡的白色薄光（更接近 macOS 大图标的光照）
    sheen = 0.055 * np.exp(-((yy / 0.26) ** 2))
    rgb = rgb + (255.0 - rgb) * sheen[..., None]

    img = Image.fromarray(np.clip(rgb, 0, 255).astype(np.uint8), "RGB")
    img = img.resize((CANVAS, CANVAS), Image.Resampling.BICUBIC).convert("RGBA")

    # 点阵网格（无限画布的暗示）：小点 + 每 4 格一个稍大的点
    dots = Image.new("RGBA", (CANVAS, CANVAS), (0, 0, 0, 0))
    dd = ImageDraw.Draw(dots)
    spacing = 52.0
    x = MARGIN + 14.0
    col = 0
    while x <= BASE - MARGIN:
        y = MARGIN + 14.0
        row = 0
        while y <= BASE - MARGIN:
            major = (col % 4 == 0) and (row % 4 == 0)
            r = (1.7 if major else 1.05) * SS
            alpha = 28 if major else 18
            cx, cy = x * SS, y * SS
            dd.ellipse([cx - r, cy - r, cx + r, cy + r], fill=DOT_COLOR + (alpha,))
            y += spacing
            row += 1
        x += spacing
        col += 1
    return Image.alpha_composite(img, dots)


# ---------------------------------------------------------------------------
# 纸张与页面内容
# ---------------------------------------------------------------------------
def vertical_gradient(w, h, top, bottom):
    t = np.linspace(0.0, 1.0, h, dtype=np.float32)[:, None, None]
    top_a = np.array(top, dtype=np.float32)
    bot_a = np.array(bottom, dtype=np.float32)
    rgb = top_a[None, None, :] * (1.0 - t) + bot_a[None, None, :] * t
    rgb = np.repeat(rgb, w, axis=1)
    return Image.fromarray(np.clip(rgb, 0, 255).astype(np.uint8), "RGB")


def make_paper(w, h, top, bottom, back):
    """纸张底色 + 顶部靛蓝环境冷光 + 底部一点暖色，让白纸融入背景光。"""
    arr = np.asarray(vertical_gradient(w, h, top, bottom)).astype(np.float32)
    yy = np.linspace(0.0, 1.0, h, dtype=np.float32)[:, None]

    cool_a = (0.07 if back else 0.10) * np.clip(1.0 - yy / 0.42, 0.0, 1.0) ** 1.4
    cool = np.array((214, 220, 255), dtype=np.float32)
    arr = arr * (1.0 - cool_a[..., None]) + cool * cool_a[..., None]

    warm_a = 0.05 * np.clip((yy - 0.62) / 0.38, 0.0, 1.0) ** 1.5
    warm = np.array((255, 238, 206), dtype=np.float32)
    arr = arr * (1.0 - warm_a[..., None]) + warm * warm_a[..., None]
    return Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8), "RGB")


def marker_gradient(w, h, left, right):
    t = np.linspace(0.0, 1.0, w, dtype=np.float32)[None, :, None]
    l = np.array(left, dtype=np.float32)
    r = np.array(right, dtype=np.float32)
    rgb = l[None, None, :] * (1.0 - t) + r[None, None, :] * t
    rgb = np.repeat(rgb, h, axis=0)
    return Image.fromarray(np.clip(rgb, 0, 255).astype(np.uint8), "RGB")


def draw_bar(d, x, y, w, h, color, radius=None):
    r = h / 2.0 if radius is None else radius
    d.rounded_rectangle([x, y, x + w, y + h], radius=r, fill=color)


def build_page_content(card_rgb, tint, back):
    """在卡片 RGB 上画页面内容（4096 坐标系，页面局部坐标 x4）。"""
    d = ImageDraw.Draw(card_rgb)
    W4, H4 = card_rgb.size
    left, right = 46.0, PAGE_W - 46.0

    # 后页露出的基本都是页边，只保留干净浅紫纸面；内容全部画在前页
    if not back:
        # 标题 / 副标题 / 分隔线
        draw_bar(d, px(left), px(66), px(208), px(16), INK_TITLE, radius=px(8))
        draw_bar(d, px(left), px(96), px(100), px(8), INK_META)
        d.rounded_rectangle(
            [px(left), px(124), px(right), px(126)],
            radius=px(1),
            fill=(226, 228, 238),
        )

        # 正文文字线
        body_widths = [300, 268, 290, 246, 300, 232, 284, 198, 300, 214, 160]
        line_h = 9.0
        step = 29.0
        y0 = 152.0
        line_ys = []
        for i, w in enumerate(body_widths):
            y = y0 + i * step
            line_ys.append(y)
            draw_bar(d, px(left), px(y), px(w), px(line_h), INK_BODY)

        # 黄色荧光笔笔触：盖住第 4 行正文
        hl_i = 3
        hl_y = line_ys[hl_i]
        x0, x1 = left - 10.0, left + 288.0
        cy = hl_y + line_h / 2.0
        mh = 26.0
        tilt = math.tan(math.radians(1.1)) * (x1 - x0) / 2.0
        mask = Image.new("L", (W4, H4), 0)
        dm = ImageDraw.Draw(mask)
        pts = [
            (px(x0), px(cy - tilt - mh / 2.0)),
            (px(x1), px(cy + tilt - mh / 2.0)),
            (px(x1), px(cy + tilt + mh / 2.0)),
            (px(x0), px(cy - tilt + mh / 2.0)),
        ]
        dm.polygon(pts, fill=255)
        cap = px(mh / 2.0)
        for cx, cyy in ((x0, cy - tilt), (x1, cy + tilt)):
            dm.ellipse(
                [px(cx) - cap, px(cyy) - cap, px(cx) + cap, px(cyy) + cap], fill=255
            )
        alpha = mask.point(lambda v: int(v * 236 / 255))
        card_rgb.paste(
            marker_gradient(W4, H4, HIGHLIGHT_LEFT, HIGHLIGHT_RIGHT), (0, 0), alpha
        )

    # 纸张内侧描边：让白色卡片和背后卡片之间有清晰边界
    border = tuple(
        int(round(a * 0.86 + b * 0.14)) for a, b in zip(tint, (70, 70, 105))
    )
    d.rounded_rectangle(
        [0, 0, W4 - 1, H4 - 1],
        radius=px(PAGE_RADIUS),
        outline=border,
        width=max(1, px(1.0)),
    )


def build_page(angle, center, paper_top, paper_bottom, back):
    W4, H4 = px(PAGE_W), px(PAGE_H)
    paper = make_paper(W4, H4, paper_top, paper_bottom, back)
    build_page_content(paper, paper_bottom, back)

    mask = Image.new("L", (W4, H4), 0)
    ImageDraw.Draw(mask).rounded_rectangle(
        [0, 0, W4 - 1, H4 - 1], radius=px(PAGE_RADIUS), fill=255
    )

    paper_mid = tuple(
        int(round((a + b) / 2.0)) for a, b in zip(paper_top, paper_bottom)
    )
    rot_rgb = paper.rotate(
        angle, resample=Image.Resampling.BICUBIC, expand=True, fillcolor=paper_mid
    )
    rot_mask = mask.rotate(
        angle, resample=Image.Resampling.BICUBIC, expand=True, fillcolor=0
    )
    rot = rot_rgb.convert("RGBA")
    rot.putalpha(rot_mask)

    pos = (
        int(round(center[0] * SS - rot.width / 2.0)),
        int(round(center[1] * SS - rot.height / 2.0)),
    )
    return rot, pos


def make_shadow(card, blur, alpha):
    a = card.getchannel("A").filter(ImageFilter.GaussianBlur(blur * SS))
    a = a.point(lambda v: int(v * alpha / 255))
    sh = Image.new("RGBA", card.size, SHADOW_COLOR + (0,))
    sh.putalpha(a)
    return sh


def composite(base, layer, pos):
    canvas = Image.new("RGBA", base.size, (0, 0, 0, 0))
    canvas.paste(layer, pos)
    return Image.alpha_composite(base, canvas)


# ---------------------------------------------------------------------------
# 整体绘制
# ---------------------------------------------------------------------------
def render_master():
    base = build_background()

    back_card, back_pos = build_page(
        BACK_ANGLE, BACK_CENTER, PAPER_BACK_TOP, PAPER_BACK_BOTTOM, back=True
    )
    front_card, front_pos = build_page(
        FRONT_ANGLE, FRONT_CENTER, PAPER_FRONT_TOP, PAPER_FRONT_BOTTOM, back=False
    )

    # 后页阴影：远影 + 近影（光源在左上，影子落向右下）
    for blur, alpha, dx, dy in ((25.0, 46, 4, 13), (5.5, 44, 2, 4)):
        sh = make_shadow(back_card, blur, alpha)
        base = composite(
            base, sh, (back_pos[0] + px(dx), back_pos[1] + px(dy))
        )
    base = composite(base, back_card, back_pos)

    # 前页阴影
    for blur, alpha, dx, dy in ((27.0, 62, 6, 18), (5.5, 52, 2, 5)):
        sh = make_shadow(front_card, blur, alpha)
        base = composite(
            base, sh, (front_pos[0] + px(dx), front_pos[1] + px(dy))
        )
    base = composite(base, front_card, front_pos)

    master = base.resize((BASE, BASE), Image.Resampling.LANCZOS)
    return polish(master)


def polish(img):
    """1024 分辨率上的收尾：暗角、顶部内高光、squircle alpha。"""
    cov, F = squircle_maps()
    cov_in, _ = squircle_maps(inset=SQUIRCLE_INSET)
    ring = np.clip(cov - cov_in, 0.0, 1.0)

    yy = np.arange(BASE, dtype=np.float32)[:, None]
    top_fade = np.clip(1.0 - (yy - MARGIN) / (SIDE * 0.62), 0.0, 1.0) ** 1.5
    bottom_fade = np.clip(
        1.0 - (BASE - MARGIN - yy) / (SIDE * 0.45), 0.0, 1.0
    ) ** 1.5

    arr = np.asarray(img).astype(np.float32)

    # 边缘轻微压暗，增加体积感
    edge = np.clip(1.0 + F, 0.0, 1.0)
    vignette = 0.06 * np.power(edge, 2.4)
    arr[..., :3] *= (1.0 - vignette[..., None])

    # 顶部内高光（沿 squircle 边缘的一圈很淡的反光）
    rim = 0.008 * ring + 0.075 * ring * top_fade
    arr[..., :3] += (255.0 - arr[..., :3]) * rim[..., None]

    # 底部内边缘极淡阴影
    dark = 0.03 * ring * bottom_fade
    arr[..., :3] *= (1.0 - dark[..., None])

    # squircle 之外完全透明
    arr[..., 3] *= cov

    return Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8), "RGBA")


# ---------------------------------------------------------------------------
# 输出：icon.png + iconset + icon.icns
# ---------------------------------------------------------------------------
ICONSET_ITEMS = [
    ("icon_16x16.png", 16),
    ("icon_16x16@2x.png", 32),
    ("icon_32x32.png", 32),
    ("icon_32x32@2x.png", 64),
    ("icon_128x128.png", 128),
    ("icon_128x128@2x.png", 256),
    ("icon_256x256.png", 256),
    ("icon_256x256@2x.png", 512),
    ("icon_512x512.png", 512),
    ("icon_512x512@2x.png", 1024),
]


def write_iconset(master):
    iconset = BUILD_DIR / "icon.iconset"
    if iconset.exists():
        shutil.rmtree(iconset)
    iconset.mkdir(parents=True)
    for name, size in ICONSET_ITEMS:
        if size == BASE:
            im = master.copy()
        else:
            im = master.resize((size, size), Image.Resampling.LANCZOS)
            im = apply_squircle_alpha(im, size)
        im.save(iconset / name, format="PNG")
    return iconset


def build_icns(iconset):
    icns = BUILD_DIR / "icon.icns"
    if icns.exists():
        icns.unlink()
    subprocess.run(
        ["iconutil", "-c", "icns", str(iconset), "-o", str(icns)], check=True
    )
    return icns


def verify(icon_png, icns, iconset):
    print("== 生成结果 ==")
    print(f"  {icon_png}  {icon_png.stat().st_size / 1024:.1f} KiB")
    print(f"  {icns}  {icns.stat().st_size / 1024:.1f} KiB")
    im = Image.open(icon_png)
    print(f"  icon.png: {im.size[0]}x{im.size[1]} {im.mode}")
    a = np.asarray(im)[..., 3]
    ys, xs = np.nonzero(a > 8)
    print(
        "  alpha 边界: "
        f"x={xs.min()}..{xs.max()} y={ys.min()}..{ys.max()} "
        f"(左/上边距 {xs.min()} / {ys.min()})"
    )
    corners = [int(a[0, 0]), int(a[0, -1]), int(a[-1, 0]), int(a[-1, -1])]
    print(f"  四角 alpha: {corners}（应为 0）")
    print(
        "  iconset: "
        + ", ".join(
            f"{name}={Image.open(iconset / name).size[0]}"
            for name, _ in ICONSET_ITEMS
        )
    )


def main():
    master = render_master()
    icon_png = BUILD_DIR / "icon.png"
    master.save(icon_png, format="PNG")

    iconset = write_iconset(master)
    icns = build_icns(iconset)
    verify(icon_png, icns, iconset)
    print("done.")


if __name__ == "__main__":
    sys.exit(main())