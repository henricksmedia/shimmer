"""Tag & Rename Editor API: lossless, zero-reencode metadata updates and safe
file renames for finished audio exports (WAV, FLAC, MP3, OGG, M4A).

Every write delegates to `shimmer.core.tags.write_tags`, which copies audio
frames bit-identically and replaces only the container's metadata chunk.
"""
from __future__ import annotations

import os
import re
from pathlib import Path
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Body, HTTPException
from fastapi.responses import JSONResponse

from .. import core
from . import jobs as jobs_mod

router = APIRouter()

TAGGABLE_EXTS = {".wav", ".flac", ".mp3", ".ogg", ".m4a", ".mp4"}
EDITABLE_FIELDS = (
    "title", "artist", "album_artist", "album", "genre",
    "year", "track", "copyright", "isrc",
)

# Strip noisy draft/version suffixes when proposing a clean title from filename.
_NOISE_PARENS = re.compile(
    r"\s*[\(\[](?:best|final|golive|go[\s_-]*live|lyrics|studio(?:\s*v?\d[\d.]*)?"
    r"|remaster(?:ed)?|master(?:ed)?|mix|draft|demo|v\d[\d.]*)[\)\]]",
    re.IGNORECASE,
)
_NOISE_TAIL = re.compile(
    r"(?:[\s_-]+(?:final|golive|go[\s_-]*live|remaster(?:ed)?|v\d+(?:\.\d+)*))+$",
    re.IGNORECASE,
)
_TRACK_PREFIX = re.compile(r"^\d{1,3}\s*[-–._]\s*")
_ILLEGAL_WIN = re.compile(r'[<>:"/\\|?*\x00-\x1f]')


def suggest_title(filename: str) -> str:
    """Clean, readable song title guess from a filename (strips Shimmer export
    suffixes, leading track numbers, and common draft/version markers)."""
    stem = Path(filename).stem
    clean = core.tags.title_from_stem(stem)
    clean = _TRACK_PREFIX.sub("", clean)
    clean = _NOISE_PARENS.sub("", clean)
    clean = _NOISE_TAIL.sub("", clean)
    clean = re.sub(r"\s+", " ", clean).strip(" -–_")
    return clean or core.tags.title_from_stem(stem)


def sanitize_filename_stem(raw: str) -> str:
    """Turn a user-provided title or stem into a safe cross-platform filename stem."""
    s = _ILLEGAL_WIN.sub("", str(raw or ""))
    s = re.sub(r"\s+", " ", s).strip().rstrip(". ")
    return s[:140].strip()


def _natural_key(name: str) -> List[Any]:
    return [int(p) if p.isdigit() else p.lower() for p in re.split(r"(\d+)", name)]


def _entry_for_file(p: Path) -> Dict[str, Any]:
    tags = core.tags.read_tags(str(p))
    return {
        "path": str(p),
        "name": p.name,
        "stem": p.stem,
        "ext": p.suffix.lower(),
        "size_bytes": p.stat().st_size,
        "tags": tags,
        "suggested_title": suggest_title(p.name),
    }


def _merge_tags(existing: Dict[str, str], updates: Dict[str, Any]) -> Dict[str, str]:
    """Merge edited fields while preserving Shimmer's provenance comment and
    software tag unless explicitly supplied."""
    merged: Dict[str, str] = {}
    for k in ("comment", "software"):
        if existing.get(k):
            merged[k] = existing[k]
    if "comment" in updates:
        v = str(updates.get("comment") or "").strip()
        if v:
            merged["comment"] = v
        else:
            merged.pop("comment", None)
    for k in EDITABLE_FIELDS:
        if k in updates:
            val = str(updates.get(k) or "").strip()
            if k == "year" and val:
                val = re.sub(r"[^0-9]", "", val)[:4]
            if val:
                merged[k] = val
        elif existing.get(k):
            merged[k] = existing[k]
    return merged


def _update_one_file(
    raw_path: str,
    updates: Dict[str, Any],
    rename_to: Optional[str] = None,
) -> Dict[str, Any]:
    p = Path(str(raw_path or "").strip())
    if not str(p) or not p.is_file():
        return {"ok": False, "path": raw_path, "error": "File not found"}
    ext = p.suffix.lower()
    if ext not in TAGGABLE_EXTS:
        return {"ok": False, "path": str(p), "error": f"Unsupported tag format: {ext or 'none'}"}

    existing = core.tags.read_tags(str(p))
    merged = _merge_tags(existing, updates or {})
    if not merged:
        return {"ok": False, "path": str(p), "error": "At least one tag field must be non-empty"}

    rep = core.tags.write_tags(str(p), merged)
    if not rep.get("written"):
        return {
            "ok": False,
            "path": str(p),
            "error": rep.get("reason") or "Could not write tags",
        }

    new_path = p
    renamed = False
    if rename_to is not None and str(rename_to).strip():
        clean_stem = sanitize_filename_stem(str(rename_to))
        if not clean_stem:
            return {"ok": False, "path": str(p), "error": "Invalid target filename"}
        cand = p.with_name(clean_stem + ext)
        same_case_insensitive = (
            os.name == "nt" and str(cand).lower() == str(p).lower()
        )
        if cand != p:
            if cand.exists() and not same_case_insensitive:
                return {
                    "ok": False,
                    "path": str(p),
                    "new_path": str(p),
                    "name": p.name,
                    "tags": core.tags.read_tags(str(p)),
                    "error": f"Tags saved, but could not rename: {cand.name} already exists",
                }
            try:
                os.replace(str(p), str(cand))
                new_path = cand
                renamed = True
            except OSError as e:
                return {
                    "ok": False,
                    "path": str(p),
                    "new_path": str(p),
                    "name": p.name,
                    "tags": core.tags.read_tags(str(p)),
                    "error": f"Tags saved, but rename failed: {e.strerror or e}",
                }

    return {
        "ok": True,
        "path": str(p),
        "new_path": str(new_path),
        "name": new_path.name,
        "stem": new_path.stem,
        "renamed": renamed,
        "form": rep.get("form", ""),
        "tags": core.tags.read_tags(str(new_path)),
    }


@router.post("/api/tags/scan")
async def scan_tags(payload: Dict[str, Any] = Body(...)) -> JSONResponse:
    """Read native metadata tags for every audio file in a folder or explicit path list."""
    folder = str((payload or {}).get("folder") or "").strip()
    raw_paths = (payload or {}).get("paths")

    files: List[Path] = []
    if folder:
        root = Path(folder)
        if not root.is_dir():
            raise HTTPException(404, f"Folder not found: {folder}")
        for child in root.iterdir():
            if child.is_file() and child.suffix.lower() in TAGGABLE_EXTS:
                files.append(child)
        files.sort(key=lambda c: _natural_key(c.name))
    elif isinstance(raw_paths, list) and raw_paths:
        for rp in raw_paths:
            p = Path(str(rp or "").strip())
            if p.is_file() and p.suffix.lower() in TAGGABLE_EXTS:
                files.append(p)
    else:
        raise HTTPException(400, "Provide a folder path or list of audio file paths")

    items = [_entry_for_file(p) for p in files]
    return JSONResponse({
        "folder": str(Path(folder).resolve()) if folder else "",
        "count": len(items),
        "files": items,
    })


@router.post("/api/tags/update")
async def update_tags(payload: Dict[str, Any] = Body(...)) -> JSONResponse:
    """Losslessly update tags (and optionally rename) one or more local audio files."""
    items = (payload or {}).get("items")
    if not isinstance(items, list) or not items:
        raise HTTPException(400, "Provide a non-empty items list")

    results = []
    ok_count = 0
    for item in items:
        if not isinstance(item, dict):
            results.append({"ok": False, "error": "Invalid item"})
            continue
        res = _update_one_file(
            item.get("path", ""),
            item.get("tags") if isinstance(item.get("tags"), dict) else {},
            rename_to=item.get("rename_to"),
        )
        if res.get("ok"):
            ok_count += 1
        results.append(res)

    return JSONResponse({
        "ok": ok_count == len(results),
        "updated": ok_count,
        "total": len(results),
        "results": results,
    })


@router.post("/api/tags/job/{job_id}")
async def update_job_tags(job_id: str, payload: Dict[str, Any] = Body(...)) -> JSONResponse:
    """Losslessly re-tag (and optionally rename the saved copy of) an already-exported
    job so the user never has to re-run Clean & Master just to fix a Title."""
    job = jobs_mod.JOB_STORE.get(job_id)
    if job is None:
        raise HTTPException(404, "Unknown export job")
    if job.status != "done":
        raise HTTPException(409, "Export job is not finished yet")

    updates = (payload or {}).get("tags") if isinstance((payload or {}).get("tags"), dict) else {}
    rename_to = (payload or {}).get("rename_to")

    targets: List[str] = []
    for p in (job.processed_path, job.trimmed_path):
        if p and os.path.isfile(p) and p not in targets:
            targets.append(p)
    if not targets:
        raise HTTPException(404, "Export output file no longer exists")

    last_res: Dict[str, Any] = {}
    for p in targets:
        last_res = _update_one_file(p, updates, rename_to=None)
        if not last_res.get("ok"):
            raise HTTPException(400, last_res.get("error") or "Could not update tags")

    # If the export was also copied to a user folder, update (and optionally rename) it too.
    saved_res: Optional[Dict[str, Any]] = None
    if job.saved_path and os.path.isfile(job.saved_path):
        saved_res = _update_one_file(job.saved_path, updates, rename_to=rename_to)
        if saved_res.get("ok") and saved_res.get("new_path"):
            job.saved_path = saved_res["new_path"]
        elif saved_res.get("error"):
            raise HTTPException(400, saved_res["error"])

    # If renamed, also update download stem so clicking Download uses the clean name.
    if rename_to is not None and str(rename_to).strip():
        clean_stem = sanitize_filename_stem(str(rename_to))
        if clean_stem:
            job.source_stem = clean_stem

    # Keep cached job metrics in sync with the newly written tags.
    if isinstance(job.metrics, dict):
        exp = job.metrics.get("export")
        if isinstance(exp, dict):
            tag_rep = exp.setdefault("tags", {})
            if isinstance(tag_rep, dict):
                tag_rep["written"] = True
                tag_rep["form"] = last_res.get("form") or tag_rep.get("form", "")
                tag_rep["tags"] = {
                    k: v for k, v in (last_res.get("tags") or {}).items() if k != "software"
                }
            if saved_res and saved_res.get("new_path"):
                sv = exp.get("saved")
                if isinstance(sv, dict):
                    sv["path"] = saved_res["new_path"]
                    sv["name"] = os.path.basename(saved_res["new_path"])

    return JSONResponse({
        "ok": True,
        "tags": last_res.get("tags") or {},
        "form": last_res.get("form", ""),
        "saved_path": job.saved_path or "",
        "saved_name": os.path.basename(job.saved_path) if job.saved_path else "",
    })
