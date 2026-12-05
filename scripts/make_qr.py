"""Generate a print-ready QR code for the venue signage.

    uv run scripts/make_qr.py "https://seats.example.com/?e=smith-jones-2027" -o qr.svg
"""

# /// script
# requires-python = ">=3.12"
# dependencies = ["qrcode[pil]", "typer"]
# ///

from __future__ import annotations

from pathlib import Path

import qrcode
import qrcode.image.svg
import typer
from qrcode.constants import ERROR_CORRECT_Q

app = typer.Typer(add_completion=False)


@app.command()
def make_qr(
    url: str,
    out: Path = typer.Option(Path("qr.svg"), "-o", help=".svg for print, .png for screens"),
) -> None:
    """Write a QR code for `url`.

    Q-level error correction survives glare and smudges on an easel sign.
    SVG scales cleanly to any print size.
    """
    qr = qrcode.QRCode(error_correction=ERROR_CORRECT_Q, border=4, box_size=20)
    qr.add_data(url)
    qr.make(fit=True)

    if out.suffix.lower() == ".svg":
        img = qr.make_image(image_factory=qrcode.image.svg.SvgPathImage)
    else:
        img = qr.make_image(fill_color="black", back_color="white")
    img.save(str(out))
    typer.echo(f"Wrote {out} (QR version {qr.version}, {url})")


if __name__ == "__main__":
    app()
