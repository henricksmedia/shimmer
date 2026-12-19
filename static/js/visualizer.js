// visualizer.js — Unified player: one canvas (waveform / spectrogram), one
// transport, instant Original / Processed / Removed switching, live spectrum
// + level meter while playing, progressive full-song chunk streaming, 0 ms
// live post-limiter Trim & Fades, and 0 ms live-drag EQ/Tilt preview.

import { fadeInGain, fadeOutGain } from './trim.js';

const TRACK_KEYS = ['original', 'processed', 'removed'];
const LIVE_EQ_SLOTS = 12;
const EQ_TYPE_MAP = {
    bell: 'peaking',
    low_shelf: 'lowshelf',
    high_shelf: 'highshelf',
    highpass: 'highpass',
    lowpass: 'lowpass',
    notch: 'notch',
};

// Audition boost for the Removed track during monitoring (up to +24 dB,
// ~16x). Applied purely as a client-side playback gain (never baked into
// exported files) and strictly peak-capped against the buffer's own peak
// at 0.95 (-0.45 dBFS) so surgical AI Fingerprint Shield removals are
// clearly audible while louder broadband removals never clip.
const REMOVED_BOOST_DB = 24;
const REMOVED_FALLBACK_BOOST_DB = 14;

// ── Live analyzer calibration ───────────────────────────────────────
// AnalyserNode magnitudes are Blackman-windowed and scaled by 1/N, so a
// full-scale sine reads about -13.6 dB. Add that back so the dB grid is
// in dBFS for sines, the convention most analyzers use.
const SPEC_CAL_DB = 13.6;
// Music falls off at roughly 4.5 dB per octave. Tilting the display by
// that much around 1 kHz makes a normal mix read close to flat, so the
// top end (where the artifacts live) is not crushed into the corner.
const SPEC_TILT_DB_PER_OCT = 4.5;
const SPEC_DB_TOP = 0;
const SPEC_DB_BOTTOM = -84;
const SPEC_GRID_STEP_DB = 12;
// Ghost trace smoothing: per-frame EMA of the other A/B track's spectrum.
const GHOST_EMA = 0.12;

// ── Loudness strip (ITU-R BS.1770 K-weighting) ──────────────────────
// The strip fills with momentary loudness (400 ms) in LUFS, on the same
// scale as its target marker. Filter design follows the standard's
// analog prototypes so it holds at any sample rate (as in libebur128).
const LUFS_STRIP_MIN = -40;
const LUFS_STRIP_MAX = 0;
const LUFS_MOMENTARY_S = 0.4;

function kWeightingCoefficients(fs) {
    // Stage 1: high shelf, +4 dB above ~1.5 kHz.
    const f0 = 1681.974450955533, G = 3.999843853973347, Q = 0.7071752369554196;
    const K = Math.tan(Math.PI * f0 / fs);
    const Vh = Math.pow(10, G / 20);
    const Vb = Math.pow(Vh, 0.4996667741545416);
    const a0 = 1 + K / Q + K * K;
    const shelf = {
        feedforward: [(Vh + Vb * K / Q + K * K) / a0,
                      2 * (K * K - Vh) / a0,
                      (Vh - Vb * K / Q + K * K) / a0],
        feedback:    [1, 2 * (K * K - 1) / a0, (1 - K / Q + K * K) / a0],
    };
    // Stage 2: high-pass at ~38 Hz (the "RLB" weighting).
    const f1 = 38.13547087602444, Q1 = 0.5003270373238773;
    const K1 = Math.tan(Math.PI * f1 / fs);
    const d0 = 1 + K1 / Q1 + K1 * K1;
    const hp = {
        feedforward: [1, -2, 1],
        feedback:    [1, 2 * (K1 * K1 - 1) / d0, (1 - K1 / Q1 + K1 * K1) / d0],
    };
    return { shelf, hp };
}

// ── Colors (match tokens.css) ───────────────────────────────────────
const C = {
    waveTop: 'rgba(139, 149, 163, 0.40)',
    waveRms: 'rgba(139, 149, 163, 0.95)',
    // Overlay mode: waveform drawn on top of the spectrogram, so it
    // reads as a light translucent trace instead of solid color.
    overlayTop: 'rgba(255, 255, 255, 0.22)',
    overlayRms: 'rgba(255, 255, 255, 0.38)',
    waveBg: '#0c0f13',
    playhead: 'rgba(255, 255, 255, 0.9)',
    loopFill: 'rgba(245, 165, 36, 0.12)',
    loopEdge: 'rgba(245, 165, 36, 0.7)',
    bandFill: 'rgba(56, 189, 248, 0.08)',
    bandEdge: 'rgba(56, 189, 248, 0.35)',
    specBar: 'rgba(56, 189, 248, 0.85)',
};

// Per-track waveform colors: A/B state readable at a glance
// (original neutral, processed amber, removed red).
const TRACK_WAVE = {
    original:  { top: 'rgba(139, 149, 163, 0.40)', rms: 'rgba(139, 149, 163, 0.95)' },
    processed: { top: 'rgba(245, 165, 36, 0.38)',  rms: 'rgba(245, 165, 36, 0.92)'  },
    removed:   { top: 'rgba(240, 82, 107, 0.40)',  rms: 'rgba(240, 82, 107, 0.92)'  },
};

export function fmtTime(t) {
    if (!Number.isFinite(t) || t < 0) return '0:00';
    const m = Math.floor(t / 60);
    const s = Math.floor(t % 60);
    return `${m}:${s.toString().padStart(2, '0')}`;
}

// ── Radix-2 iterative FFT (in-place) ────────────────────────────────
function fftInPlace(re, im) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
        let bit = n >> 1;
        for (; j & bit; bit >>= 1) j ^= bit;
        j ^= bit;
        if (i < j) {
            const tr = re[i]; re[i] = re[j]; re[j] = tr;
            const ti = im[i]; im[i] = im[j]; im[j] = ti;
        }
    }
    for (let len = 2; len <= n; len <<= 1) {
        const ang = -2 * Math.PI / len;
        const wr = Math.cos(ang), wi = Math.sin(ang);
        const half = len >> 1;
        for (let i = 0; i < n; i += len) {
            let cr = 1, ci = 0;
            for (let k = 0; k < half; k++) {
                const ar = re[i + k], ai = im[i + k];
                const br = re[i + k + half], bi = im[i + k + half];
                const vr = br * cr - bi * ci;
                const vi = br * ci + bi * cr;
                re[i + k] = ar + vr; im[i + k] = ai + vi;
                re[i + k + half] = ar - vr; im[i + k + half] = ai - vi;
                const nr = cr * wr - ci * wi;
                ci = cr * wi + ci * wr;
                cr = nr;
            }
        }
    }
}

// Inferno-ish colormap: t in [0,1] -> [r,g,b]
function heat(t) {
    t = Math.max(0, Math.min(1, t));
    if (t < 0.25) {
        const u = t / 0.25;
        return [10 + 40 * u, 8 + 10 * u, 30 + 70 * u];
    } else if (t < 0.55) {
        const u = (t - 0.25) / 0.3;
        return [50 + 110 * u, 18 + 30 * u, 100 + 10 * u];
    } else if (t < 0.8) {
        const u = (t - 0.55) / 0.25;
        return [160 + 80 * u, 48 + 100 * u, 110 - 70 * u];
    }
    const u = (t - 0.8) / 0.2;
    return [240 + 15 * u, 148 + 90 * u, 40 + 160 * u];
}

// ── Display mixdown ─────────────────────────────────────────────────
// The display (peaks + spectrogram) uses an average of all channels so
// right-channel-only content is never invisible. Cached per buffer —
// renderBase re-runs on every resize/track switch.
const mixdownCache = new WeakMap();
function displayData(buffer) {
    if (buffer.numberOfChannels === 1) return buffer.getChannelData(0);
    let mix = mixdownCache.get(buffer);
    if (mix) return mix;
    mix = new Float32Array(buffer.length);
    mix.set(buffer.getChannelData(0));
    for (let ch = 1; ch < buffer.numberOfChannels; ch++) {
        const d = buffer.getChannelData(ch);
        for (let i = 0; i < mix.length; i++) mix[i] += d[i];
    }
    const inv = 1 / buffer.numberOfChannels;
    for (let i = 0; i < mix.length; i++) mix[i] *= inv;
    mixdownCache.set(buffer, mix);
    return mix;
}

// ── Peak computation ────────────────────────────────────────────────
function computePeaks(buffer, width) {
    const data = displayData(buffer);
    const n = data.length;
    const min = new Float32Array(width);
    const max = new Float32Array(width);
    const rms = new Float32Array(width);
    const step = n / width;
    for (let x = 0; x < width; x++) {
        const i0 = Math.floor(x * step);
        const i1 = Math.min(n, Math.floor((x + 1) * step) + 1);
        let mn = 1e9, mx = -1e9, acc = 0, cnt = 0;
        for (let i = i0; i < i1; i++) {
            const v = data[i];
            if (v < mn) mn = v;
            if (v > mx) mx = v;
            acc += v * v;
            cnt++;
        }
        min[x] = cnt ? mn : 0;
        max[x] = cnt ? mx : 0;
        rms[x] = cnt ? Math.sqrt(acc / cnt) : 0;
    }
    return { min, max, rms };
}

// ── Spectrogram (real STFT, log-frequency, rendered offscreen once) ─
function computeSpectrogram(buffer, widthPx, heightPx) {
    const data = displayData(buffer);
    const sr = buffer.sampleRate;
    const nFft = 2048;
    const bins = nFft / 2;
    const targetCols = Math.min(1100, Math.max(200, widthPx));
    const hop = Math.max(256, Math.floor((data.length - nFft) / targetCols));
    const cols = Math.max(1, Math.floor((data.length - nFft) / hop));
    const rows = Math.min(320, heightPx);

    // Hann window
    const win = new Float32Array(nFft);
    for (let i = 0; i < nFft; i++) {
        win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / nFft);
    }

    // Log-frequency row -> bin lookup (fmin 40 Hz .. Nyquist)
    const fMin = 40;
    const fMax = sr / 2;
    const rowBin = new Uint16Array(rows);
    for (let y = 0; y < rows; y++) {
        const frac = 1 - y / (rows - 1);           // top = high freq
        const f = fMin * Math.pow(fMax / fMin, frac);
        rowBin[y] = Math.min(bins - 1, Math.round((f / fMax) * (bins - 1)));
    }

    const mags = new Float32Array(cols * rows);
    const re = new Float32Array(nFft);
    const im = new Float32Array(nFft);
    let dbMax = -Infinity;

    for (let c = 0; c < cols; c++) {
        const s0 = c * hop;
        for (let i = 0; i < nFft; i++) {
            re[i] = (data[s0 + i] || 0) * win[i];
            im[i] = 0;
        }
        fftInPlace(re, im);
        for (let y = 0; y < rows; y++) {
            const b = rowBin[y];
            const m = Math.sqrt(re[b] * re[b] + im[b] * im[b]);
            const db = 20 * Math.log10(m + 1e-9);
            mags[c * rows + y] = db;
            if (db > dbMax) dbMax = db;
        }
    }

    const dbFloor = dbMax - 72;
    const off = document.createElement('canvas');
    off.width = cols;
    off.height = rows;
    const ctx = off.getContext('2d');
    const img = ctx.createImageData(cols, rows);
    for (let c = 0; c < cols; c++) {
        for (let y = 0; y < rows; y++) {
            const db = mags[c * rows + y];
            const t = (db - dbFloor) / (dbMax - dbFloor);
            const [r, g, b] = heat(t);
            const idx = (y * cols + c) * 4;
            img.data[idx] = r;
            img.data[idx + 1] = g;
            img.data[idx + 2] = b;
            img.data[idx + 3] = 255;
        }
    }
    ctx.putImageData(img, 0, 0);
    // Frequency helpers for band overlay (log scale y position of f)
    const yOfFreq = (f) => {
        const frac = Math.log(Math.max(fMin, Math.min(fMax, f)) / fMin) /
                     Math.log(fMax / fMin);
        return (1 - frac); // 0 (top) .. 1 (bottom) normalized
    };
    return { canvas: off, yOfFreq };
}

// ── Unified player ──────────────────────────────────────────────────
export function createUnifiedPlayer({
    els,                 // {original, processed, removed} <audio> elements
    canvas,              // main display canvas
    playBtn,
    timeLabel,
    tabsHost,            // container with [data-track] buttons
    modeWaveBtn,
    modeOverlayBtn,
    modeSpecBtn,
    spectrumCanvas,      // live spectrum canvas (while playing)
    metersHost,          // wrapper for live meters (hidden when idle)
    lufsFillEl,
    lufsTargetEl,
    getShimmerBand = () => ({ lo: 5100, hi: 7200 }),
    getTrim = null,              // () => { inS, outS, fadeInS, fadeOutS, ... }
    onTimeUpdate = null,
    onTrackUnavailable = null,   // (key) => ..., a click or key on a track not rendered yet
    onNeedStreamChunk = null,    // (t) => ..., user sought to unbuffered spot in Full Song mode
    onSeekOutsideLoop = null,    // (t) => ..., user clicked outside loop box in 10/20/30 s mode
    onBufferChange = null,       // (ranges, dur) => ..., buffered segments changed
    onInspectAiSignal = null,    // (sig) => ..., user clicked a Spectrogram AI signal tag
}) {
    const state = {
        active: 'original',
        mode: 'waveform',
        loop: null,             // {start, end} in full-timeline seconds (loop mode only)
        preview: false,         // true in loop preview mode
        stream: false,          // true in full-song progressive stream mode
        previewAnchor: 0,
        available: { original: false, processed: false, removed: false },
        matchEnabled: false,
        gainDb: { original: 0, processed: 0, removed: 0 },
        targetLufs: null,       // set from the chosen Loudness target (/api/rules)
        rafId: null,
    };

    const buffers = new Map();      // key -> AudioBuffer
    const baseLayer = document.createElement('canvas');
    let baseValid = false;
    let specData = null;            // {canvas, yOfFreq} for current base
    const aiSig = {
        detected: false,
        shieldOn: true,
        visible: true,
        list: [],                   // [{ hz, label, excess_db, channel, kind_label, index }]
        hoverIdx: -1,
        soloIdx: -1,
        hitBoxes: [],               // [{ x, y, w, h, lineY, idx, sig }]
    };
    let audioCtx = null;
    let analyser = null;
    let meterIn = null;             // everything audible fans out from here
    let trimGain = null;            // 0 ms live post-limiter Trim & Fade gain (Processed only)
    let liveTiltLo = null;          // 0 ms live Tilt lowshelf delta
    let liveTiltHi = null;          // 0 ms live Tilt highshelf delta
    let liveEqNodes = null;         // 12 reusable BiquadFilterNodes for 0 ms live EQ drag
    let kAnalysers = null;          // per-channel K-weighted time-domain taps
    // Loudness strip state: recent (time, mean-square) pairs for the
    // 400 ms momentary window.
    const loud = { window: [] };
    // Ghost traces: smoothed display-dB spectrum per track, so the other
    // A/B track can be drawn behind the live one.
    const ghost = { original: null, processed: null, removed: null };
    let fullRemovedBoostDb = REMOVED_FALLBACK_BOOST_DB;
    const sourceNodes = new WeakMap();  // <audio> -> MediaElementSourceNode
    const elementGains = new WeakMap(); // <audio> -> GainNode (level control)

    // Preview loop engine: three AudioBufferSourceNodes started on the
    // same clock, one persistent GainNode per track. Track switching is
    // a gain crossfade — gapless and sample-aligned.
    const prev = {
        buffers: { processed: null, removed: null },  // slice AudioBuffers
        sources: null,          // {key: AudioBufferSourceNode} while playing
        gains: null,            // {key: GainNode}, created once
        playing: false,
        phase: 0,               // seconds into the loop when paused
        startCtxTime: 0,        // ctx.currentTime at loop phase 0
        loopLen: 0,
        removedBoostDb: REMOVED_BOOST_DB,  // capped per-slice
    };

    // Full-song progressive stream engine: sample-aligned chunks stitched
    // seamlessly on the Web Audio clock with zero loop-jail.
    const stream = {
        epoch: 0,
        epochApplied: false,    // true once current epoch's audio has started playing
        chunks: [],             // sorted [{ startS, endS, processedBuf, removedBuf }]
        activeNodes: [],        // scheduled AudioBufferSourceNodes for current play
        origSource: null,       // full original buffer source synced on same clock
        playing: false,
        waiting: false,         // true when user hit Play/Seek on an unbuffered spot
        pos: 0,                 // paused/waiting song position in seconds
        startPos: 0,            // song position at startCtxTime
        startCtxTime: 0,        // audioCtx.currentTime when startPos began
        scheduledUntil: 0,      // end timestamp (song s) already scheduled on clock
        removedBoostDb: REMOVED_BOOST_DB,
    };

    const tabBtns = new Map();
    if (tabsHost) {
        for (const btn of tabsHost.querySelectorAll('[data-track]')) {
            tabBtns.set(btn.dataset.track, btn);
            btn.addEventListener('click', () => setTrack(btn.dataset.track));
        }
    }

    // ── Web Audio (live meters + real-time mastering audition chain) ──
    function ensureCtx() {
        if (!audioCtx) {
            audioCtx = new (window.AudioContext || window.webkitAudioContext)();
            // meterIn -> analyser -> speakers (spectrum, mono downmix)
            // meterIn -> splitter -> K-weighting -> per-channel taps
            meterIn = audioCtx.createGain();
            analyser = audioCtx.createAnalyser();
            analyser.fftSize = 2048;
            analyser.smoothingTimeConstant = 0.7;
            meterIn.connect(analyser);
            analyser.connect(audioCtx.destination);

            // Live post-limiter chain for real-time Processed monitoring:
            // prev.gains.processed -> liveTiltLo -> liveTiltHi -> liveEqNodes[0..11] -> trimGain -> meterIn
            // Exported <audio> elements bypass this chain completely (fades & EQ already baked in).
            liveTiltLo = audioCtx.createBiquadFilter();
            liveTiltLo.type = 'lowshelf';
            liveTiltLo.frequency.value = 250;
            liveTiltLo.gain.value = 0;

            liveTiltHi = audioCtx.createBiquadFilter();
            liveTiltHi.type = 'highshelf';
            liveTiltHi.frequency.value = 4000;
            liveTiltHi.gain.value = 0;
            liveTiltLo.connect(liveTiltHi);

            liveEqNodes = [];
            let prevNode = liveTiltHi;
            for (let i = 0; i < LIVE_EQ_SLOTS; i++) {
                const f = audioCtx.createBiquadFilter();
                f.type = 'peaking';
                f.frequency.value = 1000;
                f.Q.value = 1;
                f.gain.value = 0;
                prevNode.connect(f);
                prevNode = f;
                liveEqNodes.push(f);
            }
            trimGain = audioCtx.createGain();
            trimGain.gain.value = 1;
            prevNode.connect(trimGain);
            trimGain.connect(meterIn);

            try {
                const { shelf, hp } = kWeightingCoefficients(audioCtx.sampleRate);
                const splitter = audioCtx.createChannelSplitter(2);
                meterIn.connect(splitter);
                kAnalysers = [];
                for (let ch = 0; ch < 2; ch++) {
                    const s = new IIRFilterNode(audioCtx, shelf);
                    const h = new IIRFilterNode(audioCtx, hp);
                    const tap = audioCtx.createAnalyser();
                    tap.fftSize = 2048;
                    splitter.connect(s, ch);
                    s.connect(h);
                    h.connect(tap);
                    kAnalysers.push(tap);
                }
            } catch (_) {
                kAnalysers = null;   // very old browser: strip stays empty
            }
        }
        return audioCtx;
    }

    function routeThroughAnalyser(el) {
        const ctx = ensureCtx();
        if (!sourceNodes.has(el)) {
            try {
                const src = ctx.createMediaElementSource(el);
                const gain = ctx.createGain();
                src.connect(gain);
                gain.connect(meterIn);
                sourceNodes.set(el, src);
                elementGains.set(el, gain);
            } catch (_) { /* already connected elsewhere */ }
        }
        if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    }

    // ── 0 ms Live Post-Limiter Trim & Fades + Live Delta EQ/Tilt ────
    function trimBounds() {
        const dur = totalDuration();
        const tr = getTrim ? getTrim() : null;
        if (!tr || dur <= 0) return { inS: 0, outS: dur, tr: null };
        const inS = Math.max(0, Number(tr.inS) || 0);
        const outS = (tr.outS != null && tr.outS > 0 && tr.outS < dur) ? tr.outS : dur;
        return { inS, outS, tr };
    }

    function trimGainAt(t) {
        const { inS, outS, tr } = trimBounds();
        if (!tr) return 1;
        if (t < inS || t >= outS) return 0;
        let g = 1;
        if (tr.fadeInS > 0 && t < inS + tr.fadeInS) {
            const u = Math.max(0, Math.min(1, (t - inS) / tr.fadeInS));
            g *= fadeInGain(u, tr.fadeInShape || 'smooth', tr.fadeInTension || 0);
        }
        if (tr.fadeOutS > 0 && t > outS - tr.fadeOutS) {
            const u = Math.max(0, Math.min(1, (t - (outS - tr.fadeOutS)) / tr.fadeOutS));
            g *= fadeOutGain(u, tr.fadeOutShape || 'scurve', tr.fadeOutTension || 0);
        }
        return Math.max(0, Math.min(1, g));
    }

    function syncTrimGain(atTime = null) {
        if (!trimGain || !audioCtx) return;
        const now = atTime != null ? atTime : audioCtx.currentTime;
        const liveProcessed = (state.stream || state.preview) && state.active === 'processed';
        const target = liveProcessed ? trimGainAt(getTime()) : 1;
        trimGain.gain.cancelScheduledValues(now);
        trimGain.gain.setTargetAtTime(target, now, target <= 1e-4 ? 0.002 : 0.003);
    }

    function setLiveTiltDelta(deltaDb) {
        ensureCtx();
        const now = audioCtx.currentTime;
        const d = Math.max(-12, Math.min(12, Number(deltaDb) || 0));
        liveTiltLo.gain.cancelScheduledValues(now);
        liveTiltHi.gain.cancelScheduledValues(now);
        liveTiltLo.gain.setTargetAtTime(-d, now, 0.01);
        liveTiltHi.gain.setTargetAtTime(d, now, 0.01);
    }

    function setLiveEqDelta(bands) {
        ensureCtx();
        const now = audioCtx.currentTime;
        const list = Array.isArray(bands) ? bands : [];
        for (let i = 0; i < LIVE_EQ_SLOTS; i++) {
            const node = liveEqNodes[i];
            const b = list[i];
            node.gain.cancelScheduledValues(now);
            node.frequency.cancelScheduledValues(now);
            node.Q.cancelScheduledValues(now);
            const isPass = b && (b.type === 'highpass' || b.type === 'lowpass' || b.type === 'notch');
            const active = b && b.enabled !== false && (isPass || Math.abs(Number(b.gain_db) || 0) > 1e-3);
            if (active) {
                node.type = EQ_TYPE_MAP[b.type] || 'peaking';
                const freq = Math.max(20, Math.min(20000, Number(b.freq_hz ?? b.freq) || 1000));
                const q = Math.max(0.1, Math.min(18, Number(b.q) || 1.0));
                const g = isPass ? 0 : Math.max(-18, Math.min(18, Number(b.gain_db) || 0));
                node.frequency.setTargetAtTime(freq, now, 0.008);
                node.Q.setTargetAtTime(q, now, 0.008);
                node.gain.setTargetAtTime(g, now, 0.008);
            } else {
                node.type = 'peaking';
                node.gain.setTargetAtTime(0, now, 0.008);
            }
        }
    }

    function clearLiveFilters(atTime = null) {
        if (!audioCtx || !liveTiltLo || !liveTiltHi) return;
        const now = atTime != null ? atTime : audioCtx.currentTime;
        liveTiltLo.gain.cancelScheduledValues(now);
        liveTiltHi.gain.cancelScheduledValues(now);
        liveTiltLo.gain.setTargetAtTime(0, now, 0.01);
        liveTiltHi.gain.setTargetAtTime(0, now, 0.01);
        for (const node of liveEqNodes) {
            node.type = 'peaking';
            node.gain.cancelScheduledValues(now);
            node.gain.setTargetAtTime(0, now, 0.01);
        }
    }

    // ── Time mapping (full timeline <-> element / stream / loop) ────
    const activeEl = () => els[state.active];

    function previewPhase() {
        if (!state.preview) return 0;
        if (!prev.playing || !audioCtx || prev.loopLen <= 0) return prev.phase;
        const t = audioCtx.currentTime - prev.startCtxTime;
        return ((t % prev.loopLen) + prev.loopLen) % prev.loopLen;
    }

    function streamTime() {
        if (!state.stream) return 0;
        if (!stream.playing || !audioCtx) return stream.pos;
        const raw = stream.startPos + Math.max(0, audioCtx.currentTime - stream.startCtxTime);
        const dur = totalDuration();
        return dur > 0 ? Math.max(0, Math.min(dur, raw)) : Math.max(0, raw);
    }

    function getTime() {
        if (state.stream) return streamTime();
        if (state.preview) {
            const start = state.loop ? state.loop.start : state.previewAnchor;
            return start + previewPhase();
        }
        const el = activeEl();
        return Number(el.currentTime) || 0;
    }

    function totalDuration() {
        const orig = els.original;
        if (Number.isFinite(orig.duration) && orig.duration > 0) return orig.duration;
        const buf = buffers.get('original');
        return buf ? buf.duration : 0;
    }

    function seekFullTime(t) {
        const dur = totalDuration();
        const clamped = dur > 0 ? Math.max(0, Math.min(dur, t)) : Math.max(0, t);
        if (state.stream) {
            if (stream.playing || stream.waiting) {
                streamPlayAt(clamped);
            } else {
                stream.pos = clamped;
                syncTrimGain();
                if (!findChunkAt(clamped) && onNeedStreamChunk) {
                    onNeedStreamChunk(clamped);
                }
            }
            return;
        }
        if (state.preview && state.loop) {
            if ((clamped < state.loop.start - 0.02 || clamped > state.loop.end + 0.02) && onSeekOutsideLoop) {
                onSeekOutsideLoop(clamped);
                return;
            }
            const phase = Math.max(0, Math.min(
                prev.loopLen || (state.loop.end - state.loop.start),
                clamped - state.loop.start));
            if (prev.playing) {
                previewStartSources(phase);
            } else {
                prev.phase = phase;
                syncTrimGain();
            }
            return;
        }
        const el = activeEl();
        const elDur = Number.isFinite(el.duration) ? el.duration : dur;
        el.currentTime = Math.max(0, Math.min(elDur || 0, clamped));
    }

    // ── Levels (loudness-matched A/B + removed audition boost) ──────
    // Total per-track gain in dB. Removed is excluded from matching and
    // always carries the monitoring boost — server files and preview
    // slices both ship UNBOOSTED so the boost is never baked into
    // anything the user exports. Preview/stream caps the boost against
    // the slice's own peak; the full-run path uses the nominal boost.
    function trackGainDb(key) {
        if (key === 'removed') {
            if (state.stream) return stream.removedBoostDb;
            return state.preview ? prev.removedBoostDb : fullRemovedBoostDb;
        }
        return state.matchEnabled ? (state.gainDb[key] || 0) : 0;
    }

    function applyVolume() {
        for (const key of TRACK_KEYS) {
            const el = els[key];
            if (!el) continue;
            el.volume = 1;
            const gain = elementGains.get(el);
            if (gain) gain.gain.value = Math.pow(10, trackGainDb(key) / 20);
        }
        applyPreviewGains();
    }

    // ── Shared Web Audio per-track gains (used by Loop & Full Stream) ─
    function previewEnsureGains() {
        ensureCtx();
        if (prev.gains) return;
        prev.gains = {};
        for (const key of TRACK_KEYS) {
            const g = audioCtx.createGain();
            g.gain.value = 0;
            // Processed routes through liveTilt -> liveEq -> trimGain -> meterIn.
            // Original and Removed route directly to meterIn.
            g.connect(key === 'processed' ? liveTiltLo : meterIn);
            prev.gains[key] = g;
        }
    }

    // Crossfade the per-track gains to their targets. Only the active
    // track is audible; ~15 ms ramps keep switches click-free.
    function applyPreviewGains(fromT = null, forceZeroStart = false) {
        if (!prev.gains || !audioCtx) return;
        const t0 = fromT != null ? fromT : audioCtx.currentTime;
        const webAudioLive = state.preview || state.stream;
        for (const key of TRACK_KEYS) {
            const g = prev.gains[key];
            if (!g) continue;
            const audible = webAudioLive && key === state.active ? 1 : 0;
            const target = audible * Math.pow(10, trackGainDb(key) / 20);
            g.gain.cancelScheduledValues(t0);
            if (forceZeroStart) g.gain.setValueAtTime(0, t0);
            g.gain.setTargetAtTime(target, t0, 0.006);
        }
        syncTrimGain(t0);
    }

    function previewStopSources(fadeS = 0.015) {
        if (!prev.sources) return;
        const now = audioCtx ? audioCtx.currentTime : 0;
        for (const key of TRACK_KEYS) {
            const g = prev.gains && prev.gains[key];
            if (g) {
                g.gain.cancelScheduledValues(now);
                g.gain.setTargetAtTime(0, now, fadeS / 3);
            }
            const s = prev.sources[key];
            if (s) {
                try { s.stop(now + fadeS); } catch (_) { /* not started */ }
                try { s.onended = null; } catch (_) {}
            }
        }
        prev.sources = null;
    }

    // (Re)start all loop sources sample-aligned at the given phase.
    // Old sources fade out, new ones fade in ~30 ms later, so buffer
    // swaps from fresh renders land without clicks.
    function previewStartSources(phase = 0) {
        if (!state.loop) return;
        previewEnsureGains();
        if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
        previewStopSources();

        const start = state.loop.start;
        const loopLen = Math.max(0.05, state.loop.end - state.loop.start);
        prev.loopLen = loopLen;
        phase = Math.max(0, Math.min(loopLen - 0.001, phase));

        const at = audioCtx.currentTime + 0.03;
        prev.sources = {};

        // Original loops a window of its full decoded buffer.
        const origBuf = buffers.get('original');
        if (origBuf) {
            const s = audioCtx.createBufferSource();
            s.buffer = origBuf;
            s.loop = true;
            s.loopStart = Math.min(start, Math.max(0, origBuf.duration - 0.05));
            s.loopEnd = Math.min(start + loopLen, origBuf.duration);
            s.connect(prev.gains.original);
            s.start(at, Math.min(start + phase, Math.max(0, origBuf.duration - 0.01)));
            prev.sources.original = s;
        }
        // Processed / removed are slice buffers: loop the whole buffer.
        for (const key of ['processed', 'removed']) {
            const buf = prev.buffers[key];
            if (!buf) continue;
            const s = audioCtx.createBufferSource();
            s.buffer = buf;
            s.loop = true;
            s.loopStart = 0;
            s.loopEnd = Math.min(loopLen, buf.duration);
            s.connect(prev.gains[key]);
            s.start(at, Math.min(phase, Math.max(0, buf.duration - 0.01)));
            prev.sources[key] = s;
        }

        prev.startCtxTime = at - phase;
        prev.playing = true;
        applyPreviewGains(at, true);
        kickLoop();
    }

    function previewPause() {
        if (!prev.playing) return;
        prev.phase = previewPhase();
        previewStopSources();
        prev.playing = false;
    }

    // ── Full-Song Progressive Stream Engine ─────────────────────────
    function findChunkAt(t) {
        for (const c of stream.chunks) {
            if (t >= c.startS - 0.005 && t < c.endS - 0.005) return c;
        }
        // Allow landing right on the final boundary.
        const last = stream.chunks[stream.chunks.length - 1];
        if (last && t >= last.startS - 0.005 && t <= last.endS + 0.01) return last;
        return null;
    }

    function bufferedRanges() {
        if (!stream.chunks.length) return [];
        const sorted = stream.chunks.slice().sort((a, b) => a.startS - b.startS);
        const merged = [{ start: sorted[0].startS, end: sorted[0].endS }];
        for (let i = 1; i < sorted.length; i++) {
            const c = sorted[i];
            const prevR = merged[merged.length - 1];
            if (c.startS <= prevR.end + 0.06) {
                prevR.end = Math.max(prevR.end, c.endS);
            } else {
                merged.push({ start: c.startS, end: c.endS });
            }
        }
        return merged;
    }

    function streamStopSources(fadeS = 0.015) {
        const now = audioCtx ? audioCtx.currentTime : 0;
        if (fadeS > 0 && prev.gains && audioCtx) {
            for (const key of TRACK_KEYS) {
                const g = prev.gains[key];
                if (!g) continue;
                g.gain.cancelScheduledValues(now);
                g.gain.setTargetAtTime(0, now, fadeS / 3);
            }
        }
        if (stream.origSource) {
            try { stream.origSource.stop(now + fadeS); } catch (_) {}
            try { stream.origSource.onended = null; } catch (_) {}
            stream.origSource = null;
        }
        for (const n of stream.activeNodes) {
            try { n.stop(now + fadeS); } catch (_) {}
            try { n.onended = null; } catch (_) {}
        }
        stream.activeNodes = [];
    }

    function scheduleContiguousChunks(fromTime, atCtxTime) {
        let cursor = fromTime;
        const visited = new Set();
        while (true) {
            let next = null;
            for (const c of stream.chunks) {
                if (visited.has(c)) continue;
                if (c.startS <= cursor + 0.02 && c.endS > cursor + 0.02) {
                    next = c;
                    break;
                }
            }
            if (!next) break;
            visited.add(next);

            const offset = Math.max(0, cursor - next.startS);
            const when = atCtxTime + Math.max(0, cursor - fromTime);
            const span = Math.max(0, next.endS - cursor);

            if (next.processedBuf && offset < next.processedBuf.duration - 0.005) {
                const playDur = Math.min(span, next.processedBuf.duration - offset);
                if (playDur > 0.005) {
                    const s = audioCtx.createBufferSource();
                    s.buffer = next.processedBuf;
                    s.connect(prev.gains.processed);
                    s.start(when, offset, playDur);
                    stream.activeNodes.push(s);
                }
            }
            if (next.removedBuf && offset < next.removedBuf.duration - 0.005) {
                const playDur = Math.min(span, next.removedBuf.duration - offset);
                if (playDur > 0.005) {
                    const rs = audioCtx.createBufferSource();
                    rs.buffer = next.removedBuf;
                    rs.connect(prev.gains.removed);
                    rs.start(when, offset, playDur);
                    stream.activeNodes.push(rs);
                }
            }
            cursor = next.endS;
            stream.scheduledUntil = Math.max(stream.scheduledUntil, next.endS);
        }
    }

    function streamScheduleNext() {
        if (!stream.playing || !audioCtx) return;
        let cursor = stream.scheduledUntil;
        while (true) {
            let next = null;
            for (const c of stream.chunks) {
                if (c.startS <= cursor + 0.02 && c.endS > cursor + 0.02) {
                    next = c;
                    break;
                }
            }
            if (!next) break;
            const when = stream.startCtxTime + (cursor - stream.startPos);
            if (when < audioCtx.currentTime + 0.008) {
                // Already right at or past boundary: cleanly re-sync from current playhead.
                streamPlayAt(streamTime());
                return;
            }
            const offset = Math.max(0, cursor - next.startS);
            const span = Math.max(0, next.endS - cursor);
            if (next.processedBuf && offset < next.processedBuf.duration - 0.005) {
                const playDur = Math.min(span, next.processedBuf.duration - offset);
                if (playDur > 0.005) {
                    const s = audioCtx.createBufferSource();
                    s.buffer = next.processedBuf;
                    s.connect(prev.gains.processed);
                    s.start(when, offset, playDur);
                    stream.activeNodes.push(s);
                }
            }
            if (next.removedBuf && offset < next.removedBuf.duration - 0.005) {
                const playDur = Math.min(span, next.removedBuf.duration - offset);
                if (playDur > 0.005) {
                    const rs = audioCtx.createBufferSource();
                    rs.buffer = next.removedBuf;
                    rs.connect(prev.gains.removed);
                    rs.start(when, offset, playDur);
                    stream.activeNodes.push(rs);
                }
            }
            cursor = next.endS;
            stream.scheduledUntil = next.endS;
        }
    }

    function streamPlayAt(t, { resetLiveFilters = false } = {}) {
        previewEnsureGains();
        const dur = totalDuration();
        const clamped = dur > 0 ? Math.max(0, Math.min(dur - 0.01, t)) : Math.max(0, t);
        const origBuf = buffers.get('original');
        const chunk = findChunkAt(clamped);

        if (!chunk && (state.active !== 'original' || !origBuf)) {
            streamStopSources(0.015);
            stream.pos = clamped;
            stream.playing = false;
            stream.waiting = true;
            if (onNeedStreamChunk) onNeedStreamChunk(clamped);
            updatePlayBtn();
            drawFrame();
            return;
        }

        const startSourcesNow = () => {
            streamStopSources(0.015);
            const at = audioCtx.currentTime + 0.025;
            stream.startPos = clamped;
            stream.startCtxTime = at;
            stream.pos = clamped;
            stream.scheduledUntil = clamped;

            if (origBuf && clamped < origBuf.duration - 0.01) {
                const os = audioCtx.createBufferSource();
                os.buffer = origBuf;
                os.connect(prev.gains.original);
                os.start(at, clamped);
                stream.origSource = os;
            }
            if (chunk) {
                scheduleContiguousChunks(clamped, at);
                stream.epochApplied = true;
            } else if (onNeedStreamChunk) {
                // Playing Original on an unbuffered spot: prioritize Processed here silently.
                onNeedStreamChunk(clamped);
            }

            stream.playing = true;
            stream.waiting = false;
            if (resetLiveFilters) clearLiveFilters(at);
            applyPreviewGains(at, true);
            kickLoop();
            updatePlayBtn();
        };

        if (audioCtx.state === 'suspended') {
            audioCtx.resume().then(() => {
                if (audioCtx.state === 'running' && state.stream) {
                    startSourcesNow();
                } else {
                    stream.playing = false;
                    stream.waiting = false;
                    stream.pos = clamped;
                    updatePlayBtn();
                    drawFrame();
                }
            }).catch(() => {
                stream.playing = false;
                stream.waiting = false;
                stream.pos = clamped;
                updatePlayBtn();
                drawFrame();
            });
            return;
        }

        startSourcesNow();
    }

    function streamPause() {
        if (!stream.playing && !stream.waiting) return;
        stream.pos = streamTime();
        streamStopSources(0.015);
        stream.playing = false;
        stream.waiting = false;
    }

    function enterStream(epoch, { keepCurrentPlaying = true } = {}) {
        const wasPlaying = isPlaying();
        const curT = getTime();

        if (state.preview) {
            previewStopSources();
            prev.playing = false;
            prev.phase = 0;
            state.preview = false;
            state.loop = null;
        }
        for (const key of TRACK_KEYS) {
            const el = els[key];
            if (el && !el.paused) el.pause();
        }

        const wasStreamingPlaying = state.stream && stream.playing;
        state.stream = true;

        if (epoch !== stream.epoch) {
            stream.epoch = epoch;
            stream.epochApplied = false;
            stream.chunks = [];
            stream.removedBoostDb = REMOVED_BOOST_DB;
            if (!keepCurrentPlaying || !wasStreamingPlaying) {
                streamStopSources(0.015);
                stream.playing = false;
                stream.pos = curT;
                stream.waiting = wasPlaying;
                if (wasPlaying && state.active === 'original' && buffers.get('original')) {
                    streamPlayAt(curT);
                }
            }
            if (onBufferChange) onBufferChange([], totalDuration());
            invalidateBase();
            drawFrame();
        } else if (wasPlaying && !stream.playing) {
            streamPlayAt(curT);
        }
        updatePlayBtn();
    }

    function addStreamChunk({ epoch, startS, endS, processedBuf, removedBuf, clearFilters = false }) {
        if (!state.stream || epoch !== stream.epoch) return;
        const entry = {
            startS,
            endS,
            processedBuf: processedBuf || null,
            removedBuf: removedBuf || null,
        };
        // Replace any identical/subsumed slot for idempotency.
        stream.chunks = stream.chunks.filter(
            (c) => !(Math.abs(c.startS - startS) < 0.05 && Math.abs(c.endS - endS) < 0.05)
        );
        stream.chunks.push(entry);
        stream.chunks.sort((a, b) => a.startS - b.startS);

        if (removedBuf) {
            const safeBoost = safeRemovedBoostDb(removedBuf);
            stream.removedBoostDb = Math.min(stream.removedBoostDb, safeBoost);
        }

        state.available.processed = stream.chunks.some((c) => !!c.processedBuf);
        state.available.removed = stream.chunks.some((c) => !!c.removedBuf);
        updateTabs();
        invalidateBase();
        if (onBufferChange) onBufferChange(bufferedRanges(), totalDuration());

        const needReset = clearFilters || !stream.epochApplied;
        if (stream.waiting && findChunkAt(stream.pos)) {
            streamPlayAt(stream.pos, { resetLiveFilters: needReset });
        } else if (stream.waiting && !findChunkAt(stream.pos) && onNeedStreamChunk) {
            // Playhead moved past chunk 1 while checks/prepare ran: prioritize live spot.
            onNeedStreamChunk(stream.pos);
        } else if (stream.playing) {
            const curT = streamTime();
            const coversNow = curT >= startS - 0.02 && curT < endS - 0.02;
            if (coversNow && (!stream.epochApplied || clearFilters || stream.scheduledUntil < curT + 0.02)) {
                // Fresh epoch chunk covering live playhead: seamless crossfade + clear live delta!
                streamPlayAt(curT, { resetLiveFilters: needReset });
            } else if (stream.epochApplied && startS <= stream.scheduledUntil + 0.04 && endS > stream.scheduledUntil + 0.02) {
                streamScheduleNext();
            } else if (!stream.epochApplied && !coversNow && !findChunkAt(curT) && onNeedStreamChunk) {
                // Playhead moved past chunk 1 while user rapidly switched styles: fetch at live playhead!
                onNeedStreamChunk(curT);
            }
        } else if (clearFilters) {
            clearLiveFilters();
        }
        drawFrame();
    }

    function exitStream() {
        if (!state.stream) return;
        const curT = streamTime();
        streamStopSources(0.015);
        stream.playing = false;
        stream.waiting = false;
        stream.chunks = [];
        stream.scheduledUntil = 0;
        stream.pos = curT;
        stream.removedBoostDb = REMOVED_BOOST_DB;
        state.stream = false;
        clearLiveFilters();
        for (const key of ['processed', 'removed']) {
            const el = els[key];
            state.available[key] = !!(el && el.getAttribute('src'));
        }
        if (!state.available[state.active]) state.active = 'original';
        if (onBufferChange) onBufferChange([], totalDuration());
        updateTabs();
        invalidateBase();
        drawFrame();
        updatePlayBtn();
    }

    function clearStreamWaiting() {
        if (!state.stream || !stream.waiting) return;
        if (findChunkAt(stream.pos)) {
            streamPlayAt(stream.pos);
            return;
        }
        stream.waiting = false;
        updatePlayBtn();
        drawFrame();
    }

    // ── Transport ───────────────────────────────────────────────────
    function isPlaying() {
        if (state.stream) {
            if (stream.playing && audioCtx && audioCtx.state === 'suspended') return false;
            return stream.playing || stream.waiting;
        }
        if (state.preview) return prev.playing;
        const el = activeEl();
        return el && !el.paused && !el.ended;
    }

    async function play() {
        document.dispatchEvent(new CustomEvent('shimmer:audio-play', { detail: { source: 'main' } }));
        // Always unlock Web Audio synchronously inside the user's Play gesture
        // so later stream handoffs (from <audio> -> Web Audio) never stall silent!
        const ctx = ensureCtx();
        if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
        if (state.stream) {
            if (!stream.playing) {
                let t = stream.pos;
                const { inS, outS } = trimBounds();
                const dur = totalDuration();
                if (state.active === 'processed' && outS > 0 && t >= outS - 0.02) {
                    t = inS;
                } else if (dur > 0 && t >= dur - 0.02) {
                    t = 0;
                }
                streamPlayAt(t);
            }
            updatePlayBtn();
            return;
        }
        if (state.preview) {
            if (!prev.playing) previewStartSources(prev.phase);
            updatePlayBtn();
            return;
        }
        const el = activeEl();
        if (!el || !el.src) return;
        routeThroughAnalyser(el);
        if (audioCtx && audioCtx.state === 'suspended') {
            try { await audioCtx.resume(); } catch (_) {}
        }
        applyVolume();
        try { await el.play(); } catch (_) { /* needs gesture */ }
    }

    function pause() {
        if (state.stream) {
            streamPause();
            updatePlayBtn();
            drawFrame();
        } else if (state.preview) {
            previewPause();
            updatePlayBtn();
            drawFrame();
        }
        for (const key of TRACK_KEYS) {
            const el = els[key];
            if (el && !el.paused) {
                try { el.pause(); } catch (_) {}
            }
        }
    }

    function toggle() {
        if (isPlaying()) pause(); else play();
    }

    document.addEventListener('shimmer:audio-play', (e) => {
        if (e.detail && e.detail.source === 'main') return;
        if (isPlaying()) pause();
    });

    function setTrack(key) {
        if (!TRACK_KEYS.includes(key)) return;
        document.dispatchEvent(new CustomEvent('shimmer:monitor-switch', { detail: { track: key } }));
        if (!state.available[key]) {
            if (onTrackUnavailable) onTrackUnavailable(key);
            return;
        }
        if (key === state.active) return;
        if (state.stream) {
            state.active = key;
            applyPreviewGains();
            if (stream.playing && key !== 'original' && !findChunkAt(streamTime())) {
                // User switched to Processed/Removed on an unbuffered spot: fetch immediately.
                streamPlayAt(streamTime());
            }
            updateTabs();
            invalidateBase();
            drawFrame();
            return;
        }
        if (state.preview) {
            // Loop sources share one clock: switching is a crossfade,
            // no pause, no seek, no gap.
            state.active = key;
            applyPreviewGains();
            updateTabs();
            // The base layer is colored by state.active; without this the
            // cached layer keeps the prior track's color while Live is on,
            // so the waveform wouldn't recolor on tab switch.
            invalidateBase();
            drawFrame();
            return;
        }
        const wasPlaying = isPlaying();
        const t = getTime();
        pause();
        state.active = key;
        seekFullTime(t);
        updateTabs();
        invalidateBase();
        if (wasPlaying) play();
        drawFrame();
    }

    function updateTabs() {
        for (const [key, btn] of tabBtns) {
            const avail = !!state.available[key];
            btn.classList.toggle('active', key === state.active);
            // aria-disabled (not the `disabled` attribute) keeps the button
            // hoverable and clickable: a click on a track not rendered yet
            // goes to onTrackUnavailable, which starts a render.
            btn.setAttribute('aria-disabled', String(!avail));
            const ready = btn.dataset.titleReady;
            if (ready) btn.title = avail ? ready : (btn.dataset.titleDisabled || ready);
        }
    }

    function updatePlayBtn() {
        if (!playBtn) return;
        const waiting = !!(state.stream && stream.waiting && !stream.playing);
        playBtn.textContent = isPlaying() ? '⏸' : '▶';
        playBtn.classList.toggle('is-waiting', waiting);
        playBtn.setAttribute('aria-label', waiting ? 'Buffering processed audio (click to pause)' : (isPlaying() ? 'Pause' : 'Play'));
        playBtn.title = waiting ? 'Buffering processed audio…' : '';
    }

    function updateTimeLabel() {
        const t = getTime();
        const d = totalDuration();
        if (timeLabel) timeLabel.textContent = `${fmtTime(t)} / ${fmtTime(d)}`;
        // Transport scrubber and anything else that follows the playhead.
        if (onTimeUpdate) onTimeUpdate(t, d, state.loop);
    }

    // ── Sources & buffers ───────────────────────────────────────────
    async function decode(url, key) {
        try {
            const res = await fetch(url);
            const ab = await res.arrayBuffer();
            const ctx = ensureCtx();
            const buf = await ctx.decodeAudioData(ab);
            buffers.set(key, buf);
            if (key === 'removed') {
                fullRemovedBoostDb = safeRemovedBoostDb(buf);
                applyVolume();
            }
            if (key === state.active || state.preview || state.stream) {
                invalidateBase();
                drawFrame();
            }
            // If a preview loop or full-song stream started before Original
            // finished decoding, restart so Original joins the Web Audio clock.
            if (key === 'original' && state.preview && prev.playing &&
                prev.sources && !prev.sources.original) {
                previewStartSources(previewPhase());
            } else if (key === 'original' && state.stream && (stream.playing || stream.waiting) && !stream.origSource) {
                streamPlayAt(streamTime());
            }
        } catch (_) { /* non-fatal: canvas stays empty for this track */ }
    }

    function setSource(key, url, { decodeBuffer = true } = {}) {
        const el = els[key];
        if (!el) return;
        // New audio: forget the ghost spectrum for it (and, for a new
        // upload, for every track).
        ghost[key] = null;
        if (key === 'original') {
            ghost.processed = null;
            ghost.removed = null;
            fullRemovedBoostDb = REMOVED_FALLBACK_BOOST_DB;
        } else if (key === 'removed') {
            fullRemovedBoostDb = REMOVED_FALLBACK_BOOST_DB;
        }
        if (!url) {
            el.removeAttribute('src');
            el.load();
            state.available[key] = false;
            buffers.delete(key);
            updateTabs();
            return;
        }
        const bust = url.startsWith('blob:') ? url
            : `${url}${url.includes('?') ? '&' : '?'}_=${Date.now()}`;
        el.src = bust;
        el.loop = false;
        el.load();
        state.available[key] = true;
        buffers.delete(key);
        updateTabs();
        if (decodeBuffer) decode(bust, key);
    }

    // Decode raw WAV bytes on the shared context (used by the preview
    // render cache so each render is decoded exactly once).
    async function decodeAudio(arrayBuffer) {
        const ctx = ensureCtx();
        return ctx.decodeAudioData(arrayBuffer.slice(0));
    }

    function bufferPeak(buf) {
        let peak = 0;
        for (let ch = 0; ch < buf.numberOfChannels; ch++) {
            const d = buf.getChannelData(ch);
            for (let i = 0; i < d.length; i++) {
                const v = Math.abs(d[i]);
                if (v > peak) peak = v;
            }
        }
        return peak;
    }

    function safeRemovedBoostDb(buf) {
        const peak = Math.max(bufferPeak(buf), 1e-6);
        return Math.max(0, Math.min(REMOVED_BOOST_DB, 20 * Math.log10(0.95 / peak)));
    }

    // Preview render arrived: install decoded slice buffers for the
    // loop window. If the loop is already running, the swap happens
    // as a ~30 ms crossfaded source restart at the same phase.
    function setPreviewBuffers({ processedBuf, removedBuf, startS, endS }) {
        const wasStreamPlaying = state.stream && (stream.playing || stream.waiting);
        if (state.stream) {
            streamStopSources(0.015);
            stream.playing = false;
            stream.waiting = false;
            stream.chunks = [];
            stream.scheduledUntil = 0;
            state.stream = false;
            if (onBufferChange) onBufferChange([], totalDuration());
        }
        const wasElementPlaying = !state.preview && !wasStreamPlaying && isPlaying();
        const sameWindow = state.preview && state.loop &&
            Math.abs(state.loop.start - startS) < 1e-6 &&
            Math.abs(state.loop.end - endS) < 1e-6;
        const phase = sameWindow ? previewPhase() : 0;

        // Entering preview: silence any full-track element playback.
        for (const key of TRACK_KEYS) {
            const el = els[key];
            if (el && !el.paused) el.pause();
        }

        state.preview = true;
        state.previewAnchor = startS;
        state.loop = { start: startS, end: endS };
        prev.buffers.processed = processedBuf || null;
        prev.buffers.removed = removedBuf || null;
        state.available.processed = !!processedBuf;
        state.available.removed = !!removedBuf;
        clearLiveFilters();

        // Cap the removed audition boost against the slice's own peak
        // so the boost can never clip the output.
        if (removedBuf) {
            prev.removedBoostDb = safeRemovedBoostDb(removedBuf);
        } else {
            prev.removedBoostDb = REMOVED_FALLBACK_BOOST_DB;
        }

        updateTabs();
        invalidateBase();
        drawFrame();
        if (prev.playing || wasElementPlaying || wasStreamPlaying) {
            previewStartSources(phase);
        } else {
            prev.phase = phase;
            syncTrimGain();
        }
        updatePlayBtn();
    }

    function exitPreview() {
        previewStopSources();
        prev.playing = false;
        prev.phase = 0;
        prev.buffers.processed = null;
        prev.buffers.removed = null;
        prev.removedBoostDb = REMOVED_BOOST_DB;
        state.preview = false;
        state.loop = null;
        clearLiveFilters();
        for (const key of ['processed', 'removed']) {
            const el = els[key];
            if (el) el.loop = false;
            state.available[key] = !!(el && el.getAttribute('src'));
        }
        if (!state.available[state.active]) state.active = 'original';
        updateTabs();
        invalidateBase();
        drawFrame();
        updatePlayBtn();
    }

    async function loadFromJob(jobId) {
        exitStream();
        exitPreview();
        setSource('processed', `/api/result/${jobId}?kind=processed`);
        setSource('removed', `/api/result/${jobId}?kind=diff`);
        updateTabs();
    }

    // ── Canvas rendering ────────────────────────────────────────────
    function cssSize() {
        const rect = canvas.getBoundingClientRect();
        return { w: Math.max(50, rect.width), h: Math.max(40, rect.height) };
    }

    function syncCanvasSize() {
        const dpr = window.devicePixelRatio || 1;
        const { w, h } = cssSize();
        const pw = Math.round(w * dpr);
        const ph = Math.round(h * dpr);
        if (canvas.width !== pw || canvas.height !== ph) {
            canvas.width = pw;
            canvas.height = ph;
            invalidateBase();
        }
    }

    function invalidateBase() {
        baseValid = false;
    }

    // The base layer starts from Original in loop/stream modes (overlaid
    // with rendered Processed/Removed slices); otherwise the active track.
    function displayKey() {
        return (state.preview || state.stream) ? 'original' : state.active;
    }

    function renderBase() {
        const w = canvas.width, h = canvas.height;
        baseLayer.width = w;
        baseLayer.height = h;
        const ctx = baseLayer.getContext('2d');
        ctx.fillStyle = C.waveBg;
        ctx.fillRect(0, 0, w, h);

        const buf = buffers.get(displayKey());
        if (!buf) { baseValid = true; specData = null; return; }

        const showSpec = state.mode === 'spectrogram' || state.mode === 'overlay';
        const showWave = state.mode === 'waveform' || state.mode === 'overlay';

        if (showSpec) {
            specData = computeSpectrogram(buf, Math.floor(w / 2), Math.floor(h / 2));
            ctx.imageSmoothingEnabled = true;
            ctx.drawImage(specData.canvas, 0, 0, w, h);
            // Shimmer band edge lines
            const band = getShimmerBand();
            ctx.strokeStyle = C.bandEdge;
            ctx.setLineDash([6, 5]);
            ctx.lineWidth = 1;
            for (const f of [band.lo, band.hi]) {
                const y = specData.yOfFreq(f) * h;
                ctx.beginPath();
                ctx.moveTo(0, y);
                ctx.lineTo(w, y);
                ctx.stroke();
            }
            ctx.setLineDash([]);
        } else {
            specData = null;
        }

        if (showWave) {
            const overlay = state.mode === 'overlay';
            const tc = TRACK_WAVE[state.active] || TRACK_WAVE.original;
            const peaks = computePeaks(buf, w);
            const mid = h / 2;
            // min/max peak fill
            ctx.fillStyle = overlay ? C.overlayTop : tc.top;
            for (let x = 0; x < w; x++) {
                const y1 = mid - peaks.max[x] * mid;
                const y2 = mid - peaks.min[x] * mid;
                ctx.fillRect(x, Math.min(y1, y2), 1, Math.max(1, Math.abs(y2 - y1)));
            }
            // RMS body overlay
            ctx.fillStyle = overlay ? C.overlayRms : tc.rms;
            for (let x = 0; x < w; x++) {
                const r = peaks.rms[x] * mid;
                ctx.fillRect(x, mid - r, 1, Math.max(1, r * 2));
            }
            // Paint buffered full-song stream slices or loop slice over Original
            // so the waveform reflects the real Processed/Removed levels.
            const dur = buf.duration;
            const paintSlice = (slice, startS, endS) => {
                if (!slice || !(dur > 0)) return;
                const x0 = Math.max(0, Math.floor((startS / dur) * w));
                const x1 = Math.min(w, Math.ceil((endS / dur) * w));
                if (x1 - x0 < 2) return;
                const sp = computePeaks(slice, x1 - x0);
                const sc = TRACK_WAVE[state.active] || tc;
                ctx.fillStyle = C.waveBg;
                ctx.fillRect(x0, 0, x1 - x0, h);
                ctx.fillStyle = overlay ? C.overlayTop : sc.top;
                for (let i = 0; i < x1 - x0; i++) {
                    const y1 = mid - sp.max[i] * mid;
                    const y2 = mid - sp.min[i] * mid;
                    ctx.fillRect(x0 + i, Math.min(y1, y2), 1, Math.max(1, Math.abs(y2 - y1)));
                }
                ctx.fillStyle = overlay ? C.overlayRms : sc.rms;
                for (let i = 0; i < x1 - x0; i++) {
                    const r = sp.rms[i] * mid;
                    ctx.fillRect(x0 + i, mid - r, 1, Math.max(1, r * 2));
                }
            };
            if (state.stream && state.active !== 'original') {
                for (const c of stream.chunks) {
                    const slice = state.active === 'processed' ? c.processedBuf : c.removedBuf;
                    paintSlice(slice, c.startS, c.endS);
                }
            } else if (state.preview && state.loop && state.active !== 'original') {
                paintSlice(prev.buffers[state.active], state.loop.start, state.loop.end);
            }
        }
        baseValid = true;
    }

    function drawFrame() {
        syncCanvasSize();
        if (!baseValid) renderBase();
        const ctx = canvas.getContext('2d');
        const w = canvas.width, h = canvas.height;
        ctx.drawImage(baseLayer, 0, 0);

        const dur = totalDuration();

        // Loop window overlay (live preview loop mode)
        if (state.loop && dur > 0) {
            const x0 = (state.loop.start / dur) * w;
            const x1 = (state.loop.end / dur) * w;
            ctx.fillStyle = C.loopFill;
            ctx.fillRect(x0, 0, x1 - x0, h);
            ctx.strokeStyle = C.loopEdge;
            ctx.lineWidth = 1.5;
            for (const x of [x0, x1]) {
                ctx.beginPath();
                ctx.moveTo(x, 0);
                ctx.lineTo(x, h);
                ctx.stroke();
            }
        }

        // Live Trim bounds overlay when auditioning Processed
        if ((state.stream || state.preview) && state.active === 'processed' && dur > 0) {
            const { inS, outS, tr } = trimBounds();
            if (tr && (inS > 0.01 || outS < dur - 0.01)) {
                ctx.fillStyle = 'rgba(11, 13, 16, 0.56)';
                if (inS > 0.01) {
                    const xi = (inS / dur) * w;
                    ctx.fillRect(0, 0, xi, h);
                    ctx.strokeStyle = 'rgba(245, 165, 36, 0.85)';
                    ctx.lineWidth = 1.5;
                    ctx.beginPath();
                    ctx.moveTo(xi, 0);
                    ctx.lineTo(xi, h);
                    ctx.stroke();
                }
                if (outS < dur - 0.01) {
                    const xo = (outS / dur) * w;
                    ctx.fillRect(xo, 0, Math.max(0, w - xo), h);
                    ctx.strokeStyle = 'rgba(245, 165, 36, 0.85)';
                    ctx.lineWidth = 1.5;
                    ctx.beginPath();
                    ctx.moveTo(xo, 0);
                    ctx.lineTo(xo, h);
                    ctx.stroke();
                }
            }
        }

        // Spectrogram left-edge frequency ruler + AI Fingerprint Shield signal lines
        if (specData && (state.mode === 'spectrogram' || state.mode === 'overlay')) {
            drawSpecOverlays(ctx, w, h);
        } else {
            aiSig.hitBoxes = [];
        }

        // Playhead
        if (dur > 0) {
            const px = (getTime() / dur) * w;
            ctx.strokeStyle = C.playhead;
            ctx.lineWidth = Math.max(1, (window.devicePixelRatio || 1));
            ctx.beginPath();
            ctx.moveTo(px, 0);
            ctx.lineTo(px, h);
            ctx.stroke();
        }
        updateTimeLabel();
    }

    function drawRoundRect(ctx, x, y, rw, rh, rad) {
        const r = Math.min(rad, rw / 2, rh / 2);
        ctx.beginPath();
        ctx.moveTo(x + r, y);
        ctx.arcTo(x + rw, y, x + rw, y + rh, r);
        ctx.arcTo(x + rw, y + rh, x, y + rh, r);
        ctx.arcTo(x, y + rh, x, y, r);
        ctx.arcTo(x, y, x + rw, y, r);
        ctx.closePath();
    }

    function drawSpecOverlays(ctx, w, h) {
        const dpr = window.devicePixelRatio || 1;
        aiSig.hitBoxes = [];

        // 1. Subtle left-edge log-frequency ruler (20k, 10k, 5k, 2k, 1k, 200)
        ctx.save();
        ctx.font = `600 ${Math.round(9.5 * dpr)}px var(--font-mono, monospace)`;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        for (const [hz, txt] of [[16000, '16k'], [10000, '10k'], [5000, '5k'], [2000, '2k'], [1000, '1k'], [250, '250']]) {
            const y = specData.yOfFreq(hz) * h;
            if (y < 10 * dpr || y > h - 8 * dpr) continue;
            ctx.fillStyle = 'rgba(0, 0, 0, 0.48)';
            ctx.fillRect(3 * dpr, y - 6 * dpr, 26 * dpr, 12 * dpr);
            ctx.fillStyle = 'rgba(226, 232, 240, 0.72)';
            ctx.fillText(txt, 5 * dpr, y);
        }
        ctx.restore();

        // 2. AI Fingerprint Shield high-pitched signal laser lines + right-edge tags
        if (!aiSig.detected || !aiSig.visible || !aiSig.list.length) return;

        const isClearedView = state.active === 'processed' && aiSig.shieldOn;
        const isRemovedView = state.active === 'removed';
        const pillH = Math.round(16 * dpr);
        const minGap = pillH + Math.round(3 * dpr);
        // Cap visible pills to the canvas height so right-edge tags NEVER overlap
        // and every clickable pill has its own clean hitbox (drag stage taller for more).
        const maxPills = Math.max(3, Math.min(10, Math.floor((h - 8 * dpr) / minGap)));
        const allMapped = aiSig.list.slice(0, 12).map((sig, idx) => ({
            sig,
            idx,
            lineY: specData.yOfFreq(Number(sig.hz) || 4000) * h,
        })).filter((it) => it.lineY >= 4 * dpr && it.lineY <= h - 4 * dpr);
        const shown = allMapped.slice(0, maxPills);
        if (aiSig.soloIdx >= 0 && !shown.some((it) => it.idx === aiSig.soloIdx)) {
            const soloItem = allMapped.find((it) => it.idx === aiSig.soloIdx);
            if (soloItem && shown.length) shown[shown.length - 1] = soloItem;
        }

        // Sort top-to-bottom (highest Hz first) for clean tag stacking
        shown.sort((a, b) => a.lineY - b.lineY);
        let prevY = 4 * dpr;
        for (const it of shown) {
            let py = Math.max(prevY, it.lineY - pillH / 2);
            if (py + pillH > h - 4 * dpr) py = h - 4 * dpr - pillH;
            it.pillY = py;
            prevY = py + minGap;
        }
        // Bottom-up push in case several clustered near bottom
        for (let i = shown.length - 2; i >= 0; i -= 1) {
            if (shown[i].pillY + minGap > shown[i + 1].pillY) {
                shown[i].pillY = Math.max(4 * dpr, shown[i + 1].pillY - minGap);
            }
        }

        ctx.save();
        ctx.font = `700 ${Math.round(10 * dpr)}px var(--font-mono, monospace)`;
        ctx.textBaseline = 'middle';

        for (const it of shown) {
            const isSolo = aiSig.soloIdx === it.idx;
            const isHover = aiSig.hoverIdx === it.idx || isSolo;
            const s = it.sig;
            const tagText = isSolo
                ? `🔊 ${s.label} · solo`
                : isClearedView
                    ? `✓ ${s.label}`
                    : isRemovedView
                        ? `${s.label} · solo`
                        : `${s.label} +${Number(s.excess_db || 0).toFixed(0)}dB`;

            const textW = ctx.measureText(tagText).width;
            const padX = Math.round(7 * dpr);
            const pillW = Math.ceil(textW + padX * 2);
            const pillX = w - pillW - Math.round(6 * dpr);
            const pillCy = it.pillY + pillH / 2;

            // Horizontal frequency guide line across spectrogram
            const lineRgb = isSolo
                ? '56, 189, 248'
                : isClearedView
                    ? '52, 211, 153'
                    : (isRemovedView ? '56, 189, 248' : '248, 113, 113');
            ctx.strokeStyle = `rgba(${lineRgb}, ${isSolo ? 0.98 : isHover ? 0.92 : (isClearedView ? 0.34 : 0.44)})`;
            ctx.lineWidth = (isSolo ? 2.2 : isHover ? 1.8 : 1.0) * dpr;
            ctx.setLineDash((isHover || isSolo) ? [] : [5 * dpr, 4 * dpr]);
            ctx.beginPath();
            ctx.moveTo(32 * dpr, it.lineY);
            ctx.lineTo(pillX - 6 * dpr, it.lineY);
            if (Math.abs(pillCy - it.lineY) > 1) {
                ctx.lineTo(pillX, pillCy);
            } else {
                ctx.lineTo(pillX, it.lineY);
            }
            ctx.stroke();
            ctx.setLineDash([]);

            // Right-edge frosted tag pill
            drawRoundRect(ctx, pillX, it.pillY, pillW, pillH, 5 * dpr);
            ctx.fillStyle = isSolo
                ? 'rgba(56, 189, 248, 0.32)'
                : isHover
                    ? `rgba(${lineRgb}, 0.28)`
                    : 'rgba(10, 14, 22, 0.84)';
            ctx.fill();
            ctx.strokeStyle = `rgba(${lineRgb}, ${isSolo ? 1.0 : isHover ? 0.95 : 0.58})`;
            ctx.lineWidth = (isSolo ? 1.4 : 1) * dpr;
            ctx.stroke();

            ctx.fillStyle = isSolo ? '#ffffff' : (isClearedView ? '#a7f3d0' : (isRemovedView ? '#bae6fd' : '#fecaca'));
            ctx.textAlign = 'left';
            ctx.fillText(tagText, pillX + padX, pillCy + 0.5 * dpr);

            aiSig.hitBoxes.push({
                x: pillX, y: it.pillY, w: pillW, h: pillH,
                lineY: it.lineY, idx: it.idx, sig: s,
            });
        }

        // Hover detail banner right above the hovered signal line
        const hov = shown.find((it) => it.idx === aiSig.hoverIdx);
        if (hov) {
            const s = hov.sig;
            const status = isClearedView
                ? '✓ Cleared by AI Fingerprint Shield'
                : `+${Number(s.excess_db || 0).toFixed(1)} dB · ${s.channel || 'Mid+Side'} · ${s.kind_label || 'AI signal'}`;
            const hint = onInspectAiSignal ? ' · Click tag to solo' : '';
            const tip = `${s.label} — ${status}${hint}`;
            ctx.font = `600 ${Math.round(10.5 * dpr)}px var(--font-sans, Inter, sans-serif)`;
            const tw = ctx.measureText(tip).width + 16 * dpr;
            const th = 20 * dpr;
            const tx = Math.max(36 * dpr, Math.min(w - tw - 120 * dpr, w * 0.42 - tw / 2));
            const ty = hov.lineY > th + 10 * dpr ? hov.lineY - th - 5 * dpr : hov.lineY + 6 * dpr;
            drawRoundRect(ctx, tx, ty, tw, th, 6 * dpr);
            ctx.fillStyle = 'rgba(10, 14, 24, 0.92)';
            ctx.fill();
            ctx.strokeStyle = isClearedView ? 'rgba(52, 211, 153, 0.7)' : 'rgba(248, 113, 113, 0.75)';
            ctx.lineWidth = 1 * dpr;
            ctx.stroke();
            ctx.fillStyle = '#f8fafc';
            ctx.textAlign = 'left';
            ctx.fillText(tip, tx + 8 * dpr, ty + th / 2 + 0.5 * dpr);
        }
        ctx.restore();
    }

    // ── Live meters ─────────────────────────────────────────────────
    const freqDb = new Float32Array(1024);
    const timeData = new Float32Array(2048);
    let specCols = null;            // display spectrum, one value per 2 px

    function drawLiveMeters() {
        if (!analyser || !spectrumCanvas) return;
        const dpr = window.devicePixelRatio || 1;
        const rect = spectrumCanvas.getBoundingClientRect();
        const w = Math.round(rect.width * dpr);
        const h = Math.round(rect.height * dpr);
        if (w < 8 || h < 8) return;
        if (spectrumCanvas.width !== w || spectrumCanvas.height !== h) {
            spectrumCanvas.width = w;
            spectrumCanvas.height = h;
        }
        const ctx = spectrumCanvas.getContext('2d');
        analyser.getFloatFrequencyData(freqDb);
        ctx.clearRect(0, 0, w, h);

        const sr = audioCtx ? audioCtx.sampleRate : 48000;
        const nyq = sr / 2;
        // Fixed axis (not Nyquist) so labels stay put across sample rates.
        const fMin = 40;
        const fMax = Math.min(20000, nyq);
        const nBins = analyser.frequencyBinCount;
        // Reserve a right-hand gutter for the dB labels and a bottom strip
        // for the frequency labels, so the trace never runs through text.
        const gutterR = 26 * dpr;
        const gutterB = 13 * dpr;
        const plotW = w - gutterR;
        const plotH = h - gutterB;

        const xOfFreq = (f) => {
            const frac = Math.log(Math.max(fMin, Math.min(fMax, f)) / fMin) /
                         Math.log(fMax / fMin);
            return frac * plotW;
        };
        const yOfDb = (db) => {
            const t = (db - SPEC_DB_TOP) / (SPEC_DB_BOTTOM - SPEC_DB_TOP);
            return Math.max(0, Math.min(plotH, t * plotH));
        };

        // Frequency gridlines + labels (drawn first so the trace sits on top)
        const ticks = [
            [100, '100'], [500, '500'], [1000, '1k'], [2000, '2k'],
            [5000, '5k'], [10000, '10k'], [20000, '20k'],
        ];
        ctx.font = `500 ${9 * dpr}px system-ui, sans-serif`;
        ctx.textBaseline = 'bottom';
        for (const [f, text] of ticks) {
            if (f > fMax) continue;
            const x = xOfFreq(f);
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(x, 0);
            ctx.lineTo(x, plotH);
            ctx.stroke();
            ctx.fillStyle = 'rgba(255, 255, 255, 0.45)';
            const isLast = f >= fMax;
            ctx.textAlign = isLast ? 'right' : 'left';
            const pad = 3 * dpr;
            ctx.fillText(text, isLast ? x - pad : x + pad, h - 2 * dpr);
        }
        // dB gridlines + labels in the right gutter. The scale is dBFS for
        // a sine, after the 4.5 dB/oct display tilt (see SPEC_TILT_DB_PER_OCT).
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        for (let db = SPEC_DB_TOP - SPEC_GRID_STEP_DB; db > SPEC_DB_BOTTOM;
             db -= SPEC_GRID_STEP_DB) {
            const y = yOfDb(db);
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.07)';
            ctx.beginPath();
            ctx.moveTo(0, y);
            ctx.lineTo(plotW, y);
            ctx.stroke();
            ctx.fillStyle = 'rgba(255, 255, 255, 0.38)';
            ctx.fillText(String(db), plotW + 4 * dpr, y);
        }

        // Shimmer band shading (log-frequency x-axis)
        const band = getShimmerBand();
        ctx.fillStyle = C.bandFill;
        ctx.fillRect(xOfFreq(band.lo), 0, xOfFreq(band.hi) - xOfFreq(band.lo), plotH);
        ctx.strokeStyle = C.bandEdge;
        ctx.lineWidth = 1;
        for (const f of [band.lo, band.hi]) {
            const x = xOfFreq(f);
            ctx.beginPath();
            ctx.moveTo(x, 0);
            ctx.lineTo(x, plotH);
            ctx.stroke();
        }

        // Display spectrum: one calibrated, tilted dB value per 2 px column.
        const nCols = Math.max(2, Math.floor(plotW / 2));
        if (!specCols || specCols.length !== nCols) specCols = new Float32Array(nCols);
        for (let c = 0; c < nCols; c++) {
            const frac = (c * 2) / plotW;
            const f = fMin * Math.pow(fMax / fMin, frac);
            const bin = Math.min(nBins - 1, Math.round((f / nyq) * (nBins - 1)));
            let db = freqDb[bin];
            if (!Number.isFinite(db)) db = SPEC_DB_BOTTOM - 20;
            db += SPEC_CAL_DB + SPEC_TILT_DB_PER_OCT * Math.log2(f / 1000);
            specCols[c] = Math.max(SPEC_DB_BOTTOM - 6, Math.min(SPEC_DB_TOP + 6, db));
        }
        // Keep a smoothed copy per track so the other A/B side can be
        // drawn as a ghost behind the live trace.
        let g = ghost[state.active];
        if (!g || g.length !== nCols) {
            g = Float32Array.from(specCols);
            ghost[state.active] = g;
        } else {
            for (let c = 0; c < nCols; c++) g[c] += (specCols[c] - g[c]) * GHOST_EMA;
        }
        const ghostKey = state.active === 'original' ? 'processed' : 'original';
        const gh = ghost[ghostKey];
        if (gh && gh.length === nCols) {
            ctx.beginPath();
            for (let c = 0; c < nCols; c++) {
                const y = yOfDb(gh[c]);
                if (c === 0) ctx.moveTo(0, y); else ctx.lineTo(c * 2, y);
            }
            ctx.setLineDash([4 * dpr, 3 * dpr]);
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.34)';
            ctx.lineWidth = 1 * dpr;
            ctx.stroke();
            ctx.setLineDash([]);
        }

        // Log-frequency line spectrum — thin bright gradient line with a
        // translucent filled body (blue/teal -> green/yellow -> pink).
        ctx.beginPath();
        for (let c = 0; c < nCols; c++) {
            const y = yOfDb(specCols[c]);
            if (c === 0) ctx.moveTo(0, y); else ctx.lineTo(c * 2, y);
        }
        const grad = ctx.createLinearGradient(0, 0, plotW, 0);
        grad.addColorStop(0.0, '#38bdf8');
        grad.addColorStop(0.3, '#2dd4bf');
        grad.addColorStop(0.55, '#a3e635');
        grad.addColorStop(0.75, '#facc15');
        grad.addColorStop(1.0, '#f472b6');
        ctx.strokeStyle = grad;
        ctx.lineWidth = 1.5 * dpr;
        ctx.stroke();
        // Fill under the line
        ctx.lineTo(plotW, plotH);
        ctx.lineTo(0, plotH);
        ctx.closePath();
        const bodyGrad = ctx.createLinearGradient(0, 0, 0, plotH);
        bodyGrad.addColorStop(0, 'rgba(140, 110, 250, 0.28)');
        bodyGrad.addColorStop(1, 'rgba(140, 110, 250, 0.06)');
        ctx.fillStyle = bodyGrad;
        ctx.fill();

        // Status label, top-left; ghost key, top-right.
        const statusText = {
            original: 'BEFORE · SOURCE',
            processed: 'AFTER · SHIMMER',
            removed: 'REMOVED · SIGNAL — boosted for monitoring',
        }[state.active] || '';
        ctx.font = `600 ${10 * dpr}px system-ui, sans-serif`;
        ctx.textBaseline = 'top';
        if (statusText) {
            ctx.textAlign = 'left';
            ctx.fillStyle = 'rgba(255, 255, 255, 0.55)';
            ctx.fillText(statusText, 8 * dpr, 6 * dpr);
        }
        if (gh && gh.length === nCols) {
            ctx.textAlign = 'right';
            ctx.fillStyle = 'rgba(255, 255, 255, 0.4)';
            const ghostLabel = ghostKey === 'original' ? 'dashed: Original' : 'dashed: Processed';
            ctx.fillText(ghostLabel, plotW - 8 * dpr, 6 * dpr);
        }
        ctx.textAlign = 'left';

        drawLoudnessStrip();
    }

    // Momentary loudness (BS.1770 K-weighting, 400 ms) of what is playing,
    // on the same LUFS scale as the strip's target marker.
    function drawLoudnessStrip() {
        if (!lufsFillEl || !kAnalysers || !audioCtx) return;
        let ms = 0;
        for (const tap of kAnalysers) {
            tap.getFloatTimeDomainData(timeData);
            let acc = 0;
            for (let i = 0; i < timeData.length; i++) acc += timeData[i] * timeData[i];
            ms += acc / timeData.length;
        }
        const now = audioCtx.currentTime;
        loud.window.push({ t: now, ms });
        while (loud.window.length && now - loud.window[0].t > LUFS_MOMENTARY_S) {
            loud.window.shift();
        }
        let sum = 0;
        for (const s of loud.window) sum += s.ms;
        const mean = loud.window.length ? sum / loud.window.length : 0;
        let lufs = -0.691 + 10 * Math.log10(mean + 1e-12);
        // A mono file is up-mixed to two identical channels on the way to
        // the taps, which doubles the power; the standard counts it once.
        const buf = buffers.get((state.preview || state.stream) ? 'original' : state.active);
        if (buf && buf.numberOfChannels === 1) lufs -= 3.01;
        const span = LUFS_STRIP_MAX - LUFS_STRIP_MIN;
        const pct = Math.max(0, Math.min(100, ((lufs - LUFS_STRIP_MIN) / span) * 100));
        lufsFillEl.style.width = `${pct}%`;
        const hasTarget = Number.isFinite(state.targetLufs);
        if (lufsTargetEl) {
            lufsTargetEl.hidden = !hasTarget;
            if (hasTarget) {
                const tPct = Math.max(0, Math.min(100,
                    ((state.targetLufs - LUFS_STRIP_MIN) / span) * 100));
                lufsTargetEl.style.left = `${tPct}%`;
            }
        }
        const host = lufsFillEl.parentElement;
        if (host && Number.isFinite(lufs) && lufs > LUFS_STRIP_MIN - 20) {
            host.title = `Momentary loudness ${lufs.toFixed(1)} LUFS`
                + (hasTarget ? ` · white line = target ${state.targetLufs} LUFS` : '');
        }
    }

    // ── Animation loop ──────────────────────────────────────────────
    function tick() {
        // Real-time post-limiter Trim & Fades + full-song stream boundary handling
        if (state.stream && stream.playing) {
            syncTrimGain();
            const curT = streamTime();
            const dur = totalDuration();
            const { outS } = trimBounds();
            const stopAt = (state.active === 'processed' && outS > 0) ? outS : dur;
            if (stopAt > 0 && curT >= stopAt - 0.008) {
                streamStopSources(0.005);
                stream.playing = false;
                stream.waiting = false;
                stream.pos = stopAt;
            } else if (state.active !== 'original' && curT >= stream.scheduledUntil - 0.05 && curT < stopAt - 0.06) {
                streamScheduleNext();
                if (curT >= stream.scheduledUntil - 0.04) {
                    streamStopSources(0.015);
                    stream.pos = curT;
                    stream.playing = false;
                    stream.waiting = true;
                    if (onNeedStreamChunk) onNeedStreamChunk(curT);
                }
            }
        } else if (state.preview && prev.playing) {
            syncTrimGain();
        }

        drawFrame();
        const playing = isPlaying();
        if (metersHost) metersHost.hidden = !playing;
        if (playing) drawLiveMeters();
        updatePlayBtn();
        if (playing && !document.hidden) {
            state.rafId = requestAnimationFrame(tick);
        } else {
            state.rafId = null;
        }
    }

    function kickLoop() {
        if (state.rafId == null) state.rafId = requestAnimationFrame(tick);
    }

    // ── Events ──────────────────────────────────────────────────────
    for (const key of TRACK_KEYS) {
        const el = els[key];
        if (!el) continue;
        el.addEventListener('play', () => {
            // Preview / full-song stream plays through Web Audio, not elements.
            if (state.preview || state.stream) { el.pause(); return; }
            // Never allow two elements at once.
            for (const k2 of TRACK_KEYS) {
                if (k2 !== key && els[k2] && !els[k2].paused) els[k2].pause();
            }
            state.active = key;
            updateTabs();
            invalidateBase();
            kickLoop();
        });
        el.addEventListener('pause', () => { updatePlayBtn(); drawFrame(); });
        el.addEventListener('ended', () => { updatePlayBtn(); drawFrame(); });
        el.addEventListener('loadedmetadata', () => { updateTimeLabel(); });
    }

    function hitTestAiTag(clientX, clientY) {
        if (!aiSig.hitBoxes.length) return null;
        const rect = canvas.getBoundingClientRect();
        const dpr = window.devicePixelRatio || 1;
        const x = (clientX - rect.left) * dpr;
        const y = (clientY - rect.top) * dpr;
        // Direct hit on right-edge pill tag
        for (const box of aiSig.hitBoxes) {
            if (x >= box.x - 4 * dpr && x <= box.x + box.w + 4 * dpr
                && y >= box.y - 2 * dpr && y <= box.y + box.h + 2 * dpr) {
                return { box, onTag: true };
            }
        }
        // Soft hover near a horizontal line (only for highlighting, never blocks seek)
        let nearest = null;
        let bestD = 7 * dpr;
        for (const box of aiSig.hitBoxes) {
            const d = Math.abs(y - box.lineY);
            if (d < bestD) { bestD = d; nearest = box; }
        }
        return nearest ? { box: nearest, onTag: false } : null;
    }

    canvas.addEventListener('mousemove', (ev) => {
        if (!specData || !aiSig.detected || !aiSig.visible) return;
        const hit = hitTestAiTag(ev.clientX, ev.clientY);
        const nextIdx = hit ? hit.box.idx : -1;
        canvas.style.cursor = (hit && hit.onTag && onInspectAiSignal) ? 'pointer' : '';
        if (nextIdx !== aiSig.hoverIdx) {
            aiSig.hoverIdx = nextIdx;
            drawFrame();
        }
    });

    canvas.addEventListener('mouseleave', () => {
        canvas.style.cursor = '';
        if (aiSig.hoverIdx !== -1) {
            aiSig.hoverIdx = -1;
            drawFrame();
        }
    });

    canvas.addEventListener('click', (ev) => {
        if (specData && aiSig.detected && aiSig.visible) {
            const hit = hitTestAiTag(ev.clientX, ev.clientY);
            if (hit && hit.onTag && onInspectAiSignal) {
                onInspectAiSignal(hit.box.sig);
                return;
            }
        }
        const rect = canvas.getBoundingClientRect();
        const frac = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
        const dur = totalDuration();
        if (dur <= 0) return;
        const targetS = frac * dur;
        seekFullTime(targetS);
        drawFrame();
        document.dispatchEvent(new CustomEvent('shimmer:timeline-seek', { detail: { timeS: targetS } }));
    });

    if (playBtn) playBtn.addEventListener('click', toggle);

    // The canvas height follows the mode (CSS): the waveform is a
    // navigation strip and stays short; the spectrogram modes keep the
    // full height because their vertical resolution is the point.
    function applyModeClass() {
        canvas.classList.toggle('mode-waveform', state.mode === 'waveform');
        canvas.classList.toggle('mode-spectrogram', state.mode !== 'waveform');
    }

    function setMode(mode) {
        state.mode = ['spectrogram', 'overlay'].includes(mode) ? mode : 'waveform';
        if (modeWaveBtn) modeWaveBtn.classList.toggle('active', state.mode === 'waveform');
        if (modeOverlayBtn) modeOverlayBtn.classList.toggle('active', state.mode === 'overlay');
        if (modeSpecBtn) modeSpecBtn.classList.toggle('active', state.mode === 'spectrogram');
        applyModeClass();
        invalidateBase();
        drawFrame();
    }
    if (modeWaveBtn) modeWaveBtn.addEventListener('click', () => setMode('waveform'));
    if (modeOverlayBtn) modeOverlayBtn.addEventListener('click', () => setMode('overlay'));
    if (modeSpecBtn) modeSpecBtn.addEventListener('click', () => setMode('spectrogram'));

    function attachKeyboard() {
        document.addEventListener('keydown', (ev) => {
            const tag = (ev.target && ev.target.tagName || '').toLowerCase();
            if (['input', 'select', 'textarea', 'button'].includes(tag)) return;
            // These shortcuts drive the Single File player only; without
            // this guard they control the hidden player from other tabs
            // (phantom playback on the Remix tab).
            const singleTab = document.getElementById('tab-single');
            if (singleTab && !singleTab.classList.contains('active')) return;
            if (ev.code === 'Space') {
                ev.preventDefault();
                toggle();
            } else if (ev.key === '1') {
                setTrack('original');
            } else if (ev.key === '2') {
                setTrack('processed');
            } else if (ev.key === '3') {
                setTrack('removed');
            } else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight') {
                ev.preventDefault();
                const dt = ev.key === 'ArrowLeft' ? -5 : 5;
                seekFullTime(getTime() + dt);
                drawFrame();
            }
        });
    }

    const resizeObserver = new ResizeObserver(() => drawFrame());
    resizeObserver.observe(canvas);
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden && isPlaying()) kickLoop();
    });

    updateTabs();
    updatePlayBtn();
    applyModeClass();
    drawFrame();

    return {
        setSource,
        setTrack,
        setMode,
        // Seek on the shared timeline (unlocked in full-song stream & re-anchors in loop mode).
        seek(t) { seekFullTime(t); drawFrame(); },
        skip(dt) { seekFullTime(getTime() + dt); drawFrame(); },
        toStart() {
            const { inS } = trimBounds();
            if (state.preview && state.loop) {
                seekFullTime(state.loop.start);
            } else if (state.stream && state.active === 'processed' && inS > 0.01) {
                seekFullTime(inS);
            } else {
                seekFullTime(0);
            }
            drawFrame();
        },
        get duration() { return totalDuration(); },
        setPreviewBuffers,
        decodeAudio,
        exitPreview,
        enterStream,
        addStreamChunk,
        clearStreamWaiting,
        exitStream,
        bufferedRanges,
        syncTrimGain,
        setLiveTiltDelta,
        setLiveEqDelta,
        clearLiveFilters,
        isStreaming: () => state.stream,
        streamEpoch: () => stream.epoch,
        hasTrack: (key) => !!state.available[key],
        isStreamWaiting: () => !!(state.stream && stream.waiting),
        isPreviewing: () => state.preview,
        isPlaying,
        loadFromJob,
        play,
        pause,
        toggle,
        attachKeyboard,
        getTime,
        redraw: drawFrame,
        setLoopRegion(start, end) {
            state.loop = { start, end };
            drawFrame();
        },
        clearLoopRegion() {
            state.loop = null;
            drawFrame();
        },
        setTargetLufs(v) { state.targetLufs = v; },
        setAiSignals({ detected = false, shieldOn = true, signals = [] } = {}) {
            aiSig.detected = !!detected;
            aiSig.shieldOn = !!shieldOn;
            aiSig.list = Array.isArray(signals) ? signals : [];
            aiSig.hoverIdx = -1;
            aiSig.soloIdx = -1;
            drawFrame();
        },
        setActiveSoloIdx(idx) {
            aiSig.soloIdx = (typeof idx === 'number' && idx >= 0) ? idx : -1;
            drawFrame();
        },
        setExternalPlayhead(t) {
            const dur = totalDuration();
            const clamped = dur > 0 ? Math.max(0, Math.min(dur, Number(t) || 0)) : Math.max(0, Number(t) || 0);
            if (state.stream) {
                stream.pos = clamped;
            } else if (state.preview && state.loop) {
                prev.phase = Math.max(0, Math.min(prev.loopLen || (state.loop.end - state.loop.start), clamped - state.loop.start));
            } else {
                const el = activeEl();
                if (el && Number.isFinite(el.duration) && el.duration > 0) {
                    el.currentTime = Math.min(el.duration, clamped);
                }
            }
            drawFrame();
        },
        setShowAiSignals(on) {
            aiSig.visible = !!on;
            aiSig.hoverIdx = -1;
            drawFrame();
        },
        getShowAiSignals: () => aiSig.visible,
        getMode: () => state.mode,
        setLoudnessMatch(enabled, gainDbByKey = {}) {
            state.matchEnabled = !!enabled;
            Object.assign(state.gainDb, gainDbByKey);
            applyVolume();
        },
        resetTracks() {
            setSource('processed', null);
            setSource('removed', null);
            exitStream();
            exitPreview();
            clearLiveFilters();
            state.active = 'original';
            updateTabs();
            invalidateBase();
            drawFrame();
        },
        get activeTrack() { return state.active; },
    };
}
