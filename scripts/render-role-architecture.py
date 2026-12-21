#!/usr/bin/env python3
"""P74-S10 R31：把 gen-role-architecture.mjs 导出的布局 JSON 画成 PNG。

- 只读布局 JSON、只写指定 PNG；不联网、不读配置/数据、不碰真实运行态。
- 布局与文字坐标全部由 JS 生成器计算（SVG 与 PNG 共用同一份 primitives），
  本脚本只做光栅化：PIL 2x 超采样后 LANCZOS 缩回，字体用本机微软雅黑。
- 用法：python scripts/render-role-architecture.py <layout.json> <out.png>
"""
import json
import os
import sys

from PIL import Image, ImageDraw, ImageFont

REGULAR_CANDIDATES = [
    "C:/Windows/Fonts/msyh.ttc",
    "C:/Windows/Fonts/simhei.ttf",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/System/Library/Fonts/PingFang.ttc",
]
BOLD_CANDIDATES = [
    "C:/Windows/Fonts/msyhbd.ttc",
    "C:/Windows/Fonts/simhei.ttf",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
    "/System/Library/Fonts/PingFang.ttc",
]


def pick_font(candidates):
    for candidate in candidates:
        if os.path.exists(candidate):
            return candidate
    raise SystemExit("找不到可用的中文字体（需要 msyh/simhei/Noto CJK 之一）")


def hex_rgb(value):
    value = str(value or "#000000").lstrip("#")
    if len(value) == 3:
        value = "".join(ch * 2 for ch in value)
    return tuple(int(value[i:i + 2], 16) for i in (0, 2, 4))


def main():
    if len(sys.argv) != 3:
        raise SystemExit("用法：render-role-architecture.py <layout.json> <out.png>")
    src, out = sys.argv[1], sys.argv[2]
    with open(src, "r", encoding="utf-8") as handle:
        layout = json.load(handle)
    width, height = int(layout["width"]), int(layout["height"])
    scale = 2
    img = Image.new("RGB", (width * scale, height * scale), hex_rgb(layout.get("bg", "#f2f5f9")))
    draw = ImageDraw.Draw(img)

    regular = pick_font(REGULAR_CANDIDATES)
    bold = pick_font(BOLD_CANDIDATES)
    cache = {}

    def font_for(size, is_bold):
        key = (int(size), bool(is_bold))
        if key not in cache:
            cache[key] = ImageFont.truetype(bold if is_bold else regular, int(size) * scale)
        return cache[key]

    for prim in layout["primitives"]:
        kind = prim["type"]
        if kind == "rect":
            x, y, w, h = prim["x"], prim["y"], prim["w"], prim["h"]
            box = [round(x * scale), round(y * scale), round((x + w) * scale), round((y + h) * scale)]
            radius = int(round(prim.get("radius", 0) * scale))
            fill = hex_rgb(prim["fill"]) if prim.get("fill") else None
            outline = hex_rgb(prim["stroke"]) if prim.get("stroke") else None
            line_width = max(1, int(round(prim.get("strokeWidth", 1) * scale)))
            if radius > 0:
                draw.rounded_rectangle(box, radius=radius, fill=fill, outline=outline, width=line_width)
            else:
                draw.rectangle(box, fill=fill, outline=outline, width=line_width)
        elif kind == "circle":
            cx, cy, r = prim["cx"], prim["cy"], prim["r"]
            box = [round((cx - r) * scale), round((cy - r) * scale), round((cx + r) * scale), round((cy + r) * scale)]
            fill = hex_rgb(prim["fill"]) if prim.get("fill") else None
            outline = hex_rgb(prim["stroke"]) if prim.get("stroke") else None
            draw.ellipse(box, fill=fill, outline=outline, width=max(1, int(round(prim.get("strokeWidth", 1) * scale))) if outline else 1)
        elif kind == "polyline":
            points = [(round(x * scale), round(y * scale)) for x, y in prim["points"]]
            draw.line(points, fill=hex_rgb(prim["stroke"]), width=max(1, int(round(prim.get("strokeWidth", 2) * scale))), joint="curve")
        elif kind == "polygon":
            points = [(round(x * scale), round(y * scale)) for x, y in prim["points"]]
            draw.polygon(points, fill=hex_rgb(prim["fill"]))
        elif kind == "text":
            fnt = font_for(prim["size"], prim.get("bold"))
            anchor = {"start": "ls", "middle": "ms", "end": "rs"}.get(prim.get("anchor", "start"), "ls")
            draw.text((round(prim["x"] * scale), round(prim["y"] * scale)), prim["text"], font=fnt,
                      fill=hex_rgb(prim["fill"]), anchor=anchor)
        else:
            raise SystemExit("未知图元：%s" % kind)

    img = img.resize((width, height), Image.LANCZOS)
    tmp = out + ".tmp"
    img.save(tmp, format="PNG", optimize=False)
    os.replace(tmp, out)
    print("PNG written: %s (%dx%d, %d bytes)" % (out, width, height, os.path.getsize(out)))


if __name__ == "__main__":
    main()
