"""Build and version metadata shared by the FastAPI server and start.bat.

Stdlib-only so `python -m shimmer._version` prints the banner stamp in ~40 ms
without importing numpy/scipy.
"""
from __future__ import annotations

from datetime import datetime
from pathlib import Path
import subprocess
from typing import Any, Dict, Optional

from . import __version__

HERE = Path(__file__).resolve().parent.parent


def collect_build_info() -> Dict[str, Any]:
    """Return version, git build number, short commit SHA, dirty flag, and boot time."""
    ver = str(__version__)
    started = datetime.now().strftime("%H:%M:%S")
    commit = ""
    build_num: Optional[int] = None
    dirty = False
    try:
        if (HERE / ".git").exists():
            def _git(*args: str) -> str:
                cp = subprocess.run(
                    ["git", *args], cwd=str(HERE), capture_output=True,
                    text=True, timeout=2.0, check=False,
                )
                return (cp.stdout or "").strip() if cp.returncode == 0 else ""

            commit = _git("rev-parse", "--short", "HEAD")
            cnt = _git("rev-list", "--count", "HEAD")
            if cnt.isdigit():
                build_num = int(cnt)
            status = _git("status", "--porcelain", "--untracked-files=no")
            dirty = bool(status)
    except Exception:  # noqa: BLE001
        pass

    b_tag = f"build {build_num}" if build_num is not None else "release"
    short_b = f"b{build_num}" if build_num is not None else "rel"
    local_suffix = " · local" if dirty else ""
    short_suffix = "+" if dirty else ""
    ascii_commit = f", {commit}{'+local' if dirty else ''}" if commit else ("+local" if dirty else "")
    return {
        "version": ver,
        "build": build_num,
        "commit": commit,
        "dirty": dirty,
        "started_at": started,
        "label": f"v{ver} · {b_tag}{local_suffix}",
        "short": f"v{ver} · {short_b}{short_suffix}",
        "cli": f"v{ver} ({b_tag}{ascii_commit})",
    }


if __name__ == "__main__":
    print(collect_build_info()["cli"])
