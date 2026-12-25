"""Export and inspect Crux avatars with their original transparency."""

import argparse
from io import BytesIO
from pathlib import Path
import re

from PIL import Image, ImageChops, ImageDraw, ImageFont, ImageOps

CANVAS_SIZE = (256, 256)
SUBJECT_SIZE = {"user": (238, 240), "agent": (216, 216)}
WEBP_NAME = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*\.webp")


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


def write_new(path, encoded):
    with path.open("xb") as output:
        output.write(encoded.getbuffer())


def export_avatar(source, output, kind):
    validate_webp_name(output)
    with Image.open(source) as raster:
        original = ImageOps.exif_transpose(raster).convert("RGBA")
    alpha = original.getchannel("A")
    if alpha.getextrema() != (0, 255):
        raise ValueError(f"Source needs true alpha and an opaque subject: {source}")
    # Ignore faint edge bleed when measuring the subject. Resize the original RGBA pixels.
    bounds = alpha.point(lambda value: 255 if value > 20 else 0).getbbox()
    subject = ImageOps.contain(original.crop(bounds), SUBJECT_SIZE[kind], Image.Resampling.LANCZOS)
    avatar = Image.new("RGBA", CANVAS_SIZE)
    avatar.paste(subject, tuple((side - dimension) // 2 for side, dimension in zip(CANVAS_SIZE, subject.size)))
    encoded = BytesIO()
    avatar.save(encoded, format="WEBP", quality=91, method=6, exact=True)
    encoded.seek(0)
    check_webp(encoded)
    write_new(output, encoded)


def small_preview(image, circle):
    if circle:
        mask = Image.new("L", CANVAS_SIZE)
        ImageDraw.Draw(mask).ellipse((0, 0, 255, 255), fill=255)
        image = image.copy()
        image.putalpha(ImageChops.multiply(image.getchannel("A"), mask))
    return image.resize((24, 24), Image.Resampling.LANCZOS)


def create_preview(paths, output, circle):
    if output.suffix.lower() != ".png":
        raise ValueError("Preview output must be a .png file.")
    originals = [(validate_webp_name(path).stem, check_webp(path)) for path in paths]
    font = ImageFont.load_default()
    max_columns = 8
    rows = (len(originals) + max_columns - 1) // max_columns
    columns = (len(originals) + rows - 1) // rows
    cell_width = max(136, round(max(font.getlength(label) for label, _ in originals)) + 24)
    row_height = 136
    panel_height = 30 + row_height * rows
    page = Image.new("RGBA", (columns * cell_width, 2 * panel_height))
    draw = ImageDraw.Draw(page)
    for panel_index, (theme, background, text) in enumerate([
        ("Light", "#ffffff", "#222222"), ("Dark", "#242424", "#eeeeee")
    ]):
        panel_top = panel_index * panel_height
        draw.rectangle((0, panel_top, page.width, panel_top + panel_height - 1), fill=background)
        draw.text((12, panel_top + 9), theme, fill=text, font=font)
        for index, (name, image) in enumerate(originals):
            center = cell_width * (index % columns) + cell_width // 2
            top = panel_top + 25 + row_height * (index // columns)
            page.alpha_composite(image.resize((88, 88), Image.Resampling.LANCZOS), (center - 44, top))
            draw.text((center, top + 88), name, fill=text, font=font, anchor="mt")
            page.alpha_composite(small_preview(image, circle), (center - 12, top + 104))
    encoded = BytesIO()
    page.convert("RGB").save(encoded, format="PNG")
    write_new(output, encoded)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    export = commands.add_parser("export", help="Fit a transparent source into a 256 px WebP")
    export.add_argument("--kind", choices=SUBJECT_SIZE, required=True)
    export.add_argument("source", type=Path)
    export.add_argument("output", type=Path)
    verify = commands.add_parser("verify", help="Check names, size, and alpha")
    verify.add_argument("inputs", nargs="+", type=Path)
    preview = commands.add_parser("preview", help="Place avatars on light and dark panels")
    preview.add_argument("--circle", action="store_true", help="Crop the 24 px thumbnails to circles")
    preview.add_argument("output", type=Path)
    preview.add_argument("inputs", nargs="+", type=Path)
    args = parser.parse_args()
    try:
        if args.command == "export":
            export_avatar(args.source, args.output, args.kind)
            print(args.output)
        elif args.command == "verify":
            for path in args.inputs:
                check_webp(validate_webp_name(path))
                print(f"OK {path}")
        else:
            create_preview(args.inputs, args.output, args.circle)
            print(args.output)
    except (OSError, ValueError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
