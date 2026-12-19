"""Render and export: preview, prepare, process, progress, metrics, result,
cancel (docs/API.md §4).

Every route here renders with shimmer.core.render() and writes with
shimmer.core.export(), so the preview and the export are the same sound path
(the contract test "the preview is the export on a window").

The transition rule (docs/API.md §0): until the screens are re-wired, these
routes still accept the 1.x fields (preset, preset_strength, overrides,
repair) and map them through core.migrate(), and they still return the
fields the screens read.

Fixes against 1.1.1:

- **Upload once.** /api/process takes the session_id from /api/upload in
  place of the file. An expired session answers 404 and the screen sends the
  file again.
- **Exports read the whole original file,** never the 30-minute preview copy.
- **The preview matches the export,** level included. 1.1.1 matched each
  preview window's level on its own, so a quiet verse previewed louder than
  it would export.
- **Cancel.** POST /api/cancel/{job_id} stops a run between stages.
- **An unfinished result answers 409** with a JSON body, not 202.
- **Download names drop the preset:** {song}_{processed|removed|trimmed}_{id}.
"""
from __future__ import annotations

import asyncio
import dataclasses
import json
import math
import os
import shutil
import struct
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
from fastapi import APIRouter, BackgroundTasks, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse

from .. import core, projects_store, settings_store
from . import jobs as jobs_mod
from . import sessions

router = APIRouter()

# Set by shimmer/server.py when it includes this router: the version the
# export's provenance note names.
VERSION = "dev"


def configure(version: str) -> None:
    global VERSION
    VERSION = str(version)
    core.set_vocal_splitter(remix_vocal)


# Stem-split quality, best first: a split the Remix tab has already made for
# this file is used as it is (shimmer/stems.py, TIERS).
_STEM_TIERS = ("studio", "ultra", "best", "fast", "six")


def remix_vocal(path: str, sr: int, report: Any) -> Tuple[Optional[np.ndarray], str]:
    """The song's vocal from the Remix tab's splitter, for a fix that works
    on the vocal alone (the Vocal grain card's vocal mode). It reuses a split
    already made for this file, and never installs the splitter."""
    from .. import stems
    if not stems.stems_python() or not stems.env_ready():
        return None, "the Remix splitter is not installed"
    digest = stems.file_digest(path)
    cached = stems.cached_tiers(digest)
    tier = next((t for t in _STEM_TIERS if t in cached), None) or stems.default_tier()
    parts, _ = stems.separate(path, sr, tier=tier, digest=digest,
                              progress=lambda frac, msg, *_: report(str(msg)))
    vocal = parts.get("vocals")
    return (vocal, "") if vocal is not None else (None, "the split has no vocal")


# ── Requests to settings (the transition rule) ─────────────────────────

def settings_from_request(params: Optional[Dict[str, Any]], *, output_format: Optional[str] = None,
                          preserve_volume: bool = True, trim_silence: bool = False) -> core.Settings:
    """Settings from a request that may carry the 1.x fields, the new ones,
    or both. New fields win."""
    p = dict(params or {})
    s = core.migrate({
        "preset": p.get("preset"),
        "mastering": p.get("mastering") or {},
        "eq": p.get("eq") or {},
        "output_format": output_format or p.get("output_format") or "wav",
        "trim_silence": trim_silence,
    })
    changes: Dict[str, Any] = {"preserve_volume": bool(preserve_volume)}
    if isinstance(p.get("fixes"), dict):
        changes["fixes"] = p["fixes"]
    if "auto" in p:
        changes["auto"] = bool(p["auto"])
    if "comb_clean" in p:
        changes["comb_clean"] = bool(p["comb_clean"])
    if isinstance(p.get("fix_modes"), dict):
        changes["fix_modes"] = p["fix_modes"]
    master = p.get("mastering") if isinstance(p.get("mastering"), dict) else {}
    if "match_amount" in master:
        try:
            changes["match_amount"] = float(master["match_amount"])
        except (TypeError, ValueError):
            pass
    if "style" in master or "master_style" in master:
        raw_style = master.get("style", master.get("master_style"))
        if isinstance(raw_style, str) and raw_style.strip():
            changes["master_style"] = raw_style.strip().lower()
    if "reference_dynamics" in master:
        changes["reference_dynamics"] = bool(master["reference_dynamics"])
    if "custom_lufs" in master:
        raw_cl = master.get("custom_lufs")
        if raw_cl is None or raw_cl == "":
            changes["custom_lufs"] = None
        else:
            try:
                changes["custom_lufs"] = float(raw_cl)
            except (TypeError, ValueError):
                pass
    repair = p.get("repair")
    if isinstance(repair, dict) and repair.get("enabled") is False:
        # 1.x "static repair off": no Fixed tones, found or chosen.
        changes["auto"] = False
        changes["fixes"] = {k: v for k, v in changes.get("fixes", s.fixes).items() if k != "tones"}
    return s.replace(**changes)


def reference_for(params: Optional[Dict[str, Any]], sess: Any) -> Optional[core.Source]:
    """The session's reference track, when the request's mastering block
    sets the tone target or style to it."""
    m = (params or {}).get("mastering")
    if isinstance(m, dict) and (m.get("tone_target") == "reference"
                                or m.get("style") == "reference") and sess is not None:
        return getattr(sess, "reference", None)
    return None


def explicit_notches(params: Optional[Dict[str, Any]], sr: int) -> Optional[List[core.Notch]]:
    """The notch list the screen sent (Analyze's lines, some unticked), or
    None to let the engine scan."""
    repair = (params or {}).get("repair")
    if isinstance(repair, dict) and isinstance(repair.get("notches"), list):
        return core.NotchPlan.from_dict(repair, sr).notches
    return None


# ── Small helpers ───────────────────────────────────────────────────────

_FILENAME_SAFE = set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.")
_MEDIA = {".wav": "audio/wav", ".flac": "audio/flac", ".mp3": "audio/mpeg",
          ".ogg": "audio/ogg", ".m4a": "audio/mp4", ".zip": "application/zip"}


def safe_filename_stem(s: str) -> str:
    """Strip filesystem-hostile characters: spaces and brackets become
    underscores, anything else outside a small allowlist is dropped."""
    out = []
    for c in (s or ""):
        if c in _FILENAME_SAFE:
            out.append(c)
        elif c in " ()[]":
            out.append("_")
    return "".join(out).strip("._-")[:64]


def download_name(job: jobs_mod.Job, kind: str, ext: Optional[str] = None) -> str:
    """{song}_{processed|removed|trimmed}_{id8}.ext; a stems bundle keeps
    {song}_stems_{model}_{id8}.zip (docs/API.md §4)."""
    ext = ext if ext is not None else job.output_ext
    stem = safe_filename_stem(job.source_stem) or "audio"
    if ext == ".zip":
        return f"{stem}_{safe_filename_stem(job.preset_name) or 'stems'}_{job.id[:8]}{ext}"
    suffix = {"diff": "removed", "trimmed": "trimmed"}.get(kind, "processed")
    return f"{stem}_{suffix}_{job.id[:8]}{ext}"


def validated_save_folder(raw: str) -> str:
    """'' when unset; otherwise an existing (or just created) folder, or a
    400 that names the problem before a long run starts."""
    folder = (raw or "").strip()
    if not folder:
        return ""
    try:
        os.makedirs(folder, exist_ok=True)
    except OSError as e:
        raise HTTPException(400, f"Save folder not usable: {folder} ({e.strerror or e})")
    if not os.path.isdir(folder):
        raise HTTPException(400, f"Save folder is not a folder: {folder}")
    return os.path.abspath(folder)


def _finite(v: Any) -> Optional[float]:
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


def _json_safe(v: Any) -> Any:
    if isinstance(v, float):
        return v if math.isfinite(v) else None
    if isinstance(v, (np.floating,)):
        return _json_safe(float(v))
    if isinstance(v, (np.integer,)):
        return int(v)
    if isinstance(v, dict):
        return {k: _json_safe(x) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        return [_json_safe(x) for x in v]
    return v


def _measure(x: np.ndarray) -> Dict[str, float]:
    a = np.asarray(x, dtype=np.float64)
    peak = float(np.max(np.abs(a))) if a.size else 0.0
    rms = float(np.sqrt(np.mean(a ** 2))) if a.size else 0.0
    return {"peak_dbfs": 20.0 * math.log10(peak + 1e-12), "rms_dbfs": 20.0 * math.log10(rms + 1e-12),
            "peak_linear": peak, "rms_linear": rms}


def _slice_loudness_db(x: np.ndarray, sr: int) -> float:
    """Integrated LUFS of a preview slice; RMS dB for windows too short for
    BS.1770 gating."""
    v = core.meters.loudness(x, sr)
    if math.isfinite(v):
        return float(v)
    return float(20.0 * math.log10(float(np.sqrt(np.mean(np.asarray(x, np.float64) ** 2))) + 1e-9))


def _pass_label(source_path: str) -> str:
    """One more than the Shimmer notes already in the source's comment."""
    comment = core.tags.read_tags(source_path).get("comment", "") if source_path else ""
    prior = sum(1 for ln in comment.splitlines() if ln.strip().startswith("Shimmer"))
    return f"pass {prior + 1}"


def _eq_moves(s: core.Settings, sr: int) -> List[str]:
    """The EQ as applied, for the note: `5.6kHz +3.0dB Q0.8`."""
    if not s.eq_enabled:
        return []
    out = []
    for b in s.eq_bands:
        if not b.enabled or b.freq_hz >= 0.49 * sr:
            continue
        if b.type in ("bell", "low_shelf", "high_shelf") and abs(b.gain_db) < 0.05:
            continue
        f = f"{b.freq_hz / 1000:g}kHz" if b.freq_hz >= 1000 else f"{b.freq_hz:g}Hz"
        out.append(f"{f} {b.type}" if b.type not in ("bell", "low_shelf", "high_shelf")
                   else f"{f} {b.gain_db:+.1f}dB Q{b.q:g}")
    return out


def _note(pass_label: str, rendered: core.Rendered, eq_moves: List[str],
          seed: Optional[str] = None) -> str:
    """One provenance line for the comment tag, e.g.
    `Shimmer 2.0.0: pass 1, Fixed tones 2 notches, mastered -9 LUFS / -1 dBTP, seed #a3f9c21b`."""
    parts = [pass_label]
    # Every fix that ran, in chain order: Fixed tones with its notch count,
    # then each card's fix at its Amount.
    fixes = rendered.report.get("fixes", {})
    ran = []
    tones = fixes.get("tones")
    if isinstance(tones, dict) and tones.get("enabled"):
        n = int(tones.get("notches") or 0)
        ran.append(f"Fixed tones {n} notch{'es' if n != 1 else ''}")
    comb = fixes.get("comb")
    if isinstance(comb, dict) and comb.get("enabled"):
        sp = comb.get("spacing_hz")
        nt = int(comb.get("teeth") or 0)
        sp_s = f" {sp:g}Hz" if sp else ""
        ran.append(f"Spectral comb{sp_s} ({nt} teeth)")
    for card, rep in fixes.items():
        if card not in ("tones", "comb") and isinstance(rep, dict) and rep.get("enabled"):
            ran.append(f"{core.catalog.card(card).label} {round(float(rep.get('amount', 0.0)) * 100)}%")
    parts.extend(ran or ["no fixes"])
    if eq_moves:
        parts.append("EQ " + "; ".join(eq_moves))
    m = rendered.report.get("mastering", {})
    if m.get("enabled"):
        parts.append(f"mastered {m['target_lufs']:g} LUFS / {m['ceiling_dbtp']:g} dBTP")
    else:
        parts.append("cleaning only")
    if seed:
        parts.append(f"seed #{seed}")
    return f"Shimmer {VERSION}: " + ", ".join(parts)


def _recipe_summary(s: core.Settings, active_eq: int, has_trim: bool,
                    comb_ran: bool = False) -> str:
    parts: List[str] = []
    if s.mastering:
        try:
            parts.append(core.catalog.master_style(s.master_style).label)
        except KeyError:
            parts.append("Standard Polish")
        if s.tilt and s.tilt != "neutral":
            parts.append(s.tilt.capitalize())
    else:
        parts.append("No Mastering")
    if active_eq:
        parts.append(f"{active_eq} EQ band{'s' if active_eq != 1 else ''}")
    fix_bits = []
    if comb_ran:
        fix_bits.append("AI Fingerprint Shield")
    for k, v in s.fixes.items():
        if float(v) > 0:
            try:
                lbl = core.catalog.card(k).label
            except KeyError:
                lbl = k
            fix_bits.append(f"{lbl} {int(round(float(v) * 100))}%")
    if fix_bits:
        parts.append(", ".join(fix_bits[:2]) + (f" +{len(fix_bits) - 2}" if len(fix_bits) > 2 else ""))
    if has_trim:
        parts.append("Trim/Fades")
    return " · ".join(parts)


def _build_recipe(seed: str, source_name: str, output_name: str, s: core.Settings,
                  trim_in_s: float, trim_out_s: Optional[float],
                  fade_in_s: float, fade_out_s: float,
                  fade_in_shape: str, fade_out_shape: str,
                  fade_in_tension: float, fade_out_tension: float,
                  tone_family: str = "neutral",
                  fixes_report: Optional[Dict[str, Any]] = None,
                  metrics_summary: Optional[Dict[str, Any]] = None,
                  tags_written: Optional[Dict[str, str]] = None,
                  disabled_notches: Optional[List[float]] = None) -> Dict[str, Any]:
    active_eq = sum(1 for b in s.eq_bands if b.enabled) if s.eq_enabled else 0
    has_trim = (float(trim_in_s or 0.0) > 0 or trim_out_s is not None
                or float(fade_in_s or 0.0) > 0 or float(fade_out_s or 0.0) > 0)
    frep = dict(fixes_report or {})
    comb_rep = frep.get("comb") if isinstance(frep.get("comb"), dict) else None
    tones_rep = frep.get("tones") if isinstance(frep.get("tones"), dict) else None
    comb_ran = bool(comb_rep and comb_rep.get("enabled"))
    ai_det: Dict[str, Any] = {
        "comb_clean_enabled": bool(s.comb_clean),
        "comb_cleaned": comb_ran,
    }
    if comb_ran and comb_rep is not None:
        ai_det.update({
            "before_score": comb_rep.get("score"),
            "before_verdict": comb_rep.get("verdict"),
            "spacing_hz": comb_rep.get("spacing_hz"),
            "teeth_1_8k": comb_rep.get("teeth_1_8k"),
            "after_score": comb_rep.get("after_score"),
            "after_verdict": comb_rep.get("after_verdict"),
            "after_detected": comb_rep.get("after_detected"),
        })
    if tones_rep and tones_rep.get("enabled"):
        ai_det["notches"] = tones_rep.get("lines") or []
    clean_tags = {}
    if isinstance(tags_written, dict):
        for tk in ("title", "artist", "album_artist", "album", "genre", "year", "track", "copyright", "isrc"):
            if tags_written.get(tk):
                clean_tags[tk] = tags_written[tk]
    return _json_safe({
        "schema_version": 2,
        "shimmer_version": VERSION,
        "seed": seed,
        "source_name": source_name,
        "output_name": output_name,
        "summary": _recipe_summary(s, active_eq, has_trim, comb_ran=comb_ran),
        "comb_clean": bool(s.comb_clean),
        "fixes": {k: round(float(v), 3) for k, v in s.fixes.items() if float(v) > 0},
        "fix_modes": dict(s.fix_modes),
        "ai_detector": ai_det,
        "mastering": {
            "enabled": bool(s.mastering),
            "style": s.master_style,
            "tone_target": s.tone_target,
            "intensity": s.intensity,
            "tilt": s.tilt,
            "target": s.loudness_target,
            "custom_lufs": s.custom_lufs,
            "match_amount": round(float(s.match_amount), 3),
            "reference_dynamics": bool(s.reference_dynamics),
        },
        "eq": {
            "enabled": bool(s.eq_enabled),
            "bands": [
                {
                    "type": b.type,
                    "freq_hz": round(float(b.freq_hz), 2),
                    "gain_db": round(float(b.gain_db), 2),
                    "q": round(float(b.q), 3),
                    "enabled": bool(b.enabled),
                }
                for b in s.eq_bands
            ],
        },
        "trim": {
            "in_s": round(float(trim_in_s or 0.0), 4),
            "out_s": round(float(trim_out_s), 4) if trim_out_s is not None else None,
            "fade_in_s": round(float(fade_in_s or 0.0), 4),
            "fade_out_s": round(float(fade_out_s or 0.0), 4),
            "fade_in_shape": str(fade_in_shape or "smooth"),
            "fade_out_shape": str(fade_out_shape or "scurve"),
            "fade_in_tension": round(float(fade_in_tension or 0.0), 3),
            "fade_out_tension": round(float(fade_out_tension or 0.0), 3),
            "edges_reviewed": True,
        },
        "tone_family": str(tone_family or "neutral"),
        "output_format": s.format,
        "preserve_volume": bool(s.preserve_volume),
        "trim_silence": bool(s.trim_silence),
        "metrics": dict(metrics_summary or {}),
        "tags": clean_tags,
        "disabled_notches": [round(float(h), 1) for h in (disabled_notches or []) if np.isfinite(float(h))],
    })


def _loudness_block(x: np.ndarray, sr: int) -> Dict[str, Optional[float]]:
    return {"lufs_i": _finite(core.meters.loudness(x, sr)),
            "true_peak_dbtp": _finite(core.meters.true_peak_db(x, sr)),
            "lra": _finite(core.loudness_range(x, sr))}


def _build_tags(source_path: str, tags_req: Optional[Dict[str, Any]],
                note: str) -> Optional[Dict[str, str]]:
    """The tags to write, or None when the request turned tags off. The
    title falls back to the file name, an upload's "input_" prefix dropped."""
    if isinstance(tags_req, dict) and tags_req.get("enabled") is False:
        return None
    stem = Path(source_path).stem
    stem = stem[len("input_"):] if stem.startswith("input_") else stem
    req = dict(tags_req or {})
    if "keep_generator_tags" not in req:
        saved_cfg = settings_store.load_settings() or {}
        req["keep_generator_tags"] = bool(saved_cfg.get("keep_generator_tags", False))
    return core.tags.build_tags(core.tags.read_tags(source_path), req, title_hint=stem,
                                note=note if req.get("notes", True) else "",
                                software=f"Shimmer {VERSION}",
                                strip_generator=not bool(req.get("keep_generator_tags", False)))


# ── The export job ──────────────────────────────────────────────────────

def _run_export(job: jobs_mod.Job, source_path: str, s: core.Settings,
                notches: Optional[List[core.Notch]], trim_in_s: float,
                trim_out_s: Optional[float], tags_req: Optional[Dict[str, Any]],
                save_folder: str, reference: Optional[core.Source] = None,
                fade_in_s: float = 0.0, fade_out_s: float = 0.0,
                fade_in_shape: str = "smooth", fade_out_shape: str = "scurve",
                fade_in_tension: float = 0.0, fade_out_tension: float = 0.0,
                source_digest: str = "", source_name: str = "",
                tone_family: str = "neutral",
                disabled_notches: Optional[List[float]] = None) -> None:
    """The worker: runs in a thread. Every stage checks for cancel.
    `reference`: a reference track the tone moves toward, or None.
    `fade_in_s`, `fade_out_s`: the Trim card's fades, 0 for none."""
    prog = job.run
    prog.fraction(0.04)
    prog.stage("load", "Reading the file")
    x, sr = core.load_audio(source_path)
    cuts = float(trim_in_s or 0.0) > 0 or trim_out_s is not None
    fading = float(fade_in_s or 0.0) > 0 or float(fade_out_s or 0.0) > 0
    if cuts or fading:
        bits = []
        if float(trim_in_s or 0.0) > 0:
            bits.append(f"in at {float(trim_in_s):.2f} s")
        if trim_out_s is not None:
            bits.append(f"out at {float(trim_out_s):.2f} s")
        if float(fade_in_s or 0.0) > 0:
            bits.append(f"{float(fade_in_s):g} s fade in")
        if float(fade_out_s or 0.0) > 0:
            bits.append(f"{float(fade_out_s):g} s fade out")
        prog.fraction(0.08)
        prog.stage("edit", "Trimming the edges" if cuts else "Setting the fades",
                   " · ".join(bits) + (" (fades go on after mastering)" if fading else ""))
    x, edge_trim = core.apply_trim(x, sr, trim_in_s, trim_out_s)
    src = core.Source.from_array(x, sr, path=source_path)

    rendered = core.render(src, s, progress=prog, with_removed=True, notches=notches,
                           reference=reference)
    # The fades go on last, after the limiter and before the file is
    # written: the limiter can't flatten them, and no fix hears the quiet
    # ends. The dither is added after them, in export().
    faded, fades = core.apply_fades(
        rendered.audio, rendered.sr, fade_in_s, fade_out_s,
        fade_in_shape=fade_in_shape, fade_out_shape=fade_out_shape,
        fade_in_tension=fade_in_tension, fade_out_tension=fade_out_tension,
    )
    if fades["applied"]:
        rendered = dataclasses.replace(rendered, audio=faded)
    y, out_sr = rendered.audio, rendered.sr
    x_at = src.at_rate(out_sr)
    fmt = core.catalog.output_format(s.format)

    seed = job.id[:8].lower()
    note = _note(_pass_label(source_path), rendered, _eq_moves(s, out_sr), seed=seed)
    tags = _build_tags(source_path, tags_req, note)
    tags_on = tags is not None

    prog.fraction(0.90)
    prog.stage("export", "Writing the file",
               f"{fmt.label}" + (" · tags" if tags_on else "")
               + (" · silence trim" if s.trim_silence else "")
               + (" · saving to your folder" if save_folder else ""))
    processed_path = os.path.join(job.workdir, f"processed{fmt.ext}")
    diff_path = os.path.join(job.workdir, f"removed{fmt.ext}")
    exp = core.export(rendered, processed_path, source_path=source_path, tags=tags)
    # The removed signal is written as it is: any audition boost is the
    # screen's monitoring gain, never baked into a file.
    core.export(core.Rendered(rendered.removed, out_sr, {}, s, source_path), diff_path,
                source_path=source_path)

    trim_report: Dict[str, Any] = {"enabled": False}
    y_export, export_report = y, exp
    if s.trim_silence:
        y_trim, head, tail = core.trim_silence(y, out_sr)
        trimmed_path = os.path.join(job.workdir, f"trimmed{fmt.ext}")
        export_report = core.export(core.Rendered(y_trim, out_sr, {}, s, source_path),
                                    trimmed_path, source_path=source_path, tags=tags)
        job.trimmed_path = trimmed_path
        y_export = y_trim
        trim_report = {"enabled": True, "cut_head_s": round(head, 3), "cut_tail_s": round(tail, 3)}

    saved: Dict[str, Any] = {"enabled": False}
    if save_folder:
        kind = "trimmed" if s.trim_silence else "processed"
        src_path = job.trimmed_path if s.trim_silence else processed_path
        dest = os.path.join(save_folder, download_name(job, kind))
        try:
            os.makedirs(save_folder, exist_ok=True)
            shutil.copyfile(src_path, dest)
            job.saved_path = dest
            saved = {"enabled": True, "path": dest, "folder": save_folder, "name": os.path.basename(dest)}
        except OSError as e:
            saved = {"enabled": True, "folder": save_folder, "error": str(e.strerror or e)}

    prog.fraction(0.96)
    prog.stage("report", "Measuring the result")
    before = _loudness_block(x_at, out_sr)
    after = {"lufs_i": _finite(export_report["lufs"]),
             "true_peak_dbtp": _finite(export_report["true_peak_dbtp"]),
             "lra": _finite(core.loudness_range(y_export, out_sr))}
    m = rendered.report.get("mastering", {})
    mastering: Dict[str, Any] = {"enabled": bool(m.get("enabled"))}
    if m.get("enabled"):
        mastering.update({
            "target_lufs": m["target_lufs"], "ceiling_dbtp": m["ceiling_dbtp"],
            "gain_db": m["gain_db"], "intensity": s.intensity, "tilt": s.tilt,
            "style": m.get("style", s.master_style),
            "reference_dynamics": bool(m.get("reference_dynamics", s.reference_dynamics)),
            "tone_target": m.get("tone_target"), "match_amount": m.get("match_amount"),
            "eq_bands_db": m.get("tone_curve_db", []),
            "before": before, "after": after,
            "limiter": {"max_gain_reduction_db": m["limiter_gain_reduction_db"]},
            "limiter_gain_reduction": m["limiter_gain_reduction_db"],
            "leveler_gain_reduction": m.get("leveler_gain_reduction_db", 0.0),
            "shaper_gain_reduction": m.get("shaper_gain_reduction_db", 0.0),
            "health": m.get("health"),
            "estimated_true_peak": after["true_peak_dbtp"],
            "ab_match_gain_db": (before["lufs_i"] - after["lufs_i"])
            if before["lufs_i"] is not None and after["lufs_i"] is not None else 0.0,
            "lufs_error": (after["lufs_i"] - m["target_lufs"]) if after["lufs_i"] is not None else None,
        })
    corr_in, corr_out = core.stereo_correlation(x_at), core.stereo_correlation(y_export)
    loudness = {"input_lufs_i": before["lufs_i"], "output_lufs_i": after["lufs_i"],
                "input_plr_db": core.plr_db(x_at, out_sr, before["lufs_i"]),
                "output_plr_db": core.plr_db(y_export, out_sr, after["lufs_i"]),
                "input_correlation": corr_in, "output_correlation": corr_out}
    tag_report = dict(export_report.get("tags") or {})
    if tags is not None:
        tag_report["tags"] = {k: v for k, v in tags.items() if k != "software"}
    out_name = download_name(job, "trimmed" if s.trim_silence else "processed")
    export = {
        "format": fmt.ext.lstrip("."), "format_key": fmt.key,
        "subtype": fmt.subtype, "bit_depth": fmt.bits, "dither": fmt.bits == 16,
        "sample_rate": int(out_sr), "bitrate": fmt.bitrate,
        "lossy_trim_db": export_report.get("lossy_trim_db", 0.0),
        "clipped_samples": export_report.get("clipped_samples", 0),
        "tags": tag_report, "saved": saved,
        "name": out_name,
        "seed": seed,
        "size_bytes": os.path.getsize(job.trimmed_path if s.trim_silence else processed_path),
        # Every format's size for this master, for the size limit.
        "sizes": core.estimate_sizes(y_export, out_sr),
    }
    release = None
    if m.get("enabled"):
        release = core.release_check(
            y_export, out_sr, x_in=x_at, mastering=mastering, export=export,
            correlation=corr_out, duration_s=float(y_export.shape[0] / out_sr),
            tags=tag_report.get("tags"), tags_written=bool(tag_report.get("written")))
    try:
        digest = source_digest or core.file_digest(source_path)
        l_before = loudness.get("before") or {}
        l_after = loudness.get("after") or {}
        metrics_sum = {
            "lufs_before": l_before.get("lufs_i"),
            "lufs_after": l_after.get("lufs_i"),
            "true_peak_before_dbtp": l_before.get("true_peak_dbtp"),
            "true_peak_after_dbtp": l_after.get("true_peak_dbtp"),
            "lra_after": l_after.get("lra"),
            "duration_s": round(float(y.shape[0] / out_sr), 2) if out_sr > 0 else 0.0,
            "sample_rate": int(out_sr),
            "bit_depth": fmt.bits,
            "release_status": release.get("status") if isinstance(release, dict) else None,
        }
        recipe = _build_recipe(
            seed, source_name or os.path.basename(source_path), out_name, s,
            trim_in_s, trim_out_s, fade_in_s, fade_out_s,
            fade_in_shape, fade_out_shape, fade_in_tension, fade_out_tension,
            tone_family=tone_family,
            fixes_report=rendered.report.get("fixes", {}),
            metrics_summary=metrics_sum,
            tags_written=tag_report.get("tags") if tag_report.get("written") else None,
            disabled_notches=disabled_notches,
        )
        projects_store.save_recipe(seed, recipe, source_digest=digest)
        if saved.get("enabled") and not saved.get("error") and saved.get("folder"):
            sidecar = projects_store.write_seed_sidecar(saved["folder"], recipe)
            if sidecar:
                export["seed_archive_path"] = sidecar
    except Exception:  # noqa: BLE001 — recipe persistence must never fail an export
        pass
    tones = rendered.report.get("fixes", {}).get("tones")
    eq_bands = [b for b in s.eq_bands if b.enabled] if s.eq_enabled else []

    job.processed_path = processed_path
    job.diff_path = diff_path
    job.metrics = _json_safe({
        "spectra": core.spectra_report(x_at, y, rendered.removed, out_sr),
        "export": export,
        "release": release,
        "sample_rate": out_sr,
        "channels": int(y.shape[1]),
        "duration_s": float(y.shape[0] / out_sr),
        "input": _measure(x_at),
        "output": _measure(y),
        "pipeline": {"tone_curve_db": m.get("tone_curve_db", []), "side_width_compensation": {}},
        "mastering": mastering,
        "loudness": loudness,
        "trim": trim_report,
        "edge_trim": edge_trim,
        "fades": fades,
        "repair": tones if isinstance(tones, dict) else {"enabled": False, "notches": 0},
        "declick": {"enabled": False},
        "cutoff_hz": float(core.estimate_cutoff_hz(x_at, out_sr).get("cutoff_hz") or 0.0),
        "eq": {"enabled": bool(eq_bands), "bands": len(eq_bands)},
        "fixes": rendered.report.get("fixes", {}),
    })


async def _run_export_async(job: jobs_mod.Job, *args) -> None:
    loop = asyncio.get_running_loop()
    jobs_mod.pusher(job, loop)
    job.status = "running"
    try:
        await loop.run_in_executor(None, _run_export, job, *args)
    except Exception as e:  # noqa: BLE001  (Cancelled included)
        await jobs_mod.finish(job, e)
        return
    await jobs_mod.finish(job)


# ── Batch: one file at a time, the Master tab's way ─────────────────────

def _findings_json(src: core.Source, s: core.Settings) -> List[Dict[str, Any]]:
    return [dataclasses.asdict(f) for f in core.findings(src, s.loudness_target)]


def measure_file(source_path: str, s: core.Settings) -> Dict[str, Any]:
    """Album mode's first pass for one file: its level just before
    mastering's gain, and its findings. Nothing is written."""
    x, sr = core.load_audio(source_path)
    src = core.Source.from_array(x, sr, path=source_path)
    levels = core.premaster_levels(src, s)
    return _json_safe({
        "duration_s": float(x.shape[0] / sr),
        "input": _measure(x),
        "lufs_clean": _finite(levels["lufs_i"]),
        "true_peak_clean": _finite(levels["true_peak_dbtp"]),
        "findings": _findings_json(src, s),
    })


def export_file(source_path: str, s: core.Settings, dst: str, *,
                tags_req: Optional[Dict[str, Any]] = None,
                gain_db: Optional[float] = None,
                expected_lufs: Optional[float] = None,
                with_findings: bool = True) -> Dict[str, Any]:
    """One song rendered and written to `dst`, for Batch: the same render,
    tags, silence trim and release check as the Master tab's export.
    `gain_db` and `expected_lufs` are album mode's one gain and this song's
    level under it. Returns what the batch log shows."""
    x, sr = core.load_audio(source_path)
    src = core.Source.from_array(x, sr, path=source_path)
    rendered = core.render(src, s, gain_db=gain_db)
    y, out_sr = rendered.audio, rendered.sr
    x_at = src.at_rate(out_sr)
    fmt = core.catalog.output_format(s.format)
    tags = _build_tags(source_path, tags_req,
                       _note(_pass_label(source_path), rendered, _eq_moves(s, out_sr)))
    trim_report: Dict[str, Any] = {"enabled": False}
    if s.trim_silence:
        y, head, tail = core.trim_silence(y, out_sr)
        trim_report = {"enabled": True, "cut_head_s": round(head, 3), "cut_tail_s": round(tail, 3)}
    exp = core.export(core.Rendered(y, out_sr, rendered.report, s, source_path), dst,
                      source_path=source_path, tags=tags)
    written = bool((exp.get("tags") or {}).get("written"))
    m = rendered.report.get("mastering", {})
    lufs_out, tp_out = _finite(exp["lufs"]), _finite(exp["true_peak_dbtp"])
    release = None
    if m.get("enabled"):
        release = core.release_check(
            y, out_sr, x_in=x_at,
            mastering={"enabled": True, "target_lufs": m["target_lufs"],
                       "ceiling_dbtp": m["ceiling_dbtp"],
                       "after": {"lufs_i": lufs_out, "true_peak_dbtp": tp_out}},
            export={"format": fmt.ext.lstrip("."), "bit_depth": fmt.bits},
            correlation=core.stereo_correlation(y), duration_s=float(y.shape[0] / out_sr),
            tags={k: v for k, v in tags.items() if k != "software"} if tags else None,
            tags_written=written, expected_lufs=expected_lufs)
    return _json_safe({
        "duration_s": float(y.shape[0] / out_sr),
        "input": _measure(x_at),
        "output": _measure(y),
        "lufs_out": lufs_out,
        "true_peak_out": tp_out,
        "limiter_gr_db": m.get("limiter_gain_reduction_db"),
        "gain_db": m.get("gain_db"),
        "trim": trim_report,
        "tags_written": written,
        "release": release,
        "fixes": rendered.report.get("fixes", {}),
        "findings": _findings_json(src, s) if with_findings else None,
    })


# ── Routes ──────────────────────────────────────────────────────────────

@router.post("/api/process")
async def process(background: BackgroundTasks,
                  file: Optional[UploadFile] = File(None),
                  session_id: str = Form(""),
                  params: str = Form("{}"),
                  preserve_volume: bool = Form(True),
                  output_format: str = Form("wav"),
                  trim_silence: bool = Form(False),
                  trim_in_s: float = Form(0.0),
                  trim_out_s: Optional[float] = Form(None),
                  fade_in_s: float = Form(0.0),
                  fade_out_s: float = Form(0.0),
                  fade_in_shape: str = Form("smooth"),
                  fade_out_shape: str = Form("scurve"),
                  fade_in_tension: float = Form(0.0),
                  fade_out_tension: float = Form(0.0),
                  save_folder: str = Form("")) -> JSONResponse:
    try:
        p = json.loads(params or "{}")
    except json.JSONDecodeError as e:
        raise HTTPException(400, f"Invalid params JSON: {e}")
    try:
        fmt = core.catalog.output_format(output_format)
    except KeyError:
        raise HTTPException(400, f"Unsupported output format: {output_format}")
    folder = validated_save_folder(save_folder)
    s = settings_from_request(p, output_format=fmt.key, preserve_volume=preserve_volume,
                              trim_silence=trim_silence)

    sess = sessions.SESSIONS.get(session_id) if session_id else None
    if session_id and sess is None and file is None:
        raise HTTPException(404, "Session expired; send the file again")

    job = jobs_mod.JOB_STORE.create(output_ext=fmt.ext)
    if sess is not None:
        name, source_path = sess.original_name, sess.original_path
    else:
        if file is None:
            raise HTTPException(400, "Send a file or a session_id")
        name = Path(file.filename or "upload").name
        source_path = os.path.join(job.workdir, "input_" + name)
        with open(source_path, "wb") as f:
            while True:
                chunk = await file.read(1 << 20)
                if not chunk:
                    break
                f.write(chunk)
    # Exports never chain suffixes: a pass-2 file is named from the song.
    job.source_stem = core.tags.strip_shimmer_suffix(Path(name).stem) or "audio"
    job.original_path = source_path
    src_digest = sess.digest if sess is not None else ""
    tone_family = str(p.get("tone_family") or "neutral")
    raw_disabled = (p.get("repair") or {}).get("disabled_notches") if isinstance(p.get("repair"), dict) else None
    disabled_notches = [float(h) for h in raw_disabled if isinstance(h, (int, float))] if isinstance(raw_disabled, list) else None
    asyncio.create_task(_run_export_async(
        job, source_path, s, explicit_notches(p, 48000 if sess is None else sess.sr),
        trim_in_s, trim_out_s, p.get("tags") if isinstance(p.get("tags"), dict) else None,
        folder, reference_for(p, sess), fade_in_s, fade_out_s,
        fade_in_shape, fade_out_shape, fade_in_tension, fade_out_tension,
        src_digest, name, tone_family, disabled_notches))
    jobs_mod.JOB_STORE.sweep()
    return JSONResponse({"job_id": job.id, "seed": job.id[:8].lower()})


@router.get("/api/recipe/{seed}")
async def get_recipe(seed: str) -> JSONResponse:
    """Look up a previously exported track's exact mastering recipe by its
    8-character filename seed (e.g. a3f9c21b)."""
    norm = projects_store.normalize_seed(seed)
    if not norm:
        raise HTTPException(400, "Invalid seed (expected 8 hex characters)")
    rec = projects_store.load_recipe(norm)
    if not rec:
        raise HTTPException(404, f"No saved recipe found for seed #{norm}")
    return JSONResponse(_json_safe({"recipe": rec}))


@router.get("/api/recipe/{seed}/download")
async def download_recipe(seed: str) -> Response:
    """Download a saved seed recipe as a readable `<song>_seed-<seed>.json` file."""
    norm = projects_store.normalize_seed(seed)
    if not norm:
        raise HTTPException(400, "Invalid seed (expected 8 hex characters)")
    rec = projects_store.load_recipe(norm)
    if not rec:
        raise HTTPException(404, f"No saved recipe found for seed #{norm}")
    fname = projects_store.seed_archive_filename(rec)
    body = json.dumps(_json_safe(rec), indent=2).encode("utf-8")
    return Response(
        content=body,
        media_type="application/json",
        headers={"Content-Disposition": f'attachment; filename="{fname}"'},
    )


@router.get("/api/recipes")
async def list_recipes() -> JSONResponse:
    """Most-recent exported recipes so the user can pick a recent seed."""
    return JSONResponse(_json_safe({
        "recipes": projects_store.list_recipes(20),
        "recipes_dir": projects_store.recipes_dir(),
    }))


@router.get("/api/progress/{job_id}")
async def progress(job_id: str, request: Request) -> StreamingResponse:
    job = jobs_mod.JOB_STORE.get(job_id)
    if job is None:
        raise HTTPException(404, "Unknown job")

    async def stream():
        # The current status first, so a late listener has context.
        yield f"data: {json.dumps({'fraction': job.progress, 'status': job.status})}\n\n"
        async for msg in jobs_mod.events(job, request.is_disconnected):
            yield ": keepalive\n\n" if msg is None else f"data: {json.dumps(_json_safe(msg))}\n\n"

    return StreamingResponse(stream(), media_type="text/event-stream")


@router.post("/api/cancel/{job_id}")
async def cancel(job_id: str) -> JSONResponse:
    job = jobs_mod.JOB_STORE.get(job_id)
    if job is None:
        raise HTTPException(404, "Unknown job")
    if job.cancel():
        return JSONResponse({"cancelled": True})
    reason = ("it has already finished" if job.status in ("done", "error", "cancelled")
              else "this kind of job cannot be stopped early yet")
    return JSONResponse({"cancelled": False, "reason": reason})


@router.get("/api/metrics/{job_id}")
async def metrics(job_id: str) -> JSONResponse:
    job = jobs_mod.JOB_STORE.get(job_id)
    if job is None:
        raise HTTPException(404, "Unknown job")
    if job.status == "error":
        raise HTTPException(500, job.error or "Job failed")
    if job.status == "cancelled":
        return JSONResponse({"status": "cancelled"}, status_code=409)
    if job.status != "done":
        return JSONResponse({"status": job.status}, status_code=202)
    return JSONResponse({"status": "done", "metrics": job.metrics})


@router.get("/api/result/{job_id}")
async def result(job_id: str, kind: str = "processed"):
    job = jobs_mod.JOB_STORE.get(job_id)
    if job is None:
        raise HTTPException(404, "Unknown job")
    if job.status == "error":
        raise HTTPException(500, job.error or "Job failed")
    if job.status != "done":
        return JSONResponse({"status": job.status, "detail": "Job not finished"}, status_code=409)
    path = {"processed": job.processed_path, "diff": job.diff_path,
            "trimmed": job.trimmed_path}.get(kind)
    if not path or not os.path.isfile(path):
        raise HTTPException(404, f"No {kind} file for this job")
    ext = os.path.splitext(path)[1].lower()
    return FileResponse(path, media_type=_MEDIA.get(ext, "application/octet-stream"),
                        filename=download_name(job, kind, ext))


def _unique_dest(folder: str, filename: str) -> str:
    """Return a non-clobbering path inside `folder` (appends ' (2)', ' (3)' if taken)."""
    dest = os.path.join(folder, filename)
    if not os.path.exists(dest):
        return dest
    stem, ext = os.path.splitext(filename)
    for n in range(2, 1000):
        cand = os.path.join(folder, f"{stem} ({n}){ext}")
        if not os.path.exists(cand):
            return cand
    return dest


@router.post("/api/save-job")
async def save_job_to_folder(payload: Dict[str, Any]) -> JSONResponse:
    """Save an already-finished Master job directly into a chosen folder on disk
    without re-mastering or going through the browser's Downloads folder."""
    data = payload or {}
    job_id = str(data.get("job_id") or "").strip()
    raw_folder = str(data.get("folder") or "").strip()
    if not job_id:
        raise HTTPException(400, "Missing job_id")
    if not raw_folder:
        raise HTTPException(400, "Choose a folder to save into")
    folder = validated_save_folder(raw_folder)
    job = jobs_mod.JOB_STORE.get(job_id)
    if job is None:
        raise HTTPException(404, "Finished export expired; run Clean & Master again")
    if job.status != "done":
        raise HTTPException(409, "Export is not finished yet")
    req_kind = str(data.get("kind") or "").strip().lower()
    if req_kind in ("processed", "trimmed", "diff"):
        kind = req_kind
    else:
        kind = "trimmed" if (job.trimmed_path and os.path.isfile(job.trimmed_path)) else "processed"
    src_path = {"processed": job.processed_path, "diff": job.diff_path,
                "trimmed": job.trimmed_path}.get(kind)
    if not src_path or not os.path.isfile(src_path):
        raise HTTPException(404, f"No {kind} file available for this export")
    dest = _unique_dest(folder, download_name(job, kind))
    try:
        shutil.copyfile(src_path, dest)
    except OSError as e:
        raise HTTPException(500, f"Could not save to {folder}: {e.strerror or e}")
    job.saved_path = dest
    return JSONResponse({
        "ok": True,
        "path": dest,
        "folder": folder,
        "name": os.path.basename(dest),
    })


@router.post("/api/preview")
async def preview(payload: Dict[str, Any]) -> Response:
    """A looped window for live A/B, rendered by the same path as the export.

    One binary body per call, little-endian:
        [u32 json_len][json meta][u32 wav_len][processed wav][removed wav]
    """
    sess = sessions.SESSIONS.get(payload.get("session_id") or "")
    if sess is None:
        raise HTTPException(404, "Unknown session_id")
    try:
        start_s = float(payload.get("start_s", 0.0))
        end_s = float(payload.get("end_s", min(10.0, sess.duration_s)))
    except (TypeError, ValueError) as e:
        raise HTTPException(400, f"Invalid start_s/end_s: {e}")
    s = settings_from_request(payload, output_format=payload.get("output_format") or "wav",
                              preserve_volume=bool(payload.get("preserve_volume", True)))
    notches = explicit_notches(payload, sess.sr)
    if notches is None:
        notches = core.plan_from_lines(sess.repair_lines, sess.sr).notches
    ref = reference_for(payload, sess)

    include_removed = bool(payload.get("include_removed", True))

    def work() -> Tuple[core.Rendered, np.ndarray]:
        r = core.render(sess.source, s, window=(start_s, end_s),
                        with_removed=include_removed, notches=notches, reference=ref)
        a, b = round(start_s * r.sr), round(end_s * r.sr)
        return r, sess.source.at_rate(r.sr)[a:b]

    loop = asyncio.get_running_loop()
    t0 = time.time()
    try:
        rendered, original = await loop.run_in_executor(None, work)
    except Exception as e:  # noqa: BLE001
        raise HTTPException(500, f"Preview render failed: {e}")

    # Whole-song loudness delta (cached once on session) keeps Loudness-Matched A/B
    # steady across progressive chunks instead of jumping between verse and chorus.
    raw_lufs = getattr(sess, "_whole_raw_lufs", None)
    if raw_lufs is None:
        raw_lufs = _finite(core.meters.loudness(sess.source.audio, sess.source.sr))
        try:
            sess._whole_raw_lufs = raw_lufs
        except Exception:
            pass
    m_rep = rendered.report.get("mastering", {})
    whole_proc_lufs = _finite(m_rep.get("target_lufs")) if m_rep.get("enabled") else None

    meta = json.dumps(_json_safe({
        "duration_s": rendered.audio.shape[0] / rendered.sr,
        "sample_rate": rendered.sr,
        "render_ms": int((time.time() - t0) * 1000),
        "start_s": start_s,
        "end_s": end_s,
        "lufs_original": _slice_loudness_db(original, rendered.sr),
        "lufs_processed": _slice_loudness_db(rendered.audio, rendered.sr),
        "whole_lufs_original": raw_lufs,
        "whole_lufs_processed": whole_proc_lufs,
        "loudness_health": m_rep.get("health"),
    })).encode("utf-8")
    processed = core.wav_bytes(rendered.audio, rendered.sr)
    removed = (core.wav_bytes(np.clip(rendered.removed, -1.0, 1.0), rendered.sr)
               if include_removed and rendered.removed is not None else b"")
    body = b"".join([struct.pack("<I", len(meta)), meta,
                     struct.pack("<I", len(processed)), processed, removed])
    return Response(content=body, media_type="application/octet-stream")


async def _run_prepare_async(job: jobs_mod.Job, source: core.Source, s: core.Settings) -> None:
    loop = asyncio.get_running_loop()
    prog = jobs_mod.pusher(job, loop)
    job.status = "running"
    try:
        await loop.run_in_executor(None, core.prepare, source, s, prog)
    except Exception as e:  # noqa: BLE001  (Cancelled included)
        await jobs_mod.finish(job, e)
        return
    await jobs_mod.finish(job)


@router.post("/api/prepare")
async def prepare(payload: Dict[str, Any]) -> JSONResponse:
    """Get a slow fix ready for the loaded song: the whole-song work
    Shimmer's spectral de-noise needs once per song (about 50 s for a
    3-minute song), as a job the screen follows on /api/progress and can
    cancel. The body is the preview's.

    {"ready": true} when nothing is left to do. Otherwise {"ready": false,
    "job_id", "cards"}: the running job for this song if there is one, or a
    new one. A request that no longer needs it (the card was turned off)
    cancels the running job."""
    sess = sessions.SESSIONS.get(payload.get("session_id") or "")
    if sess is None:
        raise HTTPException(404, "Unknown session_id")
    s = settings_from_request(payload, output_format=payload.get("output_format") or "wav")
    pending = core.plans_pending(sess.source, s)
    running = sess.prepare_job
    if running is not None and running.status not in ("queued", "running"):
        running = sess.prepare_job = None
    if not pending:
        if running is not None:
            running.cancel()
        return JSONResponse({"ready": True})
    if running is None:
        running = sess.prepare_job = jobs_mod.JOB_STORE.create()
        asyncio.create_task(_run_prepare_async(running, sess.source, s))
        jobs_mod.JOB_STORE.sweep()
    return JSONResponse({"ready": False, "job_id": running.id, "cards": pending})


async def _run_detect_async(job: jobs_mod.Job, sess: sessions.Session) -> None:
    loop = asyncio.get_running_loop()
    prog = jobs_mod.pusher(job, loop)
    job.status = "running"
    names = {c.key: c.label for c in core.catalog.CARDS}

    def step(card: str, fraction: float) -> None:
        if card:
            prog.stage("fixes", "Listening", f"{names.get(card, card)}, {fraction:.0%}")

    try:
        found = await loop.run_in_executor(None, core.slow_findings, sess.source, step)
        already = {f.card for f in found}
        hints = await loop.run_in_executor(None, core.listen_hints, sess.source, already)
    except Exception as e:  # noqa: BLE001  (Cancelled included)
        await jobs_mod.finish(job, e)
        return
    sess.detect_findings = [dataclasses.asdict(f) for f in found]
    sess.listen_hints = hints
    job.metrics = {"findings": sess.detect_findings, "listen_hints": sess.listen_hints}
    await jobs_mod.finish(job)


@router.post("/api/detect")
async def detect(payload: Dict[str, Any]) -> JSONResponse:
    """The slow detectors for the loaded song (Shimmer, Vocal grain, Sibilance,
    Harshness), run once per song after the upload, as a job the screen follows
    on /api/progress. The upload's own findings are the fast ones.

    {"ready": true, "findings": [...], "listen_hints": [...]} once they have run;
    else {"ready": false, "job_id"}: the running job, or a new one."""
    sess = sessions.SESSIONS.get(payload.get("session_id") or "")
    if sess is None:
        raise HTTPException(404, "Unknown session_id")
    if sess.detect_findings is not None:
        return JSONResponse({"ready": True, "findings": sess.detect_findings,
                             "listen_hints": sess.listen_hints or []})
    running = sess.detect_job
    if running is not None and running.status not in ("queued", "running"):
        running = sess.detect_job = None
    if running is None:
        running = sess.detect_job = jobs_mod.JOB_STORE.create()
        asyncio.create_task(_run_detect_async(running, sess))
        jobs_mod.JOB_STORE.sweep()
    return JSONResponse({"ready": False, "job_id": running.id})


@router.post("/api/size")
async def size(payload: Dict[str, Any]) -> JSONResponse:
    """Every format's file size for the loaded song with these settings,
    before the run, for the size limit. The body is the preview's: the
    session and the same settings fields. Three windows are rendered as the
    export will be and the whole song scaled from them."""
    sess = sessions.SESSIONS.get(payload.get("session_id") or "")
    if sess is None:
        raise HTTPException(404, "Unknown session_id")
    s = settings_from_request(payload, output_format=payload.get("output_format") or "wav",
                              preserve_volume=bool(payload.get("preserve_volume", True)))
    loop = asyncio.get_running_loop()
    try:
        sizes = await loop.run_in_executor(None, core.estimate_sizes_for, sess.source, s,
                                           reference_for(payload, sess))
    except Exception as e:  # noqa: BLE001
        raise HTTPException(500, f"Size estimate failed: {e}")
    return JSONResponse({"duration_s": sess.duration_s, "sizes": sizes})


@router.post("/api/reference/view")
async def reference_view(payload: Dict[str, Any]) -> JSONResponse:
    """What matching the loaded reference track will do to the song, for the
    Mastering section's chart: both tone shapes, the EQ the match applies at
    this Amount and Tilt, where the top is not matched, and whether the two
    songs' drums differ a lot. The body is the preview's."""
    sess = sessions.SESSIONS.get(payload.get("session_id") or "")
    if sess is None:
        raise HTTPException(404, "Unknown session_id")
    if sess.reference is None:
        raise HTTPException(409, "No reference track loaded")
    s = settings_from_request(payload, output_format=payload.get("output_format") or "wav")
    loop = asyncio.get_running_loop()
    view = await loop.run_in_executor(None, core.reference_view, sess.source, sess.reference, s)
    return JSONResponse(_json_safe({**view, "reference": sess.reference_info}))


# ── The Signal Chain view ───────────────────────────────────────────────

def _song_facts(sess: Any) -> Dict[str, Any]:
    """The loaded song's name, rate, bit depth, channels and length."""
    bits, is_float = core.bit_depth(sess.original_path)
    return {"name": sess.original_name, "sample_rate": sess.sr, "channels": sess.channels,
            "duration_s": sess.duration_s, "bits": bits, "float": is_float}


@router.post("/api/chain")
async def chain(payload: Dict[str, Any]) -> JSONResponse:
    """What each stage does for these settings, for the Signal Chain view
    (core.describe_chain). The body is the Master tab's settings fields,
    plus session_id, cards {on, noted}, trim {in_s, out_s}, tags_enabled
    and save_folder; every one may be left out. Reads settings and the
    session's facts; touches no audio."""
    data = payload or {}
    s = settings_from_request(data, output_format=data.get("output_format") or "wav",
                              preserve_volume=bool(data.get("preserve_volume", True)),
                              trim_silence=bool(data.get("trim_silence", False)))
    sess = sessions.SESSIONS.get(data.get("session_id") or "")
    notches = explicit_notches(data, sess.sr if sess is not None else 48000)
    if notches is None and sess is not None:
        notches = core.plan_from_lines(sess.repair_lines, sess.sr).notches
    ref = reference_for(data, sess)

    t = data.get("trim") if isinstance(data.get("trim"), dict) else {}
    try:
        t_in = float(t.get("in_s") or 0.0)
        t_out = float(t["out_s"]) if t.get("out_s") is not None else None
    except (TypeError, ValueError):
        t_in, t_out = 0.0, None
    try:
        f_in = max(0.0, float(t.get("fade_in_s") or 0.0))
        f_out = max(0.0, float(t.get("fade_out_s") or 0.0))
    except (TypeError, ValueError):
        f_in = f_out = 0.0
    trim = (t_in, t_out) if (t_in > 0 or t_out is not None) else None
    fades = (f_in, f_out) if (f_in > 0 or f_out > 0) else None

    cards = data.get("cards") if isinstance(data.get("cards"), dict) else {}
    on = cards.get("on") if isinstance(cards.get("on"), list) else None
    noted = cards.get("noted") if isinstance(cards.get("noted"), list) else []
    # The gain, when the preview has already worked it out for these
    # settings (it renders from the same session copy).
    gain = (core.known_gain(sess.source, s, notches=notches, reference=ref, checked=True)
            if sess is not None else None)
    gain_checked = gain is not None
    if gain is None and sess is not None:
        gain = core.known_gain(sess.source, s, notches=notches, reference=ref)
    view = core.describe_chain(
        s, song=_song_facts(sess) if sess is not None else None, notches=notches,
        comb=sess.comb_analysis if sess is not None else None,
        trim=trim,
        fades=fades, gain_checked=gain_checked,
        reference=sess.reference_info if ref is not None else None,
        cards_on=[str(k) for k in on] if on is not None else None,
        noted=[str(k) for k in noted],
        tags=bool(data.get("tags_enabled", True)),
        save_folder=str(data.get("save_folder") or ""),
        gain_db=gain)
    return JSONResponse(_json_safe(view))
