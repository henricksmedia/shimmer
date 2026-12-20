// eq.js — Parametric EQ panel: interactive response-curve canvas + band
// controls. Mirrors eq.py exactly: RBJ biquads designed at half gain and
// applied zero-phase (forward+backward), so the drawn curve — 2x the
// designed magnitude response — is precisely what the server applies.
//
// Interactions on the canvas:
//   drag node        move band (frequency / gain)
//   scroll on node   adjust Q (bandwidth)
//   double-click     empty space: add a bell · on a node: delete it
//   click            select a band (numeric row below edits the selection)

const FREQ_MIN = 20;
const FREQ_MAX = 20000;
const GAIN_LIMIT = 18;      // hard clamp, mirrors eq.py
const DB_RANGE = 18;        // vertical display range (±)
const Q_MIN = 0.1;
const Q_MAX = 18;
const MAX_BANDS = 12;

export const EQ_TYPES = [
    { key: 'bell',       label: 'Bell',       hasGain: true  },
    { key: 'low_shelf',  label: 'Low shelf',  hasGain: true  },
    { key: 'high_shelf', label: 'High shelf', hasGain: true  },
    { key: 'highpass',   label: 'High-pass',  hasGain: false },
    { key: 'lowpass',    label: 'Low-pass',   hasGain: false },
    { key: 'notch',      label: 'Notch',      hasGain: false },
];
const TYPE_BY_KEY = new Map(EQ_TYPES.map(t => [t.key, t]));

const BAND_COLORS = [
    '#f5a524', '#38bdf8', '#2dd4bf', '#a78bfa',
    '#f472b6', '#4ade80', '#fb923c', '#60a5fa',
];

const CUSTOM_PRESETS_KEY = 'shimmer.customEqPresets.v1';

// One-click starting points at mastering scale: tonal moves of 0.75 to 1.8 dB
// with broad Q, corrective cuts a little narrower. Every band stays editable.
// `needsCutoffHz` greys a preset out when the render's bandwidth stops below it
// (a top-end lift on a 16 kHz render lifts nothing but noise).
const EQ_PRESETS = [
    // ── Vocals & Clarity (most requested — right at the top!) ───────────
    { key: 'vocal', group: 'Vocals & Clarity', label: 'Brighter, clearer vocals',
      plain: 'Brings lead vocals forward with crisp sparkle',
      specs: '−1.5 dB @ 300 Hz, +1.5 dB @ 3 kHz, +0.8 dB air', bands: [
        { type: 'bell',       freq_hz: 300,   gain_db: -1.5, q: 1.0 },
        { type: 'bell',       freq_hz: 3000,  gain_db: 1.5,  q: 0.9 },
        { type: 'high_shelf', freq_hz: 10000, gain_db: 0.8,  q: 0.707 },
    ]},
    { key: 'presence', group: 'Vocals & Clarity', label: 'Vocal forward (no extra hiss)',
      plain: 'Pushes voice & leads up front without lifting treble fizz',
      specs: '+1.5 dB @ 3 kHz, Q 0.9', bands: [
        { type: 'bell', freq_hz: 3000, gain_db: 1.5, q: 0.9 },
    ]},
    { key: 'openmids', group: 'Vocals & Clarity', label: 'Fuller vocals & mids',
      plain: 'Fills in thin, hollow, or scooped vocals and instruments',
      specs: '+1 dB @ 1.5 kHz, Q 0.8', bands: [
        { type: 'bell', freq_hz: 1500, gain_db: 1.0, q: 0.8 },
    ]},
    { key: 'air', group: 'Vocals & Clarity', label: 'Silky top-end air',
      plain: 'Adds open studio sparkle on vocals and cymbals',
      specs: '+1 dB high shelf @ 10 kHz', needsCutoffHz: 12000, bands: [
        { type: 'high_shelf', freq_hz: 10000, gain_db: 1.0, q: 0.707 },
    ]},
    // ── Fix a Problem (Corrective) ──────────────────────────────────────
    { key: 'demud', group: 'Fix a Problem (Corrective)', label: 'Clear muddy sound (De-mud)',
      plain: 'Lifts the blanket off a cloudy, thick mix',
      specs: '−2 dB @ 300 Hz, Q 1.0', bands: [
        { type: 'bell', freq_hz: 300, gain_db: -2.0, q: 1.0 },
    ]},
    { key: 'deharsh', group: 'Fix a Problem (Corrective)', label: 'Ease harsh, piercing mids (De-harsh)',
      plain: 'Reduces ear fatigue on sharp vocals or guitars',
      specs: '−1.5 dB @ 3 kHz, Q 1.3', bands: [
        { type: 'bell', freq_hz: 3000, gain_db: -1.5, q: 1.3 },
    ]},
    { key: 'smooth', group: 'Fix a Problem (Corrective)', label: 'Smooth sharp or fizzy highs',
      plain: 'Softens brittle cymbals and digital top-end sizzle',
      specs: '−1.5 dB @ 5.5 kHz, −0.5 dB @ 10 kHz', bands: [
        { type: 'bell',       freq_hz: 5500,  gain_db: -1.5, q: 1.0 },
        { type: 'high_shelf', freq_hz: 10000, gain_db: -0.5, q: 0.707 },
    ]},
    { key: 'box', group: 'Fix a Problem (Corrective)', label: 'Remove boxy, hollow mids (Box cut)',
      plain: 'Cleans up cardboard-like midrange clutter',
      specs: '−1.5 dB @ 450 Hz, Q 1.2', bands: [
        { type: 'bell', freq_hz: 450, gain_db: -1.5, q: 1.2 },
    ]},
    { key: 'tighten', group: 'Fix a Problem (Corrective)', label: 'Tighten boomy bass',
      plain: 'Cleans up loose, boomy low end',
      specs: 'HPF 28 Hz, −1.5 dB @ 65 Hz, −1 dB @ 130 Hz', bands: [
        { type: 'highpass',  freq_hz: 28,  gain_db: 0,    q: 0.707 },
        { type: 'bell',      freq_hz: 65,  gain_db: -1.5, q: 0.9 },
        { type: 'low_shelf', freq_hz: 130, gain_db: -1.0, q: 0.707 },
    ]},
    { key: 'sub_headroom', group: 'Fix a Problem (Corrective)', label: 'More loudness headroom (Sub cut)',
      plain: 'Cuts deep rumble below hearing so the limiter stays punchier',
      specs: 'HPF 35 Hz', bands: [
        { type: 'highpass', freq_hz: 35, gain_db: 0, q: 0.707 },
    ]},
    { key: 'rumble', group: 'Fix a Problem (Corrective)', label: 'Clean sub-rumble (Rumble cut)',
      plain: 'Removes inaudible low rumble and DC offset',
      specs: 'HPF 28 Hz', bands: [
        { type: 'highpass', freq_hz: 28, gain_db: 0, q: 0.707 },
    ]},
    // ── Shape Overall Sound (Mastering) ─────────────────────────────────
    { key: 'clean_balance', group: 'Shape Overall Sound (Mastering)', label: 'All-around polish (Clean & balance)',
      plain: 'Tighter bass, cleaner mids, and smoother highs',
      specs: 'HPF 30 Hz, +1 dB @ 100 Hz, −1.8 dB @ 300 Hz, −0.8 dB @ 5.5 kHz', bands: [
        { type: 'highpass', freq_hz: 30,   gain_db: 0,    q: 0.707 },
        { type: 'bell',     freq_hz: 100,  gain_db: 1.0,  q: 0.9 },
        { type: 'bell',     freq_hz: 300,  gain_db: -1.8, q: 1.1 },
        { type: 'bell',     freq_hz: 5500, gain_db: -0.8, q: 1.0 },
    ]},
    { key: 'pultec_punch', group: 'Shape Overall Sound (Mastering)', label: 'Punchier kick & bass (Pultec)',
      plain: 'Adds tight low-end weight without sounding muddy',
      specs: 'HPF 30 Hz, +1.5 dB @ 65 Hz, −1.5 dB @ 180 Hz', bands: [
        { type: 'highpass', freq_hz: 30,  gain_db: 0,    q: 0.707 },
        { type: 'bell',     freq_hz: 65,  gain_db: 1.5,  q: 0.9 },
        { type: 'bell',     freq_hz: 180, gain_db: -1.5, q: 1.1 },
    ]},
    { key: 'smile', group: 'Shape Overall Sound (Mastering)', label: 'Modern full & bright (Smile curve)',
      plain: 'Deeper bass, cleaner mids, and crisp top end',
      specs: 'HPF 30 Hz, +1 dB @ 90 Hz, −1.2 dB @ 320 Hz, +1 dB @ 10 kHz', needsCutoffHz: 12000, bands: [
        { type: 'highpass',   freq_hz: 30,    gain_db: 0,    q: 0.707 },
        { type: 'low_shelf',  freq_hz: 90,    gain_db: 1.0,  q: 0.707 },
        { type: 'bell',       freq_hz: 320,   gain_db: -1.2, q: 0.9 },
        { type: 'high_shelf', freq_hz: 10000, gain_db: 1.0,  q: 0.707 },
    ]},
    { key: 'warmth', group: 'Shape Overall Sound (Mastering)', label: 'Warmer, rounder sound (Warmth)',
      plain: 'Adds rich low body and softens sharp highs',
      specs: '+1 dB shelf @ 120 Hz, −1 dB shelf @ 8 kHz', bands: [
        { type: 'low_shelf',  freq_hz: 120,  gain_db: 1.0,  q: 0.707 },
        { type: 'high_shelf', freq_hz: 8000, gain_db: -1.0, q: 0.707 },
    ]},
    { key: 'tilt_bright', group: 'Shape Overall Sound (Mastering)', label: 'Slightly brighter overall (Tilt brighter)',
      plain: 'Gently lifts highs and trims lows across the whole mix',
      specs: '−0.75 dB lows, +0.75 dB highs (1 kHz pivot)', bands: [
        { type: 'low_shelf',  freq_hz: 250,  gain_db: -0.75, q: 0.5 },
        { type: 'high_shelf', freq_hz: 4000, gain_db: 0.75,  q: 0.5 },
    ]},
    { key: 'tilt_dark', group: 'Shape Overall Sound (Mastering)', label: 'Slightly warmer overall (Tilt darker)',
      plain: 'Gently lifts lows and softens highs across the whole mix',
      specs: '+0.75 dB lows, −0.75 dB highs (1 kHz pivot)', bands: [
        { type: 'low_shelf',  freq_hz: 250,  gain_db: 0.75,  q: 0.5 },
        { type: 'high_shelf', freq_hz: 4000, gain_db: -0.75, q: 0.5 },
    ]},
    // ── By Genre ────────────────────────────────────────────────────────
    { key: 'genre_pop', group: 'By Genre', label: 'Pop',
      plain: 'Clean lows, forward vocals, and radio-ready sparkle',
      specs: 'HPF 30 Hz, +0.8 dB @ 90 Hz, −1 dB @ 300 Hz, +1 dB @ 3.2 kHz, +1 dB air', needsCutoffHz: 12000, bands: [
        { type: 'highpass',   freq_hz: 30,    gain_db: 0,    q: 0.707 },
        { type: 'bell',       freq_hz: 90,    gain_db: 0.8,  q: 0.9 },
        { type: 'bell',       freq_hz: 300,   gain_db: -1.0, q: 1.0 },
        { type: 'bell',       freq_hz: 3200,  gain_db: 1.0,  q: 0.9 },
        { type: 'high_shelf', freq_hz: 10000, gain_db: 1.0,  q: 0.707 },
    ]},
    { key: 'genre_hiphop', group: 'By Genre', label: 'Hip-Hop / 808',
      plain: 'Deep 808 sub weight, clean mud, and crisp vocals',
      specs: 'HPF 26 Hz, +1.5 dB @ 52 Hz, −1.5 dB @ 250 Hz, +0.8 dB @ 3.5 kHz', bands: [
        { type: 'highpass', freq_hz: 26,   gain_db: 0,    q: 0.707 },
        { type: 'bell',     freq_hz: 52,   gain_db: 1.5,  q: 0.9 },
        { type: 'bell',     freq_hz: 250,  gain_db: -1.5, q: 1.0 },
        { type: 'bell',     freq_hz: 3500, gain_db: 0.8,  q: 1.0 },
    ]},
    { key: 'genre_edm', group: 'By Genre', label: 'EDM / Club',
      plain: 'Big tight bass, scooped mud, and bright club top end',
      specs: 'HPF 32 Hz, +1.5 dB @ 75 Hz, −1.5 dB @ 300 Hz, +1.2 dB @ 10 kHz', needsCutoffHz: 12000, bands: [
        { type: 'highpass',   freq_hz: 32,    gain_db: 0,    q: 0.707 },
        { type: 'low_shelf',  freq_hz: 75,    gain_db: 1.5,  q: 0.707 },
        { type: 'bell',       freq_hz: 300,   gain_db: -1.5, q: 1.0 },
        { type: 'high_shelf', freq_hz: 10000, gain_db: 1.2,  q: 0.707 },
    ]},
    { key: 'genre_rock', group: 'By Genre', label: 'Rock / Guitars',
      plain: 'Punchy drums, clean low-mids, and crisp guitar & vocal bite',
      specs: 'HPF 32 Hz, +1 dB @ 110 Hz, −1.2 dB @ 400 Hz, +1.2 dB @ 2.8 kHz', bands: [
        { type: 'highpass', freq_hz: 32,   gain_db: 0,    q: 0.707 },
        { type: 'bell',     freq_hz: 110,  gain_db: 1.0,  q: 0.9 },
        { type: 'bell',     freq_hz: 400,  gain_db: -1.2, q: 1.0 },
        { type: 'bell',     freq_hz: 2800, gain_db: 1.2,  q: 0.9 },
    ]},
    { key: 'genre_acoustic', group: 'By Genre', label: 'Acoustic / Folk',
      plain: 'Clean lows, warm open mids, and natural shimmer',
      specs: 'HPF 35 Hz, −1 dB @ 280 Hz, +1 dB @ 1.6 kHz, +0.8 dB @ 10 kHz', needsCutoffHz: 12000, bands: [
        { type: 'highpass',   freq_hz: 35,    gain_db: 0,    q: 0.707 },
        { type: 'bell',       freq_hz: 280,   gain_db: -1.0, q: 1.0 },
        { type: 'bell',       freq_hz: 1600,  gain_db: 1.0,  q: 0.8 },
        { type: 'high_shelf', freq_hz: 10000, gain_db: 0.8,  q: 0.707 },
    ]},
    { key: 'genre_tape', group: 'By Genre', label: 'Vintage Tape',
      plain: 'Warm analog body with smooth, rolled-off vintage highs',
      specs: 'HPF 32 Hz, +1 dB @ 130 Hz, −1.2 dB @ 9 kHz, LPF 15 kHz', bands: [
        { type: 'highpass',   freq_hz: 32,    gain_db: 0,    q: 0.707 },
        { type: 'bell',       freq_hz: 130,   gain_db: 1.0,  q: 0.8 },
        { type: 'high_shelf', freq_hz: 9000,  gain_db: -1.2, q: 0.707 },
        { type: 'lowpass',    freq_hz: 15000, gain_db: 0,    q: 0.707 },
    ]},
    // ── Special Effects ─────────────────────────────────────────────────
    { key: 'telephone', group: 'Special Effects', label: 'Lo-fi telephone',
      plain: 'Narrow old-radio / phone voice effect (creative effect)',
      specs: 'Band-pass 400 Hz – 3.2 kHz', bands: [
        { type: 'highpass', freq_hz: 400,  gain_db: 0, q: 0.707 },
        { type: 'lowpass',  freq_hz: 3200, gain_db: 0, q: 0.707 },
    ]},
];
const EQ_PRESET_GROUPS = [
    'Vocals & Clarity',
    'Fix a Problem (Corrective)',
    'Shape Overall Sound (Mastering)',
    'By Genre',
    'Special Effects',
];
function presetOptionText(p) {
    return `${p.label} — ${p.plain} · [${p.specs}]`;
}

function loadCustomPresets() {
    try {
        const raw = localStorage.getItem(CUSTOM_PRESETS_KEY);
        const list = raw ? JSON.parse(raw) : [];
        return Array.isArray(list) ? list.filter(p => p && p.name && Array.isArray(p.bands)) : [];
    } catch (_) {
        return [];
    }
}

function saveCustomPresets(list) {
    try { localStorage.setItem(CUSTOM_PRESETS_KEY, JSON.stringify(list)); } catch (_) {}
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function makeBand(over = {}) {
    return {
        type: 'bell', freq_hz: 1000, gain_db: 0, q: 1.0, enabled: true,
        ...over,
    };
}

// ── Biquad design + magnitude response (mirror of eq.py) ─────────────────

function rbjCoeffs(type, f0, sr, gainDb, q) {
    const A = Math.pow(10, gainDb / 40);
    const w0 = 2 * Math.PI * f0 / sr;
    const cw = Math.cos(w0), sw = Math.sin(w0);
    const alpha = sw / (2 * Math.max(Q_MIN, q));
    let b0, b1, b2, a0, a1, a2;
    if (type === 'bell') {
        b0 = 1 + alpha * A; b1 = -2 * cw; b2 = 1 - alpha * A;
        a0 = 1 + alpha / A; a1 = -2 * cw; a2 = 1 - alpha / A;
    } else if (type === 'low_shelf') {
        const s = 2 * Math.sqrt(A) * alpha;
        b0 = A * ((A + 1) - (A - 1) * cw + s);
        b1 = 2 * A * ((A - 1) - (A + 1) * cw);
        b2 = A * ((A + 1) - (A - 1) * cw - s);
        a0 = (A + 1) + (A - 1) * cw + s;
        a1 = -2 * ((A - 1) + (A + 1) * cw);
        a2 = (A + 1) + (A - 1) * cw - s;
    } else if (type === 'high_shelf') {
        const s = 2 * Math.sqrt(A) * alpha;
        b0 = A * ((A + 1) + (A - 1) * cw + s);
        b1 = -2 * A * ((A - 1) + (A + 1) * cw);
        b2 = A * ((A + 1) + (A - 1) * cw - s);
        a0 = (A + 1) - (A - 1) * cw + s;
        a1 = 2 * ((A - 1) - (A + 1) * cw);
        a2 = (A + 1) - (A - 1) * cw - s;
    } else if (type === 'highpass') {
        b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = (1 + cw) / 2;
        a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha;
    } else if (type === 'lowpass') {
        b0 = (1 - cw) / 2; b1 = 1 - cw; b2 = (1 - cw) / 2;
        a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha;
    } else {  // notch
        b0 = 1; b1 = -2 * cw; b2 = 1;
        a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha;
    }
    return [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
}

// Effective dB response of one band at frequency f: the design response
// doubled, because the server runs the cascade forward AND backward.
function bandResponseDb(band, f, sr) {
    const t = TYPE_BY_KEY.get(band.type);
    const designGain = t && t.hasGain ? band.gain_db / 2 : 0;
    const [b0, b1, b2, a1, a2] = rbjCoeffs(
        band.type, band.freq_hz, sr, designGain, band.q);
    const w = 2 * Math.PI * f / sr;
    const c1 = Math.cos(w), s1 = Math.sin(w);
    const c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
    const nr = b0 + b1 * c1 + b2 * c2, ni = -(b1 * s1 + b2 * s2);
    const dr = 1 + a1 * c1 + a2 * c2, di = -(a1 * s1 + a2 * s2);
    const mag2 = (nr * nr + ni * ni) / Math.max(1e-24, dr * dr + di * di);
    return 2 * 10 * Math.log10(Math.max(1e-24, mag2));
}

function bandIsAudible(band, sr) {
    if (!band.enabled) return false;
    if (band.freq_hz <= 0 || band.freq_hz >= 0.49 * sr) return false;
    const t = TYPE_BY_KEY.get(band.type);
    if (t && t.hasGain && Math.abs(band.gain_db) < 0.05) return false;
    return true;
}

function fmtFreq(hz) {
    return hz >= 1000
        ? `${(hz / 1000).toFixed(hz >= 10000 ? 1 : 2)} kHz`
        : `${Math.round(hz)} Hz`;
}

function fmtGain(db) {
    return `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`;
}

// ── Panel ────────────────────────────────────────────────────────────────

/**
 * Build the EQ panel inside `host`. Returns:
 *   getPayload()        -> {enabled, bands: [...]} for the server
 *   setPayload(saved)   restore from persisted settings
 *   refreshSpectrum()   redraw after new analysis data arrives
 *
 * opts.onChange fires on every audible edit (debounced upstream).
 * opts.getSpectrum returns {freqs_hz, band_db} or null — drawn as a
 * silhouette behind the curve when available.
 */
export function initEqPanel(host, { onChange, onLiveInput, getSpectrum, getCutoffHz, getActiveFixes, isAiFlagged } = {}) {
    const MAX_UNDO = 30;
    const state = {
        enabled: false,
        bands: [],
        selected: -1,
        sr: 44100,
        presetLabel: '',
        presetMeta: null,
    };
    const undoStack = [];
    const redoStack = [];
    let dragStartSnap = null;
    let wheelUndoCaptured = false;
    let wheelUndoTimer = null;

    host.innerHTML = '';
    host.classList.add('eq-panel');

    // Header: hardware-style bypass pill + preset dropdown + stack/save/undo/redo/add/clear
    const header = document.createElement('div');
    header.className = 'eq-header';
    header.innerHTML = `
        <label class="checkbox-row eq-toggle">
            <input type="checkbox" id="eq-enabled">
            <span><b>EQ Active</b> · zero-phase pre-mastering</span>
        </label>
        <div class="eq-header-actions">
            <select class="select eq-preset-select" title="Load a starting point at mastering scale (every band stays editable)"></select>
            <label class="eq-stack-chk" title="Add the chosen preset on top of your current bands instead of replacing them">
                <input type="checkbox" class="eq-stack-input">
                <span>Stack</span>
            </label>
            <button type="button" class="btn btn-ghost eq-save-btn" title="Save your current bands as a reusable custom EQ preset">Save preset</button>
            <span class="eq-hist-grp" role="group" aria-label="EQ history">
                <button type="button" class="btn btn-ghost eq-undo-btn" disabled title="Undo last EQ change (Ctrl+Z)">↶ Undo</button>
                <button type="button" class="btn btn-ghost eq-redo-btn" disabled title="Redo EQ change (Ctrl+Y / Ctrl+Shift+Z)">↷</button>
            </span>
            <button type="button" class="btn btn-ghost eq-add-btn" title="Add a bell band (or double-click the curve)">+ Add Band</button>
            <button type="button" class="btn btn-ghost eq-clear-btn" title="Remove all EQ bands (flatten curve)">Clear</button>
        </div>`;
    host.appendChild(header);
    const toggleWrap = header.querySelector('.eq-toggle');
    const enabledEl = header.querySelector('#eq-enabled');
    const presetSel = header.querySelector('.eq-preset-select');
    const stackChk = header.querySelector('.eq-stack-input');
    const savePresetBtn = header.querySelector('.eq-save-btn');
    const undoBtn = header.querySelector('.eq-undo-btn');
    const redoBtn = header.querySelector('.eq-redo-btn');
    const addBtn = header.querySelector('.eq-add-btn');
    const clearAllBtn = header.querySelector('.eq-clear-btn');

    const body = document.createElement('div');
    body.className = 'eq-body';
    host.appendChild(body);

    const noticeEl = document.createElement('div');
    noticeEl.className = 'eq-notice';
    noticeEl.hidden = true;
    body.appendChild(noticeEl);

    const presetBriefEl = document.createElement('div');
    presetBriefEl.className = 'eq-preset-brief';
    presetBriefEl.hidden = true;
    body.appendChild(presetBriefEl);

    const canvas = document.createElement('canvas');
    canvas.className = 'eq-canvas';
    canvas.title = 'Drag nodes (0 ms live preview) · scroll = width (Q) · double-click = add/remove band';
    body.appendChild(canvas);

    const chips = document.createElement('div');
    chips.className = 'eq-chips';
    body.appendChild(chips);

    const editRow = document.createElement('div');
    editRow.className = 'eq-edit-row';
    editRow.innerHTML = `
        <label class="eq-field">Type
            <select class="select eq-edit-type">
                ${EQ_TYPES.map(t => `<option value="${t.key}">${t.label}</option>`).join('')}
            </select>
        </label>
        <label class="eq-field">Freq (Hz)
            <input type="number" class="input eq-edit-freq" min="20" max="20000" step="1">
        </label>
        <label class="eq-field">Gain (dB)
            <input type="number" class="input eq-edit-gain" min="-18" max="18" step="0.1">
        </label>
        <button type="button" class="btn btn-ghost eq-gain-zero" title="Reset band gain to 0.0 dB">0 dB</button>
        <label class="eq-field">Q (Width)
            <input type="number" class="input eq-edit-q" min="0.1" max="18" step="0.1">
        </label>
        <label class="eq-field eq-field-check">
            <input type="checkbox" class="eq-edit-on" checked>
            <span>Band On</span>
        </label>
        <button type="button" class="btn btn-ghost eq-edit-del" title="Delete this band">✕ Delete</button>`;
    body.appendChild(editRow);
    const editType = editRow.querySelector('.eq-edit-type');
    const editFreq = editRow.querySelector('.eq-edit-freq');
    const editGain = editRow.querySelector('.eq-edit-gain');
    const editGainZero = editRow.querySelector('.eq-gain-zero');
    const editQ = editRow.querySelector('.eq-edit-q');
    const editOn = editRow.querySelector('.eq-edit-on');
    const editDel = editRow.querySelector('.eq-edit-del');

    // ── Canvas geometry ──────────────────────────────────────────────
    const ctx = canvas.getContext('2d');
    let W = 0, H = 0;          // CSS pixel size
    const PAD_L = 30, PAD_R = 8, PAD_T = 8, PAD_B = 18;

    function xOfF(f) {
        const t = Math.log(f / FREQ_MIN) / Math.log(FREQ_MAX / FREQ_MIN);
        return PAD_L + t * (W - PAD_L - PAD_R);
    }
    function fOfX(x) {
        const t = clamp((x - PAD_L) / (W - PAD_L - PAD_R), 0, 1);
        return FREQ_MIN * Math.pow(FREQ_MAX / FREQ_MIN, t);
    }
    function yOfDb(db) {
        const mid = PAD_T + (H - PAD_T - PAD_B) / 2;
        return mid - (db / DB_RANGE) * (H - PAD_T - PAD_B) / 2;
    }
    function dbOfY(y) {
        const mid = PAD_T + (H - PAD_T - PAD_B) / 2;
        return clamp(
            (mid - y) / ((H - PAD_T - PAD_B) / 2) * DB_RANGE,
            -GAIN_LIMIT, GAIN_LIMIT);
    }

    function nodePos(band) {
        const t = TYPE_BY_KEY.get(band.type);
        const db = t && t.hasGain ? band.gain_db : 0;
        return { x: xOfF(band.freq_hz), y: yOfDb(db) };
    }

    function resize() {
        const rect = canvas.getBoundingClientRect();
        if (rect.width < 10) return;
        const dpr = window.devicePixelRatio || 1;
        W = rect.width;
        H = rect.height;
        canvas.width = Math.round(W * dpr);
        canvas.height = Math.round(H * dpr);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        draw();
    }
    if (typeof ResizeObserver !== 'undefined') {
        new ResizeObserver(resize).observe(canvas);
    }

    // ── Drawing ──────────────────────────────────────────────────────
    const GRID_FREQS = [30, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 16000];
    const GRID_DBS = [-12, -6, -3, 0, 3, 6, 12];
    const REGION_LABELS = [
        [36, 'SUB'], [95, 'BASS'], [280, 'LOW-MID'],
        [950, 'MID'], [3400, 'PRESENCE'], [11500, 'AIR'],
    ];

    function drawSpectrum() {
        const spec = getSpectrum ? getSpectrum() : null;
        if (!spec || !Array.isArray(spec.freqs_hz) ||
            !Array.isArray(spec.band_db) || spec.band_db.length === 0) return;
        const levels = spec.band_db;
        const top = Math.max(...levels.filter(Number.isFinite));
        if (!Number.isFinite(top)) return;
        const floor = top - 60;   // show 60 dB of headroom under the peak
        ctx.beginPath();
        ctx.moveTo(PAD_L, H - PAD_B);
        for (let i = 0; i < levels.length; i++) {
            const f = clamp(spec.freqs_hz[i], FREQ_MIN, FREQ_MAX);
            const norm = clamp((levels[i] - floor) / (top - floor), 0, 1);
            const y = (H - PAD_B) - norm * (H - PAD_T - PAD_B) * 0.85;
            ctx.lineTo(xOfF(f), y);
        }
        ctx.lineTo(W - PAD_R, H - PAD_B);
        ctx.closePath();
        const sg = ctx.createLinearGradient(0, PAD_T, 0, H - PAD_B);
        sg.addColorStop(0, 'rgba(56, 189, 248, 0.14)');
        sg.addColorStop(1, 'rgba(56, 189, 248, 0.02)');
        ctx.fillStyle = sg;
        ctx.fill();

        // Crisp subtle silhouette top trace
        ctx.beginPath();
        for (let i = 0; i < levels.length; i++) {
            const f = clamp(spec.freqs_hz[i], FREQ_MIN, FREQ_MAX);
            const norm = clamp((levels[i] - floor) / (top - floor), 0, 1);
            const y = (H - PAD_B) - norm * (H - PAD_T - PAD_B) * 0.85;
            if (i === 0) ctx.moveTo(xOfF(f), y);
            else ctx.lineTo(xOfF(f), y);
        }
        ctx.strokeStyle = 'rgba(56, 189, 248, 0.24)';
        ctx.lineWidth = 1;
        ctx.stroke();
    }

    function draw() {
        if (W === 0) return;
        ctx.clearRect(0, 0, W, H);
        const active = state.enabled;

        // Frequency region labels along the top
        ctx.font = '600 9px "JetBrains Mono", monospace';
        ctx.fillStyle = 'rgba(154, 165, 180, 0.34)';
        ctx.textAlign = 'center';
        for (const [f, label] of REGION_LABELS) {
            ctx.fillText(label, xOfF(f), PAD_T + 10);
        }

        // Frequency & dB grid
        ctx.lineWidth = 1;
        ctx.font = '10px "JetBrains Mono", monospace';
        ctx.textAlign = 'center';
        for (const f of GRID_FREQS) {
            const x = Math.round(xOfF(f)) + 0.5;
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.055)';
            ctx.beginPath(); ctx.moveTo(x, PAD_T); ctx.lineTo(x, H - PAD_B); ctx.stroke();
            ctx.fillStyle = 'rgba(154, 165, 180, 0.58)';
            ctx.fillText(f >= 1000 ? `${f / 1000}k` : `${f}`, x, H - 5);
        }
        ctx.textAlign = 'right';
        for (const db of GRID_DBS) {
            const y = Math.round(yOfDb(db)) + 0.5;
            const isFine = Math.abs(db) === 3;
            ctx.strokeStyle = db === 0 ? 'rgba(255, 255, 255, 0.16)'
                : isFine ? 'rgba(255, 255, 255, 0.032)'
                : 'rgba(255, 255, 255, 0.06)';
            ctx.beginPath(); ctx.moveTo(PAD_L, y); ctx.lineTo(W - PAD_R, y); ctx.stroke();
            if (!isFine || H >= 240) {
                ctx.fillStyle = db === 0 ? 'rgba(255, 255, 255, 0.58)' : 'rgba(154, 165, 180, 0.45)';
                ctx.fillText(`${db > 0 ? '+' : ''}${db}`, PAD_L - 5, y + 3);
            }
        }

        drawSpectrum();

        // Per-band faint curves + combined curve
        const N = 260;
        const freqs = new Array(N);
        for (let i = 0; i < N; i++) {
            freqs[i] = FREQ_MIN * Math.pow(FREQ_MAX / FREQ_MIN, i / (N - 1));
        }
        const total = new Array(N).fill(0);

        state.bands.forEach((band, bi) => {
            if (!bandIsAudible(band, state.sr)) return;
            ctx.beginPath();
            for (let i = 0; i < N; i++) {
                const db = bandResponseDb(band, freqs[i], state.sr);
                total[i] += db;
                const y = yOfDb(clamp(db, -DB_RANGE * 1.5, DB_RANGE * 1.5));
                if (i === 0) ctx.moveTo(xOfF(freqs[i]), y);
                else ctx.lineTo(xOfF(freqs[i]), y);
            }
            const col = BAND_COLORS[bi % BAND_COLORS.length];
            ctx.strokeStyle = col + (bi === state.selected ? '88' : '38');
            ctx.lineWidth = bi === state.selected ? 1.5 : 1.1;
            ctx.stroke();
        });

        // Translucent boost/cut shading between combined curve and 0 dB line
        const y0 = yOfDb(0);
        if (active && state.bands.length > 0) {
            ctx.beginPath();
            ctx.moveTo(xOfF(freqs[0]), y0);
            for (let i = 0; i < N; i++) {
                const y = yOfDb(clamp(total[i], -DB_RANGE * 1.5, DB_RANGE * 1.5));
                ctx.lineTo(xOfF(freqs[i]), y);
            }
            ctx.lineTo(xOfF(freqs[N - 1]), y0);
            ctx.closePath();
            const fillGrad = ctx.createLinearGradient(0, PAD_T, 0, H - PAD_B);
            fillGrad.addColorStop(0, 'rgba(245, 165, 36, 0.24)');
            fillGrad.addColorStop(0.5, 'rgba(245, 165, 36, 0.04)');
            fillGrad.addColorStop(0.5, 'rgba(56, 189, 248, 0.04)');
            fillGrad.addColorStop(1, 'rgba(56, 189, 248, 0.22)');
            ctx.fillStyle = fillGrad;
            ctx.fill();
        }

        // Combined Shimmer signature curve (amber -> gold -> pink glow when active)
        ctx.beginPath();
        for (let i = 0; i < N; i++) {
            const y = yOfDb(clamp(total[i], -DB_RANGE * 1.5, DB_RANGE * 1.5));
            if (i === 0) ctx.moveTo(xOfF(freqs[i]), y);
            else ctx.lineTo(xOfF(freqs[i]), y);
        }
        if (active) {
            const cg = ctx.createLinearGradient(PAD_L, 0, W - PAD_R, 0);
            cg.addColorStop(0, '#f5a524');
            cg.addColorStop(0.55, '#ffd97a');
            cg.addColorStop(1, '#f472b6');
            ctx.strokeStyle = cg;
            ctx.lineWidth = 2.4;
        } else {
            ctx.strokeStyle = 'rgba(154, 165, 180, 0.45)';
            ctx.lineWidth = 1.8;
        }
        ctx.stroke();

        // Band Nodes
        state.bands.forEach((band, bi) => {
            const { x, y } = nodePos(band);
            const color = BAND_COLORS[bi % BAND_COLORS.length];
            const isSel = bi === state.selected;
            if (isSel) {
                ctx.beginPath();
                ctx.arc(x, y, 13, 0, Math.PI * 2);
                ctx.fillStyle = color + '33';
                ctx.fill();
                ctx.strokeStyle = color + 'aa';
                ctx.lineWidth = 1.25;
                ctx.stroke();
            }
            ctx.beginPath();
            ctx.arc(x, y, isSel ? 7.5 : 6.5, 0, Math.PI * 2);
            ctx.fillStyle = band.enabled ? color : '#2b3240';
            ctx.fill();
            ctx.strokeStyle = '#090c11';
            ctx.lineWidth = 1.8;
            ctx.stroke();
            ctx.fillStyle = band.enabled ? '#090c11' : '#808b9e';
            ctx.font = 'bold 9.5px Inter, sans-serif';
            ctx.textAlign = 'center';
            ctx.fillText(String(bi + 1), x, y + 3.2);
        });

        // Floating HUD pill readout for selected band (top-left)
        const sel = state.bands[state.selected];
        if (sel) {
            const t = TYPE_BY_KEY.get(sel.type);
            const bits = [`B${state.selected + 1}`, t ? t.label : sel.type, fmtFreq(sel.freq_hz)];
            if (t && t.hasGain) bits.push(fmtGain(sel.gain_db));
            bits.push(`Q ${sel.q.toFixed(2)}`);
            const txt = bits.join(' · ');
            ctx.font = '600 11px "JetBrains Mono", monospace';
            const tw = ctx.measureText(txt).width + 16;
            const bx = PAD_L + 8, by = PAD_T + 16;
            ctx.fillStyle = 'rgba(11, 14, 20, 0.88)';
            ctx.strokeStyle = BAND_COLORS[state.selected % BAND_COLORS.length] + '88';
            ctx.lineWidth = 1;
            ctx.beginPath();
            if (ctx.roundRect) ctx.roundRect(bx, by, tw, 22, 6);
            else ctx.rect(bx, by, tw, 22);
            ctx.fill();
            ctx.stroke();
            ctx.fillStyle = '#e7edf7';
            ctx.textAlign = 'left';
            ctx.fillText(txt, bx + 8, by + 14.5);
        }
    }

    // ── Chips + numeric edit row ─────────────────────────────────────
    function renderChips() {
        chips.innerHTML = '';
        state.bands.forEach((band, bi) => {
            const t = TYPE_BY_KEY.get(band.type);
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.className = 'eq-chip';
            if (bi === state.selected) chip.classList.add('active');
            if (!band.enabled) chip.classList.add('off');
            if (band.source === 'tone') {
                chip.classList.add('tone');
                chip.title = 'From the suggested EQ (Analyze). Edit it like any band.';
            }
            chip.style.setProperty(
                '--chip-color', BAND_COLORS[bi % BAND_COLORS.length]);
            const gainTxt = t && t.hasGain ? ` ${fmtGain(band.gain_db)}` : '';
            chip.textContent =
                `${bi + 1} · ${t ? t.label : band.type} ${fmtFreq(band.freq_hz)}${gainTxt}`;
            chip.addEventListener('click', () => {
                selectBand(bi);
            });
            chips.appendChild(chip);
        });
        chips.hidden = state.bands.length === 0;
    }

    function renderEditRow() {
        const band = state.bands[state.selected];
        editRow.hidden = !band;
        if (!band) return;
        const t = TYPE_BY_KEY.get(band.type);
        editType.value = band.type;
        editFreq.value = String(Math.round(band.freq_hz));
        editGain.value = band.gain_db.toFixed(1);
        editGain.disabled = !(t && t.hasGain);
        if (editGainZero) editGainZero.disabled = !(t && t.hasGain);
        editQ.value = band.q.toFixed(2);
        editOn.checked = band.enabled;
    }

    function renderNotices() {
        if (!noticeEl) return;
        const fixes = (typeof getActiveFixes === 'function' ? getActiveFixes() : null) || {};
        const warns = [];
        if (state.enabled && state.bands.length) {
            const activeBoosts = state.bands.filter((b) =>
                b.enabled !== false && TYPE_BY_KEY.get(b.type)?.hasGain && Number(b.gain_db) >= 0.5);
            if (Number(fixes.shimmer) > 0) {
                const hit = activeBoosts.find((b) =>
                    (b.type === 'bell' && b.freq_hz >= 900 && b.freq_hz <= 4800)
                    || (b.type === 'high_shelf' && b.freq_hz <= 4500));
                if (hit) {
                    warns.push(`Note: Shimmer is cleaning 1–4.5 kHz. Boosting ${fmtFreq(hit.freq_hz)} (+${hit.gain_db.toFixed(1)} dB) can lift leftover wash.`);
                }
            }
            if (Number(fixes.sheen) > 0) {
                const hit = activeBoosts.find((b) =>
                    (b.type === 'bell' && b.freq_hz >= 4800 && b.freq_hz <= 13500)
                    || (b.type === 'high_shelf' && b.freq_hz >= 4000 && b.freq_hz <= 14000));
                if (hit) {
                    warns.push(`Note: High Sheen is cleaning 5–12.5 kHz. Boosting ${fmtFreq(hit.freq_hz)} (+${hit.gain_db.toFixed(1)} dB) can lift top-end fizz.`);
                }
            }
            if (typeof isAiFlagged === 'function' && isAiFlagged()) {
                const hiHit = activeBoosts.find((b) =>
                    Number(b.gain_db) >= 1.5
                    && ((b.type === 'bell' && b.freq_hz >= 4000)
                        || (b.type === 'high_shelf' && b.freq_hz >= 3500)));
                if (hiHit && !warns.some((w) => w.includes('top-end fizz'))) {
                    warns.push(`AI track: boosting ${fmtFreq(hiHit.freq_hz)} (+${hiHit.gain_db.toFixed(1)} dB) can bring back sharp high-pitched edge. Try keeping highs ≤ +1 dB or using Safe Air.`);
                }
            }
        }
        if (warns.length) {
            noticeEl.textContent = warns.join(' ');
            noticeEl.hidden = false;
        } else {
            noticeEl.textContent = '';
            noticeEl.hidden = true;
        }
    }

    function renderPresetBrief() {
        if (!presetBriefEl) return;
        const m = state.presetMeta;
        if (!m || !state.presetLabel) {
            presetBriefEl.hidden = true;
            presetBriefEl.innerHTML = '';
            return;
        }
        presetBriefEl.innerHTML = '';
        const main = document.createElement('span');
        main.className = 'eq-pb-main';
        const b = document.createElement('b');
        b.textContent = state.presetLabel;
        main.append(b, document.createTextNode(` — ${m.plain}`));
        const tech = document.createElement('span');
        tech.className = 'eq-pb-tech';
        tech.textContent = m.specs;
        presetBriefEl.append(main, tech);
        presetBriefEl.hidden = false;
    }

    function captureSnap() {
        return {
            enabled: state.enabled,
            selected: state.selected,
            presetLabel: state.presetLabel,
            presetMeta: state.presetMeta ? { ...state.presetMeta } : null,
            bands: state.bands.map(b => ({ ...b })),
        };
    }

    function sameSnap(a, b) {
        if (!a || !b) return false;
        if (a.enabled !== b.enabled || a.bands.length !== b.bands.length) return false;
        for (let i = 0; i < a.bands.length; i++) {
            const x = a.bands[i], y = b.bands[i];
            if (x.type !== y.type || x.enabled !== y.enabled) return false;
            if (Math.abs(x.freq_hz - y.freq_hz) > 0.05) return false;
            if (Math.abs(x.gain_db - y.gain_db) > 0.005) return false;
            if (Math.abs(x.q - y.q) > 0.002) return false;
        }
        return true;
    }

    function syncUndoButtons() {
        if (undoBtn) {
            undoBtn.disabled = undoStack.length === 0;
            undoBtn.title = undoStack.length
                ? `Undo last EQ change (Ctrl+Z · ${undoStack.length} step${undoStack.length === 1 ? '' : 's'})`
                : 'Undo last EQ change (Ctrl+Z)';
        }
        if (redoBtn) {
            redoBtn.disabled = redoStack.length === 0;
            redoBtn.title = redoStack.length
                ? `Redo EQ change (Ctrl+Y · ${redoStack.length} step${redoStack.length === 1 ? '' : 's'})`
                : 'Redo EQ change (Ctrl+Y / Ctrl+Shift+Z)';
        }
    }

    function pushUndo(snap = captureSnap()) {
        if (undoStack.length && sameSnap(undoStack[undoStack.length - 1], snap)) return;
        undoStack.push(snap);
        if (undoStack.length > MAX_UNDO) undoStack.shift();
        redoStack.length = 0;
        syncUndoButtons();
    }

    function applySnap(snap) {
        if (!snap) return;
        state.enabled = !!snap.enabled;
        enabledEl.checked = state.enabled;
        state.bands = snap.bands.map(b => makeBand({ ...b }));
        state.selected = (snap.selected >= 0 && snap.selected < state.bands.length)
            ? snap.selected : (state.bands.length ? 0 : -1);
        state.presetLabel = snap.presetLabel || '';
        state.presetMeta = snap.presetMeta ? { ...snap.presetMeta } : null;
        renderPresetBrief();
        refresh();
    }

    function undo() {
        if (!undoStack.length) return;
        const prev = undoStack.pop();
        redoStack.push(captureSnap());
        if (redoStack.length > MAX_UNDO) redoStack.shift();
        applySnap(prev);
        syncUndoButtons();
    }

    function redo() {
        if (!redoStack.length) return;
        const next = redoStack.pop();
        undoStack.push(captureSnap());
        if (undoStack.length > MAX_UNDO) undoStack.shift();
        applySnap(next);
        syncUndoButtons();
    }

    function refresh({ notify = true } = {}) {
        if (toggleWrap) toggleWrap.classList.toggle('is-on', !!state.enabled);
        if (clearAllBtn) clearAllBtn.disabled = state.bands.length === 0;
        if (savePresetBtn) savePresetBtn.disabled = state.bands.length === 0;
        syncUndoButtons();
        draw();
        renderChips();
        renderEditRow();
        renderNotices();
        if (notify && onChange) onChange();
    }

    function selectBand(i) {
        state.selected = i;
        refresh({ notify: false });
    }

    function addBand(over = {}) {
        if (state.bands.length >= MAX_BANDS) return;
        pushUndo();
        state.bands.push(makeBand(over));
        state.selected = state.bands.length - 1;
        state.presetLabel = '';
        state.presetMeta = null;
        renderPresetBrief();
        if (!state.enabled) {
            state.enabled = true;
            enabledEl.checked = true;
        }
        refresh();
    }

    function removeBand(i) {
        if (i < 0 || i >= state.bands.length) return;
        pushUndo();
        state.bands.splice(i, 1);
        state.presetLabel = '';
        state.presetMeta = null;
        renderPresetBrief();
        if (state.selected >= state.bands.length) {
            state.selected = state.bands.length - 1;
        }
        refresh();
    }

    // ── Canvas interactions ──────────────────────────────────────────
    function hitTest(x, y) {
        let best = -1, bestD = 14;
        state.bands.forEach((band, bi) => {
            const p = nodePos(band);
            const d = Math.hypot(p.x - x, p.y - y);
            if (d < bestD) { bestD = d; best = bi; }
        });
        return best;
    }

    let drag = null;   // {index}

    canvas.addEventListener('pointerdown', (e) => {
        const rect = canvas.getBoundingClientRect();
        const x = e.clientX - rect.left, y = e.clientY - rect.top;
        const hit = hitTest(x, y);
        if (hit >= 0) {
            drag = { index: hit };
            dragStartSnap = captureSnap();
            selectBand(hit);
            canvas.setPointerCapture(e.pointerId);
        } else {
            state.selected = -1;
            refresh({ notify: false });
        }
    });

    canvas.addEventListener('pointermove', (e) => {
        const rect = canvas.getBoundingClientRect();
        const x = e.clientX - rect.left, y = e.clientY - rect.top;
        if (!drag) {
            canvas.style.cursor = hitTest(x, y) >= 0 ? 'grab' : 'crosshair';
            return;
        }
        const band = state.bands[drag.index];
        if (!band) return;
        band.freq_hz = clamp(fOfX(x), FREQ_MIN, FREQ_MAX);
        const t = TYPE_BY_KEY.get(band.type);
        if (t && t.hasGain) band.gain_db = dbOfY(y);
        state.presetLabel = '';
        state.presetMeta = null;
        renderPresetBrief();
        draw();
        renderChips();
        renderEditRow();
        if (onLiveInput) onLiveInput(getPayload());
    });

    const endDrag = () => {
        if (!drag) return;
        drag = null;
        if (dragStartSnap && !sameSnap(dragStartSnap, captureSnap())) {
            pushUndo(dragStartSnap);
        }
        dragStartSnap = null;
        if (onChange) onChange();
    };
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);

    canvas.addEventListener('wheel', (e) => {
        const rect = canvas.getBoundingClientRect();
        const x = e.clientX - rect.left, y = e.clientY - rect.top;
        // Only steal the wheel when hovering a node — otherwise a page
        // scroll past the canvas would silently rewrite the band's Q.
        const hit = hitTest(x, y);
        const band = state.bands[hit];
        if (!band) return;
        e.preventDefault();
        if (!wheelUndoCaptured) {
            pushUndo();
            wheelUndoCaptured = true;
        }
        if (wheelUndoTimer) clearTimeout(wheelUndoTimer);
        wheelUndoTimer = setTimeout(() => { wheelUndoCaptured = false; wheelUndoTimer = null; }, 450);
        band.q = clamp(
            band.q * Math.pow(1.12, -Math.sign(e.deltaY)), Q_MIN, Q_MAX);
        state.presetLabel = '';
        state.presetMeta = null;
        renderPresetBrief();
        if (hit !== state.selected) selectBand(hit);
        refresh();
    }, { passive: false });

    canvas.addEventListener('dblclick', (e) => {
        const rect = canvas.getBoundingClientRect();
        const x = e.clientX - rect.left, y = e.clientY - rect.top;
        const hit = hitTest(x, y);
        if (hit >= 0) {
            removeBand(hit);
        } else {
            addBand({ freq_hz: fOfX(x), gain_db: dbOfY(y) });
        }
    });

    // ── Control wiring ───────────────────────────────────────────────
    enabledEl.addEventListener('change', () => {
        pushUndo();
        state.enabled = enabledEl.checked;
        refresh();
    });
    if (undoBtn) undoBtn.addEventListener('click', () => undo());
    if (redoBtn) redoBtn.addEventListener('click', () => redo());
    document.addEventListener('keydown', (e) => {
        if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
        if (!host || host.offsetParent === null || host.closest('[hidden]')) return;
        const tag = (document.activeElement && document.activeElement.tagName) || '';
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
        const k = String(e.key || '').toLowerCase();
        if (k === 'z' && !e.shiftKey) {
            if (undoStack.length) { e.preventDefault(); undo(); }
        } else if (k === 'y' || (k === 'z' && e.shiftKey)) {
            if (redoStack.length) { e.preventDefault(); redo(); }
        }
    });

    function rebuildPresetMenu() {
        const custom = loadCustomPresets();
        presetSel.innerHTML = '';
        const headOpt = document.createElement('option');
        headOpt.value = '';
        headOpt.textContent = 'EQ presets…';
        presetSel.appendChild(headOpt);

        if (custom.length) {
            const grp = document.createElement('optgroup');
            grp.label = 'My Presets';
            custom.forEach((p, idx) => {
                const o = document.createElement('option');
                o.value = `custom:${idx}`;
                o.textContent = `${p.name} · ${p.bands.length} band${p.bands.length === 1 ? '' : 's'}`;
                grp.appendChild(o);
            });
            const del = document.createElement('option');
            del.value = '__del_custom';
            del.textContent = 'Delete a saved preset…';
            grp.appendChild(del);
            presetSel.appendChild(grp);
        }

        for (const g of EQ_PRESET_GROUPS) {
            const grp = document.createElement('optgroup');
            grp.label = g;
            for (const p of EQ_PRESETS.filter(x => x.group === g)) {
                const o = document.createElement('option');
                o.value = p.key;
                o.title = `${p.plain} (${p.specs})`;
                o.textContent = presetOptionText(p);
                grp.appendChild(o);
            }
            presetSel.appendChild(grp);
        }

        const rgrp = document.createElement('optgroup');
        rgrp.label = 'Reset';
        const clr = document.createElement('option');
        clr.value = '__flat';
        clr.textContent = 'Clear all bands';
        rgrp.appendChild(clr);
        presetSel.appendChild(rgrp);
    }
    rebuildPresetMenu();

    // A top-end lift needs a top end: grey those presets out when the
    // render's bandwidth stops below what they reach for.
    function refreshPresetAvailability() {
        const cutoff = getCutoffHz ? Number(getCutoffHz()) || 0 : 0;
        for (const opt of presetSel.options) {
            const preset = EQ_PRESETS.find(p => p.key === opt.value);
            if (!preset || !preset.needsCutoffHz) continue;
            const blocked = cutoff > 0 && cutoff < preset.needsCutoffHz;
            opt.disabled = blocked;
            opt.textContent = blocked
                ? `${preset.label} — unavailable (track top end stops at ${(cutoff / 1000).toFixed(1)} kHz)`
                : presetOptionText(preset);
        }
    }
    presetSel.addEventListener('pointerdown', refreshPresetAvailability);
    presetSel.addEventListener('focus', refreshPresetAvailability);
    presetSel.addEventListener('change', () => {
        const key = presetSel.value;
        presetSel.value = '';
        if (!key) return;
        if (key === '__flat') {
            if (!state.bands.length) return;
            pushUndo();
            state.bands = [];
            state.selected = -1;
            state.presetLabel = '';
            state.presetMeta = null;
            renderPresetBrief();
            refresh();
            return;
        }
        if (key === '__del_custom') {
            const custom = loadCustomPresets();
            if (!custom.length) return;
            const listTxt = custom.map((p, i) => `${i + 1}. ${p.name}`).join('\n');
            const pick = window.prompt(`Type the number of the saved preset to delete:\n${listTxt}`);
            const idx = parseInt(pick, 10) - 1;
            if (Number.isInteger(idx) && idx >= 0 && idx < custom.length) {
                custom.splice(idx, 1);
                saveCustomPresets(custom);
                rebuildPresetMenu();
            }
            return;
        }
        let bandsToLoad = null;
        let loadedMeta = null;
        if (key.startsWith('custom:')) {
            const idx = parseInt(key.slice(7), 10);
            const custom = loadCustomPresets();
            if (custom[idx]) {
                bandsToLoad = custom[idx].bands;
                loadedMeta = { label: custom[idx].name, plain: 'Custom saved EQ curve', specs: `${custom[idx].bands.length} bands` };
            }
        } else {
            const preset = EQ_PRESETS.find(p => p.key === key);
            if (preset) {
                bandsToLoad = preset.bands;
                loadedMeta = preset;
            }
        }
        if (!bandsToLoad) return;
        pushUndo();
        const stacked = !!(stackChk && stackChk.checked && state.bands.length);
        const fresh = bandsToLoad.map(b => makeBand({ ...b }));
        if (stacked) {
            const room = Math.max(0, MAX_BANDS - state.bands.length);
            if (room > 0) {
                state.bands = state.bands.concat(fresh.slice(0, room));
                state.selected = state.bands.length - 1;
            }
        } else {
            state.bands = fresh.slice(0, MAX_BANDS);
            state.selected = 0;
        }
        if (loadedMeta) {
            state.presetLabel = stacked ? `Stacked: ${loadedMeta.label}` : loadedMeta.label;
            state.presetMeta = { label: loadedMeta.label, plain: loadedMeta.plain, specs: loadedMeta.specs };
            renderPresetBrief();
        }
        state.enabled = true;
        enabledEl.checked = true;
        refresh();
    });

    if (savePresetBtn) {
        savePresetBtn.addEventListener('click', () => {
            if (!state.bands.length) return;
            const name = window.prompt('Name for this custom EQ preset:');
            const clean = String(name || '').trim().slice(0, 48);
            if (!clean) return;
            const custom = loadCustomPresets().filter(p => p.name.toLowerCase() !== clean.toLowerCase());
            custom.unshift({
                name: clean,
                bands: state.bands.map(b => ({
                    type: b.type,
                    freq_hz: Math.round(b.freq_hz * 100) / 100,
                    gain_db: Math.round(b.gain_db * 100) / 100,
                    q: Math.round(b.q * 1000) / 1000,
                    enabled: b.enabled !== false,
                })),
            });
            saveCustomPresets(custom.slice(0, 20));
            rebuildPresetMenu();
        });
    }

    addBtn.addEventListener('click', () => { addBand(); });
    if (clearAllBtn) {
        clearAllBtn.addEventListener('click', () => {
            if (!state.bands.length) return;
            pushUndo();
            state.bands = [];
            state.selected = -1;
            state.presetLabel = '';
            state.presetMeta = null;
            renderPresetBrief();
            refresh();
        });
    }
    if (editGainZero) {
        editGainZero.addEventListener('click', () => {
            const band = state.bands[state.selected];
            if (!band || band.gain_db === 0) return;
            pushUndo();
            band.gain_db = 0;
            state.presetLabel = '';
            state.presetMeta = null;
            renderPresetBrief();
            refresh();
        });
    }

    editType.addEventListener('change', () => {
        const band = state.bands[state.selected];
        if (!band) return;
        pushUndo();
        band.type = editType.value;
        const t = TYPE_BY_KEY.get(band.type);
        if (t && !t.hasGain) band.gain_db = 0;
        state.presetLabel = '';
        state.presetMeta = null;
        renderPresetBrief();
        refresh();
    });
    const numericEdit = (el, key, lo, hi) => {
        el.addEventListener('change', () => {
            const band = state.bands[state.selected];
            if (!band) return;
            const v = parseFloat(el.value);
            if (!Number.isFinite(v)) return;
            pushUndo();
            band[key] = clamp(v, lo, hi);
            state.presetLabel = '';
            state.presetMeta = null;
            renderPresetBrief();
            refresh();
        });
    };
    numericEdit(editFreq, 'freq_hz', FREQ_MIN, FREQ_MAX);
    numericEdit(editGain, 'gain_db', -GAIN_LIMIT, GAIN_LIMIT);
    numericEdit(editQ, 'q', Q_MIN, Q_MAX);
    editOn.addEventListener('change', () => {
        const band = state.bands[state.selected];
        if (!band) return;
        pushUndo();
        band.enabled = editOn.checked;
        refresh();
    });
    editDel.addEventListener('click', () => removeBand(state.selected));

    // ── Public API ───────────────────────────────────────────────────
    function getPayload() {
        return {
            enabled: state.enabled,
            bands: state.bands.map(b => ({
                type: b.type,
                freq_hz: Math.round(b.freq_hz * 100) / 100,
                gain_db: Math.round(b.gain_db * 100) / 100,
                q: Math.round(b.q * 1000) / 1000,
                enabled: b.enabled,
                ...(b.source ? { source: b.source } : {}),
            })),
        };
    }

    function setPayload(saved) {
        if (!saved || typeof saved !== 'object') return;
        state.enabled = !!saved.enabled;
        enabledEl.checked = state.enabled;
        state.bands = (Array.isArray(saved.bands) ? saved.bands : [])
            .slice(0, MAX_BANDS)
            .filter(b => b && TYPE_BY_KEY.has(b.type))
            .map(b => makeBand({
                type: b.type,
                freq_hz: clamp(Number(b.freq_hz) || 1000, FREQ_MIN, FREQ_MAX),
                gain_db: clamp(Number(b.gain_db) || 0, -GAIN_LIMIT, GAIN_LIMIT),
                q: clamp(Number(b.q) || 1, Q_MIN, Q_MAX),
                enabled: b.enabled !== false,
                ...(b.source === 'tone' ? { source: 'tone' } : {}),
            }));
        state.selected = state.bands.length ? 0 : -1;
        state.presetLabel = '';
        state.presetMeta = null;
        undoStack.length = 0;
        redoStack.length = 0;
        dragStartSnap = null;
        renderPresetBrief();
        if (presetSel && state.bands.length === 0) presetSel.value = '';
        refresh({ notify: false });
    }

    function refreshSpectrum() {
        draw();
    }

    // Compact summary + live mathematical SVG mini-curve for the Zone 2
    // Studio EQ Launch Card.
    function getSummary() {
        const enabledBands = state.bands.filter(b => b.enabled !== false);
        const parts = enabledBands.slice(0, 3).map(b => {
            const f = fmtFreq(b.freq_hz);
            if (b.type === 'highpass') return `HPF ${f}`;
            if (b.type === 'lowpass') return `LPF ${f}`;
            if (b.type === 'notch') return `Notch ${f}`;
            return `${fmtGain(b.gain_db)} @ ${f}`;
        });
        const extra = enabledBands.length > 3 ? ` +${enabledBands.length - 3} more` : '';
        return {
            enabled: state.enabled,
            totalCount: state.bands.length,
            activeCount: enabledBands.length,
            presetCount: EQ_PRESETS.length,
            presetLabel: state.presetLabel,
            brief: parts.join(' · ') + extra,
        };
    }

    const IDLE_CURVE_LINE = 'M 0 19 C 16 19, 22 25, 34 24 C 46 23, 55 11, 68 12 C 79 13, 86 14, 96 13';
    const IDLE_CURVE_AREA = `${IDLE_CURVE_LINE} L 96 19 L 0 19 Z`;
    const IDLE_NODES = [[34, 24], [67, 12], [87, 13.5]];

    function renderMiniCurve(svgEl) {
        if (!svgEl) return;
        const areaEl = svgEl.querySelector('#eq-mini-area');
        const lineEl = svgEl.querySelector('#eq-mini-line');
        const nodesEl = svgEl.querySelector('#eq-mini-nodes');
        if (!areaEl || !lineEl || !nodesEl) return;
        const NS = 'http://www.w3.org/2000/svg';
        const makeDiamond = (cx, cy, strokeColor) => {
            const r = 2.4;
            const poly = document.createElementNS(NS, 'polygon');
            poly.setAttribute('points', `${cx.toFixed(1)},${(cy - r).toFixed(1)} ${(cx + r).toFixed(1)},${cy.toFixed(1)} ${cx.toFixed(1)},${(cy + r).toFixed(1)} ${(cx - r).toFixed(1)},${cy.toFixed(1)}`);
            if (strokeColor) poly.setAttribute('stroke', strokeColor);
            return poly;
        };

        if (!state.bands.length) {
            lineEl.setAttribute('d', IDLE_CURVE_LINE);
            areaEl.setAttribute('d', IDLE_CURVE_AREA);
            nodesEl.innerHTML = '';
            IDLE_NODES.forEach(([x, y]) => nodesEl.appendChild(makeDiamond(x, y)));
            return;
        }

        const W = 96, H = 38, midY = H / 2, padY = 4;
        const logSpan = Math.log(FREQ_MAX / FREQ_MIN);
        const xOfF = (f) => clamp((Math.log(clamp(f, FREQ_MIN, FREQ_MAX) / FREQ_MIN) / logSpan) * W, 1, W - 1);
        const active = state.bands.filter(b => bandIsAudible(b, state.sr));
        const N = 48;
        const samples = [];
        let maxAbs = 0;
        for (let i = 0; i <= N; i++) {
            const x = (i / N) * W;
            const f = FREQ_MIN * Math.pow(FREQ_MAX / FREQ_MIN, i / N);
            let db = 0;
            for (const b of active) db += bandResponseDb(b, f, state.sr);
            db = clamp(db, -DB_RANGE, DB_RANGE);
            if (Math.abs(db) > maxAbs) maxAbs = Math.abs(db);
            samples.push({ x, db });
        }
        // Auto-zoom vertical scale so delicate mastering presets (±1.5 dB) look vivid.
        const scaleDb = Math.max(4.0, Math.min(DB_RANGE, maxAbs * 1.35));
        const yOfDb = (db) => clamp(midY - (db / scaleDb) * (midY - padY), padY, H - padY);

        const pts = samples.map((s, idx) => `${idx === 0 ? 'M' : 'L'} ${s.x.toFixed(1)} ${yOfDb(s.db).toFixed(1)}`).join(' ');
        lineEl.setAttribute('d', pts);
        areaEl.setAttribute('d', `${pts} L ${W} ${midY} L 0 ${midY} Z`);

        nodesEl.innerHTML = '';
        state.bands.forEach((b, bi) => {
            if (b.enabled === false) return;
            const cx = xOfF(b.freq_hz);
            let dbAt = 0;
            for (const ab of active) dbAt += bandResponseDb(ab, b.freq_hz, state.sr);
            const cy = yOfDb(clamp(dbAt, -DB_RANGE, DB_RANGE));
            nodesEl.appendChild(makeDiamond(cx, cy, BAND_COLORS[bi % BAND_COLORS.length]));
        });
    }

    // Initial paint (canvas may still be 0-wide; ResizeObserver catches up).
    requestAnimationFrame(resize);
    refresh({ notify: false });

    return { getPayload, setPayload, refreshSpectrum, refreshNotices: renderNotices, getSummary, renderMiniCurve };
}
