"""
projects_store.py — Per-track project persistence (disk, not browser).

A "project" is everything the user has dialed in for one specific audio
file, keyed by the file's content hash — the same digest the stem cache
uses, so a crash/reload recovery is: re-drop the file, stems come from
cache, knobs come from here.

Location:
    Windows:  %APPDATA%/Shimmer/projects/<sha1>.json
    Other:    ~/.config/shimmer/projects/<sha1>.json
    Either follows SHIMMER_CONFIG_DIR when it is set (settings_store).

Each file holds {"name": ..., "updated_at": ..., "remix": {...}} and is
written atomically on every (debounced) change from the UI.
"""

from __future__ import annotations

import json
import os
import re
import time
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from .settings_store import _settings_dir

_DIGEST_RE = re.compile(r"^[0-9a-f]{40}$")
_SEED_RE = re.compile(r"^[0-9a-f]{8}$")
_FILENAME_SEED_RE = re.compile(
    r"(?:_(?:processed|trimmed|removed)_|_seed-)([0-9a-f]{8})(?:\.[^.]+)?$",
    re.IGNORECASE,
)
_COMMENT_SEED_RE = re.compile(r"\bseed\s+#([0-9a-f]{8})\b", re.IGNORECASE)


def _projects_dir() -> str:
    return os.path.join(_settings_dir(), "projects")


def _recipes_dir() -> str:
    return os.path.join(_settings_dir(), "recipes")


def recipes_dir() -> str:
    """Public path to Shimmer's central Seed JSON archive folder."""
    return _recipes_dir()


def seed_archive_filename(recipe: Dict[str, Any]) -> str:
    """Human-readable archive filename: `<song_stem>_seed-<seed>.json`."""
    seed = normalize_seed(recipe.get("seed")) or "recipe"
    raw = str(recipe.get("source_name") or recipe.get("output_name") or "track").strip()
    stem = os.path.splitext(os.path.basename(raw))[0]
    stem = re.sub(r"_(?:processed|trimmed|removed)_[0-9a-f]{8}$", "", stem, flags=re.IGNORECASE)
    stem = re.sub(r'[<>:"/\\|?*\x00-\x1f]+', "_", stem).strip(" ._") or "track"
    stem = re.sub(r"\s+", "_", stem)[:96]
    return f"{stem}_seed-{seed}.json"


def write_seed_sidecar(export_folder: str, recipe: Dict[str, Any]) -> Optional[str]:
    """Write a readable copy of `recipe` into `<export_folder>/_Shimmer_Seeds/`."""
    if not export_folder or not os.path.isdir(export_folder):
        return None
    seeds_dir = os.path.join(export_folder, "_Shimmer_Seeds")
    os.makedirs(seeds_dir, exist_ok=True)
    path = os.path.join(seeds_dir, seed_archive_filename(recipe))
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(recipe, f, indent=2)
    os.replace(tmp, path)
    return path


def _project_path(digest: str) -> Optional[str]:
    if not _DIGEST_RE.match(digest or ""):
        return None
    return os.path.join(_projects_dir(), f"{digest}.json")


def load_project(digest: str) -> Dict[str, Any]:
    path = _project_path(digest)
    if not path or not os.path.isfile(path):
        return {}
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def save_master_draft(digest: str, recipe: Dict[str, Any],
                      name: str = "") -> bool:
    """Persist unsaved Master tab edits (trim, fades, EQ, fixes, tags, loudness)
    onto the file's project record without touching `remix` or `master_recipe`."""
    if not digest or not _DIGEST_RE.match(digest) or not isinstance(recipe, dict):
        return False
    proj = load_project(digest)
    if name and not proj.get("name"):
        proj["name"] = str(name)
    draft = dict(recipe)
    draft["updated_at"] = time.time()
    proj["master_draft"] = draft
    return save_project(digest, proj)


def save_project(digest: str, data: Dict[str, Any]) -> bool:
    path = _project_path(digest)
    if not path:
        return False
    data = dict(data)
    data["updated_at"] = time.time()
    os.makedirs(_projects_dir(), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)
    os.replace(tmp, path)
    return True


def list_projects(limit: int = 50) -> List[Dict[str, Any]]:
    """Most-recent-first project summaries (for a future history view)."""
    d = _projects_dir()
    if not os.path.isdir(d):
        return []
    out = []
    for fn in os.listdir(d):
        if not fn.endswith(".json"):
            continue
        digest = fn[:-5]
        if not _DIGEST_RE.match(digest):
            continue
        data = load_project(digest)
        if not data:
            continue
        out.append({
            "digest": digest,
            "name": data.get("name", ""),
            "updated_at": data.get("updated_at", 0),
        })
    out.sort(key=lambda p: -float(p.get("updated_at") or 0))
    return out[:limit]


# ── Master Recipe Seeds ──────────────────────────────────────────────────
# Every Clean & Master export gets an 8-char hex seed (the same ID already
# written into {song}_processed_{seed}.ext and the file's comment tag).
# Stored under %APPDATA%/Shimmer/recipes/<seed>.json AND linked into the
# original file's project JSON (by SHA-1 digest) so re-dropping either the
# original file or the exported filename can pull up the exact recipe.

def normalize_seed(raw: Optional[str]) -> Optional[str]:
    s = str(raw or "").strip().lstrip("#").lower()
    return s if _SEED_RE.match(s) else None


def extract_seed_from_filename(name: Optional[str]) -> Optional[str]:
    m = _FILENAME_SEED_RE.search(str(name or "").strip())
    return m.group(1).lower() if m else None


def extract_seed_from_tags(tags: Optional[Dict[str, Any]]) -> Optional[str]:
    if not isinstance(tags, dict):
        return None
    for key in ("comment", "description"):
        val = tags.get(key)
        if isinstance(val, str):
            m = _COMMENT_SEED_RE.search(val)
            if m:
                return m.group(1).lower()
    return None


def _recipe_path(seed: str) -> Optional[str]:
    s = normalize_seed(seed)
    return os.path.join(_recipes_dir(), f"{s}.json") if s else None


def load_recipe(seed: Optional[str]) -> Dict[str, Any]:
    path = _recipe_path(seed or "")
    if not path or not os.path.isfile(path):
        return {}
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def save_recipe(seed: str, recipe: Dict[str, Any],
                source_digest: Optional[str] = None) -> bool:
    """Save a mastering recipe under its 8-char seed and, when given, also
    link it onto the original source file's project record (by SHA-1)."""
    s = normalize_seed(seed)
    path = _recipe_path(s or "")
    if not s or not path:
        return False
    rec = dict(recipe)
    rec["seed"] = s
    now = time.time()
    rec.setdefault("created_at", now)
    rec.setdefault("created_at_iso", datetime.fromtimestamp(float(rec["created_at"]), tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"))
    if source_digest and _DIGEST_RE.match(source_digest):
        rec["source_digest"] = source_digest
    os.makedirs(_recipes_dir(), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(rec, f, indent=2)
    os.replace(tmp, path)

    if source_digest and _DIGEST_RE.match(source_digest):
        proj = load_project(source_digest)
        if not proj.get("name") and rec.get("source_name"):
            proj["name"] = rec["source_name"]
        proj["last_seed"] = s
        proj["master_recipe"] = rec
        proj.pop("master_draft", None)
        save_project(source_digest, proj)
    return True


def list_recipes(limit: int = 20) -> List[Dict[str, Any]]:
    """Most-recent-first recipe summaries for quick seed picking."""
    d = _recipes_dir()
    if not os.path.isdir(d):
        return []
    out: List[Dict[str, Any]] = []
    for fn in os.listdir(d):
        if not fn.endswith(".json"):
            continue
        seed = fn[:-5]
        if not _SEED_RE.match(seed):
            continue
        rec = load_recipe(seed)
        if not rec:
            continue
        out.append({
            "seed": seed,
            "source_name": rec.get("source_name", ""),
            "summary": rec.get("summary", ""),
            "created_at": rec.get("created_at", 0),
        })
    out.sort(key=lambda r: -float(r.get("created_at") or 0))
    return out[:limit]
