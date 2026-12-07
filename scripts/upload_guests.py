"""Upload a guest CSV to the seating finder.

    ADMIN_TOKEN=... uv run scripts/upload_guests.py guests.csv \
        --event smith-jones-2027 --name "Main list" --url https://seats.example.com
"""

# /// script
# requires-python = ">=3.12"
# dependencies = ["httpx", "typer"]
# ///

from __future__ import annotations

import os
from pathlib import Path

import httpx
import typer

app = typer.Typer(add_completion=False)


@app.command()
def upload(
    csv_path: Path = typer.Argument(..., exists=True, readable=True),
    event: str = typer.Option(..., help="Event slug, must match the QR URL"),
    name: str = typer.Option(..., help="Name for this guest list; unique within the event"),
    url: str = typer.Option("http://localhost:8787", help="Worker base URL"),
) -> None:
    """POST the CSV to /api/admin/upload and print the result or validation errors."""
    token = os.environ.get("ADMIN_TOKEN")
    if not token:
        typer.secho("ADMIN_TOKEN is not set in the environment", fg="red", err=True)
        raise typer.Exit(2)

    res = httpx.post(
        f"{url.rstrip('/')}/api/admin/upload",
        params={"e": event, "name": name},
        content=csv_path.read_text("utf-8-sig").encode("utf-8"),
        headers={"authorization": f"Bearer {token}", "content-type": "text/csv"},
        timeout=30,
    )
    try:
        body = res.json()
    except ValueError:
        typer.secho(f"HTTP {res.status_code}: {res.text[:500]}", fg="red", err=True)
        raise typer.Exit(1)

    if res.is_success:
        typer.secho(
            f"Loaded {body['count']} guests across {body['tables']} tables into '{body['name']}' for '{body['event']}'",
            fg="green",
        )
        typer.echo(f"Guest link (put this in the QR): {body['guest_url']}")
        return

    typer.secho(body.get("error", f"HTTP {res.status_code}"), fg="red", err=True)
    for line in body.get("details", []):
        typer.echo(f"  - {line}", err=True)
    raise typer.Exit(1)


if __name__ == "__main__":
    app()
