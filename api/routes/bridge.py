"""Holatsiz MTProto ko'prigi: serverless bot uchun 20 MB dan katta fayllar.

Metadata Cloudflare D1 da. D1 Worker egalik va qulfni tekshirib, qisqa muddatli
HMAC chipta beradi; bu route faqat imzoni tekshiradi va asl xabarni (foydalanuvchining
bot bilan shaxsiy chatidagi) MTProto orqali bo'laklab uzatadi. Baza va arxiv kanali
kerak emas. ``BRIDGE_SECRET`` berilmagan bo'lsa route yopiq (404).
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import logging
import re
import time
from collections.abc import AsyncIterator
from typing import Annotated, Any
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.responses import Response, StreamingResponse

from api.dependencies import get_settings_dep
from config import Settings
from services.mtproto import MTProtoError, get_client, iter_range

logger = logging.getLogger(__name__)
router = APIRouter(tags=["bridge"])

_MIN_SECRET = 24
_INLINE = re.compile(r"^(image/(jpeg|png|gif|webp)|video/|audio/|application/pdf)")


def _error(code: int, name: str) -> HTTPException:
    return HTTPException(status_code=code, detail={"code": name, "message": name})


def _b64(data: str) -> bytes:
    return base64.urlsafe_b64decode(data + "=" * (-len(data) % 4))


def verify_bridge_ticket(secret: str, ticket: str, *, now: float | None = None) -> dict[str, Any]:
    """Imzo va muddatni tekshirib, chipta ichidagi ma'lumotni qaytarish."""
    data, _, signature = ticket.partition(".")
    expected = hmac.new(secret.encode(), data.encode(), hashlib.sha256).digest()
    try:
        if not hmac.compare_digest(_b64(signature), expected):
            raise _error(status.HTTP_403_FORBIDDEN, "invalid_ticket")
        payload = json.loads(_b64(data))
    except ValueError as exc:
        raise _error(status.HTTP_403_FORBIDDEN, "invalid_ticket") from exc
    if payload.get("k") != "bridge" or payload.get("exp", 0) < (now or time.time()):
        raise _error(status.HTTP_403_FORBIDDEN, "expired_ticket")
    return payload


def parse_range(header: str | None, size: int) -> tuple[int, int] | None:
    """``Range`` -> (boshlanish, oxiri); ``None`` = butun fayl; (-1, -1) = yaroqsiz."""
    match = re.fullmatch(r"bytes=(\d*)-(\d*)", header or "")
    if not match or match.groups() == ("", ""):
        return None
    first, last = match.groups()
    if first == "":
        start, end = max(size - int(last), 0), size - 1
    else:
        start, end = int(first), min(int(last), size - 1) if last else size - 1
    return (start, end) if start <= end and start < size else (-1, -1)


@router.api_route("/bridge/{ticket}", methods=["GET", "HEAD"], summary="Stream a large file")
async def bridge_file(
    ticket: str,
    request: Request,
    settings: Annotated[Settings, Depends(get_settings_dep)],
) -> Response:
    secret = settings.mt.bridge_secret
    if len(secret) < _MIN_SECRET or not settings.mt.configured:
        raise _error(status.HTTP_404_NOT_FOUND, "not_found")

    payload = verify_bridge_ticket(secret, ticket)
    chat_id, message_id, size = int(payload["c"]), int(payload["m"]), int(payload["s"])
    if size <= 0 or size > settings.mt.max_bytes:
        raise _error(status.HTTP_413_REQUEST_ENTITY_TOO_LARGE, "file_too_large")

    client = await get_client(settings)
    if client is None:
        raise _error(status.HTTP_503_SERVICE_UNAVAILABLE, "mtproto_unavailable")

    # Bot shaxsiy chatdagi xabarni ID bo'yicha oladi. Xabar aynan chiptadagi
    # foydalanuvchining chatiga tegishli ekanini ham tekshiramiz.
    message = await client.get_messages(None, ids=message_id)
    peer = getattr(message, "peer_id", None)
    if not message or message.media is None or getattr(peer, "user_id", None) != chat_id:
        raise _error(status.HTTP_404_NOT_FOUND, "message_gone")

    span = parse_range(request.headers.get("range"), size)
    if span == (-1, -1):
        return Response(status_code=416, headers={"Content-Range": f"bytes */{size}"})
    start, end = span or (0, size - 1)
    mime = str(payload.get("t") or "application/octet-stream")
    inline = bool(_INLINE.match(mime))
    headers = {
        "Accept-Ranges": "bytes",
        "Content-Length": str(end - start + 1),
        "Content-Disposition": (
            f"{'inline' if inline else 'attachment'}; "
            f"filename*=UTF-8''{quote(str(payload.get('n') or 'file'))}"
        ),
        "Content-Security-Policy": "sandbox; default-src 'none'",
        "Cache-Control": "private, max-age=300",
        "X-Content-Type-Options": "nosniff",
    }
    if span:
        headers["Content-Range"] = f"bytes {start}-{end}/{size}"
    code = status.HTTP_206_PARTIAL_CONTENT if span else status.HTTP_200_OK
    media_type = mime if inline else "application/octet-stream"
    if request.method == "HEAD":
        return Response(status_code=code, headers=headers, media_type=media_type)

    async def body() -> AsyncIterator[bytes]:
        try:
            async for piece in iter_range(
                client, None, message_id, start, end - start + 1, chunk=settings.mt.chunk_size
            ):
                yield piece
        except (ConnectionResetError, MTProtoError) as exc:
            logger.warning("bridge stream stopped: %s", type(exc).__name__)

    return StreamingResponse(body(), status_code=code, headers=headers, media_type=media_type)
