"""One loudness meter and one true-peak meter.

The old engine had seven spectrum measures and a true-peak meter that read a
mono mix, so it under-read peaks whenever the channels differed
(docs/ARCHITECTURE.md §10). Everything that reports or limits a level reads
it from here: the limiter, the report and the release check.

- loudness: integrated loudness, ITU-R BS.1770 with its gating, by the
  reference implementation (pyloudnorm).
- true_peak_db: the louder channel, oversampled 8x. BS.1770 asks for at
  least 4x. At 4x the old limiter's -1.0 dBTP read -0.78 at 16x, so this
  meter reads at 8x, within 0.1 dB of 16x.
"""
from __future__ import annotations

import numpy as np
from scipy.signal import resample_poly

OVERSAMPLE = 8
_BLOCK = 1 << 16          # input samples per block, so memory stays small
_PAD = 256                # extra input samples on each side of a block


def _channels(x: np.ndarray) -> np.ndarray:
    a = np.asarray(x, dtype=np.float64)
    return a[:, None] if a.ndim == 1 else a


def loudness(x: np.ndarray, sr: int) -> float:
    """Integrated loudness in LUFS. -inf for silence, or for audio shorter
    than one 400 ms gating block."""
    import pyloudnorm as pyln
    a = _channels(x)
    if a.shape[0] < int(0.4 * sr) or not np.any(a):
        return float("-inf")
    return float(pyln.Meter(int(sr)).integrated_loudness(a))


def _oversampled_peak(ch: np.ndarray, factor: int) -> float:
    """Peak of one channel after oversampling, block by block. Each block is
    upsampled with some context either side, and only its own span is kept,
    so blocks join seamlessly."""
    n = len(ch)
    peak = 0.0
    for s in range(0, n, _BLOCK):
        e = min(n, s + _BLOCK)
        a, b = max(0, s - _PAD), min(n, e + _PAD)
        up = resample_poly(ch[a:b], factor, 1)
        lo = (s - a) * factor
        peak = max(peak, float(np.max(np.abs(up[lo:lo + (e - s) * factor]))))
    return peak


def true_peak_db(x: np.ndarray, sr: int) -> float:
    """True peak of the louder channel, in dBTP. -inf for silence."""
    a = _channels(x)
    if a.shape[0] == 0:
        return float("-inf")
    peak = float(np.max(np.abs(a)))                 # never below the sample peak
    for c in range(a.shape[1]):
        peak = max(peak, _oversampled_peak(a[:, c], OVERSAMPLE))
    return float(20.0 * np.log10(peak)) if peak > 0 else float("-inf")


def sample_peak_db(x: np.ndarray) -> float:
    """Sample peak of the louder channel, in dBFS. -inf for silence."""
    peak = float(np.max(np.abs(_channels(x)))) if np.size(x) else 0.0
    return float(20.0 * np.log10(peak)) if peak > 0 else float("-inf")


def short_term_max_lufs(x: np.ndarray, sr: int, win_s: float = 3.0,
                        hop_s: float = 0.1) -> float:
    """Maximum 3-second short-term K-weighted loudness (LUFS-S max, EBU R128).

    Uses pyloudnorm's exact BS.1770 K-weighting filterbank so short-term chorus
    loudness matches integrated loudness on the exact same scale.
    """
    import pyloudnorm as pyln

    a = _channels(x)
    n = a.shape[0]
    win = max(1, int(round(win_s * sr)))
    if n < int(0.4 * sr) or not np.any(a):
        return float("-inf")
    meter = pyln.Meter(int(sr))
    # Apply the exact K-weighting biquad stages from pyloudnorm
    filt = a.copy()
    for _name, f in meter._filters.items():
        for ch in range(filt.shape[1]):
            filt[:, ch] = f.apply_filter(filt[:, ch])
    # BS.1770 channel weights: 1.0 for L/R/C (first 3), 1.41 for surrounds
    n_ch = filt.shape[1]
    ch_w = np.ones(n_ch, dtype=np.float64)
    if n_ch >= 5:
        ch_w[3:5] = 1.41
    pwr = np.sum((filt ** 2) * ch_w[None, :], axis=1)
    if n <= win:
        mean_p = float(np.mean(pwr))
        return float(-0.691 + 10.0 * np.log10(mean_p)) if mean_p > 1e-18 else float("-inf")
    hop = max(1, int(round(hop_s * sr)))
    csum = np.concatenate([[0.0], np.cumsum(pwr)])
    starts = np.arange(0, n - win + 1, hop)
    means = (csum[starts + win] - csum[starts]) / float(win)
    best = float(np.max(means))
    return float(-0.691 + 10.0 * np.log10(best)) if best > 1e-18 else float("-inf")


def loudness_health(integrated_lufs: float, short_term_max: float,
                    true_peak: float, leveler_gr_db: float = 0.0,
                    shaper_gr_db: float = 0.0,
                    limiter_gr_db: float = 0.0) -> dict:
    """Summarize dynamic punch and limiter stress for the Loudness Health UI."""
    plr = (float(true_peak) - float(integrated_lufs)) if (
        np.isfinite(true_peak) and np.isfinite(integrated_lufs)
    ) else 0.0
    lev = abs(float(leveler_gr_db or 0.0))
    shp = abs(float(shaper_gr_db or 0.0))
    lim = abs(float(limiter_gr_db or 0.0))
    total_gr = round(lev + shp + lim, 1)
    if total_gr >= 6.5 or (plr > 0.0 and plr < 6.5):
        stress = "crushed"
        note = "Pushing hard on peaks — try Balanced (−11 LUFS) or trim sub-bass to keep punch."
    elif total_gr >= 3.8 or (plr > 0.0 and plr < 8.0):
        stress = "pushed"
        note = "Competitive loudness with moderate peak limiting — check the loudest chorus."
    else:
        stress = "clean"
        note = "Clean headroom and punch — peaks are barely working."
    return {
        "integrated_lufs": round(float(integrated_lufs), 1) if np.isfinite(integrated_lufs) else None,
        "short_term_max_lufs": round(float(short_term_max), 1) if np.isfinite(short_term_max) else None,
        "true_peak_dbtp": round(float(true_peak), 2) if np.isfinite(true_peak) else None,
        "plr_db": round(plr, 1) if plr > 0.0 else None,
        "leveler_gr_db": round(-lev, 1),
        "shaper_gr_db": round(-shp, 1),
        "limiter_gr_db": round(-lim, 1),
        "total_peak_gr_db": total_gr,
        "stress": stress,
        "stress_note": note,
    }
