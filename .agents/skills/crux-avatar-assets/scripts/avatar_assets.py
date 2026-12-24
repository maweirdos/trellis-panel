"""Export and inspect Crux avatars with clean alpha across Light, Dark, and Midnight."""

import argparse
from collections import deque
from io import BytesIO
from pathlib import Path
import re

from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont, ImageOps

CANVAS_SIZE = (256, 256)
SUBJECT_SIZE = {"user": (238, 240), "agent": (236, 236)}
WEBP_NAME = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*\.webp")
PREVIEW_THEMES = (
    ("Light", "#f2f4f7", "#14171f"),
    ("Dark", "#151518", "#eff0f4"),
    ("Midnight", "#131925", "#f1f4fa"),
)


def validate_webp_name(path):
    if not WEBP_NAME.fullmatch(path.name):
        raise ValueError(f"Use a lowercase, hyphenated .webp name: {path.name}")
    return path


def check_webp(source):
    with Image.open(source) as image:
        if image.format != "WEBP" or image.mode != "RGBA" or image.size != CANVAS_SIZE:
            raise ValueError("Expected a 256 × 256 RGBA WebP.")
        alpha = image.getchannel("A")
        if alpha.getextrema() != (0, 255):
            raise ValueError("Expected actual transparent and fully opaque pixels.")
        for corner in ((0, 0), (0, 255), (255, 0), (255, 255)):
            if alpha.getpixel(corner) != 0:
                raise ValueError("All four corners must be transparent.")
        return image.copy()


def write_output(path, encoded, overwrite=False):
    mode = "wb" if overwrite else "xb"
    with path.open(mode) as output:
        output.write(encoded.getbuffer())


def remove_solid_white_background(image, threshold=244, feather=18):
    """Extract clean alpha from a pure solid white backdrop via corner flood-fill + edge de-fringe."""
    rgba = image.convert("RGBA")
    width, height = rgba.size
    pixels = rgba.load()

    def is_bg_candidate(r, g, b):
        return min(r, g, b) >= threshold and (max(r, g, b) - min(r, g, b)) <= 10

    visited = bytearray(width * height)
    queue = deque()
    for x in range(width):
        for y in (0, height - 1):
            idx = y * width + x
            if not visited[idx]:
                r, g, b, _ = pixels[x, y]
                if is_bg_candidate(r, g, b):
                    visited[idx] = 1
                    queue.append((x, y))
    for y in range(height):
        for x in (0, width - 1):
            idx = y * width + x
            if not visited[idx]:
                r, g, b, _ = pixels[x, y]
                if is_bg_candidate(r, g, b):
                    visited[idx] = 1
                    queue.append((x, y))

    while queue:
        cx, cy = queue.popleft()
        pixels[cx, cy] = (0, 0, 0, 0)
        for nx, ny in ((cx - 1, cy), (cx + 1, cy), (cx, cy - 1), (cx, cy + 1)):
            if 0 <= nx < width and 0 <= ny < height:
                idx = ny * width + nx
                if not visited[idx]:
                    r, g, b, _ = pixels[nx, ny]
                    if is_bg_candidate(r, g, b):
                        visited[idx] = 1
                        queue.append((nx, ny))

    # Also clear enclosed pure-white holes (e.g. inside orbital rings or arches) without touching highlights.
    hole_seen = bytearray(width * height)
    min_hole_area = max(36, (width * height) // 16000)
    for y in range(1, height - 1):
        for x in range(1, width - 1):
            idx = y * width + x
            if visited[idx] or hole_seen[idx]:
                continue
            r, g, b, _ = pixels[x, y]
            if min(r, g, b) < 248 or (max(r, g, b) - min(r, g, b)) > 8:
                continue
            comp = []
            q = deque([(x, y)])
            hole_seen[idx] = 1
            pure_white_count = 0
            while q:
                cx, cy = q.popleft()
                comp.append((cx, cy))
                cr, cg, cb, _ = pixels[cx, cy]
                if min(cr, cg, cb) >= 253 and (max(cr, cg, cb) - min(cr, cg, cb)) <= 2:
                    pure_white_count += 1
                for nx, ny in ((cx - 1, cy), (cx + 1, cy), (cx, cy - 1), (cx, cy + 1)):
                    if 0 <= nx < width and 0 <= ny < height:
                        nidx = ny * width + nx
                        if not visited[nidx] and not hole_seen[nidx]:
                            nr, ng, nb, _ = pixels[nx, ny]
                            if is_bg_candidate(nr, ng, nb):
                                hole_seen[nidx] = 1
                                q.append((nx, ny))
            if len(comp) >= min_hole_area and pure_white_count >= len(comp) * 0.65:
                for cx, cy in comp:
                    visited[cy * width + cx] = 1
                    pixels[cx, cy] = (0, 0, 0, 0)

    # Softly de-fringe immediate 2px boundary against white matte so dark themes never show a white halo.
    soft_floor = max(0, threshold - feather)
    boundary = set()
    for y in range(height):
        for x in range(width):
            if visited[y * width + x]:
                continue
            for nx, ny in ((x - 1, y), (x + 1, y), (x, y - 1), (x, y + 1)):
                if 0 <= nx < width and 0 <= ny < height and visited[ny * width + nx]:
                    boundary.add((x, y))
                    break

    expanded = set(boundary)
    for x, y in boundary:
        for nx, ny in ((x - 1, y), (x + 1, y), (x, y - 1), (x, y + 1)):
            if 0 <= nx < width and 0 <= ny < height and not visited[ny * width + nx]:
                expanded.add((nx, ny))

    for x, y in expanded:
        r, g, b, a = pixels[x, y]
        if a == 0:
            continue
        low = min(r, g, b)
        chroma = max(r, g, b) - low
        if low >= soft_floor and chroma <= 16:
            new_alpha = int(round(255 * (threshold - low) / max(1, threshold - soft_floor)))
            new_alpha = max(0, min(255, new_alpha))
            if new_alpha == 0:
                pixels[x, y] = (0, 0, 0, 0)
            else:
                inv = new_alpha / 255.0
                ur = max(0, min(255, int(round((r - 255.0 * (1.0 - inv)) / inv))))
                ug = max(0, min(255, int(round((g - 255.0 * (1.0 - inv)) / inv))))
                ub = max(0, min(255, int(round((b - 255.0 * (1.0 - inv)) / inv))))
                pixels[x, y] = (ur, ug, ub, new_alpha)
    return rgba


def export_avatar(source, output, kind, matte_white=False, overwrite=False):
    validate_webp_name(output)
    with Image.open(source) as raster:
        original = ImageOps.exif_transpose(raster).convert("RGBA")
    alpha = original.getchannel("A")
    if matte_white and alpha.getextrema() == (255, 255):
        original = remove_solid_white_background(original)
        alpha = original.getchannel("A")
    if alpha.getextrema() != (0, 255):
        raise ValueError(f"Source needs true alpha and an opaque subject: {source}")
    # Ignore faint edge bleed when measuring the subject. Resize the original RGBA pixels.
    bounds = alpha.point(lambda value: 255 if value > 20 else 0).getbbox()
    if bounds is None:
        raise ValueError(f"No opaque subject found after alpha extraction: {source}")
    subject = ImageOps.contain(original.crop(bounds), SUBJECT_SIZE[kind], Image.Resampling.LANCZOS)
    if kind == "agent":
        # Gentle RGB-only optical clarity sharpen preserves smooth alpha while keeping 16-20px details crisp.
        r, g, b, a = subject.split()
        rgb = Image.merge("RGB", (r, g, b)).filter(ImageFilter.UnsharpMask(radius=1.1, percent=68, threshold=2))
        subject = Image.merge("RGBA", (*rgb.split(), a))
    avatar = Image.new("RGBA", CANVAS_SIZE)
    avatar.paste(subject, tuple((side - dimension) // 2 for side, dimension in zip(CANVAS_SIZE, subject.size)))
    encoded = BytesIO()
    avatar.save(encoded, format="WEBP", quality=91, method=6, exact=True)
    encoded.seek(0)
    check_webp(encoded)
    write_output(output, encoded, overwrite=overwrite)


def small_preview(image, circle, size=24):
    if circle:
        mask = Image.new("L", CANVAS_SIZE)
        ImageDraw.Draw(mask).ellipse((0, 0, 255, 255), fill=255)
        image = image.copy()
        image.putalpha(ImageChops.multiply(image.getchannel("A"), mask))
    return image.resize((size, size), Image.Resampling.LANCZOS)


def create_preview(paths, output, circle, overwrite=False):
    if output.suffix.lower() != ".png":
        raise ValueError("Preview output must be a .png file.")
    originals = [(validate_webp_name(path).stem, check_webp(path)) for path in paths]
    font = ImageFont.load_default()
    max_columns = 8
    rows = (len(originals) + max_columns - 1) // max_columns
    columns = (len(originals) + rows - 1) // rows
    cell_width = max(144, round(max(font.getlength(label) for label, _ in originals)) + 28)
    row_height = 144
    panel_height = 30 + row_height * rows
    page = Image.new("RGBA", (columns * cell_width, len(PREVIEW_THEMES) * panel_height))
    draw = ImageDraw.Draw(page)
    for panel_index, (theme, background, text) in enumerate(PREVIEW_THEMES):
        panel_top = panel_index * panel_height
        draw.rectangle((0, panel_top, page.width, panel_top + panel_height - 1), fill=background)
        draw.text((12, panel_top + 9), f"{theme}  (88px / 24px / 16px)", fill=text, font=font)
        for index, (name, image) in enumerate(originals):
            center = cell_width * (index % columns) + cell_width // 2
            top = panel_top + 26 + row_height * (index // columns)
            page.alpha_composite(image.resize((88, 88), Image.Resampling.LANCZOS), (center - 44, top))
            draw.text((center, top + 90), name, fill=text, font=font, anchor="mt")
            page.alpha_composite(small_preview(image, circle, 24), (center - 22, top + 108))
            page.alpha_composite(small_preview(image, circle, 16), (center + 10, top + 112))
    encoded = BytesIO()
    page.convert("RGB").save(encoded, format="PNG")
    write_output(output, encoded, overwrite=overwrite)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    export = commands.add_parser("export", help="Fit a transparent or pure-white source into a 256 px WebP")
    export.add_argument("--kind", choices=SUBJECT_SIZE, required=True)
    export.add_argument("--matte-white", action="store_true", help="Extract alpha from a uniform pure #FFFFFF backdrop")
    export.add_argument("--overwrite", action="store_true", help="Allow overwriting an existing output file")
    export.add_argument("source", type=Path)
    export.add_argument("output", type=Path)
    verify = commands.add_parser("verify", help="Check names, size, and alpha")
    verify.add_argument("inputs", nargs="+", type=Path)
    preview = commands.add_parser("preview", help="Place avatars on Light, Dark, and Midnight panels")
    preview.add_argument("--circle", action="store_true", help="Crop small thumbnails to circles")
    preview.add_argument("--overwrite", action="store_true", help="Allow overwriting an existing preview file")
    preview.add_argument("output", type=Path)
    preview.add_argument("inputs", nargs="+", type=Path)
    args = parser.parse_args()
    try:
        if args.command == "export":
            export_avatar(args.source, args.output, args.kind, matte_white=args.matte_white, overwrite=args.overwrite)
            print(args.output)
        elif args.command == "verify":
            for path in args.inputs:
                check_webp(validate_webp_name(path))
                print(f"OK {path}")
        else:
            create_preview(args.inputs, args.output, args.circle, overwrite=args.overwrite)
            print(args.output)
    except (OSError, ValueError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
