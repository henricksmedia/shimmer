"""Local AI artifact (vocoder comb) scanner, clean-only, and Simple A/B routes.

Runs 100% locally via shimmer.core (zero uploads, zero rate limits, zero
third-party calls):

  POST /api/comb/scan-folder          Stream file-by-file scan results over SSE.
  POST /api/comb/scan-upload          Scan one uploaded/dropped audio file.
  POST /api/comb/clean-only           Run ONLY comb_repair (no mastering/EQ) on
                                      selected local files, streaming SSE progress.
  POST /api/comb/audition             Build synced Original / Cleaned / Removed
                                      WAV streams + waveform peaks for Simple A/B.
  GET  /api/comb/audition/{id}/{kind} Stream one synced WAV deck (`orig`, `clean`,
                                      or `removed`).
"""
from __future__ import annotations

import asyncio
import atexit
import json
import math
import os
import shutil
import tempfile
import time
import uuid
from collections import OrderedDict
from pathlib import Path
from typing import Any, Dict, List

import numpy as np
from fastapi import APIRouter, Body, File, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse

from .. import core, projects_store, settings_store

router = APIRouter()

_AUDIO_EXTS = {
    ".wav", ".flac", ".mp3", ".ogg", ".m4a",
    ".aac", ".aif", ".aiff", ".opus", ".wma",
}


def _json_safe(v: Any) -> Any:
    if isinstance(v, float):
        return v if math.isfinite(v) else None
    if isinstance(v, dict):
        return {k: _json_safe(x) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        return [_json_safe(x) for x in v]
    return v


def _collect_audio_files(folder: Path, recursive: bool) -> List[Path]:
    it = folder.rglob("*") if recursive else folder.iterdir()
    files = [p for p in it if p.is_file() and p.suffix.lower() in _AUDIO_EXTS]
    files.sort(key=lambda p: str(p).lower())
    return files


def _scan_one_file(path: str) -> Dict[str, Any]:
    x, sr = core.load_audio(path)
    res = core.analyze_comb(x, sr).as_dict()
    dur = float(x.shape[0] / sr) if sr > 0 else 0.0
    return {"sr": int(sr), "duration_s": round(dur, 1), "result": res}


@router.post("/api/comb/scan-folder")
async def api_comb_scan_folder(request: Request,
                               payload: Dict[str, Any] = Body(...)) -> StreamingResponse:
    """Scan a local folder of audio files and stream results over SSE."""
    data = payload or {}
    raw_folder = str(data.get("folder") or "").strip()
    recursive = bool(data.get("recursive", False))
    if not raw_folder or not os.path.isdir(raw_folder):
        raise HTTPException(400, f"Folder not found: {raw_folder or '(empty)'}")

    root = Path(os.path.abspath(raw_folder))
    files = _collect_audio_files(root, recursive=recursive)

    async def event_stream():
        t0 = time.perf_counter()
        counts = {"strong": 0, "moderate": 0, "faint": 0, "none": 0, "error": 0}
        yield f"data: {json.dumps({'type': 'start', 'folder': str(root), 'total': len(files), 'recursive': recursive})}\n\n"
        loop = asyncio.get_running_loop()
        for idx, fpath in enumerate(files, start=1):
            if await request.is_disconnected():
                return
            try:
                rel = str(fpath.relative_to(root))
            except ValueError:
                rel = fpath.name
            try:
                info = await loop.run_in_executor(None, _scan_one_file, str(fpath))
                verdict = str(info["result"].get("verdict") or "none")
                counts[verdict] = counts.get(verdict, 0) + 1
                msg = {
                    "type": "file",
                    "index": idx,
                    "total": len(files),
                    "name": fpath.name,
                    "rel_path": rel,
                    "path": str(fpath),
                    **info,
                }
            except Exception as e:  # noqa: BLE001
                counts["error"] += 1
                msg = {
                    "type": "file",
                    "index": idx,
                    "total": len(files),
                    "name": fpath.name,
                    "rel_path": rel,
                    "path": str(fpath),
                    "error": str(e),
                }
            yield f"data: {json.dumps(_json_safe(msg))}\n\n"

        elapsed = round(time.perf_counter() - t0, 1)
        done = {
            "type": "done",
            "folder": str(root),
            "total": len(files),
            "detected": counts["strong"] + counts["moderate"],
            "counts": counts,
            "elapsed_s": elapsed,
        }
        yield f"data: {json.dumps(done)}\n\n"

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@router.post("/api/comb/scan-upload")
async def api_comb_scan_upload(file: UploadFile = File(...)) -> JSONResponse:
    """Scan a single dropped/picked audio file locally."""
    name = Path(file.filename or "audio.wav").name
    suffix = Path(name).suffix.lower() or ".wav"
    fd, tmp_path = tempfile.mkstemp(prefix="shimmer_comb_", suffix=suffix)
    try:
        with os.fdopen(fd, "wb") as f:
            while True:
                chunk = await file.read(1 << 20)
                if not chunk:
                    break
                f.write(chunk)
        loop = asyncio.get_running_loop()
        info = await loop.run_in_executor(None, _scan_one_file, tmp_path)
    except Exception as e:  # noqa: BLE001
        raise HTTPException(400, f"Could not scan '{name}': {e}")
    finally:
        try:
            os.remove(tmp_path)
        except OSError:
            pass
    return JSONResponse(_json_safe({"name": name, **info}))


def _safe_out_path(in_path: Path, out_dir: Path, root_dir: Path | None = None) -> Path:
    """Build output path inside `out_dir` (preserving subfolder structure when
    `root_dir` is provided) and guaranteeing it never equals `in_path`."""
    if root_dir is not None:
        try:
            rel = in_path.relative_to(root_dir)
            cand = out_dir / rel
        except ValueError:
            cand = out_dir / in_path.name
    else:
        cand = out_dir / in_path.name
    if os.path.normcase(os.path.abspath(str(cand))) == os.path.normcase(os.path.abspath(str(in_path))):
        cand = cand.with_name(f"{cand.stem}_cleaned{cand.suffix}")
    return cand


@router.post("/api/comb/clean-only")
async def api_comb_clean_only(request: Request,
                              payload: Dict[str, Any] = Body(...)) -> StreamingResponse:
    """Run ONLY the surgical vocoder comb cleaner (zero mastering, zero EQ,
    zero other fixes) on one or more local files and stream progress over SSE."""
    data = payload or {}
    raw_paths = data.get("paths") or []
    if not isinstance(raw_paths, list) or not raw_paths:
        raise HTTPException(400, "No file paths provided.")
    paths = [Path(os.path.abspath(str(p))) for p in raw_paths if str(p).strip()]
    paths = [p for p in paths if p.is_file()]
    if not paths:
        raise HTTPException(400, "None of the selected files exist on disk.")

    raw_root = str(data.get("root_folder") or "").strip()
    root_dir = Path(os.path.abspath(raw_root)) if (raw_root and os.path.isdir(raw_root)) else None

    raw_out = str(data.get("output_folder") or "").strip()
    if raw_out:
        out_dir = Path(os.path.abspath(raw_out))
    else:
        base = root_dir if root_dir is not None else paths[0].parent
        out_dir = base / "_Comb_Cleaned"
    try:
        os.makedirs(out_dir, exist_ok=True)
    except OSError as e:
        raise HTTPException(400, f"Cannot create output folder '{out_dir}': {e}")

    async def event_stream():
        t0 = time.perf_counter()
        cleaned = skipped = errors = 0
        yield f"data: {json.dumps({'type': 'start', 'total': len(paths), 'output_folder': str(out_dir)})}\n\n"
        loop = asyncio.get_running_loop()
        saved_cfg = settings_store.load_settings() or {}
        strip_gen = not bool(data.get("keep_generator_tags", saved_cfg.get("keep_generator_tags", False)))
        for idx, src_path in enumerate(paths, start=1):
            if await request.is_disconnected():
                return
            dst_path = _safe_out_path(src_path, out_dir, root_dir=root_dir)
            try:
                res = await loop.run_in_executor(
                    None, lambda s_p=str(src_path), d_p=str(dst_path): core.clean_comb_only(
                        s_p, d_p, strip_generator=strip_gen),
                )
                if res.get("skipped"):
                    skipped += 1
                else:
                    cleaned += 1
                    try:
                        seed_id = uuid.uuid4().hex[:8]
                        b = res.get("before") or {}
                        a = res.get("after") or {}
                        clean_rec = {
                            "schema_version": 2,
                            "seed": seed_id,
                            "source_name": src_path.name,
                            "output_name": dst_path.name,
                            "summary": f"Vocoder Comb Only · {b.get('score', 0):.1f} → {a.get('verdict', 'none')} ({a.get('score', 0):.1f})",
                            "comb_clean": True,
                            "fixes": {},
                            "fix_modes": {},
                            "ai_detector": {
                                "comb_clean_enabled": True,
                                "comb_cleaned": True,
                                "before_score": b.get("score"),
                                "before_verdict": b.get("verdict"),
                                "spacing_hz": b.get("spacing_hz"),
                                "teeth_1_8k": b.get("teeth_1_8k"),
                                "after_score": a.get("score"),
                                "after_verdict": a.get("verdict"),
                                "after_detected": a.get("detected"),
                            },
                            "mastering": {"enabled": False},
                            "eq": {"enabled": False, "bands": []},
                            "trim": {"in_s": 0.0, "out_s": None, "fade_in_s": 0.0, "fade_out_s": 0.0},
                            "preserve_volume": False,
                            "trim_silence": False,
                        }
                        projects_store.save_recipe(seed_id, clean_rec)
                        projects_store.write_seed_sidecar(str(dst_path.parent), clean_rec)
                    except Exception:  # noqa: BLE001
                        pass
                msg = {
                    "type": "file",
                    "index": idx,
                    "total": len(paths),
                    "path": str(src_path),
                    "name": src_path.name,
                    **res,
                }
            except Exception as e:  # noqa: BLE001
                errors += 1
                msg = {
                    "type": "file",
                    "index": idx,
                    "total": len(paths),
                    "path": str(src_path),
                    "name": src_path.name,
                    "error": str(e),
                }
            yield f"data: {json.dumps(_json_safe(msg))}\n\n"

        done = {
            "type": "done",
            "total": len(paths),
            "cleaned": cleaned,
            "skipped": skipped,
            "errors": errors,
            "output_folder": str(out_dir),
            "elapsed_s": round(time.perf_counter() - t0, 1),
        }
        yield f"data: {json.dumps(done)}\n\n"

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


# ── Simple A/B audition cache (Original / Cleaned / Removed) ───────────────

_AUDITION_MAX = 4
_AUDITIONS: "OrderedDict[str, Dict[str, Any]]" = OrderedDict()


def _evict_auditions() -> None:
    while len(_AUDITIONS) > _AUDITION_MAX:
        _, old = _AUDITIONS.popitem(last=False)
        d = old.get("dir")
        if d and os.path.isdir(d):
            shutil.rmtree(d, ignore_errors=True)


def _cleanup_all_auditions() -> None:
    while _AUDITIONS:
        _, old = _AUDITIONS.popitem(last=False)
        d = old.get("dir")
        if d and os.path.isdir(d):
            shutil.rmtree(d, ignore_errors=True)


atexit.register(_cleanup_all_auditions)


def _waveform_bars(x: np.ndarray, n_bars: int = 240) -> List[float]:
    mono = x.mean(axis=1) if x.ndim == 2 else x
    if mono.size == 0:
        return [0.0] * n_bars
    step = max(1, mono.size // n_bars)
    trimmed = mono[:step * n_bars].reshape(n_bars, step)
    pks = np.max(np.abs(trimmed), axis=1)
    top = float(np.max(pks)) or 1.0
    return [round(float(v / top), 3) for v in pks]


def _prepare_audition_sync(in_path: str, cleaned_path: str = "") -> Dict[str, Any]:
    src = core.Source.load(in_path)
    x = src.audio
    sr = src.sr
    before = core.analyze_comb(x, sr)

    if cleaned_path and os.path.isfile(cleaned_path):
        c_src = core.Source.load(cleaned_path)
        y = c_src.at_rate(sr)
        n = min(x.shape[0], y.shape[0])
        x = x[:n]
        y = y[:n]
    else:
        pl = core.comb_repair.plan(x, sr, analysis=before)
        y = core.comb_repair.apply(x, sr, pl, amount=1.0)
        peak = float(np.max(np.abs(y))) if y.size else 0.0
        if peak > 0.999:
            y = (y.astype(np.float64) * (0.999 / peak)).astype(np.float32)

    after = core.analyze_comb(y, sr)
    rem = (x.astype(np.float64) - y.astype(np.float64)).astype(np.float32)

    orig_rms = float(np.sqrt(np.mean(x.astype(np.float64) ** 2))) + 1e-12
    rem_rms = float(np.sqrt(np.mean(rem.astype(np.float64) ** 2))) + 1e-12
    rem_rel_db = float(20.0 * math.log10(rem_rms / orig_rms))
    # Auto-boost recommendation for Removed track (capped safely so it stays clean)
    rem_pk = float(np.max(np.abs(rem))) + 1e-12
    max_safe_db = float(20.0 * math.log10(0.85 / rem_pk))
    auto_boost_db = max(0.0, min(28.0, -rem_rel_db - 6.0, max_safe_db))

    aid = uuid.uuid4().hex[:12]
    workdir = tempfile.mkdtemp(prefix=f"shimmer_ab_{aid}_")
    paths = {}
    for key, arr in (("orig", x), ("clean", y), ("removed", rem)):
        out_p = os.path.join(workdir, f"{key}.wav")
        # Write lightweight 16-bit PCM WAV via wav_bytes (fast instant load in browser)
        with open(out_p, "wb") as f:
            f.write(core.wav_bytes(arr, sr))
        paths[key] = out_p

    dur = float(x.shape[0] / sr) if sr > 0 else 0.0
    entry = {"dir": workdir, "paths": paths, "created": time.time()}
    _AUDITIONS[aid] = entry
    _evict_auditions()

    return {
        "audition_id": aid,
        "name": Path(in_path).name,
        "sr": int(sr),
        "duration_s": round(dur, 2),
        "before": before.as_dict(),
        "after": after.as_dict(),
        "removed_rel_db": round(rem_rel_db, 1),
        "auto_boost_db": round(auto_boost_db, 1),
        "peaks": _waveform_bars(x, 240),
        "urls": {
            "orig": f"/api/comb/audition/{aid}/orig",
            "clean": f"/api/comb/audition/{aid}/clean",
            "removed": f"/api/comb/audition/{aid}/removed",
        },
    }


@router.post("/api/comb/audition")
async def api_comb_audition(payload: Dict[str, Any] = Body(...)) -> JSONResponse:
    """Build synchronized Original / Cleaned / Removed WAV streams for simple A/B audition."""
    data = payload or {}
    in_path = str(data.get("path") or "").strip()
    cleaned_path = str(data.get("cleaned_path") or "").strip()
    if not in_path or not os.path.isfile(in_path):
        raise HTTPException(400, f"Audio file not found: {in_path or '(empty)'}")
    loop = asyncio.get_running_loop()
    try:
        info = await loop.run_in_executor(None, _prepare_audition_sync, in_path, cleaned_path)
    except Exception as e:  # noqa: BLE001
        raise HTTPException(400, f"Could not prepare A/B audition: {e}")
    return JSONResponse(_json_safe(info))


@router.get("/api/comb/audition/{audition_id}/{kind}")
async def api_comb_audition_audio(audition_id: str, kind: str) -> FileResponse:
    """Serve one synchronized stream (`orig`, `clean`, or `removed`) for the A/B player."""
    entry = _AUDITIONS.get(audition_id)
    if entry is None or kind not in ("orig", "clean", "removed"):
        raise HTTPException(404, "Audition clip not found or expired.")
    path = entry["paths"].get(kind)
    if not path or not os.path.isfile(path):
        raise HTTPException(404, "Audition file missing.")
    return FileResponse(path, media_type="audio/wav")
