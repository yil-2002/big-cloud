"""``/bridge/{ticket}`` — serverless bot uchun holatsiz MTProto oqimi (tarmoqsiz)."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import time
from types import SimpleNamespace

import httpx
import pytest
from fastapi import FastAPI

from api.dependencies import get_settings_dep
from api.routes import bridge

SECRET = "test-bridge-secret-0123456789abcdef"
DATA = b"0123456789"


def make_ticket(secret: str = SECRET, **extra: object) -> str:
    payload = {"k": "bridge", "c": 7, "m": 5, "s": len(DATA), "n": "a b.mp4", "t": "video/mp4",
               "exp": int(time.time()) + 60, **extra}
    enc = lambda raw: base64.urlsafe_b64encode(raw).decode().rstrip("=")
    data = enc(json.dumps(payload).encode())
    return f"{data}.{enc(hmac.new(secret.encode(), data.encode(), hashlib.sha256).digest())}"


class FakeClient:
    async def get_messages(self, entity, ids):
        return SimpleNamespace(media=object(), peer_id=SimpleNamespace(user_id=7))

    async def iter_download(self, media, offset, request_size):
        yield DATA[offset:]


@pytest.fixture
async def client(monkeypatch):
    async def fake_client(settings):
        return FakeClient()

    monkeypatch.setattr(bridge, "get_client", fake_client)
    settings = SimpleNamespace(mt=SimpleNamespace(
        bridge_secret=SECRET, configured=True, max_bytes=1000, chunk_size=4))
    app = FastAPI()
    app.include_router(bridge.router)
    app.dependency_overrides[get_settings_dep] = lambda: settings
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as http:
        http.settings = settings
        yield http


async def test_full_and_range_requests(client):
    full = await client.get(f"/bridge/{make_ticket()}")
    assert (full.status_code, full.content) == (200, DATA)
    part = await client.get(f"/bridge/{make_ticket()}", headers={"Range": "bytes=2-5"})
    assert (part.status_code, part.content, part.headers["content-range"]) == (206, b"2345", "bytes 2-5/10")
    tail = await client.get(f"/bridge/{make_ticket()}", headers={"Range": "bytes=-3"})
    assert tail.content == b"789"
    bad = await client.get(f"/bridge/{make_ticket()}", headers={"Range": "bytes=20-"})
    assert bad.status_code == 416


@pytest.mark.parametrize("ticket,code", [
    (make_ticket(secret="another-secret-0123456789abcdef"), 403),
    (make_ticket(exp=1), 403),
    (make_ticket(k="dl"), 403),
    ("garbage", 403),
    (make_ticket(c=8), 404),
    (make_ticket(s=5000), 413),
])
async def test_rejected_tickets(client, ticket, code):
    assert (await client.get(f"/bridge/{ticket}")).status_code == code


async def test_closed_without_secret(client):
    client.settings.mt.bridge_secret = ""
    assert (await client.get(f"/bridge/{make_ticket()}")).status_code == 404


async def test_html_is_never_rendered_inline(client):
    response = await client.get(f"/bridge/{make_ticket(t='text/html')}")
    assert response.headers["content-type"] == "application/octet-stream"
    assert response.headers["content-disposition"].startswith("attachment")
