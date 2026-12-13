#!/usr/bin/env python3
"""Run the observatory on two loopback listeners in ONE process (one dish poller, one auto-resetter):

  PORT        (8000)  this Mac only, no token: the browser on the mini, pairing QR in settings.
  REMOTE_PORT (8001)  what Tailscale Serve proxies to (tailnet only); every request needs SKY_TOKEN.

Neither listener binds beyond 127.0.0.1.
"""
from __future__ import annotations

import socket

import uvicorn

from backend.auth import TokenGate
from backend.config import settings
from server import app


def _listen(port: int) -> socket.socket:
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    s.bind(("127.0.0.1", port))
    s.listen(128)
    s.set_inheritable(True)
    return s


def main() -> None:
    if not settings.sky_token:
        print("[serve] SKY_TOKEN not set: the remote port will refuse every request (run scripts/make_token.py)")
    gated = TokenGate(app, settings.remote_port, settings.sky_token)
    socks = [_listen(settings.local_port), _listen(settings.remote_port)]
    uvicorn.Server(uvicorn.Config(gated, log_level="warning")).run(sockets=socks)


if __name__ == "__main__":
    main()
