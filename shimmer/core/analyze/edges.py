"""Detect head/tail artifacts that silence trimming cannot catch.

Ported unchanged from shimmer/edges.py (1.1.1), docs/ARCHITECTURE.md §19.1
item 1. The Windows WMI fix it imported first is applied by the shimmer
package itself, before this module loads.

Generators frequently leave a short burst at the very top of a render: a
click, a truncated reverb tail from the previous section, a DC step at
sample 0.  These sit ABOVE a normal silence gate (-60 dBFS) but BELOW the
music, and they are separated from the program by a gap of near-silence.
A threshold trim therefore treats the burst as "the start of the song" and
cuts nothing.

This module looks for that shape specifically: a short run of energy, a
quiet gap, then sustained program.  It reports what it found and where a
clean cut would be — it never edits audio.  Cutting is the caller's job
(apply_trim below, for an explicit in/out point).

Detection runs on a peak envelope rather than RMS: these artifacts are
often one or two milliseconds long, and a 20 ms RMS window averages them
straight into the noise floor.
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional, Tuple

import numpy as np


def as_2d(x: np.ndarray) -> np.ndarray:
    return x[:, None] if x.ndim == 1 else x


# Envelope resolution. 1 ms hops keep single-sample clicks visible while
# staying cheap enough to scan both edges of a 5-minute file instantly.
HOP_MS = 1.0

# Everything below this is treated as silence for grouping purposes. Well
# under the -60 dBFS export gate so we can still see the gap *around* an
# artifact that a -60 gate would call audible.
FLOOR_DB = -75.0

# How far into each edge we look. Artifacts live in the first moments; a
# burst 8 seconds in is a musical event, not a render glitch.
SCAN_S = 5.0

# A run longer than this is program material, not an artifact. Real render
# glitches measured across the library run 15-35 ms; a 390 ms event turned
# out to be an intro note on "Ah", which this cap correctly ignores.
MAX_ARTIFACT_MS = 150.0

# The artifact has to be genuinely detached from the music. Shorter gaps
# than this are just a quiet beat inside the intro.
MIN_GAP_MS = 25.0

# Below this the burst is inaudible in practice — reporting it would be
# noise, not a finding.
MIN_ARTIFACT_PEAK_DB = -80.0

# The burst must stand clear of the gap floor, otherwise we are looking at
# noise-floor wobble rather than a discrete event.
MIN_PROMINENCE_DB = 10.0

# Breathing room left between the end of the artifact and the suggested
# cut, so the edit lands inside the gap rather than on the decay.
CUT_MARGIN_MS = 10.0

# The burst's run ends where the envelope first drops under the detection
# threshold, which can be well before it has died away, and smaller ticks
# later in the gap sit under the threshold too. Either one leaves a faint
# blip after the cut. So the cut is pushed to where the gap has settled:
# the first stretch of SETTLE_MS whose envelope stays within SETTLE_DB of
# the gap's own quiet level: the middle of its noise band (the median
# of the peak envelope), so the box reaches the floor, not its top edge.
SETTLE_DB = 3.0
SETTLE_MS = 10.0
SETTLE_PCT = 50.0

# Smaller ticks after (or before) the main click count as part of the
# artifact when they are this short and land within ZONE_MAX_MS of its
# start. Render ticks run 1-40 ms; a musical hit rings longer than that.
TICK_MAX_MS = 60.0
ZONE_MAX_MS = 500.0


def _envelope_db(mono: np.ndarray, sr: int) -> Tuple[np.ndarray, int]:
    """Peak envelope in dBFS, one value per HOP_MS. Returns (env, hop)."""
    hop = max(1, int(round(sr * HOP_MS / 1000.0)))
    n_frames = int(np.ceil(mono.shape[0] / hop))
    pad = n_frames * hop - mono.shape[0]
    if pad:
        mono = np.concatenate([mono, np.zeros(pad, dtype=mono.dtype)])
    peaks = mono.reshape(n_frames, hop).max(axis=1)
    return 20.0 * np.log10(peaks + 1e-9), hop


def _runs_above(env_db: np.ndarray, floor_db: float) -> List[Tuple[int, int]]:
    """Contiguous [start, end) frame ranges where the envelope is audible."""
    loud = env_db > floor_db
    if not loud.any():
        return []
    edges = np.flatnonzero(np.diff(loud.astype(np.int8)))
    starts = list(edges[loud[edges + 1]] + 1)
    ends = list(edges[~loud[edges + 1]] + 1)
    if loud[0]:
        starts.insert(0, 0)
    if loud[-1]:
        ends.append(loud.size)
    return list(zip(starts, ends))


def _merge_close_runs(runs: List[Tuple[int, int]],
                      min_gap_frames: int) -> List[Tuple[int, int]]:
    """Join runs separated by less than the minimum gap. A burst that
    decays into the noise floor crosses the threshold several times on
    its way down; those crossings are the same event, not a burst
    followed by music."""
    if not runs:
        return []
    merged = [tuple(runs[0])]
    for s, e in runs[1:]:
        ps, pe = merged[-1]
        if s - pe < min_gap_frames:
            merged[-1] = (ps, max(pe, e))
        else:
            merged.append((s, e))
    return merged


def _zero_crossing_near(x: np.ndarray, target: int, sr: int,
                        window_ms: float = 3.0) -> int:
    """Nearest sample to `target` where every channel is closest to zero.

    Cutting on a zero crossing means the edit itself cannot click, which
    matters more than hitting the requested millisecond exactly.
    """
    half = max(1, int(sr * window_ms / 1000.0))
    lo = max(0, target - half)
    hi = min(x.shape[0], target + half)
    if hi - lo < 2:
        return int(np.clip(target, 0, max(0, x.shape[0] - 1)))
    energy = np.abs(x[lo:hi]).sum(axis=1)
    return int(lo + np.argmin(energy))


# Relative pass: the music proper starts where the envelope first comes
# within this much of the loudest point of the scan window.
PROGRAM_BELOW_PEAK_DB = 20.0
# Quiet level of the head, estimated from the pre-music region: this
# percentile of the peak envelope. AI renders rarely start from digital
# silence; a -60..-70 dBFS floor is normal.
HEAD_FLOOR_PCT = 20.0


def _detect_one_edge(x: np.ndarray, sr: int) -> Optional[Dict[str, Any]]:
    """Look for an artifact at the START of `x`. Tail detection reverses
    the audio and calls this, then mirrors the timings back.

    Two passes. The absolute pass wants a gap below FLOOR_DB between the
    burst and the music, which is what a render with real digital
    silence gives. Most AI renders never get that quiet: the head sits at
    -60..-70 dBFS, so the burst and the song read as one run and the
    absolute pass sees nothing. The relative pass then finds where the
    music proper starts (within PROGRAM_BELOW_PEAK_DB of the scan's
    loudest point), estimates the head's own quiet level before it, and
    looks for a short burst standing MIN_PROMINENCE_DB above that level
    with a gap of head noise after it."""
    scan = x[:int(min(x.shape[0], SCAN_S * sr))]
    if scan.shape[0] < int(0.05 * sr):
        return None

    mono = np.max(np.abs(scan), axis=1)
    env_db, hop = _envelope_db(mono, sr)

    found = _detect_in_envelope(env_db, hop, x, sr, FLOOR_DB, limit=None)
    if found is not None:
        return found

    loud = np.flatnonzero(env_db >= float(env_db.max()) - PROGRAM_BELOW_PEAK_DB)
    if loud.size == 0:
        return None
    p0 = int(loud[0])
    if p0 < int(0.05 * sr / hop):
        return None  # music starts at once: nothing detached to cut
    head_floor = float(np.percentile(env_db[:p0], HEAD_FLOOR_PCT))
    thr = max(FLOOR_DB, head_floor + MIN_PROMINENCE_DB)
    return _detect_in_envelope(env_db, hop, x, sr, thr, limit=p0)


def _detect_in_envelope(env_db: np.ndarray, hop: int, x: np.ndarray, sr: int,
                        floor_db: float, limit: Optional[int]
                        ) -> Optional[Dict[str, Any]]:
    """Shared burst-gap-program test on the peak envelope above `floor_db`.
    With `limit` (a frame index where the music proper starts), the
    music itself counts as the program even when the envelope never
    drops below `floor_db` again.

    The artifact is a zone, not one run: the first run plus any short
    ticks after it (see TICK_MAX_MS), up to the program. A render often
    leaves a click and then a couple of smaller ticks, or a faint tick
    before the click; cutting after the first run alone left those
    behind as a blip. The program is the first later run that is not a
    tick, or the music proper when `limit` is given."""
    f2s = hop / sr  # frames → seconds
    env = env_db if limit is None else env_db[:limit]

    runs = _merge_close_runs(_runs_above(env, floor_db),
                             int(round(MIN_GAP_MS / 1000.0 / f2s)))
    if not runs:
        return None

    tick_max = int(round(TICK_MAX_MS / 1000.0 / f2s))
    zone_max = int(round(ZONE_MAX_MS / 1000.0 / f2s))
    min_gap = int(round(MIN_GAP_MS / 1000.0 / f2s))
    zone = [runs[0]]
    p_start: Optional[int] = None
    for idx, (s, e) in enumerate(runs[1:], start=1):
        # A short run that reaches the music proper with no gap is the
        # song's own lead-in, not a tick: it is where the program starts.
        touches_program = (limit is not None and idx == len(runs) - 1
                           and (env.shape[0] - e) < min_gap)
        if ((e - s) <= tick_max and (e - runs[0][0]) <= zone_max
                and not touches_program):
            zone.append((s, e))
            continue
        p_start = s
        break
    if p_start is None:
        if limit is None:
            # Silence throughout, ticks with no music after them, or audio
            # that starts and never stops — nothing detached to cut.
            return None
        p_start = int(limit)

    a_start = zone[0][0]
    a_end = zone[-1][1]
    # The main burst is the loudest run in the zone; the length and
    # brevity tests apply to it, not to the spread of the ticks.
    main = max(zone, key=lambda r: float(env_db[r[0]:r[1]].max()))
    main_ms = (main[1] - main[0]) * f2s * 1000.0
    length_ms = (a_end - a_start) * f2s * 1000.0  # noqa: F841 (kept from 1.1.1)
    gap_ms = (p_start - a_end) * f2s * 1000.0
    if main_ms > MAX_ARTIFACT_MS or gap_ms < MIN_GAP_MS:
        return None
    # A glitch is brief relative to the silence that follows it. A note
    # that rings longer than the gap after it is part of the arrangement.
    if gap_ms < main_ms:
        return None

    peak_db = float(env_db[main[0]:main[1]].max())
    gap_db = float(env_db[a_end:p_start].max())
    if peak_db < MIN_ARTIFACT_PEAK_DB:
        return None
    if peak_db - gap_db < MIN_PROMINENCE_DB:
        return None

    # Cut just past the tick: where its slope has reached the floor, plus
    # a small margin. The floor between here and the music is left alone;
    # that is the job of "Trim leading/trailing silence on export", which
    # is a separate, explicit choice.
    settled = _settle_frame(env_db, a_end, p_start, f2s)
    margin = int(round(CUT_MARGIN_MS / 1000.0 / f2s))
    cut_frame = min(settled + margin, p_start - margin)
    cut_frame = max(cut_frame, a_end)
    cut_s = cut_frame * f2s
    cut_sample = _zero_crossing_near(x, int(round(cut_s * sr)), sr)

    # Report the artifact as it looks and sounds: it ends where its
    # slope has reached the floor, not where it crossed the threshold.
    end = max(a_end, settled)
    return {
        "artifact_start_s": float(a_start * f2s),
        "artifact_end_s": float(end * f2s),
        "artifact_ms": float((end - a_start) * f2s * 1000.0),
        "artifact_peak_db": round(peak_db, 1),
        "ticks": len(zone) - 1,
        "gap_ms": float((p_start - end) * f2s * 1000.0),
        "gap_floor_db": round(gap_db, 1),
        # Where the music itself begins (head) or ends (tail).
        "program_s": float(p_start * f2s),
        "suggested_s": float(cut_sample / sr),
    }


def _settle_frame(env_db: np.ndarray, a_end: int, p_start: int,
                  f2s: float) -> int:
    """First frame at or after `a_end` from which the envelope stays
    within SETTLE_DB of the gap's quiet level for SETTLE_MS. Falls back
    to the last frame that still leaves CUT_MARGIN_MS before `p_start`."""
    margin = int(round(CUT_MARGIN_MS / 1000.0 / f2s))
    latest = max(a_end, p_start - margin)
    gap = env_db[a_end:p_start]
    if gap.size == 0:
        return a_end
    quiet_db = float(np.percentile(gap, SETTLE_PCT))
    win = max(1, int(round(SETTLE_MS / 1000.0 / f2s)))
    for f in range(a_end, latest + 1):
        if f + win > p_start:
            break
        if np.all(env_db[f:f + win] <= quiet_db + SETTLE_DB):
            return f
    return latest


def _mirror(edge: Dict[str, Any], duration_s: float) -> Dict[str, Any]:
    """Convert a result measured on reversed audio into real timings.

    Reversed-slice time t maps to duration_s - t, which also swaps the
    meaning of the artifact's start and end.
    """
    out = dict(edge)
    for key in ("artifact_start_s", "artifact_end_s",
                "program_s", "suggested_s"):
        out[key] = float(duration_s - edge[key])
    out["artifact_start_s"], out["artifact_end_s"] = (
        out["artifact_end_s"], out["artifact_start_s"])
    return out


def detect_edge_artifacts(x: np.ndarray, sr: int) -> Dict[str, Any]:
    """Scan both edges of (samples, channels) audio for render artifacts.

    Returns a dict with "head" and "tail" keys, each either None or a
    description of what was found. Never modifies the audio.
    """
    x = as_2d(np.asarray(x, dtype=np.float32))
    duration_s = x.shape[0] / sr

    head = _detect_one_edge(x, sr)

    # Reverse only the trailing scan window, not the whole file — the
    # mapping back to real time is duration - t either way.
    tail_slice = np.ascontiguousarray(x[-int(min(x.shape[0], SCAN_S * sr)):][::-1])
    tail_raw = _detect_one_edge(tail_slice, sr)
    tail = _mirror(tail_raw, duration_s) if tail_raw else None

    return {
        "head": head,
        "tail": tail,
        "found": bool(head or tail),
        "duration_s": float(duration_s),
    }


# Raised-cosine micro-fade applied at an explicit hard cut. Long enough to
# guarantee zero click/pop on stereo channels (where L/R rarely share zero
# crossings), short enough to be completely transparent.
TRIM_FADE_MS = 10.0


def apply_trim(x: np.ndarray, sr: int,
               in_s: float = 0.0, out_s: Optional[float] = None,
               fade_ms: float = TRIM_FADE_MS) -> Tuple[np.ndarray, Dict[str, Any]]:
    """Cut audio to [in_s, out_s] with smooth raised-cosine edge micro-fades.

    Unlike trim_silence this makes no judgement about content — it cuts
    exactly where asked. Returns (audio, report). Out-of-range or inverted
    points are clamped rather than raising: a bad marker should degrade to
    "no edit", never to a failed export.
    """
    x = as_2d(np.asarray(x, dtype=np.float32))
    n = x.shape[0]
    duration_s = n / sr

    start = int(np.clip(round(float(in_s or 0.0) * sr), 0, n))
    end = n if out_s is None else int(np.clip(round(float(out_s) * sr), 0, n))
    if end <= start:
        start, end = 0, n

    if start == 0 and end == n:
        return x, {"applied": False, "in_s": 0.0, "out_s": duration_s,
                   "cut_head_s": 0.0, "cut_tail_s": 0.0}

    y = x[start:end].copy()
    fade = min(int(sr * max(0.0, fade_ms) / 1000.0), y.shape[0] // 2)
    if fade > 1:
        t = np.linspace(0.0, 1.0, fade, dtype=np.float32)
        ramp = (0.5 * (1.0 - np.cos(np.pi * t)))[:, None]
        if start > 0:
            y[:fade] *= ramp
        if end < n:
            y[-fade:] *= ramp[::-1]

    return y, {
        "applied": True,
        "in_s": round(start / sr, 4),
        "out_s": round(end / sr, 4),
        "cut_head_s": round(start / sr, 4),
        "cut_tail_s": round((n - end) / sr, 4),
        "fade_ms": float(fade_ms),
    }


# Fades the user sets in the Trim card. They go on after mastering, just
# before the file is written (api/render.py _run_export), so the limiter
# can't flatten them and no fix or level measure hears the quiet ends.
#
# The fade-out falls evenly in dB, like a held note dying away, at a rate
# that would reach FADE_OUT_RANGE_DB on the last sample. Over the last
# FADE_CLOSE of it (from 36 dB down) the level also closes in a straight
# line, so it meets silence exactly on the last sample. A straight line in
# level all the way seems to hang on and then drop at the last moment.
# The fade-in rises on a quarter sine: it comes up quickly and eases into
# full level, so the first beat is not lost under a slow start.
FADE_OUT_RANGE_DB = 40.0
FADE_CLOSE = 0.1
FADE_MAX_S = 30.0
FADE_SHAPES = ("scurve", "smooth", "fast", "linear")
DEFAULT_FADE_IN_SHAPE = "smooth"
DEFAULT_FADE_OUT_SHAPE = "scurve"


def _norm_shape(shape: Optional[str], default: str) -> str:
    s = str(shape or "").strip().lower()
    return s if s in FADE_SHAPES else default


def _norm_tension(tension: Any) -> float:
    try:
        v = float(tension or 0.0)
    except (TypeError, ValueError):
        return 0.0
    if not np.isfinite(v):
        return 0.0
    return float(np.clip(v, -1.0, 1.0))


def _apply_tension(g: np.ndarray, tension: float) -> np.ndarray:
    """Monotonic power warp in [-1, 1] keeping endpoints 0 and 1 exact.
    Positive tension bows upward (louder longer); negative bows downward."""
    t = _norm_tension(tension)
    if abs(t) < 1e-6:
        return g
    exp = 2.0 ** (-t * 1.6)
    return np.power(np.clip(g, 0.0, 1.0), exp)


def fade_out_curve(n: int, shape: str = DEFAULT_FADE_OUT_SHAPE,
                   tension: float = 0.0) -> np.ndarray:
    """Gain for an n-sample fade-out: 1 at the start, 0 on the last sample."""
    t = np.linspace(0.0, 1.0, max(int(n), 0))
    sh = _norm_shape(shape, DEFAULT_FADE_OUT_SHAPE)
    if sh == "scurve":
        g = 0.5 * (1.0 + np.cos(np.pi * t))
    elif sh == "smooth":
        g = np.cos(0.5 * np.pi * t)
    elif sh == "linear":
        g = 1.0 - t
    else:  # "fast" — original linear-in-dB taper with linear close
        close = np.clip((1.0 - t) / FADE_CLOSE, 0.0, 1.0)
        g = 10.0 ** (-FADE_OUT_RANGE_DB * t / 20.0) * close
    out = _apply_tension(g, tension).astype(np.float32)
    if out.size:
        out[-1] = 0.0
    return out


def fade_in_curve(n: int, shape: str = DEFAULT_FADE_IN_SHAPE,
                  tension: float = 0.0) -> np.ndarray:
    """Gain for an n-sample fade-in: 0 on the first sample, 1 at the end."""
    t = np.linspace(0.0, 1.0, max(int(n), 0))
    sh = _norm_shape(shape, DEFAULT_FADE_IN_SHAPE)
    if sh == "scurve":
        g = 0.5 * (1.0 - np.cos(np.pi * t))
    elif sh == "fast":
        g = 1.0 - np.cos(0.5 * np.pi * t)
    elif sh == "linear":
        g = t
    else:  # "smooth" — original quarter-sine rise
        g = np.sin(0.5 * np.pi * t)
    out = _apply_tension(g, tension).astype(np.float32)
    if out.size:
        out[0] = 0.0
    return out


def apply_fades(x: np.ndarray, sr: int, fade_in_s: float = 0.0,
                fade_out_s: float = 0.0, *,
                fade_in_shape: str = DEFAULT_FADE_IN_SHAPE,
                fade_out_shape: str = DEFAULT_FADE_OUT_SHAPE,
                fade_in_tension: float = 0.0,
                fade_out_tension: float = 0.0) -> Tuple[np.ndarray, Dict[str, Any]]:
    """Fade the start and end of `x`. Returns (audio, report).

    Each fade is held to FADE_MAX_S and to half the song, so the two never
    overlap. A bad length degrades to no fade, never to a failed export."""
    x = as_2d(np.asarray(x, dtype=np.float32))
    n = x.shape[0]

    def samples(s: float) -> int:
        try:
            v = float(s or 0.0)
        except (TypeError, ValueError):
            return 0
        if not np.isfinite(v):
            return 0
        return min(int(round(min(max(v, 0.0), FADE_MAX_S) * sr)), n // 2)

    n_in, n_out = samples(fade_in_s), samples(fade_out_s)
    if n_in < 2 and n_out < 2:
        return x, {"applied": False, "fade_in_s": 0.0, "fade_out_s": 0.0}
    in_sh = _norm_shape(fade_in_shape, DEFAULT_FADE_IN_SHAPE)
    out_sh = _norm_shape(fade_out_shape, DEFAULT_FADE_OUT_SHAPE)
    in_tn = _norm_tension(fade_in_tension)
    out_tn = _norm_tension(fade_out_tension)
    y = x.copy()
    if n_in >= 2:
        y[:n_in] *= fade_in_curve(n_in, shape=in_sh, tension=in_tn)[:, None]
    if n_out >= 2:
        y[-n_out:] *= fade_out_curve(n_out, shape=out_sh, tension=out_tn)[:, None]
    return y, {"applied": True,
               "fade_in_s": round(n_in / sr, 3) if n_in >= 2 else 0.0,
               "fade_out_s": round(n_out / sr, 3) if n_out >= 2 else 0.0,
               "fade_in_shape": in_sh,
               "fade_out_shape": out_sh,
               "fade_in_tension": round(in_tn, 3),
               "fade_out_tension": round(out_tn, 3),
               "fade_out_range_db": FADE_OUT_RANGE_DB}


def describe_edge(edge: Optional[Dict[str, Any]], where: str = "head") -> str:
    """One-line human summary, for logs, the CLI, and the UI notice."""
    if not edge:
        return f"no {where} artifact"
    ticks = int(edge.get("ticks") or 0)
    extra = "" if ticks == 0 else (
        f" plus {ticks} smaller tick{'s' if ticks != 1 else ''}")
    return (f"{edge['artifact_ms']:.0f} ms burst at "
            f"{edge['artifact_peak_db']:.0f} dBFS{extra}, "
            f"{edge['gap_ms']:.0f} ms before program")


def _estimate_tail_bpm(mono: np.ndarray, sr: int) -> Optional[float]:
    """Lightweight onset-flux autocorrelation BPM estimate on the last 24 s.

    Returns BPM in [70, 165] when rhythm is confident, or None for ambient/free
    material so callers fall back to a neutral musical fade length."""
    if mono.size < sr * 4:
        return None
    tail = mono[-int(min(mono.size, sr * 24)):]
    hop = max(1, int(round(sr * 0.01)))  # 10 ms -> 100 Hz envelope
    n_frames = tail.size // hop
    if n_frames < 220:
        return None
    frames = tail[:n_frames * hop].astype(np.float64).reshape(n_frames, hop)
    rms = np.sqrt(np.mean(frames ** 2, axis=1))
    flux = np.maximum(0.0, np.diff(rms))
    flux = flux - float(np.mean(flux))
    norm = float(np.dot(flux, flux))
    if norm <= 1e-12:
        return None
    # Lags for 165 BPM (~36 frames) .. 70 BPM (~86 frames) at 100 Hz
    lag_lo = max(1, int(round(60.0 * 100.0 / 165.0)))
    lag_hi = min(flux.size // 2, int(round(60.0 * 100.0 / 70.0)))
    if lag_hi <= lag_lo:
        return None
    best_lag = lag_lo
    best_score = -1.0
    for lag in range(lag_lo, lag_hi + 1):
        c = float(np.dot(flux[:-lag], flux[lag:])) / norm
        if c > best_score:
            best_score = c
            best_lag = lag
    if best_score < 0.16:
        return None
    return round(60.0 * 100.0 / best_lag, 1)


def smart_trim_plan(x: np.ndarray, sr: int,
                    edges: Optional[Dict[str, Any]] = None,
                    dips: Optional[List[Dict[str, Any]]] = None) -> Dict[str, Any]:
    """Opt-in Smart Auto-Start & Auto-End recommendation (measurement only).

    Classifies the start (clean / head_silence / head_blip) and the ending
    into 4 mastering archetypes:
      1. natural_tail  — smooth decay below -62 dBFS (+300 ms reverb pad, 0.5 s S-Curve)
      2. abrupt_wall   — energy stays high right to the end (tempo-aligned 2-bar S-Curve)
      3. false_ending  — deep resolution dip in final 35% followed by weaker/wandering tail
      4. tail_glitch   — detached end artifact detected by edges.py (+250 ms pad, 0.4 s S-Curve)

    Never alters audio — only returns suggested markers + human-readable reasons.
    """
    arr = as_2d(np.asarray(x, dtype=np.float32))
    n = arr.shape[0]
    dur = float(n / sr) if sr > 0 else 0.0
    if n < sr or dur <= 0.5:
        return {
            "bpm": None,
            "head": {"in_s": 0.0, "fade_in_s": 0.0, "fade_in_shape": "smooth",
                     "kind": "clean", "reason": "Track starts cleanly at 0:00"},
            "tail": {"out_s": None, "fade_out_s": 0.0, "fade_out_shape": "scurve",
                     "kind": "clean", "reason": "Track too short for auto-end"},
        }

    mono = np.mean(arr, axis=1).astype(np.float64)
    abs_max = np.max(np.abs(arr), axis=1).astype(np.float64)

    # 10 ms frames for precise head attack + 50 ms RMS frames for tail contour
    hop10 = max(1, int(round(sr * 0.01)))
    k10 = n // hop10
    p10 = abs_max[:k10 * hop10].reshape(k10, hop10).max(axis=1)
    p10_db = 20.0 * np.log10(p10 + 1e-9)

    hop50 = max(1, int(round(sr * 0.05)))
    k50 = n // hop50
    f50 = mono[:k50 * hop50].reshape(k50, hop50)
    rms50_db = 20.0 * np.log10(np.sqrt(np.mean(f50 ** 2, axis=1)) + 1e-9)
    p50_db = 20.0 * np.log10(abs_max[:k50 * hop50].reshape(k50, hop50).max(axis=1) + 1e-9)

    active_rms = rms50_db[rms50_db > -55.0]
    program_db = float(np.median(active_rms)) if active_rms.size else -18.0

    # ── Smart Head (Auto-Start) ─────────────────────────────────────────
    head_edge = (edges or {}).get("head")
    min_head_s = float(head_edge["suggested_s"]) if head_edge else 0.0
    start_idx = min(k10 - 1, max(0, int(round(min_head_s / 0.01))))
    above_head = np.flatnonzero(p10_db[start_idx:] > -60.0)
    if above_head.size:
        music_start_s = (start_idx + int(above_head[0])) * 0.01
    else:
        music_start_s = min_head_s

    in_s = max(min_head_s, music_start_s - 0.08)  # 80 ms pre-transient breath pad
    in_s = round(max(0.0, min(dur * 0.4, in_s)), 3)
    if in_s >= 0.03:
        head_kind = "head_blip" if head_edge else "head_silence"
        head_reason = (
            f"Head glitch skipped + 80 ms attack pad · 20 ms rise"
            if head_edge else
            f"Leading silence trimmed (−60 dBFS + 80 ms pad) · 20 ms rise"
        )
        head_plan = {
            "in_s": in_s,
            "fade_in_s": 0.02,
            "fade_in_shape": "smooth",
            "kind": head_kind,
            "reason": head_reason,
        }
    else:
        head_plan = {
            "in_s": 0.0,
            "fade_in_s": 0.0,
            "fade_in_shape": "smooth",
            "kind": "clean",
            "reason": "Music starts immediately at 0:00",
        }

    # ── Smart Tail (Auto-End) ───────────────────────────────────────────
    tail_edge = (edges or {}).get("tail")
    eff_end_s = float(tail_edge["suggested_s"]) if tail_edge else dur
    eff_end_s = max(min(dur, eff_end_s), min(dur, in_s + 1.0))
    eff_k50 = max(1, min(k50, int(round(eff_end_s / 0.05))))

    bpm = _estimate_tail_bpm(mono[:int(round(eff_end_s * sr))], sr)
    bar_s = (4.0 * 60.0 / bpm) if bpm else 2.0
    two_bar_s = float(np.clip(2.0 * bar_s, 2.5, 5.5)) if bpm else 4.0

    # Type 3: False ending dip + weaker / wandering tail in final 35% of track
    false_dip = None
    for d in sorted((dips or []), key=lambda item: -float(item.get("dip_db") or 0.0)):
        at_s = float(d.get("at_s") or 0.0)
        dip_db = float(d.get("dip_db") or 0.0)
        if at_s < 0.62 * dur or at_s > eff_end_s - 3.5 or dip_db < 14.0:
            continue
        post_i0 = min(eff_k50, int(round((at_s + 0.5) / 0.05)))
        pre_i0 = max(0, int(round((at_s - 20.0) / 0.05)))
        pre_i1 = max(pre_i0 + 1, int(round((at_s - 1.0) / 0.05)))
        post_seg = rms50_db[post_i0:eff_k50]
        pre_seg = rms50_db[pre_i0:pre_i1]
        if post_seg.size and pre_seg.size:
            post_db = float(np.mean(post_seg))
            pre_db = float(np.median(pre_seg))
            if post_db <= pre_db - 3.5 or dip_db >= 20.0:
                false_dip = d
                break

    # Check energy right at effective end (last 0.5 s)
    end_win = rms50_db[max(0, eff_k50 - 10):eff_k50]
    tail_end_db = float(np.mean(end_win)) if end_win.size else -90.0

    if false_dip is not None:
        cut_s = round(min(eff_end_s, float(false_dip["at_s"]) + 0.25), 3)
        f_out = round(float(np.clip(bar_s, 1.2, 2.5)), 2)
        tail_plan = {
            "out_s": cut_s,
            "fade_out_s": f_out,
            "fade_out_shape": "scurve",
            "kind": "false_ending",
            "reason": f"False ending dip at {float(false_dip['at_s']):.1f}s · {f_out:g}s S-Curve",
        }
    elif tail_end_db > max(-26.0, program_db - 16.0):
        # Type 2: Abrupt / brick-wall ending — song stays loud right to the edge
        f_out = round(min(two_bar_s, max(0.5, (eff_end_s - in_s) * 0.4)), 2)
        out_s = None if eff_end_s >= dur - 0.02 else round(eff_end_s, 3)
        reason = (f"Abrupt ending · 2-bar S-Curve ({f_out:g}s @ {bpm:.0f} BPM)"
                  if bpm else f"Abrupt ending · {f_out:g}s S-Curve fade-out")
        tail_plan = {
            "out_s": out_s,
            "fade_out_s": f_out,
            "fade_out_shape": "scurve",
            "kind": "abrupt_wall",
            "reason": reason,
        }
    else:
        # Type 1 / Type 4: Natural decay / reverb tail (or tail glitch trimmed)
        above_tail = np.flatnonzero((rms50_db[:eff_k50] > -62.0) | (p50_db[:eff_k50] > -58.0))
        if above_tail.size:
            music_end_s = (int(above_tail[-1]) + 1) * 0.05
        else:
            music_end_s = eff_end_s
        pad_s = 0.25 if tail_edge else 0.30
        out_raw = min(eff_end_s, music_end_s + pad_s)
        out_s = None if out_raw >= dur - 0.05 else round(out_raw, 3)
        f_out = 0.4 if tail_edge else 0.5
        if tail_edge:
            tail_plan = {
                "out_s": out_s,
                "fade_out_s": f_out,
                "fade_out_shape": "scurve",
                "kind": "tail_glitch",
                "reason": "Tail glitch cut + 250ms pad · 0.4s S-Curve",
            }
        else:
            tail_plan = {
                "out_s": out_s,
                "fade_out_s": f_out,
                "fade_out_shape": "scurve",
                "kind": "natural_tail",
                "reason": "Natural reverb tail · −62 dBFS + 300ms pad · 0.5s S-Curve",
            }

    return {"bpm": bpm, "head": head_plan, "tail": tail_plan}
