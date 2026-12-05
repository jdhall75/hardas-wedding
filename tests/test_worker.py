"""End-to-end tests: real Worker code, fake `workers` module, D1 emulated on sqlite3.

    uv run --with pytest --with pytest-asyncio pytest -q
"""

from __future__ import annotations

import json
import sqlite3
import sys
import types
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]


# ---- stub the Pyodide `workers` module --------------------------------------
class _Response:
    def __init__(self, body="", status=200, headers=None):
        self.body, self.status, self.headers = body, status, headers or {}

    def json(self):
        return json.loads(self.body)


class _Entrypoint:
    def __init__(self, env):
        self.env = env


sys.modules["workers"] = types.SimpleNamespace(Response=_Response, WorkerEntrypoint=_Entrypoint)
sys.path.insert(0, str(ROOT / "src"))
import entry  # noqa: E402


# ---- D1 emulation -----------------------------------------------------------
def _qmark(sql: str) -> str:
    """D1 ?1 ?2 -> sqlite named-ish; sqlite3 already supports ?NNN."""
    return sql


class _Result:
    def __init__(self, rows):
        self.results = rows


class _Stmt:
    def __init__(self, db, sql, args=()):
        self.db, self.sql, self.args = db, sql, args

    def bind(self, *args):
        for a in args:
            assert a is not None, "None would become JS undefined; D1 rejects it"
        return _Stmt(self.db, self.sql, args)

    def _run(self):
        cur = self.db.conn.execute(_qmark(self.sql), self.args)
        cols = [c[0] for c in cur.description or []]
        return [dict(zip(cols, r)) for r in cur.fetchall()]

    async def all(self):
        return _Result(self._run())

    async def first(self):
        rows = self._run()
        return rows[0] if rows else None

    async def run(self):
        with self.db.conn:
            self._run()


class FakeD1:
    def __init__(self):
        self.conn = sqlite3.connect(":memory:")
        for m in sorted((ROOT / "migrations").glob("*.sql")):
            self.conn.executescript(m.read_text())

    def prepare(self, sql):
        return _Stmt(self, sql)

    async def batch(self, stmts):
        with self.conn:  # transaction
            for s in stmts:
                s._run()


class FakeHeaders(dict):
    def get(self, k, d=None):
        return super().get(k.lower(), d)


class FakeRequest:
    def __init__(self, url, method="GET", body="", headers=None):
        self.url, self.method, self._body = url, method, body
        self.headers = FakeHeaders({k.lower(): v for k, v in (headers or {}).items()})

    async def text(self):
        return self._body


TOKEN = "s3cret"
BASE = "https://seats.test"
AUTH = {"Authorization": f"Bearer {TOKEN}"}


@pytest.fixture
def worker():
    env = types.SimpleNamespace(DB=FakeD1(), ADMIN_TOKEN=TOKEN)
    return entry.Default(env)


async def call(worker, path, **kw):
    return await worker.fetch(FakeRequest(BASE + path, **kw))


async def token_for(worker, event="test"):
    return await worker.get_token(event)


async def gcall(worker, path, event="test", **kw):
    """Guest call with that event's token in the X-Guest-Token header."""
    tok = await token_for(worker, event) or "none"
    return await call(worker, path, headers={"X-Guest-Token": tok}, **kw)


async def load(worker, csv_text, event="test"):
    return await call(worker, f"/api/admin/upload?e={event}", method="POST", body=csv_text, headers=AUTH)


SAMPLE = (ROOT / "guests.sample.csv").read_text()


# ---- pure helpers -----------------------------------------------------------
@pytest.mark.parametrize("raw,want", [
    ("  Mary-Kate  O'Brien ", "mary kate obrien"),
    ("José Núñez", "jose nunez"),
    ("Dr. J.R. Smith Jr.", "dr jr smith jr"),
    ("100%_evil", "100 evil"),
    ("Zoë", "zoe"),
    ("王小明", "王小明"),
])
def test_normalize(raw, want):
    assert entry.normalize_name(raw) == want


def test_csv_errors():
    rows, errs = entry.parse_guest_csv("name,table\nA B,1\n,2\nC D,\na b,3\n")
    assert len(rows) == 1
    assert any("missing name" in e for e in errs)
    assert any("missing table" in e for e in errs)
    assert any("duplicate" in e for e in errs)


def test_csv_bad_header():
    _, errs = entry.parse_guest_csv("guest,seat\nA,1\n")
    assert "missing column" in errs[0]


def test_csv_first_last_and_bom():
    rows, errs = entry.parse_guest_csv("﻿First Name,Last Name,Table\nJane,Doe,5\n")
    assert not errs and rows[0].display_name == "Jane Doe" and rows[0].table_name == "5"


# ---- end-to-end -------------------------------------------------------------
async def test_upload_requires_auth(worker):
    r = await call(worker, "/api/admin/upload?e=test", method="POST", body=SAMPLE)
    assert r.status == 401
    r = await call(worker, "/api/admin/upload?e=test", method="POST", body=SAMPLE,
                   headers={"Authorization": "Bearer nope"})
    assert r.status == 401


async def test_upload_and_search(worker):
    r = await load(worker, SAMPLE)
    j = r.json()
    assert r.status == 200 and (j["event"], j["count"], j["tables"]) == ("test", 5, 3)
    assert j["guest_url"].startswith(f"{BASE}/?e=test&token=")

    async def names(q, event="test"):
        r = await gcall(worker, f"/api/search?e={event}&q={q}", event=event)
        assert r.status == 200
        return [h["name"] for h in r.json()["results"]]

    assert await names("j") == []                       # below min length
    assert set(await names("jo")) == {"John Smith", "José Núñez", "Robert Jones"}
    assert (await names("jo"))[0] in {"John Smith", "José Núñez"}  # starts-with ranked first
    assert await names("obr") == ["Mary-Kate O'Brien"]  # punctuation folded
    assert await names("nunez") == ["José Núñez"]       # accents folded
    assert await names("smith%20ja") == ["Jane Smith"]  # any word order
    assert await names("%25") == []                     # LIKE wildcard neutralized
    await load(worker, "name,table\nJoe Other,1\n", event="other")
    assert await names("jo", event="other") == ["Joe Other"]   # event isolation


async def test_guest_detail_and_tablemates(worker):
    await load(worker, SAMPLE)
    hit = (await gcall(worker, "/api/search?e=test&q=jane")).json()["results"][0]
    g = (await gcall(worker, f"/api/guest/{hit['id']}?e=test")).json()
    assert g["name"] == "Jane Smith" and g["table"] == "Table 1" and g["seat"] == "1"
    assert g["tablemates"] == ["John Smith"]

    await load(worker, "name,table\nZed Zee,1\n", event="other")
    r = await gcall(worker, f"/api/guest/{hit['id']}?e=other", event="other")
    assert r.status == 404                               # other event's token, wrong event's id


async def test_reupload_replaces_atomically(worker):
    await load(worker, SAMPLE)
    r = await load(worker, "name,table\nOnly Guest,9\n")
    assert r.json()["count"] == 1
    assert (await gcall(worker, "/api/search?e=test&q=jane")).json()["results"] == []

    # a bad file must leave the current list intact
    r = await load(worker, "name,table\nX Y,\n")
    assert r.status == 400 and r.json()["details"]
    assert len((await gcall(worker, "/api/search?e=test&q=only")).json()["results"]) == 1


async def test_stats_and_routing(worker):
    await load(worker, SAMPLE)
    r = await call(worker, "/api/admin/stats?e=test", headers=AUTH)
    j = r.json()
    assert (j["count"], j["tables"]) == (5, 3)
    assert j["guest_url"] == f"{BASE}/?e=test&token={await token_for(worker)}"
    assert (await gcall(worker, "/api/search?q=jo")).status == 400       # no event
    assert (await gcall(worker, "/api/search?e=BAD%20SLUG&q=jo")).status == 400
    assert (await call(worker, "/api/nope?e=test")).status == 404
    assert (await gcall(worker, "/api/search?e=test&q=jo")).headers["cache-control"] == "no-store"


async def test_default_event(worker):
    worker.env.DEFAULT_EVENT = "test"
    await load(worker, SAMPLE)
    assert (await gcall(worker, "/api/search?q=jane")).json()["results"]


async def test_large_list_perf(worker):
    import time
    first = ["James", "Mary", "John", "Patricia", "Robert", "Jennifer", "Michael", "Linda"]
    last = [f"Family{i}" for i in range(60)]
    csv_text = "name,table\n" + "\n".join(
        f"{f} {l},Table {i % 40}" for i, (f, l) in enumerate((f, l) for f in first for l in last))
    r = await load(worker, csv_text)
    assert r.json()["count"] == 480
    t = time.perf_counter()
    res = (await gcall(worker, "/api/search?e=test&q=ja")).json()["results"]
    assert len(res) == entry.MAX_SUGGESTIONS and time.perf_counter() - t < 0.05


# ---- guest token ------------------------------------------------------------
async def test_guest_token_required(worker):
    await load(worker, SAMPLE)
    tok = await token_for(worker)
    assert len(tok) == entry.TOKEN_LEN and tok.isalnum() and tok.islower()

    assert (await call(worker, "/api/search?e=test&q=jane")).status == 403            # none
    assert (await call(worker, "/api/search?e=test&q=jane",
                       headers={"X-Guest-Token": "x" * 20})).status == 403          # wrong
    assert (await call(worker, "/api/guest/1?e=test")).status == 403
    ok = await call(worker, f"/api/search?e=test&q=jane&token={tok}")              # query param
    assert ok.status == 200 and ok.json()["results"]
    upper = await call(worker, "/api/search?e=test&q=jane", headers={"X-Guest-Token": tok.upper()})
    assert upper.status == 200                                                      # case-insensitive


async def test_token_stable_across_reupload_and_rotation(worker):
    await load(worker, SAMPLE)
    t1 = await token_for(worker)
    await load(worker, SAMPLE)
    assert await token_for(worker) == t1             # printed QR keeps working

    r = await call(worker, "/api/admin/rotate-token?e=test", method="POST", headers=AUTH)
    t2 = await token_for(worker)
    assert r.status == 200 and t2 != t1 and r.json()["guest_url"].endswith(t2)
    assert (await call(worker, "/api/search?e=test&q=jane", headers={"X-Guest-Token": t1})).status == 403
    assert (await call(worker, "/api/admin/rotate-token?e=test", method="POST")).status == 401


async def test_tokens_are_per_event(worker):
    await load(worker, SAMPLE)
    await load(worker, SAMPLE, event="other")
    t_test = await token_for(worker)
    assert t_test != await token_for(worker, "other")
    r = await call(worker, "/api/search?e=other&q=jane", headers={"X-Guest-Token": t_test})
    assert r.status == 403
