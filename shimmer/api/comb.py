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
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse

from .. import core, projects_store, settings_store
from . import sessions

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


_SKIP_SUBDIRS = {
    "_originals", "_ai_cleaned", "_comb_cleaned", "_shimmer_seeds",
    ".git", "__pycache__", ".venv", ".venv-stems",
}

_VALID_SAVE_MODES = {"folder", "sibling_cleaned", "replace_archive"}


def _parse_subfolder_filter(raw: Any) -> List[str]:
    text = str(raw or "").strip()
    if not text:
        return []
    out: List[str] = []
    for part in text.split(","):
        cleaned = part.strip().strip("/\\").lower()
        if cleaned and cleaned not in out:
            out.append(cleaned)
    return out


def _collect_audio_files(folder: Path, recursive: bool,
                         subfolder_filter: List[str] | None = None) -> List[Path]:
    targets = set(subfolder_filter or [])
    walk = bool(recursive or targets)
    it = folder.rglob("*") if walk else folder.iterdir()
    files: List[Path] = []
    for p in it:
        if not p.is_file() or p.suffix.lower() not in _AUDIO_EXTS:
            continue
        if walk:
            try:
                rel_dirs = [d.lower() for d in p.relative_to(folder).parts[:-1]]
            except ValueError:
                rel_dirs = []
            if any(d in _SKIP_SUBDIRS for d in rel_dirs):
                continue
        if targets:
            if p.parent.name.lower() not in targets:
                continue
            if p.stem.lower().endswith("_cleaned"):
                continue
        files.append(p)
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
    subfolder_filter = _parse_subfolder_filter(data.get("subfolder_filter"))
    recursive = bool(data.get("recursive", False)) or bool(subfolder_filter)
    if not raw_folder or not os.path.isdir(raw_folder):
        raise HTTPException(400, f"Folder not found: {raw_folder or '(empty)'}")

    root = Path(os.path.abspath(raw_folder))
    files = _collect_audio_files(root, recursive=recursive, subfolder_filter=subfolder_filter)

    async def event_stream():
        t0 = time.perf_counter()
        counts = {"strong": 0, "moderate": 0, "faint": 0, "none": 0, "error": 0}
        yield f"data: {json.dumps({'type': 'start', 'folder': str(root), 'total': len(files), 'recursive': recursive, 'subfolder_filter': ', '.join(subfolder_filter)})}\n\n"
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


def _unique_backup_path(orig_dir: Path, filename: str) -> Path:
    """Return a non-colliding backup path inside `orig_dir` so an existing
    untouched original backup is never overwritten."""
    cand = orig_dir / filename
    if not cand.exists():
        return cand
    stem = cand.stem
    suffix = cand.suffix
    n = 2
    while True:
        alt = orig_dir / f"{stem}_orig_{n}{suffix}"
        if not alt.exists():
            return alt
        n += 1


def _sibling_cleaned_path(src_path: Path) -> Path:
    stem = src_path.stem
    suffix = src_path.suffix
    cand = src_path.with_name(f"{stem}_cleaned{suffix}")
    if os.path.normcase(os.path.abspath(str(cand))) == os.path.normcase(os.path.abspath(str(src_path))):
        cand = src_path.with_name(f"{stem}_ai_cleaned{suffix}")
    return cand


def _clean_one_with_mode(src_path: Path, save_mode: str, out_dir: Path | None,
                         root_dir: Path | None, strip_gen: bool) -> Dict[str, Any]:
    """Run comb-only cleaning on one file using the requested save_mode:
      - 'folder': write to `out_dir` preserving subfolder layout under `root_dir`.
      - 'sibling_cleaned': write `<stem>_cleaned<ext>` right next to `src_path`.
      - 'replace_archive': render to a temp file, move untouched original to
        `<parent>/_originals/<name>`, and atomically place cleaned audio at `src_path`.
    """
    if save_mode == "replace_archive":
        tmp_path = src_path.with_name(f".{src_path.stem}.shimmer_tmp_{uuid.uuid4().hex[:6]}{src_path.suffix}")
        try:
            res = core.clean_comb_only(str(src_path), str(tmp_path), strip_generator=strip_gen)
            if res.get("skipped"):
                try:
                    if tmp_path.exists():
                        tmp_path.unlink()
                except OSError:
                    pass
                return res
            if not tmp_path.is_file() or tmp_path.stat().st_size == 0:
                raise RuntimeError("Cleaned output file was not written.")
            orig_dir = src_path.parent / "_originals"
            os.makedirs(orig_dir, exist_ok=True)
            backup_path = _unique_backup_path(orig_dir, src_path.name)
            shutil.move(str(src_path), str(backup_path))
            try:
                os.replace(str(tmp_path), str(src_path))
            except Exception:
                # Roll back so the original file is never stranded.
                try:
                    if not src_path.exists() and backup_path.exists():
                        shutil.move(str(backup_path), str(src_path))
                except OSError:
                    pass
                raise
            res["out_path"] = str(src_path)
            res["backup_path"] = str(backup_path)
            return res
        finally:
            try:
                if tmp_path.exists():
                    tmp_path.unlink()
            except OSError:
                pass

    if save_mode == "sibling_cleaned":
        dst_path = _sibling_cleaned_path(src_path)
    else:
        assert out_dir is not None
        dst_path = _safe_out_path(src_path, out_dir, root_dir=root_dir)
    res = core.clean_comb_only(str(src_path), str(dst_path), strip_generator=strip_gen)
    if not res.get("skipped"):
        res.setdefault("out_path", str(dst_path))
    return res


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

    save_mode = str(data.get("save_mode") or "folder").strip().lower()
    if save_mode not in _VALID_SAVE_MODES:
        raise HTTPException(400, f"Unsupported save_mode: {save_mode}")

    raw_root = str(data.get("root_folder") or "").strip()
    root_dir = Path(os.path.abspath(raw_root)) if (raw_root and os.path.isdir(raw_root)) else None

    out_dir: Path | None = None
    if save_mode == "folder":
        raw_out = str(data.get("output_folder") or "").strip()
        if raw_out:
            out_dir = Path(os.path.abspath(raw_out))
        else:
            base = root_dir if root_dir is not None else paths[0].parent
            out_dir = base / "_AI_Cleaned"
        try:
            os.makedirs(out_dir, exist_ok=True)
        except OSError as e:
            raise HTTPException(400, f"Cannot create output folder '{out_dir}': {e}")
        display_out = str(out_dir)
    else:
        display_out = str(root_dir if root_dir is not None else paths[0].parent)

    async def event_stream():
        t0 = time.perf_counter()
        cleaned = skipped = errors = 0
        yield f"data: {json.dumps({'type': 'start', 'total': len(paths), 'save_mode': save_mode, 'output_folder': display_out})}\n\n"
        loop = asyncio.get_running_loop()
        saved_cfg = settings_store.load_settings() or {}
        strip_gen = not bool(data.get("keep_generator_tags", saved_cfg.get("keep_generator_tags", False)))
        for idx, src_path in enumerate(paths, start=1):
            if await request.is_disconnected():
                return
            try:
                res = await loop.run_in_executor(
                    None, lambda s_p=src_path: _clean_one_with_mode(
                        s_p, save_mode, out_dir, root_dir, strip_gen),
                )
                if res.get("skipped"):
                    skipped += 1
                else:
                    cleaned += 1
                    try:
                        seed_id = uuid.uuid4().hex[:8]
                        b = res.get("before") or {}
                        a = res.get("after") or {}
                        dst_path = Path(res.get("out_path") or str(src_path))
                        clean_rec = {
                            "schema_version": 2,
                            "seed": seed_id,
                            "source_name": src_path.name,
                            "output_name": dst_path.name,
                            "save_mode": save_mode,
                            "backup_path": res.get("backup_path") or "",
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
                        # Keep Seed JSON sidecars out of source/distribute folders:
                        # put them in output folder (folder mode) or <root>/_Shimmer_Seeds.
                        sidecar_dir = str(dst_path.parent) if save_mode == "folder" else (str(root_dir) if root_dir is not None else "")
                        if sidecar_dir:
                            projects_store.write_seed_sidecar(sidecar_dir, clean_rec)
                    except Exception:  # noqa: BLE001
                        pass
                msg = {
                    "type": "file",
                    "index": idx,
                    "total": len(paths),
                    "path": str(src_path),
                    "name": src_path.name,
                    "save_mode": save_mode,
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
                    "save_mode": save_mode,
                    "error": str(e),
                }
            yield f"data: {json.dumps(_json_safe(msg))}\n\n"

        done = {
            "type": "done",
            "total": len(paths),
            "cleaned": cleaned,
            "skipped": skipped,
            "errors": errors,
            "save_mode": save_mode,
            "output_folder": display_out,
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

    # Keep full float32 `removed` for zero-quantization per-signal isolation
    rem_npy = os.path.join(workdir, "rem.npy")
    np.save(rem_npy, rem.astype(np.float32))

    signals = before.audible_signals(max_signals=12)
    for sig in signals:
        sig["url"] = f"/api/comb/audition/{aid}/signal/{sig['index']}"

    dur = float(x.shape[0] / sr) if sr > 0 else 0.0
    entry = {
        "dir": workdir,
        "paths": paths,
        "rem_npy": rem_npy,
        "sr": int(sr),
        "signals": signals,
        "signal_cache": {},
        "created": time.time(),
    }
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
        "signals": signals,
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


def _build_isolated_signal_sync(entry: Dict[str, Any], idx: int) -> tuple[str, float]:
    cached = entry["signal_cache"].get(idx)
    if cached and os.path.isfile(cached[0]):
        return cached
    sig_meta = entry["signals"][idx]
    rem = np.load(entry["rem_npy"])
    sr = int(entry["sr"])
    iso = core.comb_repair.isolate_removed_signal(
        rem, sr,
        hz=float(sig_meta["hz"]),
        half_bw_hz=float(sig_meta.get("half_bw_hz", 16.0)),
        channel=str(sig_meta.get("channel", "Mid+Side")),
    )
    # Audition normalization: bring single isolated tones to a clear, comfortable
    # listening level right beside a -9 LUFS master (~-14 dBFS RMS, peak strictly
    # capped at -4.5 dBFS / 0.60, max +66 dB gain so even quiet 14-16 kHz carriers
    # are genuinely audible). For Side-only signals, fold L-R in-phase to mono so
    # speakers/soundbars never antiphase-cancel the soloed tone to silence.
    iso64 = iso.astype(np.float64)
    if iso64.ndim == 2 and iso64.shape[1] >= 2 and str(sig_meta.get("channel", "")).lower() == "side":
        side_mono = 0.5 * (iso64[:, 0] - iso64[:, 1])
        iso64 = np.stack([side_mono, side_mono], axis=1)
    rms = float(np.sqrt(np.mean(iso64 ** 2))) + 1e-12
    pk = float(np.max(np.abs(iso64))) + 1e-12
    gain_lin = max(1.0, min(0.20 / rms, 0.60 / pk, 10.0 ** (66.0 / 20.0)))
    pre_gain_db = round(20.0 * math.log10(gain_lin), 1)
    out_arr = np.clip(iso64 * gain_lin, -0.95, 0.95).astype(np.float32)

    out_p = os.path.join(entry["dir"], f"sig_{idx}.wav")
    with open(out_p, "wb") as f:
        f.write(core.wav_bytes(out_arr, sr))
    entry["signal_cache"][idx] = (out_p, pre_gain_db)
    return out_p, pre_gain_db


@router.get("/api/comb/audition/{audition_id}/signal/{idx}")
async def api_comb_audition_signal(audition_id: str, idx: int) -> FileResponse:
    """Serve one isolated removed AI signal (phase-aligned with orig & clean)."""
    entry = _AUDITIONS.get(audition_id)
    if entry is None:
        raise HTTPException(404, "Audition clip not found or expired.")
    signals = entry.get("signals") or []
    if idx < 0 or idx >= len(signals):
        raise HTTPException(404, "Signal index out of range.")
    loop = asyncio.get_running_loop()
    try:
        out_p, pre_gain_db = await loop.run_in_executor(
            None, _build_isolated_signal_sync, entry, idx,
        )
    except Exception as e:  # noqa: BLE001
        raise HTTPException(500, f"Could not isolate signal: {e}")
    return FileResponse(
        out_p,
        media_type="audio/wav",
        headers={
            "X-Shimmer-PreGain-Db": str(pre_gain_db),
            "Cache-Control": "no-store",
        },
    )


def _session_comb_signal_sync(sess: Any, idx: int, start_s: float, dur_s: float) -> tuple[bytes, float]:
    x = sess.source.audio
    sr = int(sess.source.sr)
    # Reuse the session's cached comb plan when Live Audition / AI Sweep already built it.
    plan = sess.source._remember(
        ("comb_plan", sr),
        lambda: core.comb_repair.plan(x, sr),
    )
    analysis = plan.analysis if plan is not None else None
    if analysis is None or not analysis.detected:
        raise ValueError("No AI fingerprint detected on this session.")
    signals = analysis.audible_signals()
    if idx < 0 or idx >= len(signals):
        raise IndexError("Signal index out of range.")
    sig_meta = signals[idx]

    n_total = x.shape[0]
    win_n = min(n_total, max(sr * 4, int(round(float(dur_s) * sr))))
    i0 = max(0, min(n_total - win_n, int(round(float(start_s) * sr))))
    i1 = min(n_total, i0 + win_n)

    # Fast path: reuse whole_comb if render() already cached it; otherwise clean ONLY
    # this short window (+1 s lead/tail pad) so first-click solo responds in ~0.15 s!
    whole_cleaned = None
    latest = getattr(sess.source, "_latest", None)
    if isinstance(latest, dict):
        wc = latest.get("whole_comb")
        if wc is not None and wc[0] == (int(sr), True):
            whole_cleaned = wc[1]

    if whole_cleaned is not None and whole_cleaned.shape[0] == n_total:
        seg = (x[i0:i1].astype(np.float64) - whole_cleaned[i0:i1].astype(np.float64)).astype(np.float32)
    else:
        pad = int(round(1.0 * sr))
        a = max(0, i0 - pad)
        b = min(n_total, i1 + pad)
        x_pad = x[a:b]
        c_pad = core.comb_repair.apply(x_pad, sr, plan, amount=1.0, offset=a)
        seg = (x_pad[i0 - a:i1 - a].astype(np.float64)
               - c_pad[i0 - a:i1 - a].astype(np.float64)).astype(np.float32)

    iso = core.comb_repair.isolate_removed_signal(
        seg, sr,
        hz=float(sig_meta["hz"]),
        half_bw_hz=float(sig_meta.get("half_bw_hz", 16.0)),
        channel=str(sig_meta.get("channel", "Mid+Side")),
    )
    # Fold Side-only signals in-phase to mono for audition so speakers never
    # antiphase-cancel them to silence, and normalize to a clear -14 dBFS RMS
    # (peak strictly capped at -4.5 dBFS / 0.60, max +66 dB gain).
    iso64 = iso.astype(np.float64)
    if iso64.ndim == 2 and iso64.shape[1] >= 2 and str(sig_meta.get("channel", "")).lower() == "side":
        side_mono = 0.5 * (iso64[:, 0] - iso64[:, 1])
        iso64 = np.stack([side_mono, side_mono], axis=1)
    rms = float(np.sqrt(np.mean(iso64 ** 2))) + 1e-12
    pk = float(np.max(np.abs(iso64))) + 1e-12
    gain_lin = max(1.0, min(0.20 / rms, 0.60 / pk, 10.0 ** (66.0 / 20.0)))
    pre_gain_db = round(20.0 * math.log10(gain_lin), 1)
    out_arr = np.clip(iso64 * gain_lin, -0.95, 0.95).astype(np.float32)
    return core.wav_bytes(out_arr, sr), pre_gain_db


@router.get("/api/session/{session_id}/comb-signal/{idx}")
async def api_session_comb_signal(
    session_id: str,
    idx: int,
    start_s: float = 0.0,
    dur_s: float = 16.0,
) -> Response:
    """Isolate and stream a single removed AI frequency for the active Master session."""
    sess = sessions.SESSIONS.get(session_id)
    if sess is None:
        raise HTTPException(404, "Unknown session_id")
    loop = asyncio.get_running_loop()
    try:
        wav, pre_gain_db = await loop.run_in_executor(
            None, _session_comb_signal_sync, sess, idx, max(0.0, float(start_s)), min(30.0, max(4.0, float(dur_s))),
        )
    except IndexError as e:
        raise HTTPException(404, str(e))
    except ValueError as e:
        raise HTTPException(400, str(e))
    except Exception as e:  # noqa: BLE001
        raise HTTPException(500, f"Could not isolate signal: {e}")
    return Response(
        content=wav,
        media_type="audio/wav",
        headers={
            "X-Shimmer-PreGain-Db": str(pre_gain_db),
            "Cache-Control": "no-store",
        },
    )
