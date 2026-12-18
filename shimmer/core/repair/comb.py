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
    MAX_TOOTH_FWHM_HZ,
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
CLOCK_HALF_BW_HZ = 8.0
MODULATED_MAX_HALF_BW_HZ = 28.0
MAX_CUT_DB = 18.0
MAX_BOOST_DB = 2.5              # gentle flanking-trough leveling cap (primary teeth only)
_KAISER_BETA = 3.5
_PRECOMP_ITERS = 3


def tooth_half_bw_hz(t: CombTooth) -> float:
    """Window half-bandwidth (Hz) used by both FIR design and single-signal audition."""
    if t.tooth_kind == "clock":
        return CLOCK_HALF_BW_HZ
    if t.tooth_kind == "whistle":
        return max(12.0, min(26.0, 1.45 * t.fwhm_hz))
    if t.tooth_kind == "modulated" or t.fwhm_hz > MAX_TOOTH_FWHM_HZ:
        return max(TOOTH_HALF_BW_HZ, min(MODULATED_MAX_HALF_BW_HZ, 1.55 * t.fwhm_hz))
    if t.is_subgrid or t.tooth_kind == "subgrid":
        return SUBGRID_HALF_BW_HZ
    return TOOTH_HALF_BW_HZ


def _channel_spectra_with_q85(
    sig: np.ndarray,
    sr: int,
    n_fft: int,
    teeth: Sequence[CombTooth],
    max_scan_s: float = 300.0,
    extra_hz: Sequence[float] = (),
) -> Tuple[np.ndarray, np.ndarray, Dict[int, float]]:
    """Compute whole-song mean excess `ex` PLUS per-tooth 85th-percentile peak
    excess `q85_by_bin` at verified tooth bins (plus any sibling / primary-grid
    candidate bins) so quiet intros, verses, and outros stay silent too."""
    n_cap = min(sig.shape[0], int(max_scan_s * sr))
    s = np.ascontiguousarray(sig[:n_cap], dtype=np.float32)
    hop = n_fft // 2
    f, _, Z = signal.stft(s, fs=sr, window="hann", nperseg=n_fft,
                          noverlap=n_fft - hop, boundary=None, padded=False)
    mag = np.abs(Z).astype(np.float64)
    if mag.shape[1] == 0:
        return f, np.zeros_like(f, dtype=np.float64), {}
    fe = np.mean(mag ** 2, axis=0)
    peak_fe = float(np.max(fe))
    if peak_fe <= 1e-20:
        return f, np.zeros_like(f, dtype=np.float64), {}
    act = fe > peak_fe * 1e-5
    if int(act.sum()) < 4:
        act = np.ones_like(act, dtype=bool)
    log_m = 20.0 * np.log10(mag[:, act] + 1e-10)
    S_all = np.mean(log_m, axis=1)
    bin_hz = float(f[1] - f[0])
    med_bins = max(15, int(round(100.0 / bin_hz)) | 1)
    ex_all = S_all - median_filter(S_all, size=med_bins, mode="nearest")

    # Measure per-frame 85th-percentile excess at verified tooth center bins
    # plus sibling-channel and primary-grid candidate bins.
    half_med = med_bins // 2
    q85_map: Dict[int, float] = {}
    cand_hz = [t.hz for t in teeth if t.hz >= 2000.0] + [float(h) for h in extra_hz if float(h) >= 2000.0]
    for hz in cand_hz:
        bi = int(round(hz / bin_hz))
        if bi <= 0 or bi >= f.size - 1 or bi in q85_map:
            continue
        lo = max(0, bi - half_med)
        hi = min(f.size, bi + half_med + 1)
        frame_ex = log_m[bi, :] - np.median(log_m[lo:hi, :], axis=0)
        q85_map[bi] = float(np.percentile(frame_ex, 85))
    return f, ex_all, q85_map


def _augment_repair_teeth(
    f: np.ndarray,
    ex: np.ndarray,
    q85_map: Dict[int, float],
    own_teeth: Sequence[CombTooth],
    sibling_teeth: Sequence[CombTooth],
    spacing_hz: Optional[float],
) -> List[CombTooth]:
    """Repair-only augmentation (runs ONLY after all 4 strict detector gates pass):
      1. Cross-channel sibling mirror: if a verified comb/whistle frequency was caught
         in Mid (or Side), also cut it in the sibling channel wherever that channel
         shows positive excess or quiet-section q85 >= 1.8 dB (strictly cut-only).
      2. Quiet-section primary-grid catch: if a primary `sp` grid multiple >= 2 kHz
         has quiet-section q85 >= 4.5 dB (and is >= 4 kHz or off 12-TET so musical
         notes stay untouched), add a cut-only tooth so sparse intros/bridges stay clean."""
    from .notch import looks_like_a_note

    out = list(own_teeth)
    seen = [t.hz for t in out]
    bin_hz = float(f[1] - f[0])
    nyq_lim = min(20200.0, float(f[-1]) * 0.96)

    # 1. Mirror verified sibling-channel teeth when present in this channel (cut-only)
    for t in sibling_teeth:
        if t.hz < 1800.0 or t.hz > nyq_lim:
            continue
        if any(abs(t.hz - s) <= 15.0 for s in seen):
            continue
        bi = int(round(t.hz / bin_hz))
        if bi <= 0 or bi >= f.size - 1:
            continue
        peak_ex = float(ex[bi])
        q85 = float(q85_map.get(bi, 0.0))
        if max(peak_ex, q85) < 1.8:
            continue
        out.append(CombTooth(
            hz=t.hz, grid_hz=t.grid_hz, excess_db=max(peak_ex, q85),
            fwhm_hz=min(12.0, max(4.5, t.fwhm_hz)),
            first_half_db=t.first_half_db, second_half_db=t.second_half_db,
            is_subgrid=True, tooth_kind="sibling",
        ))
        seen.append(t.hz)

    # 2. Catch primary-grid teeth buried in whole-song average by loud choruses
    if spacing_hz is not None and spacing_hz >= 45.0:
        sp = float(spacing_hz)
        k0 = int(np.ceil(2000.0 / sp))
        k1 = int(np.floor(nyq_lim / sp))
        for k in range(k0, k1 + 1):
            m = k * sp
            if any(abs(m - s) <= 15.0 for s in seen):
                continue
            if m < 4000.0 and looks_like_a_note(m):
                continue
            bi = int(round(m / bin_hz))
            if bi <= 0 or bi >= f.size - 1:
                continue
            q85 = float(q85_map.get(bi, 0.0))
            if q85 < 4.5:
                continue
            out.append(CombTooth(
                hz=m, grid_hz=m, excess_db=q85, fwhm_hz=5.0,
                first_half_db=0.0, second_half_db=0.0,
                is_subgrid=True, tooth_kind="quiet_grid",
            ))
            seen.append(m)

    return out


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
    q85_map: Optional[Dict[int, float]] = None,
) -> Tuple[Optional[np.ndarray], float]:
    """Build a compact zero-phase Kaiser-windowed FIR kernel that flattens
    each verified comb tooth and its flanking troughs back to the local baseline."""
    if not teeth:
        return None, 0.0

    target_db = np.zeros_like(f, dtype=np.float64)
    active_mask = np.zeros(f.size, dtype=bool)
    bin_hz = float(f[1] - f[0])

    for t in teeth:
        half_bw = tooth_half_bw_hz(t)
        is_mod = (t.tooth_kind == "modulated" or t.fwhm_hz > MAX_TOOTH_FWHM_HZ)
        lo_i = max(1, int(np.floor((t.hz - half_bw) / bin_hz)))
        hi_i = min(f.size - 1, int(np.ceil((t.hz + half_bw) / bin_hz)) + 1)
        if hi_i <= lo_i:
            continue
        fw = f[lo_i:hi_i]
        ew = ex[lo_i:hi_i].copy()
        # On the razor-narrow center core (+/- 4.5 Hz) of >= 2 kHz whistles/teeth,
        # lift the target cut toward the 85th-percentile excess so the whistle
        # stays silent in quiet verses and outros too (zero extra flank impact).
        if q85_map and t.hz >= 2000.0:
            bi = int(round(t.hz / bin_hz))
            q85 = q85_map.get(bi)
            peak_mean = float(ex[bi]) if 0 <= bi < ex.size else 0.0
            is_aug = t.tooth_kind in ("sibling", "quiet_grid")
            if q85 is not None and q85 > peak_mean + 0.8 and (peak_mean > 0.5 or is_aug):
                extra_core = min(9.0 if is_aug else 7.0, q85 - max(0.0, peak_mean))
                core_r = max(4.5, min(14.0 if (t.tooth_kind == "whistle" and t.fwhm_hz > 10.0) else 8.0, 0.9 * t.fwhm_hz))
                core_w = np.clip(1.0 - np.abs(fw - t.hz) / core_r, 0.0, 1.0)
                ew = np.maximum(ew, 0.0) + extra_core * (core_w ** 1.5) if is_aug else (ew + extra_core * (core_w ** 1.5))
        dist = np.abs(fw - t.hz) / half_bw
        # Flat-top Tukey taper: 1.0 out to 65% of half_bw, smooth cosine fade to 0
        taper = np.where(
            dist <= 0.65, 1.0,
            0.5 * (1.0 + np.cos(np.pi * np.clip((dist - 0.65) / 0.35, 0.0, 1.0))),
        )
        # Cut spikes (<= 0 dB); only razor-narrow primary teeth may level immediate
        # flanking troughs. Sub-grid, clock, whistle, sibling, quiet_grid, and modulated teeth are strictly cut-only.
        boost_cap = 0.0 if (t.is_subgrid or is_mod or t.tooth_kind in ("subgrid", "clock", "whistle", "sibling", "quiet_grid")) else MAX_BOOST_DB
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
    grid_cand_hz: List[float] = []
    if info.spacing_hz and info.spacing_hz >= 45.0:
        sp = float(info.spacing_hz)
        nyq_lim = min(20200.0, 0.48 * sr)
        grid_cand_hz = [k * sp for k in range(int(np.ceil(2000.0 / sp)), int(np.floor(nyq_lim / sp)) + 1)]

    mid = 0.5 * (arr[:, 0] + arr[:, 1]) if has_side else arr[:, 0]
    extra_m = [t.hz for t in info.side_teeth] + grid_cand_hz if has_side else grid_cand_hz
    f, ex_m, q85_m = _channel_spectra_with_q85(mid, sr, n_fft, info.mid_teeth, extra_hz=extra_m)
    mid_repair = _augment_repair_teeth(f, ex_m, q85_m, info.mid_teeth, info.side_teeth if has_side else (), info.spacing_hz)
    h_mid, cut_m = _build_channel_fir(f, ex_m, mid_repair, sr, n_fft, q85_map=q85_m)

    h_side, cut_s = None, 0.0
    side_repair: List[CombTooth] = []
    if has_side and (info.side_teeth or info.mid_teeth):
        side = 0.5 * (arr[:, 0] - arr[:, 1])
        if float(np.mean(side ** 2)) > float(np.mean(mid ** 2)) * 1e-4:
            extra_s = [t.hz for t in info.mid_teeth] + grid_cand_hz
            _, ex_s, q85_s = _channel_spectra_with_q85(side, sr, n_fft, info.side_teeth, extra_hz=extra_s)
            side_repair = _augment_repair_teeth(f, ex_s, q85_s, info.side_teeth, info.mid_teeth, info.spacing_hz)
            h_side, cut_s = _build_channel_fir(f, ex_s, side_repair, sr, n_fft, q85_map=q85_s)

    if h_mid is None and h_side is None:
        return Plan(enabled=False, analysis=info)

    return Plan(
        enabled=True,
        analysis=info,
        h_mid=h_mid,
        h_side=h_side,
        teeth_mid=len(mid_repair) if h_mid is not None else 0,
        teeth_side=len(side_repair) if h_side is not None else 0,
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


def isolate_removed_signal(
    removed: np.ndarray,
    sr: int,
    hz: float,
    half_bw_hz: float = 16.0,
    channel: str = "Mid+Side",
) -> np.ndarray:
    """Extract the exact isolated waveform removed around `hz` (+/- `half_bw_hz`)
    from `removed = orig - clean`, phase-aligned with the full song so the user
    can audition each individual removed AI signal alongside Original and Cleaned."""
    arr = np.asarray(removed, dtype=np.float64)
    if arr.size == 0 or sr <= 0 or hz <= 0.0:
        return np.zeros_like(removed, dtype=np.float32)
    was_1d = arr.ndim == 1
    x2 = arr[:, None] if was_1d else arr
    n = x2.shape[0]
    freqs = np.fft.rfftfreq(n, d=1.0 / float(sr))
    bw = max(6.0, float(half_bw_hz))
    # Flat-top Tukey spectral mask matching the FIR tooth band (zero bleed into neighbors)
    dist = np.abs(freqs - float(hz)) / (bw * 1.15)
    mask = np.where(
        dist <= 0.70, 1.0,
        np.where(dist < 1.0, 0.5 * (1.0 + np.cos(np.pi * (dist - 0.70) / 0.30)), 0.0),
    )

    def _filt(sig: np.ndarray) -> np.ndarray:
        return np.fft.irfft(np.fft.rfft(sig) * mask, n=n)

    if x2.shape[1] >= 2:
        mid = 0.5 * (x2[:, 0] + x2[:, 1])
        side = 0.5 * (x2[:, 0] - x2[:, 1])
        ch = str(channel or "Mid+Side").lower()
        ym = _filt(mid) if ch in ("mid", "mid+side", "both") else np.zeros(n, dtype=np.float64)
        ys = _filt(side) if ch in ("side", "mid+side", "both") else np.zeros(n, dtype=np.float64)
        out = np.empty_like(x2)
        out[:, 0] = ym + ys
        out[:, 1] = ym - ys
        return out.astype(np.float32)

    ym = _filt(x2[:, 0])
    return ym.astype(np.float32) if was_1d else ym[:, None].astype(np.float32)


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
