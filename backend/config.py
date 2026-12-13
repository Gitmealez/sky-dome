"""Settings loaded from .env (gitignored) with safe defaults."""
from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
WEB = ROOT / "web"


def _load_dotenv(path: Path) -> None:
    if not path.exists():
        return
    for line in path.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, val = line.partition("=")
        os.environ.setdefault(key.strip(), val.strip().strip('"').strip("'"))


_load_dotenv(ROOT / ".env")


@dataclass(frozen=True)
class Settings:
    lat: float = float(os.environ.get("LAT", "0"))
    lon: float = float(os.environ.get("LON", "0"))
    alt_m: float = float(os.environ.get("ALT_M", "0"))
    dish_addr: str = os.environ.get("DISH_ADDR", "192.168.100.1:9200")
    poll_interval_s: float = float(os.environ.get("POLL_INTERVAL_S", "1.0"))
    min_el_deg: float = float(os.environ.get("MIN_EL_DEG", "10"))
    local_port: int = int(os.environ.get("PORT", "8000"))           # this Mac only, no token
    remote_port: int = int(os.environ.get("REMOTE_PORT", "8001"))   # Tailscale Serve target, token required
    sky_token: str = os.environ.get("SKY_TOKEN", "")
    public_url: str = os.environ.get("PUBLIC_URL", "")              # tailnet URL the phone uses
    # Auto map reset (off unless AUTO_MAP_RESET=1): clear the dish's obstruction map when new beam
    # cells slow below MIN_RATE per minute over the last 30 min, at most once every MIN_HOURS.
    auto_map_reset: bool = os.environ.get("AUTO_MAP_RESET", "0") == "1"
    auto_map_reset_min_rate: float = float(os.environ.get("AUTO_MAP_RESET_MIN_RATE", "5"))
    auto_map_reset_min_hours: float = float(os.environ.get("AUTO_MAP_RESET_MIN_HOURS", "1"))


settings = Settings()
DATA.mkdir(exist_ok=True)
