"""Token gate for the remote listener (the loopback port Tailscale Serve proxies to).

Raw ASGI so it covers HTTP *and* the /ws WebSocket handshake, and runs before routing (unknown
paths answer 401, not 404). Accepts `Authorization: Bearer <token>` (native app calls) or the
`sky_token` cookie (set by the iPhone app in its web view, so page assets, radar tiles and /ws
carry it). Fails closed when no token is configured.
"""
from __future__ import annotations

import hmac
from http.cookies import CookieError, SimpleCookie

COOKIE = "sky_token"


class TokenGate:
    def __init__(self, app, remote_port: int, token: str):
        self.app = app
        self.remote_port = remote_port
        self.token = token.encode()

    def _is_remote(self, scope) -> bool:
        server = scope.get("server")
        return server is not None and server[1] == self.remote_port

    def _presented(self, scope) -> bytes | None:
        bearer = cookie = None
        for k, v in scope.get("headers", []):
            if k == b"authorization" and v[:7].lower() == b"bearer ":
                bearer = v[7:].strip()
            elif k == b"cookie":
                try:
                    c = SimpleCookie()
                    c.load(v.decode("latin-1"))
                    if COOKIE in c:
                        cookie = c[COOKIE].value.encode()
                except CookieError:
                    pass
        return bearer if bearer is not None else cookie

    def authorized(self, scope) -> bool:
        if not self.token:
            return False
        got = self._presented(scope)
        return got is not None and hmac.compare_digest(got, self.token)

    def _local_host_ok(self, scope) -> bool:
        """The no-auth loopback port only answers to its own name: blocks DNS-rebinding pages in a
        browser on this Mac from reading the API (and the pairing key)."""
        port = scope["server"][1] if scope.get("server") else None
        host = next((v.decode("latin-1").lower() for k, v in scope.get("headers", []) if k == b"host"), "")
        return host in (f"127.0.0.1:{port}", f"localhost:{port}", "127.0.0.1", "localhost")

    async def _deny(self, scope, send, status: int, detail: bytes, extra=()) -> None:
        if scope["type"] == "http":
            body = b'{"detail":"' + detail + b'"}'
            await send({"type": "http.response.start", "status": status, "headers": [
                (b"content-type", b"application/json"), (b"content-length", str(len(body)).encode()),
                (b"cache-control", b"no-store"), *extra]})
            await send({"type": "http.response.body", "body": body})
        else:
            await send({"type": "websocket.close", "code": 4400 + status % 100})   # before accept -> HTTP 403

    async def __call__(self, scope, receive, send):
        if scope["type"] in ("http", "websocket"):
            if self._is_remote(scope):
                if not self.authorized(scope):
                    return await self._deny(scope, send, 401, b"unauthorized", [(b"www-authenticate", b"Bearer")])
            elif not self._local_host_ok(scope):
                return await self._deny(scope, send, 403, b"forbidden host")
        await self.app(scope, receive, send)
