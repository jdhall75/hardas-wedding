"""Wedding seating finder — Cloudflare Python Worker.

Routes
------
Guest routes need the event's guest token (from the QR URL), sent as the
X-Guest-Token header or ?token= query param:

GET  /api/search?e=<event>&q=<text>     -> autocomplete suggestions (JSON)
GET  /api/guest/<id>?e=<event>          -> single guest's seating (JSON)

Admin routes need Authorization: Bearer <ADMIN_TOKEN>:

POST /api/admin/upload?e=<event>        -> replace guest list from CSV; returns guest_url
GET  /api/admin/stats?e=<event>         -> counts + current guest_url
POST /api/admin/rotate-token?e=<event>  -> new guest token (old QR codes stop working)

Static files in ./public are served by the assets binding; only /api/* reaches
this Worker (see run_worker_first in wrangler.toml).
"""

from __future__ import annotations

import csv
import hmac
import io
import json
import re
import secrets
import string
import unicodedata
from dataclasses import asdict, dataclass
from urllib.parse import parse_qs, urlparse

from workers import Response, WorkerEntrypoint

try:  # Pyodide-only; absent when unit-testing helpers under CPython
    from pyodide.ffi import to_js
except ImportError:  # pragma: no cover
    def to_js(obj):  # type: ignore[no-redef]
        return obj

MIN_QUERY_LEN = 2
MAX_SUGGESTIONS = 8
MAX_QUERY_TOKENS = 4
MAX_UPLOAD_BYTES = 1_000_000
REQUIRED_CSV_COLUMNS = {"name", "table"}
EVENT_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")
GUEST_PATH_RE = re.compile(r"^/api/guest/(\d+)$")
TOKEN_LEN = 20                      # ~119 bits from [a-z0-9]: not guessable
TOKEN_ALPHABET = string.ascii_lowercase + string.digits


@dataclass(frozen=True, slots=True)
class Suggestion:
    """A single autocomplete hit. Kept small: this goes over venue cell data."""

    id: int
    name: str
    table: str


@dataclass(frozen=True, slots=True)
class GuestRow:
    """One parsed CSV row, ready for insert.

    seat/party are "" rather than None: Pyodide turns None into JS `undefined`,
    which D1's bind() rejects.
    """

    display_name: str
    search_key: str
    table_name: str
    seat: str = ""
    party: str = ""


# --------------------------------------------------------------------------- #
# Pure helpers (no Worker runtime needed; see tests/test_helpers.py)
# --------------------------------------------------------------------------- #

def normalize_name(raw: str) -> str:
    """Fold a name into its searchable form.

    "  Mary-Kate  O'Brien " -> "mary kate obrien"
    "José Núñez"            -> "jose nunez"

    Only letters, digits and single spaces survive, so the result is also safe
    to drop into a LIKE pattern (no % or _).
    """
    decomposed = unicodedata.normalize("NFKD", raw)
    no_marks = "".join(ch for ch in decomposed if not unicodedata.combining(ch))
    folded = no_marks.casefold()
    folded = re.sub(r"[-_/]", " ", folded)           # word separators -> space
    kept = "".join(ch for ch in folded if ch.isalnum() or ch.isspace())
    return " ".join(kept.split())


def normalize_event(raw: str | None) -> str | None:
    """Validate an event slug from the query string; None if invalid."""
    if not raw:
        return None
    slug = raw.strip().lower()
    return slug if EVENT_RE.match(slug) else None


def parse_guest_csv(text: str) -> tuple[list[GuestRow], list[str]]:
    """Parse an uploaded CSV into rows plus human-readable errors.

    Expected header (case-insensitive): name, table[, seat][, party]
    Also accepts "first name" + "last name" columns in place of "name".
    """
    text = text.lstrip("﻿")  # Excel BOM
    reader = csv.DictReader(io.StringIO(text))
    if not reader.fieldnames:
        return [], ["file is empty or has no header row"]

    reader.fieldnames = [(f or "").strip().lower() for f in reader.fieldnames]
    fields = set(reader.fieldnames)
    split_names = "name" not in fields and {"first name", "last name"} <= fields
    have = fields | ({"name"} if split_names else set())
    missing = REQUIRED_CSV_COLUMNS - have
    if missing:
        return [], [
            f"missing column(s): {', '.join(sorted(missing))} "
            f"(found: {', '.join(reader.fieldnames)})"
        ]

    rows: list[GuestRow] = []
    errors: list[str] = []
    seen: dict[str, int] = {}

    for line_no, rec in enumerate(reader, start=2):
        def get(key: str) -> str:
            return (rec.get(key) or "").strip()

        if split_names:
            name = " ".join(p for p in (get("first name"), get("last name")) if p)
        else:
            name = get("name")
        table = get("table")

        if not name and not table:
            continue  # blank line
        if not name:
            errors.append(f"line {line_no}: missing name")
            continue
        if not table:
            errors.append(f"line {line_no}: missing table for '{name}'")
            continue

        key = normalize_name(name)
        if not key:
            errors.append(f"line {line_no}: name '{name}' has no searchable characters")
            continue
        if key in seen:
            errors.append(
                f"line {line_no}: duplicate name '{name}' (first seen on line {seen[key]}); "
                "add a middle initial or suffix to tell them apart"
            )
            continue
        seen[key] = line_no

        rows.append(GuestRow(
            display_name=" ".join(name.split()),
            search_key=key,
            table_name=table,
            seat=get("seat"),
            party=get("party"),
        ))

    if not rows and not errors:
        errors.append("no guest rows found")
    return rows, errors


def build_search_sql(tokens: list[str]) -> tuple[str, list[str]]:
    """Build a query where every token prefix-matches some word of the name.

    "jo sm" matches "John Smith" and "Smith, Joanne" (any word order).
    Returns (sql, params) with ?1 reserved for the event.
    """
    clauses: list[str] = []
    params: list[str] = []
    for tok in tokens:
        a = len(params) + 2
        clauses.append(f"(search_key LIKE ?{a} OR search_key LIKE ?{a + 1})")
        params += [f"{tok}%", f"% {tok}%"]
    first_tok_idx = 2  # rank names that *start* with the first token higher
    sql = (
        "SELECT id, display_name, table_name FROM guests "
        f"WHERE event = ?1 AND {' AND '.join(clauses)} "
        f"ORDER BY (search_key LIKE ?{first_tok_idx}) DESC, display_name "
        f"LIMIT {MAX_SUGGESTIONS}"
    )
    return sql, params


def new_guest_token() -> str:
    """Random lowercase-alphanumeric token (case-insensitive-safe for QR + typing)."""
    return "".join(secrets.choice(TOKEN_ALPHABET) for _ in range(TOKEN_LEN))


def guest_url(origin: str, event: str, token: str) -> str:
    """The link that goes in the QR code."""
    return f"{origin}/?e={event}&token={token}"


def json_response(payload: object, status: int = 200) -> Response:
    """JSON Response with no-store caching (seating can change late)."""
    return Response(
        json.dumps(payload),
        status=status,
        headers={
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
        },
    )


def _py(obj):
    """Convert a JsProxy (D1 result) to Python; pass through if already Python."""
    if obj is None:
        return None
    to_py = getattr(obj, "to_py", None)
    return to_py() if callable(to_py) else obj


# --------------------------------------------------------------------------- #
# Worker
# --------------------------------------------------------------------------- #

class Default(WorkerEntrypoint):
    """Entry point. self.env.DB is the D1 binding, self.env.ADMIN_TOKEN the secret."""

    async def fetch(self, request) -> Response:
        """Route on method + path."""
        try:
            url = urlparse(request.url)
            params = parse_qs(url.query)
            path = url.path.rstrip("/") or "/"
            method = request.method.upper()

            event = normalize_event(
                (params.get("e") or [None])[0] or getattr(self.env, "DEFAULT_EVENT", None)
            )

            if not path.startswith("/api/"):
                return json_response({"error": "not found"}, 404)
            if event is None:
                return json_response({"error": "missing or invalid event (?e=)"}, 400)

            origin = f"{url.scheme}://{url.netloc}"

            # ---- guest routes (token-gated) ----
            is_search = path == "/api/search" and method == "GET"
            guest_match = GUEST_PATH_RE.match(path) if method == "GET" else None
            if is_search or guest_match:
                supplied = (
                    request.headers.get("x-guest-token")
                    or (params.get("token") or [""])[0]
                )
                if not await self.check_guest(event, supplied):
                    return json_response({"error": "invalid or missing guest token"}, 403)

            if is_search:
                q = (params.get("q") or [""])[0]
                hits = await self.search(event, q)
                return json_response({"results": [asdict(h) for h in hits]})

            if guest_match:
                guest = await self.get_guest(event, int(guest_match.group(1)))
                if guest is None:
                    return json_response({"error": "guest not found"}, 404)
                return json_response(guest)

            # ---- admin routes ----
            if path.startswith("/api/admin/"):
                if not self.check_admin(request):
                    return json_response({"error": "unauthorized"}, 401)

                if path == "/api/admin/upload" and method == "POST":
                    return await self.upload(request, event, origin)

                if path == "/api/admin/stats" and method == "GET":
                    return json_response(await self.stats(event, origin))

                if path == "/api/admin/rotate-token" and method == "POST":
                    token = await self.rotate_token(event)
                    return json_response({"event": event, "guest_url": guest_url(origin, event, token)})

            return json_response({"error": "not found"}, 404)
        except Exception as exc:  # never leak a traceback to guests
            print(f"unhandled error: {exc!r}")
            return json_response({"error": "server error"}, 500)

    async def search(self, event: str, query: str) -> list[Suggestion]:
        """Prefix-match each typed word against any word of a guest's name."""
        q = normalize_name(query)
        if len(q.replace(" ", "")) < MIN_QUERY_LEN:
            return []
        tokens = q.split()[:MAX_QUERY_TOKENS]
        sql, params = build_search_sql(tokens)
        result = await self.env.DB.prepare(sql).bind(event, *params).all()
        rows = _py(result.results) or []
        return [
            Suggestion(id=int(r["id"]), name=r["display_name"], table=r["table_name"])
            for r in rows
        ]

    async def get_guest(self, event: str, guest_id: int) -> dict | None:
        """Fetch one guest's full seating record plus their tablemates."""
        row = _py(
            await self.env.DB.prepare(
                "SELECT id, display_name, table_name, seat, party FROM guests "
                "WHERE event = ?1 AND id = ?2"
            ).bind(event, guest_id).first()
        )
        if not row:
            return None

        mates = await self.env.DB.prepare(
            "SELECT display_name FROM guests "
            "WHERE event = ?1 AND table_name = ?2 AND id != ?3 ORDER BY display_name"
        ).bind(event, row["table_name"], guest_id).all()

        return {
            "id": int(row["id"]),
            "name": row["display_name"],
            "table": row["table_name"],
            "seat": row["seat"] or None,
            "party": row["party"] or None,
            "tablemates": [r["display_name"] for r in (_py(mates.results) or [])],
        }

    async def get_token(self, event: str) -> str | None:
        """Current guest token for an event, or None if never uploaded."""
        row = _py(
            await self.env.DB.prepare("SELECT guest_token FROM events WHERE event = ?1")
            .bind(event).first()
        )
        return row["guest_token"] if row else None

    async def check_guest(self, event: str, supplied: str | None) -> bool:
        """Constant-time compare of the guest token from the QR link."""
        if not supplied:
            return False
        expected = await self.get_token(event)
        if not expected:
            return False
        return hmac.compare_digest(supplied.strip().lower().encode(), expected.encode())

    async def rotate_token(self, event: str) -> str:
        """Issue a fresh guest token; any previously printed QR stops working."""
        token = new_guest_token()
        await self.env.DB.prepare(
            "INSERT INTO events (event, guest_token) VALUES (?1, ?2) "
            "ON CONFLICT(event) DO UPDATE SET guest_token = excluded.guest_token"
        ).bind(event, token).run()
        return token

    async def upload(self, request, event: str, origin: str) -> Response:
        """Replace an event's whole guest list from a CSV body (atomic).

        Creates the event's guest token on first upload; re-uploads keep it,
        so already-printed QR codes stay valid.
        """
        text = await request.text()
        if len(text.encode("utf-8")) > MAX_UPLOAD_BYTES:
            return json_response({"error": "file too large (1 MB max)"}, 413)

        rows, errors = parse_guest_csv(text)
        if errors:
            return json_response({"error": "validation failed", "details": errors}, 400)

        db = self.env.DB
        insert = db.prepare(
            "INSERT INTO guests (event, display_name, search_key, table_name, seat, party) "
            "VALUES (?1, ?2, ?3, ?4, ?5, ?6)"
        )
        stmts = [
            db.prepare("INSERT OR IGNORE INTO events (event, guest_token) VALUES (?1, ?2)")
            .bind(event, new_guest_token()),
            db.prepare("DELETE FROM guests WHERE event = ?1").bind(event),
        ]
        stmts += [
            insert.bind(event, r.display_name, r.search_key, r.table_name, r.seat, r.party)
            for r in rows
        ]
        await db.batch(to_js(stmts))  # D1 batch = one transaction

        token = await self.get_token(event)
        return json_response({
            "event": event,
            "count": len(rows),
            "tables": len({r.table_name for r in rows}),
            "guest_url": guest_url(origin, event, token),
        })

    async def stats(self, event: str, origin: str) -> dict:
        """Guest/table counts and the current QR link (admin page)."""
        row = _py(
            await self.env.DB.prepare(
                "SELECT COUNT(*) AS n, COUNT(DISTINCT table_name) AS t "
                "FROM guests WHERE event = ?1"
            ).bind(event).first()
        ) or {}
        token = await self.get_token(event)
        return {
            "event": event,
            "count": int(row.get("n") or 0),
            "tables": int(row.get("t") or 0),
            "guest_url": guest_url(origin, event, token) if token else None,
        }

    def check_admin(self, request) -> bool:
        """Constant-time compare of the Bearer token against env.ADMIN_TOKEN."""
        expected = getattr(self.env, "ADMIN_TOKEN", None)
        if not expected:
            return False  # fail closed if the secret was never set
        header = request.headers.get("authorization") or ""
        if not header.lower().startswith("bearer "):
            return False
        return hmac.compare_digest(header[7:].strip().encode(), str(expected).encode())
