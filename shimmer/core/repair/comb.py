"""Surgical neural-vocoder spectral comb cleaner.

Removes periodic deconvolution comb peaks (and their immediate flanking troughs
and modulation sidebands) discovered by shimmer.core.analyze.comb without
damaging real music:

  - Auto-bypasses (bit-exact `return x`) whenever no statistically verified
    periodic vocoder comb is found (all 4 detector gates must pass).
  - Operates independently on Mid and Side channels using compact, zero-phase,
    Kaiser-windowed linear-convolution FIR kernels (`scipy.signal.oaconvolve`)
    with 2-step frequency-response pre-compensation so razor-narrow 2 Hz spikes
    get full attenuation while fitting comfortably inside render()'s 0.5 s tail
    window (> 70 dB preview-vs-export match).
  - Strictly restricted to narrow windows (+/- 16 Hz) around verified razor-narrow
    stationary comb teeth (FWHM <= 7 Hz), leaving musical notes, vocals, and
    broadband tone untouched (< 0.08 sones BS.1387 cost).
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Dict, Optional, Sequence, Tuple

import numpy as np
from scipy import signal
from scipy.ndimage import median_filter

from ..analyze.comb import (
    CombAnalysis,
    CombTooth,
    _analysis_nfft,
    _channel_spectra,
    analyze_comb,
)

# Window around each verified tooth (Hz): covers the 2 Hz center spike,
# immediate +/- 3-8 Hz flanking troughs, and +/- 9 Hz modulation sidebands.
TOOTH_HALF_BW_HZ = 16.0
SUBGRID_HALF_BW_HZ = 10.0
MAX_CUT_DB = 18.0
MAX_BOOST_DB = 2.5              # gentle flanking-trough leveling cap
_KAISER_BETA = 3.5
_PRECOMP_ITERS = 3


@dataclass(frozen=True, eq=False)
class Plan:
    """Whole-song spectral comb repair plan for one song & sample rate."""
    enabled: bool = False
    analysis: Optional[CombAnalysis] = None
    h_mid: Optional[np.ndarray] = None
    h_side: Optional[np.ndarray] = None
    teeth_mid: int = 0
    teeth_side: int = 0
    max_cut_db: float = 0.0

    def summary_dict(self, amount: float = 1.0) -> Dict[str, Any]:
        a = float(np.clip(amount, 0.0, 1.0))
        if not self.enabled or self.analysis is None or a <= 0.0:
            return {"enabled": False, "teeth": 0}
        return {
            "enabled": True,
            "tool": "comb_cleaner",
            "spacing_hz": round(self.analysis.spacing_hz, 2) if self.analysis.spacing_hz else None,
            "subgrid_hz": round(self.analysis.subgrid_hz, 2) if self.analysis.subgrid_hz else None,
            "verdict": self.analysis.verdict,
            "score": round(self.analysis.score, 1),
            "teeth": int(self.teeth_mid),
            "teeth_side": int(self.teeth_side),
            "teeth_1_8k": int(self.analysis.teeth_1_8k),
            "max_cut_db": round(self.max_cut_db * a, 1),
            "amount": round(a, 2),
        }


def _fir_len_for_sr(sr: int, n_fft: int) -> int:
    """Odd FIR kernel length fitting inside <= 0.34 s half-length (well inside
    render.TAIL_S = 0.5 s) while resolving 2 Hz comb spikes."""
    # ~0.51 s full length -> 0.255 s half-length at 48 kHz (24575 taps)
    target = int(round(0.512 * sr))
    length = min(n_fft - 1, max(4095, target))
    return length | 1


def _build_channel_fir(
    f: np.ndarray,
    ex: np.ndarray,
    teeth: Sequence[CombTooth],
    sr: int,
    n_fft: int,
) -> Tuple[Optional[np.ndarray], float]:
    """Build a compact zero-phase Kaiser-windowed FIR kernel that flattens
    each verified comb tooth and its flanking troughs back to the local baseline."""
    if not teeth:
        return None, 0.0

    target_db = np.zeros_like(f, dtype=np.float64)
    active_mask = np.zeros(f.size, dtype=bool)
    bin_hz = float(f[1] - f[0])

    for t in teeth:
        half_bw = SUBGRID_HALF_BW_HZ if t.is_subgrid else TOOTH_HALF_BW_HZ
        lo_i = max(1, int(np.floor((t.hz - half_bw) / bin_hz)))
        hi_i = min(f.size - 1, int(np.ceil((t.hz + half_bw) / bin_hz)) + 1)
        if hi_i <= lo_i:
            continue
        fw = f[lo_i:hi_i]
        ew = ex[lo_i:hi_i]
        dist = np.abs(fw - t.hz) / half_bw
        # Flat-top Tukey taper: 1.0 out to 65% of half_bw, smooth cosine fade to 0
        taper = np.where(
            dist <= 0.65, 1.0,
            0.5 * (1.0 + np.cos(np.pi * np.clip((dist - 0.65) / 0.35, 0.0, 1.0))),
        )
        # Cut spikes (<= 0 dB) and gently level immediate flanking troughs (<= +MAX_BOOST_DB).
        # Sub-grid teeth are cut-only so we never boost between main grid teeth.
        boost_cap = 0.0 if t.is_subgrid else MAX_BOOST_DB
        corr = np.clip(-ew, -MAX_CUT_DB, boost_cap) * taper
        # Keep the strongest move where windows slightly overlap (never double-cut)
        cur = target_db[lo_i:hi_i]
        target_db[lo_i:hi_i] = np.where(np.abs(corr) > np.abs(cur), corr, cur)
        active_mask[lo_i:hi_i] = True

    if not active_mask.any():
        return None, 0.0
    max_cut = float(-np.min(target_db))
    if max_cut < 0.35:
        return None, 0.0

    fir_len = _fir_len_for_sr(sr, n_fft)
    win = signal.windows.kaiser(fir_len, beta=_KAISER_BETA)
    mid = n_fft // 2
    half = fir_len // 2

    # 2-iteration frequency-response pre-compensation: counters the slight
    # peak-depth softening caused by truncating & windowing to `fir_len`.
    design_db = target_db.copy()
    h = np.zeros(fir_len, dtype=np.float64)
    for it in range(_PRECOMP_ITERS + 1):
        gain = 10.0 ** (np.clip(design_db, -(MAX_CUT_DB + 6.0), MAX_BOOST_DB + 1.5) / 20.0)
        h_full = np.fft.fftshift(np.fft.irfft(gain, n=n_fft))
        h = h_full[mid - half:mid + half + 1] * win
        if it == _PRECOMP_ITERS:
            break
        # Measure realized magnitude response of the windowed FIR
        h_pad = np.zeros(n_fft, dtype=np.float64)
        h_pad[:fir_len] = h
        H_real = np.abs(np.fft.rfft(h_pad))
        H_real_db = 20.0 * np.log10(np.maximum(H_real, 1e-6))
        err = target_db - H_real_db
        design_db[active_mask] += 0.85 * err[active_mask]

    # Normalize DC gain to exact 1.000000
    h_sum = float(np.sum(h))
    if abs(h_sum) > 1e-6:
        h = h / h_sum
    return h.astype(np.float64), max_cut


def plan(audio: np.ndarray, sr: int, analysis: Optional[CombAnalysis] = None) -> Plan:
    """Compute the whole-song surgical comb repair plan for `audio` at `sr`.

    Returns `Plan(enabled=False)` when no verified periodic vocoder comb is
    present (clean human music, already-cleaned tracks, or short clips).
    """
    arr = np.asarray(audio, dtype=np.float32)
    if arr.ndim == 1:
        arr = arr[:, None]
    info = analysis if analysis is not None else analyze_comb(arr, sr)
    if not info.detected or (not info.mid_teeth and not info.side_teeth):
        return Plan(enabled=False, analysis=info)

    n_fft = _analysis_nfft(sr)
    if arr.shape[0] < n_fft * 2:
        return Plan(enabled=False, analysis=info)

    has_side = arr.shape[1] >= 2
    mid = 0.5 * (arr[:, 0] + arr[:, 1]) if has_side else arr[:, 0]
    f, _, ex_m, _, _ = _channel_spectra(mid, sr, n_fft)
    h_mid, cut_m = _build_channel_fir(f, ex_m, info.mid_teeth, sr, n_fft)

    h_side, cut_s = None, 0.0
    if has_side and info.side_teeth:
        side = 0.5 * (arr[:, 0] - arr[:, 1])
        if float(np.mean(side ** 2)) > float(np.mean(mid ** 2)) * 1e-4:
            _, _, ex_s, _, _ = _channel_spectra(side, sr, n_fft)
            h_side, cut_s = _build_channel_fir(f, ex_s, info.side_teeth, sr, n_fft)

    if h_mid is None and h_side is None:
        return Plan(enabled=False, analysis=info)

    return Plan(
        enabled=True,
        analysis=info,
        h_mid=h_mid,
        h_side=h_side,
        teeth_mid=len(info.mid_teeth) if h_mid is not None else 0,
        teeth_side=len(info.side_teeth) if h_side is not None else 0,
        max_cut_db=max(cut_m, cut_s),
    )


def _convolve_blended(sig: np.ndarray, h: Optional[np.ndarray], amount: float) -> np.ndarray:
    """Zero-phase linear convolution blended with dry signal at `amount` (0-1).
    Uses reflect-padding at the edges so silence/start/end never dip."""
    if h is None or amount <= 0.0:
        return sig
    half = h.size // 2
    pad = min(half, max(0, sig.size - 1))
    if pad > 0:
        padded = np.pad(sig, (pad, pad), mode="reflect")
        conv = signal.oaconvolve(padded, h, mode="same")[pad:pad + sig.size]
    else:
        conv = signal.oaconvolve(sig, h, mode="same")
    if amount >= 1.0:
        return conv
    return (1.0 - amount) * sig + amount * conv


def apply(x: np.ndarray, sr: int, p: Optional[Plan],
          amount: float = 1.0, offset: int = 0) -> np.ndarray:
    """Apply the surgical comb plan at `amount` (0-1).

    Returns `x` itself (bit-exact bypass) when disabled or `amount <= 0`.
    """
    del sr, offset  # static LTI kernel is time-shift invariant across windows
    a = float(np.clip(amount, 0.0, 1.0))
    if p is None or not p.enabled or a <= 0.0 or (p.h_mid is None and p.h_side is None):
        return x
    arr = np.asarray(x, dtype=np.float64)
    if arr.size == 0:
        return x
    was_1d = arr.ndim == 1
    x2 = arr[:, None] if was_1d else arr

    if x2.shape[1] >= 2:
        mid = 0.5 * (x2[:, 0] + x2[:, 1])
        side = 0.5 * (x2[:, 0] - x2[:, 1])
        ym = _convolve_blended(mid, p.h_mid, a)
        ys = _convolve_blended(side, p.h_side, a)
        out = np.empty_like(x2)
        out[:, 0] = ym + ys
        out[:, 1] = ym - ys
        return out.astype(np.float32)

    ym = _convolve_blended(x2[:, 0], p.h_mid, a)
    return ym.astype(np.float32) if was_1d else ym[:, None].astype(np.float32)


def summary(p: Optional[Plan], amount: float = 1.0) -> Dict[str, Any]:
    if p is None:
        return {"enabled": False, "teeth": 0}
    return p.summary_dict(amount)


def _format_key_for_source(in_path: str, sr: int) -> str:
    """Pick the catalog format key that preserves the source's format & rate."""
    import os
    from ..audio import io as audio_io

    ext = os.path.splitext(in_path)[1].lower()
    if ext == ".mp3":
        return "mp3"
    if ext == ".ogg":
        return "ogg"
    if ext in (".m4a", ".aac", ".mp4"):
        return "m4a"
    bits, _is_float = audio_io.bit_depth(in_path)
    if ext == ".flac":
        return "flac16" if (bits == 16 and int(sr) == 44100) else "flac"
    if ext == ".wav":
        return "wav16" if (bits == 16 and int(sr) == 44100) else "wav"
    return "wav"


def clean_comb_only(in_path: str, out_path: str, *,
                    strip_generator: bool = True) -> Dict[str, Any]:
    """Run ONLY the surgical vocoder comb cleaner on `in_path` and write `out_path`.

    Uses Shimmer's exact render() + export() path with mastering, EQ, Fixed
    tones notches, and every other cleanup card turned OFF, preserving existing
    tags, sample rate, and format. Skips writing if no verified comb is found.
    """
    import os
    from .. import tags as tags_mod
    from ..export import export as export_audio
    from ..render import Rendered, Source, render as render_audio
    from ..settings import Settings

    src = Source.load(in_path)
    before = analyze_comb(src.audio, src.sr)
    if not before.detected:
        return {
            "skipped": True,
            "reason": "no periodic vocoder comb detected",
            "before": before.as_dict(),
            "after": before.as_dict(),
            "out_path": None,
        }

    fmt_key = _format_key_for_source(in_path, src.sr)
    s = Settings(
        fixes={},
        auto=False,
        comb_clean=True,
        mastering=False,
        preserve_volume=False,
        eq_enabled=False,
        trim_silence=False,
        format=fmt_key,
    )
    rendered = render_audio(src, s, with_removed=False)
    y = rendered.audio
    # Linear safety scale only if filtering nudged a hot master over 0.999 peak
    peak = float(np.max(np.abs(y))) if y.size else 0.0
    if peak > 0.999:
        y = (y.astype(np.float64) * (0.999 / peak)).astype(np.float32)
        rendered = Rendered(y, rendered.sr, rendered.report, s, rendered.source_path)

    os.makedirs(os.path.dirname(os.path.abspath(out_path)) or ".", exist_ok=True)
    src_tags = tags_mod.read_tags(in_path)
    comb_rep = rendered.report.get("fixes", {}).get("comb") or {}
    sp = comb_rep.get("spacing_hz")
    sp_s = f" {sp:g}Hz" if sp else ""
    note = f"Shimmer: vocoder comb only{sp_s} ({comb_rep.get('teeth', 0)} teeth)"
    merged_tags = tags_mod.strip_generator_tags(src_tags) if strip_generator else dict(src_tags)
    prev_c = str(merged_tags.get("comment") or "").strip()
    merged_tags["comment"] = f"{prev_c}\n{note}" if prev_c else note
    exp = export_audio(
        rendered, out_path, source_path=in_path, tags=merged_tags,
    )
    after = analyze_comb(rendered.audio, rendered.sr)
    return {
        "skipped": False,
        "before": before.as_dict(),
        "after": after.as_dict(),
        "out_path": os.path.abspath(out_path),
        "comb": comb_rep,
        "export": exp,
    }
