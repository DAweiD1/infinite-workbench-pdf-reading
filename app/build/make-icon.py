#!/usr/bin/env python3
"""用 Pillow、NumPy 和 macOS iconutil 生成 icon.png 与 icon.icns。"""

import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

BUILD_DIR = Path(__file__).resolve().parent
SIZE = 1024
SCALE = 4
GRID_Y, GRID_X = np.ogrid[:SIZE, :SIZE]
ICONSET = {
    'icon_16x16.png': 16,
    'icon_16x16@2x.png': 32,
    'icon_32x32.png': 32,
    'icon_32x32@2x.png': 64,
    'icon_128x128.png': 128,
    'icon_128x128@2x.png': 256,
    'icon_256x256.png': 256,
    'icon_256x256@2x.png': 512,
    'icon_512x512.png': 512,
    'icon_512x512@2x.png': 1024,
}


def gradient(start, end, weight):
    rgb = np.array(start) + (np.array(end) - start) * weight[..., None]
    return Image.fromarray(np.uint8(np.clip(rgb, 0, 255))).convert('RGBA')


def canvas():
    weight = (0.25 * GRID_X + 0.75 * GRID_Y - 190) / 750
    tile = gradient((255, 255, 255), (249, 238, 240), weight)
    dots = Image.new('RGBA', tile.size)
    draw = ImageDraw.Draw(dots)
    for x in range(177, 871, 48):
        for y in range(177, 871, 48):
            draw.ellipse((x - 2, y - 2, x + 2, y + 2), fill=(175, 115, 125, 51))
    tile.alpha_composite(dots)

    dx = np.abs(GRID_X - 511.5) / 413
    dy = np.abs(GRID_Y - 511.5) / 413
    edge = dx**5 + dy**5
    rim = Image.new('RGBA', tile.size, (211, 183, 191))
    rim.putalpha(Image.fromarray(np.uint8(np.clip((edge - 0.957) / 0.043, 0, 1) * 122)))
    tile.alpha_composite(rim)
    tile.putalpha(Image.fromarray(np.uint8(np.clip((1 - edge) * 92 + 0.5, 0, 1) * 255)))
    return tile


def draw_connections(tile):
    paths = [
        [(414, 367), (461, 367), (490, 399), (490, 621), (446, 662)],
        [(490, 509), (550, 509)],
    ]
    traces = Image.new('RGBA', (SIZE * SCALE, SIZE * SCALE))
    draw = ImageDraw.Draw(traces)
    for path in paths:
        draw.line([(x * SCALE, y * SCALE) for x, y in path],
                  fill=(190, 102, 116, 175), width=19 * SCALE, joint='curve')
    tile.alpha_composite(traces.resize(tile.size, Image.Resampling.LANCZOS))


def draw_pdf(tile, position, size, colors, *, highlighted=False):
    width, height = size
    w, h = width * SCALE, height * SCALE
    fold = round(w * 0.30)
    mask = Image.new('L', (w, h))
    draw = ImageDraw.Draw(mask)
    draw.rounded_rectangle((0, 0, w - 1, h - 1), round(w * 0.14), fill=255)
    draw.polygon([(w - fold, 0), (w, 0), (w, fold)], fill=0)
    alpha = mask.resize(size, Image.Resampling.LANCZOS)

    yy, xx = np.ogrid[:h, :w]
    body = gradient(*colors, (0.24 * xx / w + 0.76 * yy / h))
    draw = ImageDraw.Draw(body)
    draw.polygon([(w - fold, 0), (w, fold), (w - fold + round(w * .07), fold),
                  (w - fold, fold - round(w * .07))], fill=(255, 167, 169))

    rows = [(0.39, 0.42), (0.55, 0.65), (0.70, 0.50)]
    for index, (top, length) in enumerate(rows):
        x, y = round(w * .18), round(h * top)
        bar = round(h * (.085 if highlighted and index == 1 else .060))
        color = (255, 226, 173) if highlighted and index == 1 else (255, 235, 234)
        draw.rounded_rectangle((x, y, x + round(w * length), y + bar), bar // 2, fill=color)
    body.putalpha(mask)

    shadow = Image.new('RGBA', (width + 64, height + 64), (106, 20, 41))
    shade = Image.new('L', shadow.size)
    shade.paste(alpha, (32, 32))
    shadow.putalpha(shade.filter(ImageFilter.GaussianBlur(11)).point(lambda a: round(a * .23)))
    tile.alpha_composite(shadow, (position[0] - 32, position[1] - 22))
    tile.alpha_composite(body.resize(size, Image.Resampling.LANCZOS), position)


def render():
    tile = canvas()
    draw_connections(tile)
    draw_pdf(tile, (211, 235), (218, 269), ((246, 113, 116), (210, 66, 84)))
    draw_pdf(tile, (239, 534), (218, 269), ((233, 90, 102), (174, 42, 66)))
    draw_pdf(tile, (527, 327), (284, 363), ((250, 80, 78), (190, 26, 49)), highlighted=True)
    return tile


def main():
    master = render()
    assert master.mode == 'RGBA' and master.size == (SIZE, SIZE)
    assert master.getpixel((0, 0))[3] == 0 and master.getpixel((SIZE // 2, SIZE // 2))[3] == 255
    with TemporaryDirectory() as directory:
        stage = Path(directory)
        iconset = stage / 'icon.iconset'
        iconset.mkdir()
        for name, side in ICONSET.items():
            master.resize((side, side), Image.Resampling.LANCZOS).save(iconset / name)
        subprocess.run(['iconutil', '-c', 'icns', str(iconset), '-o', str(stage / 'icon.icns')], check=True)
        (BUILD_DIR / 'icon.icns').write_bytes((stage / 'icon.icns').read_bytes())
    master.save(BUILD_DIR / 'icon.png')


if __name__ == '__main__':
    main()
