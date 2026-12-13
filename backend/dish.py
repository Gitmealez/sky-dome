"""Starlink dish gRPC access through grpcurl (server reflection, no protobuf stubs)."""
from __future__ import annotations

import asyncio
import json
import shutil
import subprocess

from .config import settings

GRPCURL = shutil.which("grpcurl") or "/opt/homebrew/bin/grpcurl"
METHOD = "SpaceX.API.Device.Device/Handle"


class DishError(RuntimeError):
    pass


def _args(request: str, timeout: float) -> list[str]:
    return [GRPCURL, "-plaintext", "-max-time", str(timeout),
            "-d", json.dumps({request: {}}), settings.dish_addr, METHOD]


def _parse(out: bytes, err: bytes, code: int, request: str) -> dict:
    if code != 0:
        raise DishError(f"{request}: {err.decode(errors='replace').strip()[:200]}")
    return json.loads(out)


def call(request: str, timeout: float = 4.0) -> dict:
    p = subprocess.run(_args(request, timeout), capture_output=True, timeout=timeout + 2)
    return _parse(p.stdout, p.stderr, p.returncode, request)


async def acall(request: str, timeout: float = 4.0) -> dict:
    proc = await asyncio.create_subprocess_exec(
        *_args(request, timeout), stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
    try:
        out, err = await asyncio.wait_for(proc.communicate(), timeout + 2)
    except asyncio.TimeoutError:
        proc.kill()
        raise DishError(f"{request}: timed out")
    return _parse(out, err, proc.returncode, request)


def status() -> dict:
    return call("get_status")["dishGetStatus"]


def obstruction_map() -> dict:
    return call("dish_get_obstruction_map")["dishGetObstructionMap"]


async def aclear_obstruction_map() -> dict:
    """Reset the dish's accumulated obstruction map (it re-learns from scratch)."""
    return await acall("dish_clear_obstruction_map", timeout=6.0)


async def astatus() -> dict:
    return (await acall("get_status"))["dishGetStatus"]


async def aobstruction_map() -> dict:
    return (await acall("dish_get_obstruction_map"))["dishGetObstructionMap"]
