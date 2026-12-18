"""Sessions: the song is uploaded once, and every tab reuses it
(docs/API.md §2 and §1 decision 1).

A rewrite of shimmer/preview_store.py (ARCHITECTURE §16: Rewrite). The
session keeps the names the 1.x routes use (samples, sr, original_path,
track_analysis, repair_lines, digest, stems, stems_info), so Remix and the
stem routes work unchanged while they wait for their turn to move.

Fixes against 1.1.1:

- **The original file lives in the session's folder,** so it is deleted with
  the session. 1.1.1 wrote every upload to a separate temporary folder that
  nothing ever removed (ARCHITECTURE §10).
- **Exports read `original_path`, the whole file.** The session's samples
  are a preview copy that stops at 30 minutes (API.md §0).
- **A silent upload no longer fails.** Its loudness is -inf, which JSON
  cannot carry; it is sent as null.
"""
from __future__ import annotations

import asyncio
import dataclasses
import math
import os
import shutil
import tempfile
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
from fastapi import APIRouter, Body, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse, JSONResponse

from .. import core
from .. import projects_store, stems

# Files longer than this still upload and export whole; the preview copy
# kept in memory stops here (float32 stereo at 48 kHz is ~22 MB a minute).
MAX_SECONDS_CACHED = 30 * 60
# A session unused this long is removed, with its folder and original.
SESSION_TTL_SECONDS = 60 * 60


def clamp_samples_for_preview(x: np.ndarray, sr: int) -> np.ndarray:
    """The preview copy: at most MAX_SECONDS_CACHED of the song."""
    max_n = int(MAX_SECONDS_CACHED * sr)
    return x[:max_n].copy() if x.shape[0] > max_n else x


@dataclass(eq=False)
class Session:
    id: str
    workdir: str
    source: core.Source                   # the preview copy
    original_path: str                    # the whole uploaded file
    original_name: str
    created_at: float = field(default_factory=time.time)
    last_used: float = field(default_factory=time.time)
    track_analysis: Dict[str, Any] = field(default_factory=dict)
    repair_lines: list = field(default_factory=list)
    comb_analysis: Optional[Dict[str, Any]] = None
    digest: str = ""
    stems: Optional[Dict[str, np.ndarray]] = None
    stems_info: Dict[str, Any] = field(default_factory=dict)
    # A reference track for tone matching (Master tab), when one is loaded.
    # It lives and dies with the song's session.
    reference: Optional[core.Source] = None
    reference_info: Dict[str, Any] = field(default_factory=dict)
    # The job getting a slow fix ready for this song (POST /api/prepare),
    # while it runs, so a second request follows it instead of starting another.
    prepare_job: Optional[Any] = None
    # The slow detectors (POST /api/detect): the job running them, and
    # their findings once done ([] when none fired; None: not run yet).
    detect_job: Optional[Any] = None
    detect_findings: Optional[List[Any]] = None
    listen_hints: Optional[List[Dict[str, Any]]] = None

    @property
    def samples(self) -> np.ndarray:
        return self.source.audio

    @property
    def sr(self) -> int:
        return self.source.sr

    @property
    def duration_s(self) -> float:
        return float(self.samples.shape[0] / self.sr)

    @property
    def channels(self) -> int:
        return int(self.samples.shape[1])

    def touch(self) -> None:
        self.last_used = time.time()

    def cleanup(self) -> None:
        if self.workdir and os.path.isdir(self.workdir):
            shutil.rmtree(self.workdir, ignore_errors=True)


class SessionStore:
    """The sessions of this server process."""

    def __init__(self) -> None:
        self._sessions: Dict[str, Session] = {}

    def reserve(self) -> Tuple[str, str]:
        """A new session id and its folder, to write the upload into."""
        sid = uuid.uuid4().hex
        return sid, tempfile.mkdtemp(prefix=f"shimmer_sess_{sid[:8]}_")

    def create(self, samples: np.ndarray, sr: int, original_path: str,
               original_name: str, sid: Optional[str] = None,
               workdir: Optional[str] = None) -> Session:
        if sid is None or workdir is None:
            sid, workdir = self.reserve()
        sess = Session(id=sid, workdir=workdir,
                       source=core.Source.from_array(samples, sr, path=original_path),
                       original_path=original_path, original_name=original_name)
        self._sessions[sid] = sess
        return sess

    def get(self, sid: str) -> Optional[Session]:
        s = self._sessions.get(sid)
        if s is not None:
            s.touch()
        return s

    def drop(self, sid: str) -> None:
        s = self._sessions.pop(sid, None)
        if s is not None:
            s.cleanup()

    def sweep(self, now: Optional[float] = None) -> int:
        now = now if now is not None else time.time()
        stale = [sid for sid, s in self._sessions.items()
                 if (now - s.last_used) > SESSION_TTL_SECONDS]
        for sid in stale:
            self._sessions.pop(sid).cleanup()
        return len(stale)

    def __len__(self) -> int:
        return len(self._sessions)


SESSIONS = SessionStore()


def _json_safe(v: Any) -> Any:
    """Replace inf and NaN, which JSON cannot carry, with None."""
    if isinstance(v, float):
        return v if math.isfinite(v) else None
    if isinstance(v, dict):
        return {k: _json_safe(x) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        return [_json_safe(x) for x in v]
    return v


router = APIRouter()

_AUDIO_EXTS = {
    ".wav", ".flac", ".mp3", ".ogg", ".m4a",
    ".aac", ".aif", ".aiff", ".opus", ".wma",
}


async def _open_session_from_file(original: str, name: str, sid: str,
                                  workdir: str) -> Dict[str, Any]:
    """Decode `original`, run fast edge/tone/finding scans, register session."""
    loop = asyncio.get_running_loop()
    try:
        x, sr = await loop.run_in_executor(None, core.load_audio, original)
    except Exception as e:  # noqa: BLE001
        shutil.rmtree(workdir, ignore_errors=True)
        raise HTTPException(400, f"Could not decode '{name}': {e}")
    x = clamp_samples_for_preview(x, sr)

    analysis = await loop.run_in_executor(None, core.analyze_track, x, sr)
    # Both edges are scanned for render glitches. Reported, never applied:
    # the screen raises it and the user decides.
    edges = await loop.run_in_executor(None, core.detect_edge_artifacts, x, sr)
    # Level dips: where the level drops well under the rest of the song,
    # then comes back. Snap points on the Trim card; measured, never applied.
    level_dips = await loop.run_in_executor(None, core.level_dips, x, sr)
    # Opt-in Smart Auto-Start / Auto-End plan (measurement only; never applied
    # unless the user explicitly clicks Auto-Start / Auto-End or enables auto-apply).
    smart_trim = await loop.run_in_executor(None, core.smart_trim_plan, x, sr, edges, level_dips)
    digest = await loop.run_in_executor(None, core.file_digest, original)
    lines = await loop.run_in_executor(None, core.scan_fixed_lines, x, sr)
    comb_info = await loop.run_in_executor(None, lambda: core.analyze_comb(x, sr).as_dict())
    source_tags = await loop.run_in_executor(None, core.tags.read_tags, original)

    sess = SESSIONS.create(samples=x, sr=sr, original_path=original,
                           original_name=name, sid=sid, workdir=workdir)
    sess.track_analysis = analysis
    sess.digest = digest
    sess.repair_lines = lines
    sess.comb_analysis = comb_info
    # What the "What do you hear?" card shows as found, from the first drop.
    found = await loop.run_in_executor(None, core.findings, sess.source)
    project = projects_store.load_project(digest)
    recipe_match: Optional[Dict[str, Any]] = None
    export_seed = (projects_store.extract_seed_from_filename(name)
                   or projects_store.extract_seed_from_tags(source_tags))
    if export_seed:
        rec = projects_store.load_recipe(export_seed)
        if rec:
            recipe_match = {"kind": "export_seed", "seed": export_seed, "recipe": rec}
    if recipe_match is None:
        draft = project.get("master_draft") if isinstance(project.get("master_draft"), dict) else None
        master_rec = project.get("master_recipe") if isinstance(project.get("master_recipe"), dict) else None
        draft_ts = float(draft.get("updated_at") or 0.0) if draft else 0.0
        master_ts = float(master_rec.get("created_at") or 0.0) if master_rec else 0.0
        if draft is not None and (master_rec is None or draft_ts > master_ts):
            recipe_match = {
                "kind": "draft",
                "seed": "",
                "recipe": draft,
            }
        elif master_rec is not None:
            recipe_match = {
                "kind": "source_hash",
                "seed": project.get("last_seed") or master_rec.get("seed") or "",
                "recipe": master_rec,
            }

    SESSIONS.sweep()
    size_bytes = os.path.getsize(original) if os.path.isfile(original) else 0
    return _json_safe({
        "session_id": sess.id,
        "audio_url": f"/api/original/{sess.id}",
        "size_bytes": size_bytes,
        "source_tags": source_tags,
        "title_hint": core.tags.title_from_stem(Path(name).stem),
        "sample_rate": sr,
        "channels": sess.channels,
        "duration_s": sess.duration_s,
        "name": name,
        "analysis": analysis,
        "edges": edges,
        "level_dips": level_dips,
        "smart_trim": smart_trim,
        "repair": {"lines": lines, "plan": core.plan_from_lines(lines, sr).as_dict()},
        "comb": comb_info,
        "findings": [dataclasses.asdict(f) for f in found],
        "digest": digest,
        # Any tier with a finished stem set for this exact file: the Remix
        # tab separates instantly on those.
        "stems_cached": bool(stems.cached_models(digest)),
        "stems_tiers": stems.cached_tiers(digest),
        "project": project,
        "recipe_match": recipe_match,
    })


@router.post("/api/upload")
async def upload(file: UploadFile = File(...)) -> JSONResponse:
    """Take the song once, decode it, and open a session for every tab."""
    sid, workdir = SESSIONS.reserve()
    name = Path(file.filename or "upload").name
    original = os.path.join(workdir, "input_" + name)
    with open(original, "wb") as f:
        while True:
            chunk = await file.read(1 << 20)
            if not chunk:
                break
            f.write(chunk)
    return JSONResponse(await _open_session_from_file(original, name, sid, workdir))


@router.post("/api/load-local")
async def load_local(payload: Dict[str, Any] = Body(...)) -> JSONResponse:
    """Open a session directly from a local audio file on disk (used by Review
    Queue JSON imports). Copies into the session workdir so the source file is
    never modified or removed."""
    raw = str((payload or {}).get("path") or "").strip()
    if not raw:
        raise HTTPException(400, "Missing local audio file path")
    src = Path(raw)
    if not src.is_file():
        raise HTTPException(404, f"Audio file not found: {raw}")
    if src.suffix.lower() not in _AUDIO_EXTS:
        raise HTTPException(400, f"Unsupported audio file type: {src.suffix or '(none)'}")

    sid, workdir = SESSIONS.reserve()
    name = src.name
    original = os.path.join(workdir, "input_" + name)
    loop = asyncio.get_running_loop()
    try:
        await loop.run_in_executor(None, shutil.copy2, str(src), original)
    except OSError as e:
        shutil.rmtree(workdir, ignore_errors=True)
        raise HTTPException(400, f"Could not read '{name}': {e}")
    return JSONResponse(await _open_session_from_file(original, name, sid, workdir))


@router.get("/api/original/{session_id}")
async def original_audio(session_id: str) -> FileResponse:
    """Stream the session's original audio file so locally loaded tracks play
    and render waveforms identically to browser-dropped files."""
    sess = SESSIONS.get(session_id)
    if sess is None or not sess.original_path or not os.path.isfile(sess.original_path):
        raise HTTPException(404, "Unknown session_id")
    return FileResponse(sess.original_path, filename=sess.original_name)


@router.post("/api/save-queue")
async def save_queue(payload: Dict[str, Any] = Body(...)) -> JSONResponse:
    """Persist an edited Review Queue JSON back to disk atomically so per-track
    trim, fade, cleanup, EQ, and mastering edits survive closing the app."""
    import json as _json
    import tempfile

    raw_path = str((payload or {}).get("path") or "").strip()
    queue = (payload or {}).get("queue")
    if not raw_path:
        raise HTTPException(400, "Missing queue file path")
    dest = Path(raw_path)
    if dest.suffix.lower() != ".json":
        raise HTTPException(400, "Queue file path must end with .json")
    if not isinstance(queue, dict) or not isinstance(queue.get("tracks"), list) or not queue["tracks"]:
        raise HTTPException(400, "Queue payload must include a non-empty tracks list")
    parent = dest.parent
    if not parent.is_dir():
        raise HTTPException(404, f"Queue folder does not exist: {parent}")

    text = _json.dumps(queue, indent=2, ensure_ascii=False) + "\n"
    tmp_path = None
    try:
        fd, tmp_path = tempfile.mkstemp(prefix=".shimmer_queue_", suffix=".tmp", dir=str(parent))
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
            f.write(text)
        os.replace(tmp_path, str(dest))
        tmp_path = None
    except OSError as e:
        raise HTTPException(500, f"Could not save queue JSON: {e}")
    finally:
        if tmp_path and os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
    return JSONResponse({"ok": True, "path": str(dest.resolve()), "tracks": len(queue["tracks"])})


def _create_desktop_shortcut(desktop_dir: Optional[Path] = None) -> Dict[str, Any]:
    """Create a native OS Desktop launcher pointing to this Shimmer checkout
    with its custom icon (Windows .lnk, macOS .command, Linux .desktop)."""
    import stat
    import subprocess
    import sys

    app_dir = Path(__file__).resolve().parents[2]
    ico_path = app_dir / "static" / "shimmer.ico"

    if sys.platform.startswith("win"):
        start_bat = app_dir / "start.bat"
        if not start_bat.is_file():
            raise HTTPException(404, "start.bat not found in this Shimmer folder")
        env = os.environ.copy()
        env["SHIMMER_APP_DIR"] = str(app_dir)
        env["SHIMMER_START_BAT"] = str(start_bat)
        env["SHIMMER_ICO_FILE"] = str(ico_path)
        if desktop_dir is not None:
            env["SHIMMER_DESK_DIR"] = str(desktop_dir)
        ps = (
            "$desk = if ($env:SHIMMER_DESK_DIR) { $env:SHIMMER_DESK_DIR } "
            "else { [Environment]::GetFolderPath('Desktop') }; "
            "if (-not (Test-Path $desk)) { throw 'Desktop folder not found' }; "
            "$lnkPath = Join-Path $desk 'Shimmer.lnk'; "
            "$ws = New-Object -ComObject WScript.Shell; "
            "$lnk = $ws.CreateShortcut($lnkPath); "
            "$lnk.TargetPath = $env:ComSpec; "
            "$lnk.Arguments = '/c \"\"' + $env:SHIMMER_START_BAT + '\"\"'; "
            "$lnk.WorkingDirectory = $env:SHIMMER_APP_DIR; "
            "if (Test-Path $env:SHIMMER_ICO_FILE) { $lnk.IconLocation = $env:SHIMMER_ICO_FILE + ',0' }; "
            "$lnk.Description = 'Shimmer by The Treq — clean and master audio'; "
            "$lnk.Save(); "
            "Write-Output $lnkPath"
        )
        proc = subprocess.run(
            ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps],
            capture_output=True, text=True, env=env, timeout=15,
        )
        if proc.returncode != 0:
            detail = (proc.stderr or proc.stdout or "PowerShell shortcut creation failed").strip()
            raise HTTPException(500, f"Could not create Desktop shortcut: {detail}")
        out_path = proc.stdout.strip().splitlines()[-1].strip()
        return {"ok": True, "path": out_path, "platform": "windows"}

    desk = desktop_dir if desktop_dir is not None else (Path.home() / "Desktop")
    if not desk.is_dir():
        raise HTTPException(404, f"Desktop folder not found: {desk}")
    start_sh = app_dir / "start.sh"
    if not start_sh.is_file():
        raise HTTPException(404, "start.sh not found in this Shimmer folder")

    if sys.platform == "darwin":
        dest = desk / "Shimmer.command"
        dest.write_text(f'#!/bin/bash\ncd "{app_dir}" && exec "{start_sh}"\n',
                        encoding="utf-8", newline="\n")
        dest.chmod(dest.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
        return {"ok": True, "path": str(dest), "platform": "macos"}

    dest = desk / "Shimmer.desktop"
    lines = [
        "[Desktop Entry]",
        "Type=Application",
        "Name=Shimmer",
        "Comment=Clean and master audio",
        f'Exec=sh -c \'cd "{app_dir}" && "{start_sh}"\'',
        f"Path={app_dir}",
        "Terminal=true",
        "Categories=AudioVideo;Audio;",
    ]
    if ico_path.is_file():
        lines.append(f"Icon={ico_path}")
    dest.write_text("\n".join(lines) + "\n", encoding="utf-8", newline="\n")
    dest.chmod(dest.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    return {"ok": True, "path": str(dest), "platform": "linux"}


@router.post("/api/desktop-shortcut")
async def desktop_shortcut() -> JSONResponse:
    """Create a native Desktop app shortcut pointing to this Shimmer install."""
    return JSONResponse(_create_desktop_shortcut())


@router.get("/api/envelope/{session_id}")
async def envelope(session_id: str, start_s: float = 0.0, end_s: float = 1.0,
                   points: int = 600, kind: str = "peak") -> JSONResponse:
    """Level envelope in dBFS over a time range, for the Trim view.

    In dB rather than linear amplitude on purpose: the artifacts this view
    exists to show sit near -50 dBFS, which is a flat line on a linear
    waveform. Served from the session, so zooming costs no upload.

    kind="peak" (the zoomed view) keeps one-sample clicks visible;
    kind="rms" (the whole-song strip) shows level dips, which a peak
    envelope hides behind the odd loud hit.
    """
    sess = SESSIONS.get(session_id)
    if sess is None:
        raise HTTPException(404, "Unknown session_id")
    sr = sess.sr
    n = sess.samples.shape[0]
    a = int(np.clip(round(start_s * sr), 0, n))
    b = int(np.clip(round(end_s * sr), a + 1, n))
    points = int(np.clip(points, 16, 4000))
    idx = np.linspace(0, b - a, points + 1).astype(np.int64)
    if kind == "rms":
        sq = np.mean(np.square(sess.samples[a:b], dtype=np.float64), axis=1)
        vals = np.sqrt(np.array([sq[idx[i]:max(idx[i] + 1, idx[i + 1])].mean()
                                 for i in range(points)], dtype=np.float64))
    else:
        seg = np.max(np.abs(sess.samples[a:b]), axis=1)
        # One bucket per output point; peak within each so a single-sample
        # click survives downsampling instead of averaging away.
        vals = np.array([seg[idx[i]:max(idx[i] + 1, idx[i + 1])].max() for i in range(points)],
                        dtype=np.float64)
    db = 20.0 * np.log10(vals + 1e-9)
    return JSONResponse({"start_s": a / sr, "end_s": b / sr, "sample_rate": sr,
                         "db": [round(float(v), 2) for v in db]})


@router.delete("/api/upload/{session_id}")
async def drop(session_id: str) -> JSONResponse:
    SESSIONS.drop(session_id)
    return JSONResponse({"ok": True})


@router.post("/api/reference")
async def reference_upload(session_id: str = Form(...),
                           file: UploadFile = File(...)) -> JSONResponse:
    """Load a reference track (a released song the user picks) into the
    song's session, for tone matching. The match itself runs in render()
    when a request's mastering block says tone_target "reference"."""
    sess = SESSIONS.get(session_id)
    if sess is None:
        raise HTTPException(404, "Session expired; send the song again")
    name = Path(file.filename or "reference").name
    path = os.path.join(sess.workdir, "reference_" + name)
    with open(path, "wb") as f:
        while True:
            chunk = await file.read(1 << 20)
            if not chunk:
                break
            f.write(chunk)
    loop = asyncio.get_running_loop()
    try:
        x, sr = await loop.run_in_executor(None, core.load_audio, path)
    except Exception as e:  # noqa: BLE001
        os.unlink(path)
        raise HTTPException(400, f"Could not decode '{name}': {e}")
    x = clamp_samples_for_preview(x, sr)
    cut = await loop.run_in_executor(None, core.estimate_cutoff_hz, x, sr)
    ref_lufs = await loop.run_in_executor(None, core.meters.loudness, x, sr)
    ref_st = await loop.run_in_executor(None, core.meters.short_term_max_lufs, x, sr)
    sess.reference = core.Source.from_array(x, sr, path=path)
    sess.reference_info = {
        "name": name,
        "duration_s": float(x.shape[0] / sr),
        "sample_rate": sr,
        "format": Path(name).suffix.lstrip(".").upper() or "?",
        "cutoff_hz": cut.get("cutoff_hz"),
        "lufs_i": round(float(ref_lufs), 1) if np.isfinite(ref_lufs) else None,
        "short_term_max_lufs": round(float(ref_st), 1) if np.isfinite(ref_st) else None,
    }
    return JSONResponse(_json_safe({"session_id": sess.id, "reference": sess.reference_info}))


@router.get("/api/reference-audio/{session_id}")
async def reference_audio(session_id: str) -> FileResponse:
    """Stream the session's loaded reference track for live Key-4 A/B audition."""
    sess = SESSIONS.get(session_id)
    ref = getattr(sess, "reference", None) if sess is not None else None
    if ref is None or not ref.path or not os.path.isfile(ref.path):
        raise HTTPException(404, "No reference track loaded for this session")
    return FileResponse(ref.path, filename=sess.reference_info.get("name") or os.path.basename(ref.path))


@router.delete("/api/reference/{session_id}")
async def reference_drop(session_id: str) -> JSONResponse:
    sess = SESSIONS.get(session_id)
    if sess is not None and sess.reference is not None:
        path = sess.reference.path
        sess.reference = None
        sess.reference_info = {}
        if path and os.path.isfile(path):
            os.unlink(path)
    return JSONResponse({"ok": True})
