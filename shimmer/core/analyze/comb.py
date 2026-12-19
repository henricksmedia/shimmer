"""Local neural-vocoder spectral comb detector (Afchar lower-hull + 4-gate filter).

Detects periodic deconvolution comb peaks across 1-8 kHz (and 8-20 kHz) left by
neural audio codecs / vocoders (transposed-convolution upsampling lattices such
as 200 Hz, 100 Hz, 86.13 Hz, 75 Hz, etc.) without relying on any cloud service
and without naming or hardcoding any third-party generator.

Four independent gates hold false positives on real human recordings near zero:
  1. Grid vs shifted off-grid control excess on the same song.
  2. Razor-narrow FWHM guard (<= 7.0 Hz): crystal-locked vocoder spikes sit at
     1.5-3.0 Hz FWHM, whereas musical notes/vocals/synths span 8-25 Hz.
  3. Multi-octave upper-band persistence (>= 3.0 kHz): ignores < 600 Hz mains
     hum and low-register musical overtones.
  4. Time-split stationarity: each counted tooth must persist across both the
     first and second halves of the song's active frames.

Measures only: nothing here changes audio.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Sequence, Tuple

import numpy as np
from scipy import signal
from scipy.ndimage import median_filter

# Common neural codec / sample-rate divisor spacings (Hz) always included in
# the lattice search alongside data-driven spacings discovered from the track.
_COMMON_SPACINGS_HZ: Tuple[float, ...] = (
    50.0, 62.5, 75.0, 80.0, 86.1328125, 93.75, 100.0, 125.0, 150.0,
    160.0, 172.265625, 187.5, 200.0, 240.0, 250.0, 300.0, 320.0, 400.0,
)

# Detection band for primary vocoder comb scoring (matches 1-8 kHz lower-hull
# fakeprint forensics) and extended verification band.
COMB_LO_HZ = 1000.0
COMB_HI_HZ = 7950.0
UPPER_LO_HZ = 3000.0
EXT_HI_HZ = 20200.0

# Razor-narrow FWHM limit (Hz) that separates crystal-locked vocoder comb
# spikes (1.5-3.5 Hz) from musical notes/vibrato (8-25 Hz).
MAX_TOOTH_FWHM_HZ = 7.0
MIN_TOOTH_EXCESS_DB = 0.75
MIN_HALF_EXCESS_DB = 0.30
LATTICE_TOL_HZ = 2.6

# 4-gate auto-clean thresholds (moderate / strong).
# Calibrated so clean studio mixes, pink noise, synth chords, and tracks with
# only faint (< +0.35 dB) high-end comb traces stay untouched (bypassed).
MODERATE_NET_DB = 0.55         # Mid or Side 1-8 kHz grid excess above off-grid
MODERATE_SIDE_NET_DB = 0.90    # Side-only trigger if Mid is quiet
MODERATE_MIN_TEETH = 6         # Verified narrow stationary teeth in 1-8 kHz
MODERATE_MIN_UPPER_TEETH = 4   # Of which at least 4 sit in 3-8 kHz
MODERATE_HIT_FRAC = 0.20       # Fraction of 1-8 kHz lattice points with narrow tooth

STRONG_NET_DB = 1.25
STRONG_HIT_FRAC = 0.45

# Faint diagnostic reporting threshold (shown in CLI comb check, never auto-cleaned).
FAINT_NET_DB = 0.30
FAINT_MIN_TEETH = 4


@dataclass(frozen=True)
class CombTooth:
    """One verified stationary comb tooth."""
    hz: float
    grid_hz: float
    excess_db: float
    fwhm_hz: float
    first_half_db: float
    second_half_db: float
    is_subgrid: bool = False
    tooth_kind: str = "primary"  # "primary" | "subgrid" | "modulated" | "clock"


@dataclass(frozen=True)
class CombAnalysis:
    """Complete local comb diagnostic for one song."""
    detected: bool                     # True for moderate/strong -> eligible for auto-clean
    verdict: str                       # "none" | "faint" | "moderate" | "strong"
    spacing_hz: Optional[float]        # Primary detected comb spacing (e.g. 200.0), or None
    subgrid_hz: Optional[float]        # Verified half-spacing (e.g. 100.0) if active, else None
    score: float                       # 0-100 composite severity score
    mid_net_db: float                  # 1-8 kHz grid minus off-grid excess (Mid/Mono)
    side_net_db: float                 # 1-8 kHz grid minus off-grid excess (Side)
    mid_grid_mean_db: float            # 1-8 kHz raw grid mean excess (Mid/Mono)
    mid_off_mean_db: float             # 1-8 kHz shifted off-grid baseline (Mid/Mono)
    mid_max_db: float                  # Strongest verified 1-8 kHz tooth (Mid/Mono)
    teeth_1_8k: int                    # Verified narrow stationary teeth in 1-8 kHz (Mid)
    teeth_3_8k: int                    # Verified narrow stationary teeth in 3-8 kHz (Mid)
    teeth_1_8k_total: int              # Total lattice points in 1-8 kHz
    hit_frac_1_8k: float               # teeth_1_8k / teeth_1_8k_total
    hit_frac_8_20k: float              # Active narrow teeth share in 8-20 kHz
    hull_ac_1x: float                  # Lower-hull autocorrelation at 1 * spacing_hz
    hull_ac_2x: float                  # Lower-hull autocorrelation at 2 * spacing_hz
    hull_ac_3x: float                  # Lower-hull autocorrelation at 3 * spacing_hz
    mid_teeth: Tuple[CombTooth, ...] = field(default_factory=tuple)
    side_teeth: Tuple[CombTooth, ...] = field(default_factory=tuple)

    def audible_signals(self, max_signals: int = 12,
                        min_hz: float = 2000.0) -> List[Dict[str, Any]]:
        """Distinct standout high-pitched AI signals removed on this track,
        merging Mid & Side teeth within +/- 12 Hz, sorted strongest first."""
        if not self.detected or (not self.mid_teeth and not self.side_teeth):
            return []

        def _half_bw(t: CombTooth) -> float:
            if t.tooth_kind == "clock":
                return 8.0
            if t.tooth_kind == "modulated" or t.fwhm_hz > MAX_TOOTH_FWHM_HZ:
                return max(16.0, min(28.0, 1.55 * t.fwhm_hz))
            if t.is_subgrid or t.tooth_kind == "subgrid":
                return 10.0
            return 16.0

        kind_labels = {
            "primary": "Vocoder carrier",
            "modulated": "Modulated whistle",
            "subgrid": "Sub-grid tone",
            "clock": "Clock spike",
            "whistle": "Fixed high-pitch whistle",
        }

        tagged: List[Tuple[str, CombTooth]] = (
            [("Mid", t) for t in self.mid_teeth if t.hz >= min_hz]
            + [("Side", t) for t in self.side_teeth if t.hz >= min_hz]
        )
        if not tagged:
            return []

        # Group Mid & Side teeth at the same frequency (within +/- 12 Hz)
        tagged.sort(key=lambda item: -item[1].excess_db)
        groups: List[Dict[str, Any]] = []
        for ch, t in tagged:
            match = None
            for g in groups:
                if abs(g["hz"] - t.hz) <= 12.0:
                    match = g
                    break
            if match is None:
                groups.append({
                    "hz": float(t.hz),
                    "excess_db": float(t.excess_db),
                    "fwhm_hz": float(t.fwhm_hz),
                    "channels": {ch},
                    "kind": t.tooth_kind,
                    "half_bw_hz": _half_bw(t),
                })
            else:
                match["channels"].add(ch)
                if t.excess_db > match["excess_db"]:
                    match["hz"] = float(t.hz)
                    match["excess_db"] = float(t.excess_db)
                    match["fwhm_hz"] = float(t.fwhm_hz)
                    match["kind"] = t.tooth_kind
                match["half_bw_hz"] = max(match["half_bw_hz"], _half_bw(t))

        strong = [g for g in groups if g["excess_db"] >= 3.0]
        if not strong:
            strong = [g for g in groups if g["excess_db"] >= 1.5][:3]
        # Prioritize human-audible tones (2-14.5 kHz) first, then 14.5-16.5 kHz,
        # then ultrasonic (>16.5 kHz) so Spectrogram solo tags show tones humans
        # can actually hear instead of crowding them out with 18-20 kHz carriers.
        # (comb_repair.plan() still removes ALL detected teeth up to 20.2 kHz.)
        def _audibility_tier(g: Dict[str, Any]) -> int:
            hz = float(g["hz"])
            if hz <= 14500.0:
                return 0
            if hz <= 16500.0:
                return 1
            return 2
        strong.sort(key=lambda g: (_audibility_tier(g), -g["excess_db"]))
        strong = strong[:max(1, int(max_signals))]

        out: List[Dict[str, Any]] = []
        for idx, g in enumerate(strong):
            chs = g["channels"]
            ch_lbl = "Mid+Side" if len(chs) >= 2 else next(iter(chs))
            hz = g["hz"]
            lbl = f"{hz / 1000.0:.2f} kHz" if hz >= 1000.0 else f"{hz:.0f} Hz"
            # Trim trailing zero on exact tenths (e.g. 14.20 kHz -> 14.2 kHz)
            if lbl.endswith("0 kHz"):
                lbl = lbl[:-5] + " kHz"
            out.append({
                "index": idx,
                "hz": round(hz, 1),
                "label": lbl,
                "excess_db": round(g["excess_db"], 1),
                "fwhm_hz": round(g["fwhm_hz"], 1),
                "channel": ch_lbl,
                "kind": g["kind"],
                "kind_label": kind_labels.get(g["kind"], "Vocoder tone"),
                "half_bw_hz": round(g["half_bw_hz"], 1),
            })
        return out

    def as_dict(self) -> Dict[str, Any]:
        return {
            "detected": bool(self.detected),
            "verdict": self.verdict,
            "spacing_hz": round(self.spacing_hz, 2) if self.spacing_hz is not None else None,
            "subgrid_hz": round(self.subgrid_hz, 2) if self.subgrid_hz is not None else None,
            "score": round(self.score, 1),
            "mid_net_db": round(self.mid_net_db, 3),
            "side_net_db": round(self.side_net_db, 3),
            "mid_grid_mean_db": round(self.mid_grid_mean_db, 3),
            "mid_off_mean_db": round(self.mid_off_mean_db, 3),
            "mid_max_db": round(self.mid_max_db, 2),
            "teeth_1_8k": int(self.teeth_1_8k),
            "teeth_3_8k": int(self.teeth_3_8k),
            "teeth_1_8k_total": int(self.teeth_1_8k_total),
            "hit_frac_1_8k": round(self.hit_frac_1_8k, 3),
            "hit_frac_8_20k": round(self.hit_frac_8_20k, 3),
            "hull_ac": {
                "1x": round(self.hull_ac_1x, 3),
                "2x": round(self.hull_ac_2x, 3),
                "3x": round(self.hull_ac_3x, 3),
            },
            "top_teeth_hz": [round(t.hz, 1) for t in sorted(
                self.mid_teeth, key=lambda t: -t.excess_db)[:12]],
            "signals": self.audible_signals(),
        }


def _analysis_nfft(sr: int) -> int:
    """Power-of-two FFT length giving <= 1.6 Hz/bin resolution at `sr`."""
    target = max(4096, int(math.ceil(sr / 1.55)))
    n = 1
    while n < target:
        n <<= 1
    return min(65536, n)


def _lower_hull(y: np.ndarray, area: int = 10) -> np.ndarray:
    """Afchar et al. (ISMIR 2025) piecewise-linear lower hull baseline."""
    n = len(y)
    if n < 3:
        return y.copy()
    xs = [0]
    ys = [float(y[0])]
    for s0 in range(0, n, area):
        s1 = min(n, s0 + area)
        i = s0 + int(np.argmin(y[s0:s1]))
        if i > xs[-1]:
            xs.append(i)
            ys.append(float(y[i]))
    if xs[-1] != n - 1:
        xs.append(n - 1)
        ys.append(float(y[n - 1]))
    return np.interp(np.arange(n), xs, ys)


def _channel_spectra(sig: np.ndarray, sr: int, n_fft: int,
                     max_scan_s: float = 300.0
                     ) -> Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Return (freqs, S_db, ex_all, ex_first, ex_second) for one channel."""
    n_cap = min(sig.shape[0], int(max_scan_s * sr))
    s = np.ascontiguousarray(sig[:n_cap], dtype=np.float32)
    hop = n_fft // 2
    f, _, Z = signal.stft(s, fs=sr, window="hann", nperseg=n_fft,
                          noverlap=n_fft - hop, boundary=None, padded=False)
    mag = np.abs(Z).astype(np.float64)
    if mag.shape[1] == 0:
        zeros = np.zeros_like(f, dtype=np.float64)
        return f, zeros, zeros, zeros, zeros
    fe = np.mean(mag ** 2, axis=0)
    peak_fe = float(np.max(fe))
    if peak_fe <= 1e-20:
        zeros = np.zeros_like(f, dtype=np.float64)
        return f, zeros, zeros, zeros, zeros
    act = fe > peak_fe * 1e-5
    if int(act.sum()) < 4:
        act = np.ones_like(act, dtype=bool)
    log_m = 20.0 * np.log10(mag[:, act] + 1e-10)
    S_all = np.mean(log_m, axis=1)

    n_act = log_m.shape[1]
    mid_k = max(1, n_act // 2)
    if n_act >= 4:
        S_1 = np.mean(log_m[:, :mid_k], axis=1)
        S_2 = np.mean(log_m[:, mid_k:], axis=1)
    else:
        S_1 = S_all
        S_2 = S_all

    bin_hz = float(f[1] - f[0])
    med_bins = max(15, int(round(100.0 / bin_hz)) | 1)
    ex_all = S_all - median_filter(S_all, size=med_bins, mode="nearest")
    ex_1 = S_1 - median_filter(S_1, size=med_bins, mode="nearest")
    ex_2 = S_2 - median_filter(S_2, size=med_bins, mode="nearest")
    return f, S_all, ex_all, ex_1, ex_2


def _peak_fwhm_hz(ex: np.ndarray, f: np.ndarray, pk_i: int) -> float:
    """Effective peak width (Hz) around `pk_i` using the outermost crossings above
    half-height within +/- 22 Hz. Unlike a first-crossing scan, this catches
    FM/vibrato Bessel sideband clusters (which span 15-40 Hz with dips between
    sidebands) while keeping razor-narrow vocoder spikes at 1.5-3.5 Hz."""
    h = float(ex[pk_i])
    if h <= 0.0:
        return 999.0
    half = 0.5 * h
    bin_hz = float(f[1] - f[0])
    span = max(2, int(round(22.0 / bin_hz)))
    lo = max(0, pk_i - span)
    hi = min(ex.size - 1, pk_i + span)
    # Outermost bins within +/- 22 Hz that sit above half-height
    above = np.where(ex[lo:hi + 1] > half)[0]
    if above.size == 0:
        return 0.0
    l_idx = lo + int(above[0])
    r_idx = lo + int(above[-1])
    # Interpolate one bin outward from the outermost above-half bins
    if l_idx > 0 and ex[l_idx] > ex[l_idx - 1]:
        frac_l = (half - ex[l_idx - 1]) / max(ex[l_idx] - ex[l_idx - 1], 1e-12)
        f_l = float(f[l_idx - 1] + frac_l * (f[l_idx] - f[l_idx - 1]))
    else:
        f_l = float(f[l_idx])
    if r_idx < ex.size - 1 and ex[r_idx] > ex[r_idx + 1]:
        frac_r = (half - ex[r_idx + 1]) / max(ex[r_idx] - ex[r_idx + 1], 1e-12)
        f_r = float(f[r_idx + 1] - frac_r * (f[r_idx + 1] - f[r_idx]))
    else:
        f_r = float(f[r_idx])
    return max(0.0, f_r - f_l)


def _local_fwhm_hz(ex: np.ndarray, f: np.ndarray, pk_i: int) -> float:
    """First-crossing FWHM (Hz) around `pk_i` (ignores separate modulation sidebands)."""
    h = float(ex[pk_i])
    if h <= 0.0:
        return 999.0
    half = 0.5 * h
    bin_hz = float(f[1] - f[0])
    l_idx = pk_i
    while l_idx > 0 and ex[l_idx] > half:
        l_idx -= 1
    r_idx = pk_i
    while r_idx < ex.size - 1 and ex[r_idx] > half:
        r_idx += 1
    return max(0.0, (r_idx - l_idx) * bin_hz)


def _refine_peak_hz(ex: np.ndarray, f: np.ndarray, pk_i: int) -> float:
    if pk_i <= 0 or pk_i >= ex.size - 1:
        return float(f[pk_i])
    y0, y1, y2 = float(ex[pk_i - 1]), float(ex[pk_i]), float(ex[pk_i + 1])
    den = y0 - 2.0 * y1 + y2
    if abs(den) < 1e-9:
        return float(f[pk_i])
    delta = float(np.clip(0.5 * (y0 - y2) / den, -0.5, 0.5))
    return float(f[pk_i] + delta * (f[1] - f[0]))


def _discover_candidate_spacings(f: np.ndarray, ex: np.ndarray,
                                 ex1: np.ndarray, ex2: np.ndarray) -> List[float]:
    """Combine common codec spacings with data-driven lattice spacings found
    from stationary razor-narrow peaks in 1-12 kHz."""
    cands = list(_COMMON_SPACINGS_HZ)
    hi = min(12000.0, float(f[-1]) * 0.94)
    mask = (f >= COMB_LO_HZ) & (f <= hi)
    if int(mask.sum()) < 64:
        return cands
    idxs = np.where(mask)[0]
    sub = ex[idxs]
    pks, _ = signal.find_peaks(sub, height=1.0, distance=max(3, int(round(12.0 / (f[1] - f[0])))))
    sharp_hz: List[Tuple[float, float]] = []
    for p in pks:
        bi = int(idxs[p])
        if ex1[bi] < MIN_HALF_EXCESS_DB or ex2[bi] < MIN_HALF_EXCESS_DB:
            continue
        if _peak_fwhm_hz(ex, f, bi) <= MAX_TOOTH_FWHM_HZ:
            sharp_hz.append((_refine_peak_hz(ex, f, bi), float(ex[bi])))
    if len(sharp_hz) < 4:
        return cands
    sharp_hz.sort(key=lambda t: -t[1])
    top_f = sorted(h for h, _ in sharp_hz[:35])

    # Collect pairwise gaps in [50, 450] Hz (and their halves) and cluster them
    gaps: List[float] = []
    for i in range(len(top_f)):
        for j in range(i + 1, len(top_f)):
            d = top_f[j] - top_f[i]
            if 50.0 <= d <= 450.0:
                gaps.append(d)
            if 100.0 <= d <= 900.0:
                gaps.append(0.5 * d)
    if not gaps:
        return cands
    g_arr = np.sort(np.asarray(gaps, dtype=np.float64))
    # Find densest spacing clusters within +/- 1.0 Hz
    clusters: List[Tuple[int, float]] = []
    i = 0
    while i < g_arr.size:
        j = i
        while j < g_arr.size and g_arr[j] - g_arr[i] <= 1.2:
            j += 1
        if j - i >= 3:
            clusters.append((j - i, float(np.median(g_arr[i:j]))))
        i = max(i + 1, j)
    clusters.sort(key=lambda t: -t[0])
    for _, sp in clusters[:8]:
        if all(abs(sp - c) > 0.6 for c in cands):
            # Refine against integer harmonic alignment of top_f
            ratios = [h / round(h / sp) for h in top_f
                      if round(h / sp) >= 2 and abs(h - round(h / sp) * sp) <= 3.0]
            refined = float(np.median(ratios)) if len(ratios) >= 3 else sp
            if 48.0 <= refined <= 450.0 and all(abs(refined - c) > 0.5 for c in cands):
                cands.append(refined)
    return cands


def _evaluate_grid(f: np.ndarray, ex: np.ndarray, ex1: np.ndarray, ex2: np.ndarray,
                   spacing_hz: float, lo_hz: float, hi_hz: float,
                   min_ex_db: float = MIN_TOOTH_EXCESS_DB,
                   tol_hz: float = LATTICE_TOL_HZ,
                   is_subgrid: bool = False
                   ) -> Tuple[List[CombTooth], float, float, int]:
    """Evaluate all integer multiples of `spacing_hz` in [lo_hz, hi_hz].
    Returns (verified_teeth, grid_mean_db, off_mean_db, n_total_grid_points)."""
    nyq_lim = min(hi_hz, float(f[-1]) * 0.96)
    k0 = int(math.ceil(lo_hz / spacing_hz))
    k1 = int(math.floor(nyq_lim / spacing_hz))
    if k1 < k0:
        return [], 0.0, 0.0, 0
    bin_hz = float(f[1] - f[0])
    half_bins = max(1, int(math.ceil(tol_hz / bin_hz)))
    n_bins = f.size

    teeth: List[CombTooth] = []
    grid_vals: List[float] = []
    off_vals: List[float] = []
    total = 0

    for k in range(k0, k1 + 1):
        m = k * spacing_hz
        ci = int(round(m / bin_hz))
        a, b = max(1, ci - half_bins), min(n_bins - 1, ci + half_bins + 1)
        if b <= a:
            continue
        total += 1
        pk_i = a + int(np.argmax(ex[a:b]))
        val = float(ex[pk_i])
        grid_vals.append(val)

        # Two shifted off-grid control windows on the same track
        ctrl_sum = 0.0
        ctrl_n = 0
        for shift in (0.37, 0.63):
            m2 = m + shift * spacing_hz
            if m2 <= nyq_lim:
                c2 = int(round(m2 / bin_hz))
                a2, b2 = max(1, c2 - half_bins), min(n_bins - 1, c2 + half_bins + 1)
                if b2 > a2:
                    ctrl_sum += float(np.max(ex[a2:b2]))
                    ctrl_n += 1
        if ctrl_n:
            off_vals.append(ctrl_sum / ctrl_n)

        if val < min_ex_db:
            continue
        # Gate 4: stationary across both halves of the song at the exact bin
        e1 = float(ex1[pk_i])
        e2 = float(ex2[pk_i])
        half_req = max(MIN_HALF_EXCESS_DB, 0.25 * val)
        if e1 < half_req or e2 < half_req:
            continue
        # Gate 2: razor-narrow FWHM (rejects musical notes & vibrato)
        fwhm = _peak_fwhm_hz(ex, f, pk_i)
        if fwhm > MAX_TOOTH_FWHM_HZ:
            continue
        hz = _refine_peak_hz(ex, f, pk_i)
        if abs(hz - m) > tol_hz:
            continue
        teeth.append(CombTooth(
            hz=hz, grid_hz=m, excess_db=val, fwhm_hz=fwhm,
            first_half_db=e1, second_half_db=e2, is_subgrid=is_subgrid,
            tooth_kind="subgrid" if is_subgrid else "primary",
        ))

    g_mean = float(np.mean(grid_vals)) if grid_vals else 0.0
    o_mean = float(np.mean(off_vals)) if off_vals else 0.0
    return teeth, g_mean, o_mean, total


def _collect_modulated_grid_teeth(
    f: np.ndarray,
    ex: np.ndarray,
    ex1: np.ndarray,
    ex2: np.ndarray,
    sp: float,
    subgrid_hz: Optional[float],
    existing_teeth: Sequence[CombTooth],
) -> List[CombTooth]:
    """Repair-only pass (runs ONLY after all 4 strict detector gates pass):
    captures slightly modulated vocoder carrier whistles (8-22 Hz FWHM, >= 2.5 kHz)
    sitting directly on the already-verified `sp` (or `subgrid_hz`) lattice and
    stationary across both halves of the song."""
    extra: List[CombTooth] = []
    bin_hz = float(f[1] - f[0])
    nyq_lim = min(EXT_HI_HZ, float(f[-1]) * 0.96)
    seen_hz = [t.hz for t in existing_teeth]

    grids: List[Tuple[float, bool, float, float]] = [(sp, False, LATTICE_TOL_HZ, 3.0)]
    if subgrid_hz is not None:
        grids.append((subgrid_hz, True, 2.2, 3.5))

    for g_sp, is_sub, tol_hz, min_ex in grids:
        half_bins = max(1, int(math.ceil(tol_hz / bin_hz)))
        k0 = int(math.ceil(2500.0 / g_sp))
        k1 = int(math.floor(nyq_lim / g_sp))
        for k in range(k0, k1 + 1):
            m = k * g_sp
            if any(abs(m - e) <= 6.0 for e in seen_hz):
                continue
            ci = int(round(m / bin_hz))
            a, b = max(1, ci - half_bins), min(f.size - 1, ci + half_bins + 1)
            if b <= a:
                continue
            pk_i = a + int(np.argmax(ex[a:b]))
            val = float(ex[pk_i])
            if val < min_ex:
                continue
            e1, e2 = float(ex1[pk_i]), float(ex2[pk_i])
            req = max(1.2, 0.35 * val)
            if e1 < req or e2 < req:
                continue
            fw = _peak_fwhm_hz(ex, f, pk_i)
            lfw = _local_fwhm_hz(ex, f, pk_i)
            if fw > 22.0 or lfw > 20.0:
                continue
            hz = _refine_peak_hz(ex, f, pk_i)
            if abs(hz - m) > tol_hz:
                continue
            extra.append(CombTooth(
                hz=hz, grid_hz=m, excess_db=val, fwhm_hz=fw,
                first_half_db=e1, second_half_db=e2,
                is_subgrid=is_sub, tooth_kind="modulated",
            ))
            seen_hz.append(hz)
    return extra


def _collect_clock_subgrid_teeth(
    f: np.ndarray,
    ex_m: np.ndarray, ex1_m: np.ndarray, ex2_m: np.ndarray,
    ex_s: np.ndarray, ex1_s: np.ndarray, ex2_s: np.ndarray,
    has_side: bool,
    sp: float,
    existing_m: Sequence[CombTooth],
    existing_s: Sequence[CombTooth],
) -> Tuple[List[CombTooth], List[CombTooth]]:
    """Repair-only pass (runs ONLY after all 4 strict detector gates pass):
    discovers razor-sharp (<= 6.0 Hz FWHM, <= 1.2 Hz tolerance, stationary across
    both halves) sub-harmonic clock spikes at sp/4, sp/8 (down to >= 23 Hz), and
    sp/10 (when ~25 Hz). Activates a divisor lattice ONLY when >= 3 strong
    (>= 3.0 dB) razor-sharp spikes confirm that clock sub-lattice is present."""
    bin_hz = float(f[1] - f[0])
    nyq_lim = min(EXT_HI_HZ, float(f[-1]) * 0.96)
    seen_m = [t.hz for t in existing_m]
    seen_s = [t.hz for t in existing_s]
    add_m: List[CombTooth] = []
    add_s: List[CombTooth] = []

    divs = [4, 8]
    if 24.0 <= sp / 10.0 <= 30.0:
        divs.append(10)

    for div in divs:
        step = sp / float(div)
        if step < 23.0:
            continue
        tol_hz = 1.2
        half_bins = max(1, int(math.ceil(tol_hz / bin_hz)))
        k0 = int(math.ceil(2000.0 / step))
        k1 = int(math.floor(nyq_lim / step))
        cand_m: List[CombTooth] = []
        cand_s: List[CombTooth] = []

        channels: List[Tuple[np.ndarray, np.ndarray, np.ndarray, List[float], List[CombTooth]]] = [
            (ex_m, ex1_m, ex2_m, seen_m, cand_m),
        ]
        if has_side:
            channels.append((ex_s, ex1_s, ex2_s, seen_s, cand_s))

        for k in range(k0, k1 + 1):
            if div in (4, 8) and k % 2 == 0:
                continue  # already covered by coarser power-of-2 lattice
            m = k * step
            ci = int(round(m / bin_hz))
            a, b = max(1, ci - half_bins), min(f.size - 1, ci + half_bins + 1)
            if b <= a:
                continue
            for ch_ex, ch_e1, ch_e2, seen_hz, bucket in channels:
                if any(abs(m - e) <= 5.0 for e in seen_hz):
                    continue
                pk_i = a + int(np.argmax(ch_ex[a:b]))
                val = float(ch_ex[pk_i])
                if val < 2.2:
                    continue
                e1, e2 = float(ch_e1[pk_i]), float(ch_e2[pk_i])
                req = max(1.0, 0.35 * val)
                if e1 < req or e2 < req:
                    continue
                fw = _peak_fwhm_hz(ch_ex, f, pk_i)
                if fw > 6.0:
                    continue
                hz = _refine_peak_hz(ch_ex, f, pk_i)
                if abs(hz - m) > tol_hz:
                    continue
                bucket.append(CombTooth(
                    hz=hz, grid_hz=m, excess_db=val, fwhm_hz=fw,
                    first_half_db=e1, second_half_db=e2,
                    is_subgrid=True, tooth_kind="clock",
                ))

        strong_hits = sum(1 for t in (cand_m + cand_s) if t.excess_db >= 3.0)
        if strong_hits >= 3:
            add_m.extend(cand_m)
            add_s.extend(cand_s)
            seen_m.extend(t.hz for t in cand_m)
            seen_s.extend(t.hz for t in cand_s)

    return add_m, add_s


def _cents_off_12tet(hz: float) -> float:
    """Absolute cents distance from the nearest A440 12-TET pitch."""
    midi = 69.0 + 12.0 * math.log2(max(hz, 1.0) / 440.0)
    return abs(midi - round(midi)) * 100.0


def _collect_offgrid_whistles_stereo(
    f: np.ndarray,
    S_m: np.ndarray, ex_m: np.ndarray, ex1_m: np.ndarray, ex2_m: np.ndarray,
    S_s: np.ndarray, ex_s: np.ndarray, ex1_s: np.ndarray, ex2_s: np.ndarray,
    has_side: bool,
    existing_m: Sequence[CombTooth],
    existing_s: Sequence[CombTooth],
) -> Tuple[List[CombTooth], List[CombTooth]]:
    """Repair-only pass (runs ONLY after all 4 strict detector gates pass):
    catches stationary off-grid generator whistles that sit off the primary comb
    lattice without touching real musical notes:
      1. Single-channel razor-sharp (>= 3 kHz, FWHM <= 5.5 Hz, ex >= 4.5 dB,
         h1/h2 >= 2.5 dB, > -78 dB, off-tune or >= 7.5 kHz & FWHM <= 4.0 Hz).
      2. Stereo-locked razor-sharp (>= 3 kHz, FWHM <= 5.5 Hz, off-tune, matching
         in BOTH Mid and Side within +/- 1.5 Hz, >= 3.5 / >= 2.8 dB).
      3. Ultra-high off-tune modulated carrier (>= 12 kHz, >= 25 cents off 12-TET,
         FWHM <= 24 Hz, ex >= 4.0 dB, h1/h2 >= 3.0 dB, > -85 dB)."""
    from ..repair.notch import looks_like_a_note

    bin_hz = float(f[1] - f[0])
    nyq_lim = min(EXT_HI_HZ, float(f[-1]) * 0.96)
    hi = np.where((f >= UPPER_LO_HZ) & (f <= nyq_lim))[0]
    if hi.size < 16:
        return [], []

    seen_m = [t.hz for t in existing_m]
    seen_s = [t.hz for t in existing_s]
    add_m: List[CombTooth] = []
    add_s: List[CombTooth] = []

    def _scan_razor_cands(S_db, ex, ex1, ex2, seen_hz):
        pks, _ = signal.find_peaks(ex[hi], height=2.8, distance=max(3, int(round(18.0 / bin_hz))))
        cands = []
        for p in pks:
            bi = int(hi[p])
            val = float(ex[bi])
            e1, e2 = float(ex1[bi]), float(ex2[bi])
            if e1 < 2.0 or e2 < 2.0:
                continue
            fw = _peak_fwhm_hz(ex, f, bi)
            if fw > 6.5:
                continue
            hz = _refine_peak_hz(ex, f, bi)
            if any(abs(hz - e) <= 15.0 for e in seen_hz):
                continue
            cands.append((hz, val, fw, e1, e2, float(S_db[bi])))
        return cands

    cands_m = _scan_razor_cands(S_m, ex_m, ex1_m, ex2_m, seen_m)
    cands_s = _scan_razor_cands(S_s, ex_s, ex1_s, ex2_s, seen_s) if has_side else []

    def _is_single_razor(hz: float, val: float, fw: float, e1: float, e2: float, lvl: float) -> bool:
        if lvl < -78.0 or e1 < 2.5 or e2 < 2.5:
            return False
        if hz >= 7500.0 and fw <= 4.0 and val >= 3.5:
            return True
        if val < 4.5:
            return False
        return not looks_like_a_note(hz)

    picked_m: set[int] = set()
    picked_s: set[int] = set()

    # Pass 1: single-channel verified razor-sharp whistles
    for i, c in enumerate(cands_m):
        if _is_single_razor(*c):
            picked_m.add(i)
    for j, c in enumerate(cands_s):
        if _is_single_razor(*c):
            picked_s.add(j)

    # Pass 2: stereo-locked razor-sharp off-tune whistles (matching Mid & Side <= 1.5 Hz)
    for i, (hm, vm, fwm, e1m, e2m, lm) in enumerate(cands_m):
        for j, (hs, vs, fws, e1s, e2s, ls) in enumerate(cands_s):
            if abs(hm - hs) > 1.5:
                continue
            if looks_like_a_note(hm) and looks_like_a_note(hs):
                continue
            if max(lm, ls) < -78.0:
                continue
            if max(vm, vs) >= 3.5 and min(vm, vs) >= 2.8 and max(min(e1m, e2m), min(e1s, e2s)) >= 2.2:
                picked_m.add(i)
                picked_s.add(j)

    for i in sorted(picked_m):
        hz, val, fw, e1, e2, _ = cands_m[i]
        add_m.append(CombTooth(
            hz=hz, grid_hz=hz, excess_db=val, fwhm_hz=fw,
            first_half_db=e1, second_half_db=e2,
            is_subgrid=True, tooth_kind="whistle",
        ))
        seen_m.append(hz)
    for j in sorted(picked_s):
        hz, val, fw, e1, e2, _ = cands_s[j]
        add_s.append(CombTooth(
            hz=hz, grid_hz=hz, excess_db=val, fwhm_hz=fw,
            first_half_db=e1, second_half_db=e2,
            is_subgrid=True, tooth_kind="whistle",
        ))
        seen_s.append(hz)

    # Pass 3: ultra-high (>= 12 kHz) off-tune modulated carriers (>= 25c off 12-TET)
    uh = np.where((f >= 12000.0) & (f <= nyq_lim))[0]
    if uh.size >= 16:
        ch_list = [(S_m, ex_m, ex1_m, ex2_m, seen_m, add_m)]
        if has_side:
            ch_list.append((S_s, ex_s, ex1_s, ex2_s, seen_s, add_s))
        for S_db, ex, ex1, ex2, seen_hz, bucket in ch_list:
            pks, _ = signal.find_peaks(ex[uh], height=4.0, distance=max(3, int(round(25.0 / bin_hz))))
            for p in pks:
                bi = int(uh[p])
                if float(S_db[bi]) < -85.0:
                    continue
                val = float(ex[bi])
                e1, e2 = float(ex1[bi]), float(ex2[bi])
                if e1 < 3.0 or e2 < 3.0:
                    continue
                fw = _peak_fwhm_hz(ex, f, bi)
                if fw > 24.0:
                    continue
                hz = _refine_peak_hz(ex, f, bi)
                if any(abs(hz - e) <= 20.0 for e in seen_hz):
                    continue
                if _cents_off_12tet(hz) < 25.0:
                    continue
                bucket.append(CombTooth(
                    hz=hz, grid_hz=hz, excess_db=val, fwhm_hz=fw,
                    first_half_db=e1, second_half_db=e2,
                    is_subgrid=True, tooth_kind="whistle",
                ))
                seen_hz.append(hz)

    return add_m, add_s


def _hull_autocorr(f: np.ndarray, S_db: np.ndarray, spacing_hz: float) -> Tuple[float, float, float]:
    """Afchar lower-hull residual autocorrelation at 1x, 2x, 3x `spacing_hz` in 1-8 kHz."""
    mask = (f >= COMB_LO_HZ) & (f <= min(COMB_HI_HZ, float(f[-1]) * 0.96))
    if int(mask.sum()) < 128 or spacing_hz <= 0.0:
        return 0.0, 0.0, 0.0
    fb, sb = f[mask], S_db[mask]
    bin_hz = float(fb[1] - fb[0])
    # ~19.5 Hz hull block (matching 10 bins at 16 kHz / 8192-pt STFT)
    area = max(5, int(round(19.5 / bin_hz)))
    res = np.maximum(sb - _lower_hull(sb, area=area), 0.0)
    v = res - res.mean()
    vn = float(np.sum(v * v)) + 1e-12
    out = []
    for mult in (1, 2, 3):
        lag = int(round(mult * spacing_hz / bin_hz))
        if 1 <= lag < v.size - 16:
            out.append(float(np.sum(v[:-lag] * v[lag:]) / vn))
        else:
            out.append(0.0)
    return out[0], out[1], out[2]


def analyze_comb(x: np.ndarray, sr: int, max_scan_s: float = 300.0) -> CombAnalysis:
    """Run the 4-gate local neural-vocoder spectral comb analysis on audio `x`."""
    arr = np.asarray(x, dtype=np.float32)
    if arr.ndim == 1:
        arr = arr[:, None]
    n_fft = _analysis_nfft(sr)
    if arr.shape[0] < n_fft * 2 or sr < 12000:
        return CombAnalysis(
            detected=False, verdict="none", spacing_hz=None, subgrid_hz=None,
            score=0.0, mid_net_db=0.0, side_net_db=0.0, mid_grid_mean_db=0.0,
            mid_off_mean_db=0.0, mid_max_db=0.0, teeth_1_8k=0, teeth_3_8k=0,
            teeth_1_8k_total=0, hit_frac_1_8k=0.0, hit_frac_8_20k=0.0,
            hull_ac_1x=0.0, hull_ac_2x=0.0, hull_ac_3x=0.0,
        )

    has_side = arr.shape[1] >= 2
    mid = 0.5 * (arr[:, 0] + arr[:, 1]) if has_side else arr[:, 0]
    f, S_m, ex_m, ex1_m, ex2_m = _channel_spectra(mid, sr, n_fft, max_scan_s)

    if has_side:
        side = 0.5 * (arr[:, 0] - arr[:, 1])
        # Ignore Side if effectively mono (Side RMS > 40 dB below Mid)
        if float(np.mean(side ** 2)) > float(np.mean(mid ** 2)) * 1e-4:
            _, S_s, ex_s, ex1_s, ex2_s = _channel_spectra(side, sr, n_fft, max_scan_s)
        else:
            has_side = False
            S_s = np.full_like(S_m, -120.0)
            ex_s = ex1_s = ex2_s = np.zeros_like(ex_m)
    else:
        S_s = np.full_like(S_m, -120.0)
        ex_s = ex1_s = ex2_s = np.zeros_like(ex_m)

    cands = _discover_candidate_spacings(f, ex_m, ex1_m, ex2_m)
    if has_side:
        for sp in _discover_candidate_spacings(f, ex_s, ex1_s, ex2_s):
            if all(abs(sp - c) > 0.5 for c in cands):
                cands.append(sp)

    # Evaluate every candidate spacing on 1-8 kHz
    evals: List[Dict[str, Any]] = []
    for sp in cands:
        t_m, gm, om, tot = _evaluate_grid(f, ex_m, ex1_m, ex2_m, sp, COMB_LO_HZ, COMB_HI_HZ)
        if tot < 5:
            continue
        net_m = gm - om
        hit_m = len(t_m) / max(tot, 1)
        if has_side:
            t_s, gs, os_, _ = _evaluate_grid(f, ex_s, ex1_s, ex2_s, sp, COMB_LO_HZ, COMB_HI_HZ)
            net_s = gs - os_
            hit_s = len(t_s) / max(tot, 1)
        else:
            t_s, net_s, hit_s = [], 0.0, 0.0
        # Composite rank score: rewards net grid excess + verified narrow hit share
        # Weight Mid slightly higher than Side since mono/Mid drives lower-hull fakeprints.
        dom_net = max(net_m, 0.72 * net_s)
        dom_hit = max(hit_m, 0.75 * hit_s)
        rank = dom_net * (0.4 + dom_hit)
        evals.append({
            "sp": sp, "rank": rank, "t_m": t_m, "t_s": t_s,
            "gm": gm, "om": om, "net_m": net_m, "net_s": net_s,
            "hit_m": hit_m, "hit_s": hit_s, "tot": tot,
        })

    if not evals:
        return CombAnalysis(
            detected=False, verdict="none", spacing_hz=None, subgrid_hz=None,
            score=0.0, mid_net_db=0.0, side_net_db=0.0, mid_grid_mean_db=0.0,
            mid_off_mean_db=0.0, mid_max_db=0.0, teeth_1_8k=0, teeth_3_8k=0,
            teeth_1_8k_total=0, hit_frac_1_8k=0.0, hit_frac_8_20k=0.0,
            hull_ac_1x=0.0, hull_ac_2x=0.0, hull_ac_3x=0.0,
        )

    best = max(evals, key=lambda d: d["rank"])

    # Fundamental-vs-harmonic tiebreaker: if k*sp won (e.g. 400 Hz vs 200 Hz,
    # or 5*86.13 = 430.66 Hz vs 86.13 Hz), step down to sp = best["sp"] / div
    # whenever the intermediate (non-div) multiples ALSO carry strong narrow teeth!
    for _ in range(3):
        stepped = False
        for div in (2, 3, 4, 5):
            cand_sp = best["sp"] / float(div)
            if cand_sp < 48.0:
                continue
            match = [e for e in evals if abs(e["sp"] - cand_sp) <= 0.6]
            if not match:
                continue
            sub = match[0]
            inter_m = [t for t in sub["t_m"] if int(round(t.grid_hz / cand_sp)) % div != 0]
            inter_s = [t for t in sub["t_s"] if int(round(t.grid_hz / cand_sp)) % div != 0]
            n_inter = max(1, sub["tot"] - best["tot"])
            if (len(inter_m) / n_inter >= 0.30 or len(inter_s) / n_inter >= 0.35) and (
                sub["net_m"] >= 0.65 * best["net_m"] or sub["net_s"] >= 0.70 * best["net_s"]
            ):
                best = sub
                stepped = True
                break
        if not stepped:
            break

    sp = float(best["sp"])
    # Refine spacing from verified teeth (sub-0.05 Hz precision)
    all_t = best["t_m"] + best["t_s"]
    if len(all_t) >= 4:
        ratios = [t.hz / round(t.hz / sp) for t in all_t if round(t.hz / sp) >= 2]
        if ratios:
            cand_sp = float(np.median(ratios))
            if abs(cand_sp - sp) <= 1.0:
                sp = cand_sp

    # Re-evaluate across full 0.8-19.5 kHz band at the refined spacing
    t_m_1_8, gm, om, tot_1_8 = _evaluate_grid(f, ex_m, ex1_m, ex2_m, sp, COMB_LO_HZ, COMB_HI_HZ)
    t_m_full, _, _, _ = _evaluate_grid(f, ex_m, ex1_m, ex2_m, sp, 800.0, EXT_HI_HZ)
    t_m_hi, _, _, tot_hi = _evaluate_grid(f, ex_m, ex1_m, ex2_m, sp, 8000.0, EXT_HI_HZ)

    if has_side:
        t_s_1_8, gs, os_, _ = _evaluate_grid(f, ex_s, ex1_s, ex2_s, sp, COMB_LO_HZ, COMB_HI_HZ)
        t_s_full, _, _, _ = _evaluate_grid(f, ex_s, ex1_s, ex2_s, sp, 800.0, EXT_HI_HZ)
        net_s = gs - os_
    else:
        t_s_1_8, t_s_full, net_s = [], [], 0.0

    # Check half-spacing sub-grid (e.g. odd 100 Hz lines when 200 Hz is primary)
    # with a slightly stricter threshold (>= 1.15 dB, FWHM <= 6.0 Hz).
    subgrid_hz: Optional[float] = None
    half_sp = 0.5 * sp
    if half_sp >= 48.0:
        sub_m_all, _, _, _ = _evaluate_grid(
            f, ex_m, ex1_m, ex2_m, half_sp, 800.0, EXT_HI_HZ,
            min_ex_db=1.15, tol_hz=2.2, is_subgrid=True,
        )
        odd_m_full = [t for t in sub_m_all
                      if int(round(t.grid_hz / half_sp)) % 2 == 1 and t.fwhm_hz <= 6.0]
        if has_side:
            sub_s_all, _, _, _ = _evaluate_grid(
                f, ex_s, ex1_s, ex2_s, half_sp, 800.0, EXT_HI_HZ,
                min_ex_db=1.15, tol_hz=2.2, is_subgrid=True,
            )
            odd_s_full = [t for t in sub_s_all
                          if int(round(t.grid_hz / half_sp)) % 2 == 1 and t.fwhm_hz <= 6.0]
        else:
            odd_s_full = []
        odd_1_8 = [t for t in odd_m_full if COMB_LO_HZ <= t.hz <= COMB_HI_HZ]
        if len(odd_1_8) >= 3 or len(odd_m_full) >= 6 or len(odd_s_full) >= 6:
            subgrid_hz = half_sp
            t_m_full = sorted(t_m_full + odd_m_full, key=lambda t: t.hz)
            t_s_full = sorted(t_s_full + odd_s_full, key=lambda t: t.hz)

    net_m = gm - om
    teeth_1_8 = len(t_m_1_8)
    teeth_3_8 = sum(1 for t in t_m_1_8 if t.hz >= UPPER_LO_HZ)
    side_1_8 = len(t_s_1_8)
    side_3_8 = sum(1 for t in t_s_1_8 if t.hz >= UPPER_LO_HZ)
    hit_1_8 = teeth_1_8 / max(tot_1_8, 1)
    side_hit_1_8 = side_1_8 / max(tot_1_8, 1)
    hit_hi = len(t_m_hi) / max(tot_hi, 1) if tot_hi >= 4 else 0.0
    max_db = max((t.excess_db for t in t_m_1_8), default=0.0)
    ac1, ac2, ac3 = _hull_autocorr(f, S_m, sp)

    # Musical harmonic-drone / synth-chord guard: a musical harmonic series at
    # f0 = sp has a strong low-frequency fundamental (< 1 kHz) and decays across
    # upper frequencies (4-8 kHz and 8-18 kHz), whereas a neural vocoder comb
    # has weak/absent excess at f = sp and stays flat or strengthens across
    # 4-8 kHz and 8-18 kHz.
    _, gm_lo, om_lo, _ = _evaluate_grid(f, ex_m, ex1_m, ex2_m, sp, 1000.0, 2500.0)
    _, gm_hi, om_hi, _ = _evaluate_grid(f, ex_m, ex1_m, ex2_m, sp, 4500.0, COMB_HI_HZ)
    net_lo = gm_lo - om_lo
    net_hi = gm_hi - om_hi
    bin_hz = float(f[1] - f[0])
    fund_idx = int(round(sp / bin_hz))
    fund_ex = float(np.max(ex_m[max(1, fund_idx - 2):min(ex_m.size, fund_idx + 3)])) if fund_idx < ex_m.size else 0.0
    h2_idx = int(round(2.0 * sp / bin_hz))
    h2_ex = float(np.max(ex_m[max(1, h2_idx - 2):min(ex_m.size, h2_idx + 3)])) if h2_idx < ex_m.size else 0.0
    is_musical_drone = (
        max(fund_ex, h2_ex) >= 8.0
        and net_lo > 0.5
        and net_hi < 0.55 * net_lo
        and hit_hi < 0.25
    )

    # 4-gate verdict
    mid_pass = (
        not is_musical_drone
        and net_m >= MODERATE_NET_DB
        and teeth_1_8 >= MODERATE_MIN_TEETH
        and teeth_3_8 >= MODERATE_MIN_UPPER_TEETH
        and hit_1_8 >= MODERATE_HIT_FRAC
    )
    side_pass = (
        not is_musical_drone
        and has_side
        and net_s >= MODERATE_SIDE_NET_DB
        and net_m >= 0.35
        and side_1_8 >= MODERATE_MIN_TEETH
        and side_3_8 >= MODERATE_MIN_UPPER_TEETH
        and side_hit_1_8 >= MODERATE_HIT_FRAC
    )
    detected = bool(mid_pass or side_pass)

    # Repair-only tooth enrichment: runs ONLY after all 4 strict detector gates
    # already confirmed a genuine vocoder comb (never alters detection/bypass).
    if detected:
        t_m_full = list(t_m_full)
        t_s_full = list(t_s_full)
        t_m_full.extend(_collect_modulated_grid_teeth(
            f, ex_m, ex1_m, ex2_m, sp, subgrid_hz, t_m_full,
        ))
        if has_side:
            t_s_full.extend(_collect_modulated_grid_teeth(
                f, ex_s, ex1_s, ex2_s, sp, subgrid_hz, t_s_full,
            ))
        add_m, add_s = _collect_clock_subgrid_teeth(
            f, ex_m, ex1_m, ex2_m, ex_s, ex1_s, ex2_s,
            has_side, sp, t_m_full, t_s_full,
        )
        t_m_full = list(t_m_full) + add_m
        t_s_full = list(t_s_full) + add_s
        w_m, w_s = _collect_offgrid_whistles_stereo(
            f, S_m, ex_m, ex1_m, ex2_m, S_s, ex_s, ex1_s, ex2_s,
            has_side, t_m_full, t_s_full,
        )
        t_m_full = list(t_m_full) + w_m
        t_s_full = list(t_s_full) + w_s
        t_m_full = sorted(t_m_full, key=lambda t: t.hz)
        t_s_full = sorted(t_s_full, key=lambda t: t.hz)

    if detected and (net_m >= STRONG_NET_DB or hit_1_8 >= STRONG_HIT_FRAC or max(ac1, ac2) >= 0.25):
        verdict = "strong"
    elif detected:
        verdict = "moderate"
    elif (
        not is_musical_drone
        and (net_m >= FAINT_NET_DB or net_s >= 0.60)
        and max(teeth_1_8, side_1_8) >= FAINT_MIN_TEETH
        and max(teeth_3_8, side_3_8) >= 2
    ):
        verdict = "faint"
    else:
        verdict = "none"

    # 0-100 interpretable severity score
    if verdict == "none":
        score = max(0.0, min(15.0, 10.0 * max(net_m, 0.0)))
    else:
        s_net = np.clip(max(net_m, 0.65 * net_s) / 2.2, 0.0, 1.0)
        s_hit = np.clip(max(hit_1_8, 0.75 * side_hit_1_8) / 0.80, 0.0, 1.0)
        s_ac = np.clip(max(ac1, ac2, ac3, 0.0) / 0.35, 0.0, 1.0)
        score = float(100.0 * (0.45 * s_net + 0.35 * s_hit + 0.20 * s_ac))
        if not detected:
            score = min(score, 34.0)

    return CombAnalysis(
        detected=detected,
        verdict=verdict,
        spacing_hz=sp if verdict != "none" else None,
        subgrid_hz=subgrid_hz if detected else None,
        score=score,
        mid_net_db=net_m,
        side_net_db=net_s,
        mid_grid_mean_db=gm,
        mid_off_mean_db=om,
        mid_max_db=max_db,
        teeth_1_8k=teeth_1_8,
        teeth_3_8k=teeth_3_8,
        teeth_1_8k_total=tot_1_8,
        hit_frac_1_8k=hit_1_8,
        hit_frac_8_20k=hit_hi,
        hull_ac_1x=ac1,
        hull_ac_2x=ac2,
        hull_ac_3x=ac3,
        mid_teeth=tuple(t_m_full) if detected else (),
        side_teeth=tuple(t_s_full) if detected else (),
    )
