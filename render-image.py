#!/usr/bin/env python3
"""
render-image.py — render gambar captcha ke terminal sebagai blok ANSI berwarna
dan/atau sebagai grid bernomor untuk dipilih user.

Dipakai captcha.js. Input: file gambar + mode.
Output: teks ANSI ke stdout (truecolor) dengan label grid.

Mode:
  full  -> render seluruh gambar
  grid  -> render gambar yang sudah dipotong NxN, tiap sel diberi nomor besar

Pemakaian:
  render-image.py <file> [rows] [cols] [--no-color]
"""
import sys
from PIL import Image

# Blok dua-vertikal: satu karakter = 2 piksel vertikal
UPPER = "▀"
LOWER = "▄"

RESET = "\x1b[0m"


def fg(r, g, b):
    return f"\x1b[38;2;{r};{g};{b}m"


def bg(r, g, b):
    return f"\x1b[48;2;{r};{g};{b}m"


def render(img, width, color=True):
    """Render PIL image ke blok ANSI, tinggi efektif = tinggi/2."""
    w, h = img.size
    if w > width:
        ratio = width / w
        img = img.resize((width, max(1, int(h * ratio))), Image.LANCZOS)
    w, h = img.size
    if h % 2:
        img = img.crop((0, 0, w, h - 1))
        h -= 1
    px = img.load()
    lines = []
    for y in range(0, h, 2):
        parts = []
        for x in range(w):
            r1, g1, b1 = px[x, y][:3]
            r2, g2, b2 = px[x, y + 1][:3]
            if color:
                parts.append(f"{fg(r1, g1, b1)}{bg(r2, g2, b2)}{UPPER}")
            else:
                # ASCII: pakai ramp supaya detail tipis tetap terlihat
                lum = (0.299 * r1 + 0.587 * g1 + 0.114 * b1
                       + 0.299 * r2 + 0.587 * g2 + 0.114 * b2) / 2
                ramp = " .:-=+*#%@"
                idx = int((255 - lum) / 255 * (len(ramp) - 1))
                parts.append(ramp[idx])
        if color:
            parts.append(RESET)
        lines.append("".join(parts))
    return "\n".join(lines)


def numbered_grid(img, rows, cols, color=True, cell_width=22):
    """
    Potong gambar jadi rows x cols, render tiap sel dengan nomor besar
    di kiri-atas. Nomor urut baris-mayor (1..rows*cols).
    """
    w, h = img.size
    cw, ch = w / cols, h / rows
    out = []
    n = 1
    for r in range(rows):
        block_lines = []
        for c in range(cols):
            cell = img.crop((int(c * cw), int(r * ch),
                             int((c + 1) * cw), int((r + 1) * ch)))
            # render sel lebih kecil agar muat berdampingan
            cell_txt = render(cell, cell_width, color).split("\n")
            label = f"[{n}]"
            # label harus ditulis UTUH di depan, jangan memotong escape ANSI
            if cell_txt:
                cell_txt[0] = label + " " + cell_txt[0]
            block_lines.append(cell_txt)
            n += 1
        # gabungkan sel secara horizontal per baris
        height = max(len(b) for b in block_lines)
        for i in range(height):
            row_parts = []
            for b in block_lines:
                row_parts.append(b[i] if i < len(b) else "")
            out.append(" ".join(row_parts))
        out.append("")  # jarak antar baris grid
    return "\n".join(out)


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    flags = {a for a in sys.argv[1:] if a.startswith("--")}
    if not args:
        print("usage: render-image.py <file> [rows] [cols]", file=sys.stderr)
        sys.exit(2)

    path = args[0]
    rows = int(args[1]) if len(args) > 1 else 0
    cols = int(args[2]) if len(args) > 2 else 0
    color = "--no-color" not in flags

    img = Image.open(path).convert("RGB")

    if rows > 0 and cols > 0:
        print(numbered_grid(img, rows, cols, color))
    else:
        print(render(img, 78, color))


if __name__ == "__main__":
    main()
