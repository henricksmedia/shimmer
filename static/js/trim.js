// trim.js — Precision Top & Tail Editor: zoomed dB envelope, draggable
// IN/OUT & Fade handles, live WaveLab/REAPER-style curve tension diamond,
// 4 real mastering curve shapes, mouse-wheel zoom, fine steppers, and
// real-time looped audition with moving playhead.
//
// Curves here match shimmer/core/analyze/edges.py bit-for-bit, so what you
// see and audition is exactly what Shimmer exports.

import { fetchEnvelope } from './api.js';

const FLOOR_DB = -100;
const TOP_DB = 0;
const HANDLE_H = 20;            // dedicated handle track ABOVE the timing bar
const RULER_H = 16;             // clickable time ruler right below handle track
const PLOT_TOP = HANDLE_H + RULER_H;
const AUDITION_S = 2.5;         // default audition length when no fade is set
const PREROLL_S = 0.4;          // lead-in when auditioning an unfaded tail
const FADE_LEAD_S = 1.5;        // music before a fade-out when auditioning
const LOOP_GAP_MS = 350;        // brief silence between looped fade passes
const FADE_OUT_RANGE_DB = 40;   // edges.py FADE_OUT_RANGE_DB
const FADE_CLOSE = 0.1;         // edges.py FADE_CLOSE
const FADE_MAX_S = 30;          // edges.py FADE_MAX_S
const MIN_SPAN_S = 0.15;
const MAX_SPAN_S = 30.0;
const OV_FLOOR_DB = -48;
const OV_POINTS = 1000;
const SNAP_PX = 7;
const GRID_SNAP_PX = 6;
const RULER_STEPS = [0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10];
const GRAB_PX = 12;
const DRAG_LOOP_PX = 6;
const MIN_LOOP_SEL_S = 0.05;

const FADE_PRESETS = {
    head: [0, 0.2, 0.5, 1, 2],
    tail: [0, 2, 4, 6, 8],
};

// Shared curve math — identical to shimmer/core/analyze/edges.py.
function applyTension(g, tension) {
    const t = Math.max(-1, Math.min(1, Number(tension) || 0));
    if (Math.abs(t) < 1e-6) return g;
    const exp = Math.pow(2, -t * 1.6);
    return Math.pow(Math.max(0, Math.min(1, g)), exp);
}

export function fadeOutGain(u, shape = 'scurve', tension = 0) {
    const t = Math.max(0, Math.min(1, u));
    let g;
    if (shape === 'scurve') {
        g = 0.5 * (1 + Math.cos(Math.PI * t));
    } else if (shape === 'smooth') {
        g = Math.cos(0.5 * Math.PI * t);
    } else if (shape === 'linear') {
        g = 1 - t;
    } else { // 'fast' — linear in dB with linear close
        const close = Math.max(0, Math.min(1, (1 - t) / FADE_CLOSE));
        g = Math.pow(10, -FADE_OUT_RANGE_DB * t / 20) * close;
    }
    return applyTension(g, tension);
}

export function fadeInGain(u, shape = 'smooth', tension = 0) {
    const t = Math.max(0, Math.min(1, u));
    let g;
    if (shape === 'scurve') {
        g = 0.5 * (1 - Math.cos(Math.PI * t));
    } else if (shape === 'fast') {
        g = 1 - Math.cos(0.5 * Math.PI * t);
    } else if (shape === 'linear') {
        g = t;
    } else { // 'smooth' — quarter sine
        g = Math.sin(0.5 * Math.PI * t);
    }
    return applyTension(g, tension);
}

// m:ss.000, the way a DAW shows a position.
export function fmtClock(s) {
    const v = Math.max(0, s);
    const m = Math.floor(v / 60);
    const sec = v - m * 60;
    return `${m}:${sec.toFixed(3).padStart(6, '0')}`;
}

export function parseClock(text) {
    const t = String(text || '').trim();
    if (!t) return null;
    const m = /^(?:(\d+):)?(\d+(?:\.\d*)?|\.\d+)$/.exec(t);
    if (!m) return null;
    const v = (m[1] ? parseInt(m[1], 10) * 60 : 0) + parseFloat(m[2]);
    return Number.isFinite(v) ? v : null;
}

export function initTrim({
    onChange,
    getPlayhead,
    onSeek,
    onPlayFrom = null,           // (t) => void: seek main player to t and start playback
    onAuditionProcessed = null,  // (fromS, opts) => boolean: true if main player started playback
    onStopAudition = null,       // () => void: pause main player when stopping audition
    isPlayerPlaying = null,      // () => boolean
} = {}) {
    const $ = (id) => document.getElementById(id);

    const card = $('trim-card');
    const stateEl = $('trim-state');
    const toggleBtn = $('trim-toggle');
    const body = $('trim-body');
    const notice = $('edge-notice');
    const noticeTitle = $('edge-notice-title');
    const noticeDetail = $('edge-notice-detail');
    const fixBtn = $('edge-fix-btn');
    const reviewBtn = $('edge-review-btn');
    const headBtn = $('trim-edge-head');
    const tailBtn = $('trim-edge-tail');
    const zoomSel = $('trim-zoom');
    const auditionBtn = $('trim-audition');
    const loopChk = $('trim-loop');
    const gainLiveEl = $('trim-gain-live');
    const clearBtn = $('trim-clear');
    const undoBtn = $('trim-undo');
    const resetEdgeBtn = $('trim-reset-edge');
    const accWhole = $('trim-acc-whole');
    const canvas = $('trim-canvas');
    const inMs = $('trim-in-ms');
    const outMs = $('trim-out-ms');
    const fadeLabel = $('trim-fade-label');
    const fadePresets = $('trim-fade-presets');
    const fadeInput = $('trim-fade-s');
    const fadeNote = $('trim-fade-note');
    const curveHost = $('trim-curve-shapes');
    const tensionResetBtn = $('trim-tension-reset');
    const overview = $('trim-overview');
    const pinsRow = $('trim-pins');
    const pinList = $('trim-pin-list');
    const inHereBtn = $('trim-in-here');
    const fadeHereBtn = $('trim-fade-here');
    const outHereBtn = $('trim-out-here');
    const snapBoundBtn = $('trim-snap-bound');
    const snapMusicBtn = $('trim-snap-music');
    const autoEdgeBtn = $('trim-auto-edge');
    const autoDropChk = $('trim-auto-on-drop');
    const canvasWrap = $('trim-canvas-wrap');
    const trsLenEl = $('trs-len');
    const trsHeadEl = $('trs-head');
    const trsTailEl = $('trs-tail');

    const AUTO_TRIM_KEY = 'shimmer.autoTrimOnDrop';
    if (autoDropChk) {
        try { autoDropChk.checked = localStorage.getItem(AUTO_TRIM_KEY) === '1'; } catch (_) { autoDropChk.checked = false; }
        autoDropChk.addEventListener('change', () => {
            try { localStorage.setItem(AUTO_TRIM_KEY, autoDropChk.checked ? '1' : '0'); } catch (_) {}
        });
    }

    if (!card || !canvas) return null;
    const ctx = canvas.getContext('2d');
    const octx = overview ? overview.getContext('2d') : null;

    const state = {
        sessionId: null,
        durationS: 0,
        edges: null,
        edge: 'head',
        inS: 0,
        outS: null,
        fadeInS: 0,
        fadeOutS: 0,
        fadeInShape: 'smooth',
        fadeOutShape: 'scurve',
        fadeInTension: 0,
        fadeOutTension: 0,
        spanS: 3,                 // zoomed window width in seconds (scroll wheel adjusts smoothly)
        env: null,
        envKey: '',
        win: null,
        holdWin: false,
        ovEnv: null,
        dips: [],
        playheadS: null,          // main player playhead
        auditionS: null,          // live audition playhead
        auditionRaf: 0,
        auditionLoopTimer: 0,
        blobUrl: null,
        audio: null,
        hover: null,              // 'edge' | 'fade' | 'tension' | 'ruler' | 'loop-start' | 'loop-end' | 'loop-clear' | null
        dragTip: null,            // { x, y, text } floating tooltip during drag
        activeSnap: null,         // { t, label } while magnetically snapped
        loopSel: null,            // { start, end } custom drag-selected loop range on zoomed canvas
        loopBadgeBox: null,       // { x, y, w, h } clickable Loop badge for clearing loopSel
        wheelTimer: 0,
        undoStack: [],            // up to 25 trim/fade snapshots for Ctrl+Z / Undo
        smartTrim: null,          // opt-in server Smart Auto-Start / Auto-End plan
        smartNote: '',
        edgesReviewed: false,     // true once user accepted/reviewed/restored cuts so notice won't nag again            // 1-line explanation shown after clicking Auto-Start / Auto-End
    };

    const UNDO_MAX = 25;
    function takeSnapshot() {
        return {
            edge: state.edge,
            inS: state.inS,
            outS: state.outS,
            fadeInS: state.fadeInS,
            fadeOutS: state.fadeOutS,
            fadeInShape: state.fadeInShape,
            fadeOutShape: state.fadeOutShape,
            fadeInTension: state.fadeInTension,
            fadeOutTension: state.fadeOutTension,
            edgesReviewed: !!state.edgesReviewed,
        };
    }
    function sameSnap(a, b) {
        return a && b &&
            a.inS === b.inS && a.outS === b.outS &&
            a.fadeInS === b.fadeInS && a.fadeOutS === b.fadeOutS &&
            a.fadeInShape === b.fadeInShape && a.fadeOutShape === b.fadeOutShape &&
            a.fadeInTension === b.fadeInTension && a.fadeOutTension === b.fadeOutTension;
    }
    function syncUndoBtn() {
        if (undoBtn) undoBtn.disabled = state.undoStack.length === 0;
    }
    function pushUndo() {
        state.smartNote = '';
        const snap = takeSnapshot();
        const top = state.undoStack[state.undoStack.length - 1];
        if (sameSnap(top, snap)) return;
        state.undoStack.push(snap);
        if (state.undoStack.length > UNDO_MAX) state.undoStack.shift();
        syncUndoBtn();
    }
    function applyUndo() {
        const snap = state.undoStack.pop();
        if (!snap) return;
        state.edge = snap.edge;
        state.inS = snap.inS;
        state.outS = snap.outS;
        state.fadeInS = snap.fadeInS;
        state.fadeOutS = snap.fadeOutS;
        state.fadeInShape = snap.fadeInShape;
        state.fadeOutShape = snap.fadeOutShape;
        state.fadeInTension = snap.fadeInTension;
        state.fadeOutTension = snap.fadeOutTension;
        syncUndoBtn();
        syncEdgeButtons();
        fitZoom();
        refreshState();
        loadEnvelope();
    }

    const fmtS = (s) => `${s.toFixed(3)} s`;
    const fmtFade = (s) => `${+(s.toFixed(2))} s`;

    function describe(edge, where) {
        return `${edge.artifact_ms.toFixed(0)} ms burst at ` +
               `${edge.artifact_peak_db.toFixed(0)} dBFS, ` +
               `${edge.gap_ms.toFixed(0)} ms of silence before the ` +
               (where === 'head' ? 'music starts' : 'music ends');
    }

    function armed() {
        return state.inS > 0 || (state.outS != null && state.outS < state.durationS)
            || state.fadeInS > 0 || state.fadeOutS > 0;
    }

    const keptStart = () => state.inS;
    const keptEnd = () => (state.outS == null ? state.durationS : state.outS);

    function fadeLen(which) {
        const half = Math.max(0, (keptEnd() - keptStart()) / 2);
        const s = which === 'in' ? state.fadeInS : state.fadeOutS;
        return Math.min(s, FADE_MAX_S, half);
    }

    function curShape() {
        return state.edge === 'head' ? state.fadeInShape : state.fadeOutShape;
    }
    function curTension() {
        return state.edge === 'head' ? state.fadeInTension : state.fadeOutTension;
    }

    function gainAtU(u, out) {
        return out
            ? fadeOutGain(u, state.fadeOutShape, state.fadeOutTension)
            : fadeInGain(u, state.fadeInShape, state.fadeInTension);
    }

    // ── State readout ───────────────────────────────────────────────

    function refreshState() {
        stateEl.classList.remove('armed', 'clean');
        if (armed()) {
            const bits = [];
            if (state.inS > 0) bits.push(`in ${fmtClock(state.inS)}`);
            if (state.outS != null && state.outS < state.durationS) {
                bits.push(`out ${fmtClock(state.outS)}`);
            }
            if (fadeLen('in') > 0) bits.push(`${fmtFade(fadeLen('in'))} fade in`);
            if (fadeLen('out') > 0) bits.push(`${fmtFade(fadeLen('out'))} fade out`);
            stateEl.textContent = bits.join(' · ');
            stateEl.classList.add('armed');
            stateEl.title = 'Applied when you Clean & Master.';
        } else if (state.edges && !state.edges.found) {
            stateEl.textContent = 'edges clean';
            stateEl.classList.add('clean');
            stateEl.title = 'Both ends were scanned and nothing was found.';
        } else {
            stateEl.textContent = 'no edit';
            stateEl.title = 'Exporting the full file.';
        }
        if (document.activeElement !== inMs) inMs.value = fmtClock(state.inS);
        if (document.activeElement !== outMs) {
            outMs.value = (state.outS == null) ? '' : fmtClock(state.outS);
        }
        renderFade();
        renderPins();
        if (headBtn) headBtn.dataset.armed = (state.inS > 0.001 || fadeLen('in') > 0) ? '1' : '0';
        if (tailBtn) tailBtn.dataset.armed = ((state.outS != null && state.outS < state.durationS - 0.001) || fadeLen('out') > 0) ? '1' : '0';
        if (trsLenEl) {
            if (state.durationS > 0) {
                const kept = Math.max(0, keptEnd() - keptStart());
                const cutS = Math.max(0, state.durationS - kept);
                const fmtShort = (s) => fmtClock(s).replace(/\d$/, '');
                trsLenEl.textContent = cutS >= 0.01
                    ? `${fmtShort(kept)} (−${cutS.toFixed(1)}s)`
                    : `${fmtShort(state.durationS)} (full)`;
            } else {
                trsLenEl.textContent = '—';
            }
        }
        if (trsHeadEl) {
            const hParts = [];
            if (state.inS > 0.001) hParts.push(`in ${fmtClock(state.inS).replace(/\d$/, '')}`);
            if (fadeLen('in') > 0) hParts.push(`${fmtFade(fadeLen('in'))} ${state.fadeInShape}`);
            trsHeadEl.textContent = hParts.length ? hParts.join(' · ') : 'Untouched';
        }
        if (trsTailEl) {
            const tParts = [];
            if (state.outS != null && state.outS < state.durationS - 0.001) {
                tParts.push(`out ${fmtClock(state.outS).replace(/\d$/, '')}`);
            }
            if (fadeLen('out') > 0) tParts.push(`${fmtFade(fadeLen('out'))} ${state.fadeOutShape}`);
            trsTailEl.textContent = tParts.length ? tParts.join(' · ') : 'Untouched';
        }
        // Hide the "Use suggested cut" banner once the user has already
        // reviewed/accepted cuts (including restored recipes) or covered every flagged end.
        const e = state.edges || {};
        if (state.edgesReviewed) {
            notice.hidden = true;
        } else if (e.found) {
            const headCovered = !e.head || state.inS > 0.005;
            const tailCovered = !e.tail || (state.outS != null && state.outS < state.durationS - 0.005);
            if (headCovered && tailCovered) {
                state.edgesReviewed = true;
                notice.hidden = true;
            }
        }
        if (onChange) onChange(getTrim());
    }

    function renderFade() {
        const head = state.edge === 'head';
        const cur = head ? state.fadeInS : state.fadeOutS;
        fadeLabel.textContent = head ? 'Fade in' : 'Fade out';
        fadePresets.textContent = '';
        const presets = FADE_PRESETS[head ? 'head' : 'tail'];
        for (const p of presets) {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'viz-mode-btn';
            b.textContent = p === 0 ? 'Off' : `${p} s`;
            const on = Math.abs(cur - p) < 1e-4;
            b.classList.toggle('active', on);
            b.setAttribute('aria-pressed', on ? 'true' : 'false');
            b.addEventListener('click', () => pickFade(p));
            fadePresets.appendChild(b);
        }
        if (fadeInput && document.activeElement !== fadeInput) {
            fadeInput.value = cur > 0 ? String(+cur.toFixed(2)) : '0';
        }
        if (curveHost) {
            const sh = curShape();
            curveHost.querySelectorAll('[data-shape]').forEach((b) => {
                const on = b.dataset.shape === sh;
                b.classList.toggle('active', on);
                b.setAttribute('aria-pressed', on ? 'true' : 'false');
            });
            curveHost.style.opacity = cur > 0 ? '1' : '0.45';
        }
        if (tensionResetBtn) {
            const tn = curTension();
            const show = cur > 0 && Math.abs(tn) >= 0.01;
            tensionResetBtn.hidden = !show;
            if (show) {
                const pct = Math.round(tn * 100);
                tensionResetBtn.textContent = `Bend ${pct > 0 ? '+' : ''}${pct}% ×`;
            }
        }
        if (fadeNote) {
            const len = fadeLen(head ? 'in' : 'out');
            if (state.smartNote) {
                fadeNote.textContent = state.smartNote;
                fadeNote.title = state.smartNote;
            } else if (cur <= 0) {
                fadeNote.textContent = 'Pull +Fade or pick a length.';
                fadeNote.title = '';
            } else {
                const at = head ? keptStart() + len : keptEnd() - len;
                const held = len < cur - 1e-6 ? ` (capped to half song: ${fmtFade(len)})` : '';
                fadeNote.textContent = head
                    ? `Full level at ${fmtClock(at)}${held}`
                    : `Fade starts at ${fmtClock(at)}${held}`;
                fadeNote.title = fadeNote.textContent;
            }
        }
    }

    function setFade(which, len, roundStep = 0.01) {
        const clamped = Math.max(0, Math.min(FADE_MAX_S, len));
        const v = roundStep > 0 ? Math.round(clamped / roundStep) * roundStep : clamped;
        const clean = Math.round(v * 1000) / 1000;
        if (which === 'in') state.fadeInS = clean;
        else state.fadeOutS = clean;
    }

    function pickFade(p) {
        pushUndo();
        setFade(state.edge === 'head' ? 'in' : 'out', p, 0.001);
        fitZoom();
        refreshState();
        loadEnvelope();
    }

    function fitZoom() {
        const len = state.edge === 'head' ? state.fadeInS : state.fadeOutS;
        if (!(len > 0)) return;
        const need = Math.min(MAX_SPAN_S, len + Math.max(0.6, len * 0.25));
        if (state.spanS >= need) return;
        state.spanS = need;
        syncZoomSelect();
    }

    function syncZoomSelect() {
        if (!zoomSel) return;
        // Pick nearest option so the dropdown reflects current zoom cleanly.
        let best = zoomSel.options[0];
        let bestDiff = Infinity;
        for (const o of zoomSel.options) {
            const d = Math.abs(parseFloat(o.value) - state.spanS);
            if (d < bestDiff) { bestDiff = d; best = o; }
        }
        if (best) zoomSel.value = best.value;
    }

    // ── Edge Artifact Notice ────────────────────────────────────────

    function showNotice() {
        const e = state.edges || {};
        if (!e.found) { notice.hidden = true; return; }
        const head = e.head, tail = e.tail;
        const where = head ? 'head' : 'tail';
        const both = head && tail;
        noticeTitle.textContent = both
            ? 'Artifacts found at both ends of this track'
            : `${where === 'head' ? 'Head' : 'Tail'} artifact found in this track`;
        const lines = [];
        if (head) lines.push(`Head — ${describe(head, 'head')}. Suggested in point ${fmtS(head.suggested_s)}.`);
        if (tail) lines.push(`Tail — ${describe(tail, 'tail')}. Suggested out point ${fmtS(tail.suggested_s)}.`);
        noticeDetail.textContent = lines.join('  ');
        state.edge = head ? 'head' : 'tail';
        syncEdgeButtons();
        notice.hidden = false;
        fixBtn.textContent = both ? 'Use both suggested cuts' : 'Use suggested cut';
    }

    // ── Geometry & Drawing ──────────────────────────────────────────

    function windowFor() {
        const span = Math.min(Math.max(MIN_SPAN_S, state.spanS || 3), state.durationS || 3);
        const dur = state.durationS;
        const t = state.edge === 'head' ? keptStart() : keptEnd();
        const w = state.win;
        if (w && w.edge === state.edge && Math.abs((w.end - w.start) - span) < 1e-4) {
            const margin = 0.08 * span;
            const okLeft = t >= w.start + margin || w.start <= 0;
            const okRight = t <= w.end - margin || w.end >= dur;
            if (state.holdWin || (okLeft && okRight && t >= w.start && t <= w.end)) {
                return { start: w.start, end: w.end };
            }
        }
        const f = fadeLen(state.edge === 'head' ? 'in' : 'out');
        let start;
        if (state.edge === 'head') {
            start = t - Math.min(0.25 * span, Math.max(0.05 * span, span - f - 0.3));
        } else {
            start = t - Math.max(0.75 * span, Math.min(0.92 * span, f + 0.15 * span));
        }
        start = Math.max(0, Math.min(Math.max(0, dur - span), start));
        const end = dur > 0 ? Math.min(dur, start + span) : start + span;
        state.win = { edge: state.edge, start, end };
        return { start, end };
    }

    // Detect where the audible music starts/ends above the silence floor (-55 dBFS)
    // using edge detection or the loaded dB envelope.
    function musicEdge(which) {
        if (!(state.durationS > 0)) return null;
        const det = state.edges && state.edges[which];
        if (det && Number.isFinite(det.program_s)) return det.program_s;
        const env = (state.env && state.env.db && state.env.db.length
            && ((which === 'head' && state.env.start_s <= 0.05)
                || (which === 'tail' && state.env.end_s >= state.durationS - 0.05)))
            ? state.env
            : (state.ovEnv && state.ovEnv.db && state.ovEnv.db.length ? state.ovEnv : null);
        if (!env) return null;
        const db = env.db, n = db.length;
        const e0 = env.start_s, e1 = env.end_s;
        const tOf = (i) => e0 + (i / Math.max(1, n - 1)) * (e1 - e0);
        const thr = env === state.ovEnv ? -44 : -55;
        if (which === 'head') {
            for (let i = 0; i < n; i++) {
                if (db[i] > thr) return Math.max(0, tOf(i) - 0.01);
            }
        } else {
            for (let i = n - 1; i >= 0; i--) {
                if (db[i] > thr) return Math.min(state.durationS, tOf(i) + 0.025);
            }
        }
        return null;
    }

    // Common magnetic snap targets for the current song.
    function snapPoints() {
        const dur = state.durationS;
        if (!(dur > 0)) return [];
        const pts = [
            { t: 0, label: 'Start of song', kind: 'bound' },
            { t: dur, label: 'End of song', kind: 'bound' },
        ];
        const ms = musicEdge('head');
        if (ms != null && ms > 0.02 && ms < dur - 0.1) {
            pts.push({ t: ms, label: 'Music starts', kind: 'music' });
        }
        const me = musicEdge('tail');
        if (me != null && me < dur - 0.02 && me > 0.1) {
            pts.push({ t: me, label: 'Music ends', kind: 'music' });
        }
        const e = state.edges || {};
        if (e.head && Number.isFinite(e.head.suggested_s)) {
            pts.push({ t: e.head.suggested_s, label: 'Suggested cut', kind: 'artifact' });
        }
        if (e.tail && Number.isFinite(e.tail.suggested_s)) {
            pts.push({ t: e.tail.suggested_s, label: 'Suggested cut', kind: 'artifact' });
        }
        for (const p of state.dips) {
            pts.push({ t: p.at_s, label: 'Level dip', kind: 'dip' });
        }
        if (state.playheadS != null && Number.isFinite(state.playheadS)) {
            pts.push({ t: state.playheadS, label: 'Playhead', kind: 'playhead' });
        }
        return pts;
    }

    function rulerStepFor(span) {
        const rawStep = Math.max(1e-6, span) / 8;
        return RULER_STEPS.find((s) => s >= rawStep) || 10;
    }

    function snapDetailTime(rawT, xFor, free, win = null) {
        const clamped = Math.max(0, Math.min(state.durationS, rawT));
        if (free) return { t: clamped, label: null };
        let best = null, bestPx = SNAP_PX + 1;
        const rx = xFor(clamped);
        for (const pt of snapPoints()) {
            const d = Math.abs(xFor(pt.t) - rx);
            if (d <= SNAP_PX && d < bestPx) { best = pt; bestPx = d; }
        }
        // Also snap magnetically to visible vertical ruler timing lines (closest pixel wins)
        const w = win || windowFor();
        const span = Math.max(1e-6, w.end - w.start);
        const tStep = rulerStepFor(span);
        const tickT = Math.round(Math.round(clamped / tStep) * tStep * 1000) / 1000;
        if (tickT >= Math.max(0, w.start - 1e-6) && tickT <= Math.min(state.durationS, w.end + 1e-6)) {
            const dGrid = Math.abs(xFor(tickT) - rx);
            if (dGrid <= GRID_SNAP_PX && dGrid < bestPx) {
                best = { t: tickT, label: 'Grid' };
                bestPx = dGrid;
            }
        }
        return best ? { t: best.t, label: best.label } : { t: clamped, label: null };
    }

    function fadeSpan() {
        if (state.edge === 'head') {
            const len = fadeLen('in');
            return len > 0 ? { a: keptStart(), b: keptStart() + len, out: false } : null;
        }
        const len = fadeLen('out');
        return len > 0 ? { a: keptEnd() - len, b: keptEnd(), out: true } : null;
    }

    const yFor = (db, h) => {
        const plotH = Math.max(1, h - PLOT_TOP);
        return PLOT_TOP + plotH - ((Math.max(db, FLOOR_DB) - FLOOR_DB) / (TOP_DB - FLOOR_DB)) * plotH;
    };

    function draw() {
        drawDetail();
        drawOverview();
    }

    function sizeCanvas(cv, cx) {
        const dpr = window.devicePixelRatio || 1;
        const w = cv.clientWidth, h = cv.clientHeight;
        if (!w || !h) return null;
        if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
            cv.width = Math.round(w * dpr);
            cv.height = Math.round(h * dpr);
        }
        cx.setTransform(dpr, 0, 0, dpr, 0, 0);
        cx.clearRect(0, 0, w, h);
        return { w, h };
    }

    // ── Whole-Song Overview Bar ─────────────────────────────────────

    const ovX = (t, w) => (state.durationS > 0 ? (t / state.durationS) * w : 0);
    const ovY = (db, h) =>
        h - ((Math.max(db, OV_FLOOR_DB) - OV_FLOOR_DB) / (TOP_DB - OV_FLOOR_DB)) * h;

    function ovHandles(w) {
        const fin = fadeLen('in'), fout = fadeLen('out');
        return {
            in: ovX(keptStart(), w),
            out: ovX(keptEnd(), w),
            fadeIn: ovX(keptStart() + fin, w),
            fadeOut: ovX(keptEnd() - fout, w),
        };
    }

    function drawOverview() {
        if (!overview || !octx || body.hidden) return;
        const size = sizeCanvas(overview, octx);
        if (!size) return;
        const { w, h } = size;
        const cx = octx;
        const css = getComputedStyle(document.documentElement);
        const line = css.getPropertyValue('--line').trim() || '#252c37';
        const amber = css.getPropertyValue('--amber').trim() || '#f5a524';
        const cyan = css.getPropertyValue('--cyan').trim() || '#38bdf8';
        const fg2 = css.getPropertyValue('--fg-2').trim() || '#9aa5b4';
        const fg3 = css.getPropertyValue('--fg-3').trim() || '#566171';
        cx.font = '9px var(--font-mono), monospace';

        const dur = state.durationS;
        const step = dur > 360 ? 60 : dur > 120 ? 30 : 15;
        cx.strokeStyle = line;
        cx.lineWidth = 1;
        for (let t = step; t < dur; t += step) {
            const x = Math.round(ovX(t, w)) + 0.5;
            cx.beginPath(); cx.moveTo(x, 0); cx.lineTo(x, h); cx.stroke();
            cx.fillStyle = fg3;
            cx.fillText(fmtClock(t).replace(/\.\d+$/, ''), x + 3, h - 3);
        }

        const env = state.ovEnv;
        if (env && env.db.length) {
            const db = env.db, n = db.length, mid = h / 2;
            cx.beginPath();
            for (let i = 0; i < n; i++) {
                const x = (i / (n - 1)) * w;
                const a = (h - ovY(db[i], h)) / 2;
                if (i === 0) cx.moveTo(x, mid - a); else cx.lineTo(x, mid - a);
            }
            for (let i = n - 1; i >= 0; i--) {
                const x = (i / (n - 1)) * w;
                cx.lineTo(x, mid + (h - ovY(db[i], h)) / 2);
            }
            cx.closePath();
            cx.fillStyle = 'rgba(56,189,248,.34)';
            cx.fill();
            cx.strokeStyle = cyan;
            cx.lineWidth = 0.8;
            cx.stroke();
        } else {
            cx.fillStyle = fg3;
            cx.fillText('loading…', 8, h / 2);
        }

        const hd = ovHandles(w);

        // Highlight the region currently shown in the zoomed editor below.
        const win = windowFor();
        if (dur > 0) {
            const wx0 = ovX(win.start, w), wx1 = ovX(win.end, w);
            cx.fillStyle = 'rgba(255,255,255,0.06)';
            cx.fillRect(wx0, 0, Math.max(2, wx1 - wx0), h);
            cx.strokeStyle = 'rgba(255,255,255,0.22)';
            cx.lineWidth = 1;
            cx.strokeRect(wx0 + 0.5, 0.5, Math.max(2, wx1 - wx0) - 1, h - 1);
        }

        const shade = (a, b, out) => {
            const steps = Math.max(2, Math.round(b - a));
            for (let i = 0; i < steps; i++) {
                const u = (i + 0.5) / steps;
                cx.fillStyle = `rgba(11,13,16,${(0.75 * (1 - gainAtU(u, out))).toFixed(3)})`;
                cx.fillRect(a + (i / steps) * (b - a), 0, (b - a) / steps + 0.5, h);
            }
        };
        if (fadeLen('in') > 0) shade(hd.in, hd.fadeIn, false);
        if (fadeLen('out') > 0) shade(hd.fadeOut, hd.out, true);

        cx.fillStyle = 'rgba(11,13,16,.72)';
        cx.fillRect(0, 0, Math.max(0, hd.in), h);
        cx.fillRect(hd.out, 0, Math.max(0, w - hd.out), h);

        for (const p of state.dips) {
            const x = Math.round(ovX(p.at_s, w)) + 0.5;
            cx.strokeStyle = fg2;
            cx.setLineDash([2, 3]);
            cx.lineWidth = 1;
            cx.beginPath(); cx.moveTo(x, 10); cx.lineTo(x, h); cx.stroke();
            cx.setLineDash([]);
            cx.fillStyle = fg2;
            cx.beginPath();
            cx.moveTo(x - 4, 0); cx.lineTo(x + 4, 0); cx.lineTo(x, 7);
            cx.closePath(); cx.fill();
        }

        // Cyan zoom viewport bracket showing which slice the bottom view is inspecting
        if (dur > 0) {
            const win = windowFor();
            const vx0 = ovX(win.start, w);
            const vx1 = ovX(win.end, w);
            const vw = Math.max(4, vx1 - vx0);
            cx.fillStyle = 'rgba(56, 189, 248, 0.15)';
            cx.fillRect(vx0, 0, vw, h);
            cx.strokeStyle = 'rgba(56, 189, 248, 0.8)';
            cx.lineWidth = 1.25;
            cx.strokeRect(vx0 + 0.5, 0.5, Math.max(3, vw - 1), h - 1);
        }

        const ph = state.auditionS != null ? state.auditionS : state.playheadS;
        if (ph != null && dur > 0) {
            const x = Math.round(ovX(ph, w)) + 0.5;
            cx.strokeStyle = '#fff';
            cx.lineWidth = 1.5;
            cx.beginPath(); cx.moveTo(x, 0); cx.lineTo(x, h); cx.stroke();
        }

        cx.strokeStyle = amber;
        cx.fillStyle = amber;
        cx.lineWidth = 2;
        for (const [x, label, right] of [[hd.in, 'IN', true], [hd.out, 'OUT', false]]) {
            cx.beginPath(); cx.moveTo(x, 0); cx.lineTo(x, h); cx.stroke();
            const tw = label === 'IN' ? 18 : 26;
            const bx = right ? x : x - tw;
            cx.fillRect(Math.max(0, Math.min(w - tw, bx)), 0, tw, 12);
            cx.fillStyle = '#0b0d10';
            cx.fillText(label, Math.max(0, Math.min(w - tw, bx)) + 4, 9);
            cx.fillStyle = amber;
        }
    }

    function ovTime(clientX) {
        const r = overview.getBoundingClientRect();
        return Math.max(0, Math.min(1, (clientX - r.left) / r.width)) * state.durationS;
    }

    function snapToPin(t, w, free) {
        const clamped = Math.max(0, Math.min(state.durationS, t));
        if (free) return clamped;
        const pts = snapPoints();
        let best = clamped, bestPx = SNAP_PX + 1;
        for (const p of pts) {
            const d = Math.abs(ovX(p.t, w) - ovX(clamped, w));
            if (d < bestPx) { best = p.t; bestPx = d; }
        }
        return bestPx <= SNAP_PX ? best : clamped;
    }

    function ovHit(px, py, w) {
        const hd = ovHandles(w);
        const inTab = py <= 14 && px >= Math.max(0, hd.in - 2) && px <= Math.min(w, hd.in + 22);
        const outTab = py <= 14 && px >= Math.max(0, hd.out - 28) && px <= Math.min(w, hd.out + 2);
        const nearIn = Math.abs(px - hd.in) <= GRAB_PX || inTab;
        const nearOut = Math.abs(px - hd.out) <= GRAB_PX || outTab;
        if (nearOut && (!nearIn || Math.abs(px - hd.out) <= Math.abs(px - hd.in))) return 'out';
        if (nearIn) return 'in';
        return 'seek';
    }

    if (overview) {
        overview.addEventListener('pointermove', (e) => {
            if (!(state.durationS > 0)) return;
            const r = overview.getBoundingClientRect();
            const hit = ovHit(e.clientX - r.left, e.clientY - r.top, r.width);
            overview.style.cursor = hit === 'seek' ? 'pointer' : 'ew-resize';
        });

        overview.addEventListener('pointerdown', (e) => {
            if (!(state.durationS > 0)) return;
            overview.setPointerCapture(e.pointerId);
            const r = overview.getBoundingClientRect();
            const w = r.width, px = e.clientX - r.left, py = e.clientY - r.top;
            const grab = ovHit(px, py, w);

            if (grab === 'seek') {
                const seekTo = (ev) => {
                    const t = ovTime(ev.clientX);
                    state.playheadS = t;
                    if (onSeek) onSeek(t);
                    drawOverview();
                };
                seekTo(e);
                const up = () => {
                    overview.removeEventListener('pointermove', seekTo);
                    overview.removeEventListener('pointerup', up);
                };
                overview.addEventListener('pointermove', seekTo);
                overview.addEventListener('pointerup', up);
                return;
            }

            state.edge = grab === 'in' ? 'head' : 'tail';
            syncEdgeButtons();
            pushUndo();

            const move = (ev) => {
                const t = ovTime(ev.clientX);
                setMarker(snapToPin(t, w, ev.altKey));
                fitZoom();
                refreshState();
                draw();
            };
            move(e);
            const up = () => {
                overview.removeEventListener('pointermove', move);
                overview.removeEventListener('pointerup', up);
                loadEnvelope();
            };
            overview.addEventListener('pointermove', move);
            overview.addEventListener('pointerup', up);
        });
    }

    function renderPins() {
        if (!pinsRow || !pinList) return;
        pinsRow.hidden = !state.dips.length;
        pinList.textContent = '';
        for (const p of [...state.dips].sort((a, b) => a.at_s - b.at_s)) {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'btn btn-ghost btn-sm';
            b.textContent = fmtClock(p.at_s).replace(/(\.\d)\d\d$/, '$1');
            b.title = `Set OUT here. The level drops ${p.dip_db} dB under the song, then rises ${p.rise_db} dB.`;
            const on = state.outS != null && Math.abs(state.outS - p.at_s) < 0.005;
            b.classList.toggle('active', on);
            b.setAttribute('aria-pressed', on ? 'true' : 'false');
            b.addEventListener('click', () => {
                pushUndo();
                state.edge = 'tail';
                syncEdgeButtons();
                setMarker(p.at_s);
                loadEnvelope();
            });
            pinList.appendChild(b);
        }
    }

    function markAtPlayhead(which) {
        const t = getPlayhead ? getPlayhead() : null;
        if (t == null || !Number.isFinite(t) || !(state.durationS > 0)) return;
        pushUndo();
        if (which === 'fade') {
            if (state.edge === 'head') {
                const len = t - keptStart();
                if (len <= 0.01) return;
                setFade('in', len, 0.01);
            } else {
                const len = keptEnd() - t;
                if (len <= 0.01) return;
                setFade('out', len, 0.01);
            }
            fitZoom();
            refreshState();
            loadEnvelope();
            return;
        }
        if (which === 'out' && t < keptStart() + 1) return;
        if (which === 'in' && t > keptEnd() - 1) return;
        let at = t;
        if (which === 'out') {
            const pin = state.dips
                .filter((p) => p.at_s <= t + 0.5 && p.at_s >= t - 1.5)
                .sort((a, b) => Math.abs(a.at_s - t) - Math.abs(b.at_s - t))[0];
            if (pin) at = pin.at_s;
        }
        state.edge = which === 'in' ? 'head' : 'tail';
        syncEdgeButtons();
        if (body.hidden) setOpen(true);
        setMarker(at);
        loadEnvelope();
    }
    if (inHereBtn) inHereBtn.addEventListener('click', () => markAtPlayhead('in'));
    if (fadeHereBtn) fadeHereBtn.addEventListener('click', () => markAtPlayhead('fade'));
    if (outHereBtn) outHereBtn.addEventListener('click', () => markAtPlayhead('out'));

    setInterval(() => {
        if (body.hidden || !getPlayhead) return;
        const t = getPlayhead();
        const v = Number.isFinite(t) ? t : null;
        if (v === state.playheadS) return;
        state.playheadS = v;
        drawOverview();
    }, 200);

    async function loadOverview() {
        if (!state.sessionId || !(state.durationS > 0)) return;
        const sid = state.sessionId;
        try {
            const env = await fetchEnvelope(sid, 0, state.durationS, OV_POINTS, 'rms');
            if (state.sessionId !== sid) return;
            state.ovEnv = env;
        } catch (_) {
            state.ovEnv = null;
        }
        drawOverview();
    }

    // ── Zoomed Precision Canvas ─────────────────────────────────────

    function detailMetrics(w, h) {
        const win = windowFor();
        const span = Math.max(1e-6, win.end - win.start);
        const xFor = (t) => ((t - win.start) / span) * w;
        const tFor = (x) => win.start + (x / Math.max(1, w)) * span;
        const marker = state.edge === 'head' ? keptStart() : keptEnd();
        const mx = xFor(marker);
        const f = fadeSpan();
        const fx = f ? xFor(f.out ? f.a : f.b) : mx;

        // Non-overlapping handle pill boxes inside the top handle track (y = 2..HANDLE_H-2).
        // Both IN and OUT stay strictly inside the kept audio side so OUT never sticks past the song.
        const head = state.edge === 'head';
        const eW = head ? 26 : 32;
        const fW = f ? 50 : 48;
        let edgeBox, fadeBox;
        if (head) {
            const ex = Math.max(2, Math.min(w - eW - fW - 6, mx));
            const rawFx = f ? fx : (ex + eW + 4);
            const fxBox = Math.max(ex + eW + 4, Math.min(w - fW - 2, rawFx));
            edgeBox = { x: ex, w: eW, label: 'IN' };
            fadeBox = { x: fxBox, w: fW, label: f ? 'FADE ►' : '+ Fade' };
        } else {
            const ex = Math.max(fW + 6, Math.min(w - eW - 2, mx - eW));
            const rawFx = f ? (fx - fW) : (ex - fW - 4);
            const fxBox = Math.max(2, Math.min(ex - fW - 4, rawFx));
            edgeBox = { x: ex, w: eW, label: 'OUT' };
            fadeBox = { x: fxBox, w: fW, label: f ? '◄ FADE' : '+ Fade' };
        }

        let tensionPt = null;
        if (f) {
            const midT = 0.5 * (f.a + f.b);
            const g = gainAtU(0.5, f.out);
            const db = g > 0 ? 20 * Math.log10(g) : FLOOR_DB;
            tensionPt = { x: xFor(midT), y: yFor(db, h) };
        }
        return { win, span, xFor, tFor, marker, mx, f, fx, edgeBox, fadeBox, tensionPt };
    }

    function hitTestDetail(px, py, w, h) {
        const m = detailMetrics(w, h);
        // 1. Handle track above the timing bar: exact pill hitboxes never collide
        if (py <= HANDLE_H + 2) {
            if (px >= m.fadeBox.x - 3 && px <= m.fadeBox.x + m.fadeBox.w + 3) return 'fade';
            if (px >= m.edgeBox.x - 3 && px <= m.edgeBox.x + m.edgeBox.w + 3) return 'edge';
            return null;
        }
        // 2. Timing bar right below the handle track → click to audition from here
        if (py <= PLOT_TOP) return 'ruler';
        // 3. Center tension diamond on the curve
        if (m.tensionPt) {
            const dx = px - m.tensionPt.x, dy = py - m.tensionPt.y;
            if (Math.hypot(dx, dy) <= 13) return 'tension';
        }
        // 4. Vertical lines inside the waveform plot
        if (m.f && Math.abs(px - m.fx) <= GRAB_PX && (! (Math.abs(px - m.mx) < Math.abs(px - m.fx)))) return 'fade';
        if (Math.abs(px - m.mx) <= GRAB_PX) return 'edge';
        if (m.f && Math.abs(px - m.fx) <= GRAB_PX) return 'fade';
        // 5. Active custom loop badge (click to clear) and loop edges (drag to resize)
        if (state.loopBadgeBox) {
            const b = state.loopBadgeBox;
            if (px >= b.x - 2 && px <= b.x + b.w + 2 && py >= b.y - 2 && py <= b.y + b.h + 2) {
                return 'loop-clear';
            }
        }
        if (state.loopSel && state.loopSel.end > state.loopSel.start) {
            const lx0 = m.xFor(state.loopSel.start);
            const lx1 = m.xFor(state.loopSel.end);
            const d0 = Math.abs(px - lx0);
            const d1 = Math.abs(px - lx1);
            if (Math.min(d0, d1) <= 8) return d0 <= d1 ? 'loop-start' : 'loop-end';
        }
        return null;
    }

    function drawDetail() {
        const size = sizeCanvas(canvas, ctx);
        if (!size) return;
        const { w, h } = size;

        const css = getComputedStyle(document.documentElement);
        const line = css.getPropertyValue('--line').trim() || '#252c37';
        const amber = css.getPropertyValue('--amber').trim() || '#f5a524';
        const teal = css.getPropertyValue('--teal').trim() || '#2dd4bf';
        const cyan = css.getPropertyValue('--cyan').trim() || '#38bdf8';
        const fg2 = css.getPropertyValue('--fg-2').trim() || '#9aa5b4';
        const fg3 = css.getPropertyValue('--fg-3').trim() || '#566171';

        const m = detailMetrics(w, h);
        const { win, span, xFor, mx, f, fx, edgeBox, fadeBox, tensionPt } = m;

        // Row 1: Dedicated Handle Track above the timing bar
        ctx.fillStyle = 'rgba(0,0,0,0.28)';
        ctx.fillRect(0, 0, w, HANDLE_H);
        ctx.strokeStyle = line;
        ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(0, HANDLE_H + 0.5); ctx.lineTo(w, HANDLE_H + 0.5); ctx.stroke();

        // Row 2: Clickable Time Ruler right below the handle track
        ctx.fillStyle = 'rgba(255,255,255,0.03)';
        ctx.fillRect(0, HANDLE_H, w, RULER_H);
        ctx.strokeStyle = line;
        ctx.beginPath(); ctx.moveTo(0, PLOT_TOP + 0.5); ctx.lineTo(w, PLOT_TOP + 0.5); ctx.stroke();

        // Nice time grid ticks (shared step with magnetic ruler snap)
        const tStep = rulerStepFor(span);
        const firstTick = Math.ceil(win.start / tStep) * tStep;
        ctx.font = '9px var(--font-mono), monospace';
        for (let t = firstTick; t <= win.end + 1e-6; t += tStep) {
            const x = Math.round(xFor(t)) + 0.5;
            ctx.strokeStyle = 'rgba(255,255,255,0.05)';
            ctx.beginPath(); ctx.moveTo(x, PLOT_TOP); ctx.lineTo(x, h); ctx.stroke();
            ctx.strokeStyle = line;
            ctx.beginPath(); ctx.moveTo(x, PLOT_TOP - 4); ctx.lineTo(x, PLOT_TOP); ctx.stroke();
            ctx.fillStyle = fg2;
            const lbl = tStep < 1 ? fmtClock(t).replace(/0$/, '') : fmtClock(t).replace(/\.\d+$/, '');
            if (x < w - 36) ctx.fillText(lbl, x + 3, HANDLE_H + 11);
        }

        // dB grid
        for (const db of [-20, -40, -60, -80]) {
            const y = yFor(db, h);
            ctx.strokeStyle = line;
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(0, y + 0.5);
            ctx.lineTo(w, y + 0.5);
            ctx.stroke();
            ctx.fillStyle = fg3;
            ctx.fillText(`${db}`, 3, y - 2);
        }

        // Envelope
        if (state.env && state.env.db.length) {
            const db = state.env.db;
            const e0 = state.env.start_s, e1 = state.env.end_s;
            const tOf = (i) => e0 + (i / (db.length - 1)) * (e1 - e0);
            ctx.beginPath();
            ctx.moveTo(xFor(tOf(0)), yFor(db[0], h));
            for (let i = 1; i < db.length; i++) {
                ctx.lineTo(xFor(tOf(i)), yFor(db[i], h));
            }
            ctx.strokeStyle = cyan;
            ctx.lineWidth = 1.25;
            ctx.stroke();
            ctx.lineTo(xFor(tOf(db.length - 1)), h);
            ctx.lineTo(xFor(tOf(0)), h);
            ctx.closePath();
            ctx.fillStyle = 'rgba(56,189,248,.16)';
            ctx.fill();
        } else {
            ctx.fillStyle = fg3;
            ctx.fillText('loading…', 8, PLOT_TOP + (h - PLOT_TOP) / 2);
        }

        // Custom drag-selected loop band
        state.loopBadgeBox = null;
        if (state.loopSel && state.loopSel.end - state.loopSel.start >= MIN_LOOP_SEL_S) {
            const lx0 = Math.max(0, Math.min(w, xFor(state.loopSel.start)));
            const lx1 = Math.max(0, Math.min(w, xFor(state.loopSel.end)));
            if (lx1 > lx0 + 1) {
                // Highlight fill across plot + accent bar in ruler
                ctx.fillStyle = 'rgba(56,189,248,0.16)';
                ctx.fillRect(lx0, PLOT_TOP, lx1 - lx0, h - PLOT_TOP);
                ctx.fillStyle = 'rgba(56,189,248,0.32)';
                ctx.fillRect(lx0, HANDLE_H, lx1 - lx0, RULER_H);
                // Crisp vertical loop bracket lines
                const startHot = state.hover === 'loop-start';
                const endHot = state.hover === 'loop-end';
                ctx.strokeStyle = startHot ? '#fff' : cyan;
                ctx.lineWidth = startHot ? 2.2 : 1.5;
                ctx.beginPath(); ctx.moveTo(lx0 + 0.5, HANDLE_H); ctx.lineTo(lx0 + 0.5, h); ctx.stroke();
                ctx.strokeStyle = endHot ? '#fff' : cyan;
                ctx.lineWidth = endHot ? 2.2 : 1.5;
                ctx.beginPath(); ctx.moveTo(lx1 - 0.5, HANDLE_H); ctx.lineTo(lx1 - 0.5, h); ctx.stroke();
                // Compact clickable "LOOP 2.25s ×" pill to clear the loop
                const durS = state.loopSel.end - state.loopSel.start;
                const badgeText = `LOOP ${durS.toFixed(durS < 1 ? 2 : 1)}s ×`;
                ctx.font = 'bold 9.5px var(--font-mono), monospace';
                const bw = Math.ceil(ctx.measureText(badgeText).width) + 12;
                const bh = 16;
                const bx = Math.max(4, Math.min(w - bw - 4, lx0 + 4));
                const by = PLOT_TOP + 4;
                const clearHot = state.hover === 'loop-clear';
                ctx.fillStyle = clearHot ? '#fff' : 'rgba(11,13,16,0.88)';
                ctx.strokeStyle = cyan;
                ctx.lineWidth = 1;
                ctx.fillRect(bx, by, bw, bh);
                ctx.strokeRect(bx + 0.5, by + 0.5, bw - 1, bh - 1);
                ctx.fillStyle = clearHot ? '#071418' : cyan;
                ctx.fillText(badgeText, bx + 6, by + 11);
                state.loopBadgeBox = { x: bx, y: by, w: bw, h: bh };
            }
        }

        // Detected artifact highlight
        const det = state.edges && state.edges[state.edge];
        if (det) {
            const a = xFor(det.artifact_start_s), b = xFor(det.artifact_end_s);
            ctx.fillStyle = 'rgba(240,82,107,.24)';
            ctx.fillRect(a, PLOT_TOP, Math.max(2, b - a), h - PLOT_TOP);
            ctx.fillStyle = '#fda4af';
            ctx.fillText('detected', Math.min(a + 3, w - 52), PLOT_TOP + 11);
        }

        // Fade shaded amplitude attenuation overlay + curve + tension diamond
        const fadeHot = state.hover === 'fade';
        if (f) {
            const xa = xFor(f.a), xb = xFor(f.b);
            const steps = 120;
            ctx.beginPath();
            ctx.moveTo(xa, PLOT_TOP);
            for (let i = 0; i <= steps; i++) {
                const u = i / steps;
                const g = gainAtU(u, f.out);
                const db = g > 0 ? 20 * Math.log10(g) : FLOOR_DB;
                ctx.lineTo(xFor(f.a + u * (f.b - f.a)), yFor(db, h));
            }
            ctx.lineTo(xb, PLOT_TOP);
            ctx.closePath();
            ctx.fillStyle = 'rgba(11,13,16,0.44)';
            ctx.fill();

            // Vertical fade-start / full-level line through ruler & plot
            ctx.strokeStyle = fadeHot ? '#fff' : teal;
            ctx.setLineDash(fadeHot ? [] : [4, 3]);
            ctx.lineWidth = fadeHot ? 2 : 1.5;
            ctx.beginPath();
            ctx.moveTo(fx + 0.5, HANDLE_H);
            ctx.lineTo(fx + 0.5, h);
            ctx.stroke();
            ctx.setLineDash([]);

            // Orange fade curve
            ctx.strokeStyle = state.hover === 'tension' ? '#ffd27d' : amber;
            ctx.lineWidth = state.hover === 'tension' ? 2.6 : 2.2;
            ctx.beginPath();
            for (let i = 0; i <= steps; i++) {
                const u = i / steps;
                const g = gainAtU(u, f.out);
                const db = g > 0 ? 20 * Math.log10(g) : FLOOR_DB;
                const px = xFor(f.a + u * (f.b - f.a)), py = yFor(db, h);
                if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
            }
            ctx.stroke();

            // Center Curve Tension Diamond Handle
            if (tensionPt) {
                const r = state.hover === 'tension' ? 7 : 5.5;
                ctx.save();
                ctx.translate(tensionPt.x, tensionPt.y);
                ctx.rotate(Math.PI / 4);
                ctx.fillStyle = state.hover === 'tension' ? '#fff' : amber;
                ctx.strokeStyle = '#0b0d10';
                ctx.lineWidth = 1.8;
                ctx.fillRect(-r, -r, r * 2, r * 2);
                ctx.strokeRect(-r, -r, r * 2, r * 2);
                ctx.restore();
            }
        }

        // Discarded region + IN/OUT vertical line
        ctx.fillStyle = 'rgba(11,13,16,.76)';
        if (state.edge === 'head') ctx.fillRect(0, PLOT_TOP, Math.max(0, mx), h - PLOT_TOP);
        else ctx.fillRect(mx, PLOT_TOP, Math.max(0, w - mx), h - PLOT_TOP);

        const edgeHot = state.hover === 'edge';
        ctx.strokeStyle = edgeHot ? '#fff' : amber;
        ctx.lineWidth = edgeHot ? 2.5 : 2;
        ctx.beginPath();
        ctx.moveTo(mx + 0.5, HANDLE_H);
        ctx.lineTo(mx + 0.5, h);
        ctx.stroke();

        // Draw non-overlapping Handle Pills in the top Handle Track (ABOVE timing bar!)
        // 1) Fade pill (◄ FADE / FADE ► / + Fade)
        ctx.font = 'bold 9.5px var(--font-mono), monospace';
        if (f) {
            ctx.fillStyle = fadeHot ? '#fff' : teal;
            ctx.fillRect(fadeBox.x, 2, fadeBox.w, HANDLE_H - 4);
            // Stem connecting pill to its exact fx line when shifted for clearance
            ctx.strokeStyle = fadeHot ? '#fff' : teal;
            ctx.lineWidth = 1.5;
            ctx.beginPath();
            ctx.moveTo(Math.max(fadeBox.x + 2, Math.min(fadeBox.x + fadeBox.w - 2, fx)), HANDLE_H - 2);
            ctx.lineTo(fx + 0.5, HANDLE_H + 1);
            ctx.stroke();
            ctx.fillStyle = '#071418';
            ctx.fillText(fadeBox.label, fadeBox.x + 6, 13);
        } else {
            ctx.fillStyle = fadeHot ? teal : 'rgba(45,212,191,0.16)';
            ctx.strokeStyle = teal;
            ctx.lineWidth = 1;
            ctx.fillRect(fadeBox.x, 2, fadeBox.w, HANDLE_H - 4);
            ctx.strokeRect(fadeBox.x + 0.5, 2.5, fadeBox.w - 1, HANDLE_H - 5);
            ctx.fillStyle = fadeHot ? '#071418' : teal;
            ctx.fillText(fadeBox.label, fadeBox.x + 6, 13);
        }

        // 2) Edge pill (IN / OUT)
        ctx.fillStyle = edgeHot ? '#fff' : amber;
        ctx.fillRect(edgeBox.x, 2, edgeBox.w, HANDLE_H - 4);
        ctx.strokeStyle = edgeHot ? '#fff' : amber;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(Math.max(edgeBox.x + 2, Math.min(edgeBox.x + edgeBox.w - 2, mx)), HANDLE_H - 2);
        ctx.lineTo(mx + 0.5, HANDLE_H + 1);
        ctx.stroke();
        ctx.fillStyle = '#0b0d10';
        ctx.fillText(edgeBox.label, edgeBox.x + 6, 13);

        // Subtle snap target markers along the bottom of the timing bar
        for (const pt of snapPoints()) {
            if (pt.kind === 'bound' || pt.t < win.start || pt.t > win.end) continue;
            const sx = Math.round(xFor(pt.t)) + 0.5;
            ctx.fillStyle = pt.kind === 'artifact' ? '#fda4af'
                : pt.kind === 'music' ? teal
                : pt.kind === 'playhead' ? 'rgba(255,255,255,0.65)' : fg2;
            ctx.beginPath();
            ctx.moveTo(sx - 3.5, PLOT_TOP - 5);
            ctx.lineTo(sx + 3.5, PLOT_TOP - 5);
            ctx.lineTo(sx, PLOT_TOP);
            ctx.closePath();
            ctx.fill();
        }

        // Active magnetic snap guide line while dragging
        if (state.activeSnap && state.activeSnap.t >= win.start && state.activeSnap.t <= win.end) {
            const sx = Math.round(xFor(state.activeSnap.t)) + 0.5;
            ctx.strokeStyle = 'rgba(255,255,255,0.75)';
            ctx.setLineDash([3, 3]);
            ctx.lineWidth = 1.25;
            ctx.beginPath(); ctx.moveTo(sx, HANDLE_H); ctx.lineTo(sx, h); ctx.stroke();
            ctx.setLineDash([]);
        }

        // Live Playhead inside zoomed canvas (tracks both main Transport Play & Audition!)
        const ph = state.auditionS != null ? state.auditionS : state.playheadS;
        if (ph != null && ph >= win.start && ph <= win.end) {
            const ax = xFor(ph);
            ctx.strokeStyle = '#fff';
            ctx.lineWidth = 1.6;
            ctx.beginPath(); ctx.moveTo(ax, HANDLE_H); ctx.lineTo(ax, h); ctx.stroke();
        }

        // Floating precision drag tooltip
        if (state.dragTip) {
            ctx.font = '600 10.5px var(--font-mono), monospace';
            const tw = ctx.measureText(state.dragTip.text).width + 14;
            const tx = Math.max(4, Math.min(w - tw - 4, state.dragTip.x - tw / 2));
            const ty = Math.max(PLOT_TOP + 6, Math.min(h - 24, state.dragTip.y - 26));
            ctx.fillStyle = 'rgba(11,13,16,0.92)';
            ctx.strokeStyle = amber;
            ctx.lineWidth = 1;
            ctx.fillRect(tx, ty, tw, 19);
            ctx.strokeRect(tx + 0.5, ty + 0.5, tw - 1, 18);
            ctx.fillStyle = '#fff';
            ctx.fillText(state.dragTip.text, tx + 7, ty + 13);
        }
    }

    async function loadEnvelope() {
        if (!state.sessionId) { draw(); return; }
        const win = windowFor();
        const key = `${state.edge}:${win.start.toFixed(3)}:${win.end.toFixed(3)}`;
        if (key === state.envKey) { draw(); return; }
        state.envKey = key;
        draw();
        try {
            const env = await fetchEnvelope(state.sessionId, win.start, win.end, 700);
            if (state.envKey !== key) return;
            state.env = env;
        } catch (_) {
            state.env = null;
        }
        draw();
    }

    // ── Marker & Zoomed Canvas Interactions ─────────────────────────

    function setMarker(t) {
        const clamped = Math.max(0, Math.min(state.durationS, t));
        if (state.edge === 'head') {
            const limit = (state.outS == null ? state.durationS : state.outS) - 0.01;
            state.inS = Math.max(0, Math.min(limit, clamped));
        } else {
            state.outS = Math.max(state.inS + 0.01, clamped);
            if (state.outS >= state.durationS - 1e-4) state.outS = null;
        }
        refreshState();
        draw();
    }

    function cursorForHit(hit) {
        if (hit === 'tension') return 'ns-resize';
        if (hit === 'fade' || hit === 'edge' || hit === 'loop-start' || hit === 'loop-end') return 'ew-resize';
        return 'pointer';
    }

    // Hover cursor feedback
    canvas.addEventListener('pointermove', (e) => {
        if (state.holdWin) return;
        const r = canvas.getBoundingClientRect();
        const hit = hitTestDetail(e.clientX - r.left, e.clientY - r.top, r.width, r.height);
        if (hit !== state.hover) {
            state.hover = hit;
            canvas.style.cursor = cursorForHit(hit);
            drawDetail();
        }
    });
    canvas.addEventListener('pointerleave', () => {
        if (!state.holdWin && state.hover) {
            state.hover = null;
            canvas.style.cursor = 'pointer';
            drawDetail();
        }
    });

    // Double-click center tension diamond → reset bend; double-click IN/OUT → snap to Start/End
    canvas.addEventListener('dblclick', (e) => {
        const r = canvas.getBoundingClientRect();
        const hit = hitTestDetail(e.clientX - r.left, e.clientY - r.top, r.width, r.height);
        if (hit === 'tension') {
            if (state.edge === 'head') state.fadeInTension = 0;
            else state.fadeOutTension = 0;
            refreshState();
            draw();
        } else if (hit === 'edge') {
            setMarker(state.edge === 'head' ? 0 : state.durationS);
            loadEnvelope();
        }
    });

    // Mouse-wheel smooth zoom centered on view
    canvas.addEventListener('wheel', (e) => {
        if (!(state.durationS > 0)) return;
        e.preventDefault();
        const factor = e.deltaY > 0 ? 1.25 : 0.8;
        state.spanS = Math.max(MIN_SPAN_S, Math.min(Math.min(MAX_SPAN_S, state.durationS), state.spanS * factor));
        syncZoomSelect();
        state.win = null;
        draw();
        clearTimeout(state.wheelTimer);
        state.wheelTimer = setTimeout(() => loadEnvelope(), 90);
    }, { passive: false });

    // Primary drag handler: IN/OUT, Fade Start/End, Center Curve Tension,
    // Loop edge resize, Click-to-play, or Drag-to-loop section.
    canvas.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || !(state.durationS > 0)) return;
        const r = canvas.getBoundingClientRect();
        const px0 = e.clientX - r.left, py0 = e.clientY - r.top;
        const hit = hitTestDetail(px0, py0, r.width, r.height);

        // Clicking the LOOP × badge clears the custom loop and stops loop playback.
        if (hit === 'loop-clear') {
            state.loopSel = null;
            state.loopBadgeBox = null;
            stopAudition();
            draw();
            return;
        }

        // Empty waveform space or ruler: single-click plays from that exact
        // spot; click-and-drag (≥ 6 px) sweeps a section and loops it immediately.
        if (!hit || hit === 'ruler') {
            canvas.setPointerCapture(e.pointerId);
            const m0 = detailMetrics(r.width, r.height);
            const startX = e.clientX;
            const t0 = Math.max(0, Math.min(state.durationS, m0.tFor(px0)));
            let draggingLoop = false;
            let selStart = t0, selEnd = t0;
            state.holdWin = true;

            const moveLoop = (ev) => {
                const curX = ev.clientX - r.left;
                const curY = ev.clientY - r.top;
                if (!draggingLoop && Math.abs(ev.clientX - startX) >= DRAG_LOOP_PX) {
                    draggingLoop = true;
                    canvas.style.cursor = 'ew-resize';
                }
                if (draggingLoop) {
                    const tNow = Math.max(0, Math.min(state.durationS, m0.tFor(curX)));
                    selStart = Math.min(t0, tNow);
                    selEnd = Math.max(t0, tNow);
                    state.loopSel = { start: selStart, end: selEnd };
                    state.dragTip = {
                        x: curX, y: curY,
                        text: `Loop ${fmtClock(selStart)} – ${fmtClock(selEnd)} (${(selEnd - selStart).toFixed(2)} s)`,
                    };
                    drawDetail();
                }
            };

            const finishLoop = () => {
                canvas.removeEventListener('pointermove', moveLoop);
                canvas.removeEventListener('pointerup', finishLoop);
                canvas.removeEventListener('pointercancel', finishLoop);
                state.holdWin = false;
                state.dragTip = null;
                canvas.style.cursor = 'pointer';
                if (draggingLoop && (selEnd - selStart) >= MIN_LOOP_SEL_S) {
                    state.loopSel = { start: selStart, end: selEnd };
                    auditionFrom(selStart, { keepActiveTrack: true, forceLoop: true });
                    draw();
                } else {
                    // Single click: clear custom loop and start playing from t0!
                    state.loopSel = null;
                    state.loopBadgeBox = null;
                    stopAudition();
                    state.playheadS = t0;
                    if (onPlayFrom) onPlayFrom(t0);
                    else if (onSeek) onSeek(t0);
                    draw();
                }
            };

            canvas.addEventListener('pointermove', moveLoop);
            canvas.addEventListener('pointerup', finishLoop);
            canvas.addEventListener('pointercancel', finishLoop);
            canvas.focus();
            return;
        }

        // Resizing an existing custom loop's left or right edge
        if (hit === 'loop-start' || hit === 'loop-end') {
            canvas.setPointerCapture(e.pointerId);
            const m0 = detailMetrics(r.width, r.height);
            const fixedEdge = hit === 'loop-start' ? state.loopSel.end : state.loopSel.start;
            state.holdWin = true;
            state.hover = hit;
            canvas.style.cursor = 'ew-resize';

            const moveEdge = (ev) => {
                const curX = ev.clientX - r.left;
                const curY = ev.clientY - r.top;
                const tNow = Math.max(0, Math.min(state.durationS, m0.tFor(curX)));
                const a = Math.min(fixedEdge, tNow);
                const b = Math.max(fixedEdge, tNow);
                state.loopSel = { start: a, end: Math.max(a + MIN_LOOP_SEL_S, b) };
                state.dragTip = {
                    x: curX, y: curY,
                    text: `Loop ${fmtClock(state.loopSel.start)} – ${fmtClock(state.loopSel.end)} (${(state.loopSel.end - state.loopSel.start).toFixed(2)} s)`,
                };
                drawDetail();
            };

            const finishEdge = () => {
                canvas.removeEventListener('pointermove', moveEdge);
                canvas.removeEventListener('pointerup', finishEdge);
                canvas.removeEventListener('pointercancel', finishEdge);
                state.holdWin = false;
                state.dragTip = null;
                canvas.style.cursor = 'pointer';
                if (state.loopSel && (state.loopSel.end - state.loopSel.start) >= MIN_LOOP_SEL_S) {
                    auditionFrom(state.loopSel.start, { keepActiveTrack: true, forceLoop: true });
                }
                draw();
            };

            canvas.addEventListener('pointermove', moveEdge);
            canvas.addEventListener('pointerup', finishEdge);
            canvas.addEventListener('pointercancel', finishEdge);
            canvas.focus();
            return;
        }

        canvas.setPointerCapture(e.pointerId);
        pushUndo();
        const m0 = detailMetrics(r.width, r.height);
        const mode = hit;
        state.hover = mode;
        state.holdWin = true;

        const startX = e.clientX, startY = e.clientY;
        const startMarker = state.edge === 'head' ? keptStart() : keptEnd();
        const startFade = state.edge === 'head' ? state.fadeInS : state.fadeOutS;
        const startTension = curTension();

        const move = (ev) => {
            const fine = ev.shiftKey ? 0.1 : 1.0;
            const dxPx = (ev.clientX - startX) * fine;
            const dtS = (dxPx / Math.max(1, r.width)) * m0.span;
            const curX = ev.clientX - r.left, curY = ev.clientY - r.top;

            if (mode === 'tension') {
                state.activeSnap = null;
                // Drag UP = louder longer (+tension); drag DOWN = drops earlier (-tension)
                const dyPx = (startY - ev.clientY) * (ev.shiftKey ? 0.25 : 1.0);
                const next = Math.max(-1, Math.min(1, startTension + dyPx / Math.max(40, (r.height - PLOT_TOP) * 0.55)));
                if (state.edge === 'head') state.fadeInTension = Math.round(next * 100) / 100;
                else state.fadeOutTension = Math.round(next * 100) / 100;
                const pct = Math.round(curTension() * 100);
                state.dragTip = { x: curX, y: curY, text: `Curve bend ${pct > 0 ? '+' : ''}${pct}%` };
                refreshState();
                draw();
            } else if (mode === 'fade') {
                const free = ev.altKey || ev.shiftKey;
                let rawLen;
                if (hit === 'fade' && !m0.f) {
                    const tNow = m0.tFor(curX);
                    rawLen = state.edge === 'head' ? (tNow - keptStart()) : (keptEnd() - tNow);
                } else {
                    rawLen = state.edge === 'head' ? (startFade + dtS) : (startFade - dtS);
                }
                const rawAt = state.edge === 'head' ? (keptStart() + rawLen) : (keptEnd() - rawLen);
                const sn = snapDetailTime(rawAt, m0.xFor, free, m0.win);
                let finalLen = state.edge === 'head' ? (sn.t - keptStart()) : (keptEnd() - sn.t);
                let snapTag = sn.label;
                if (!snapTag && !free && finalLen > 0) {
                    // Soft snap to clean 0.5 s marks when nearby
                    const nearestHalf = Math.round(finalLen * 2) / 2;
                    const pxDiff = Math.abs(nearestHalf - finalLen) / Math.max(1e-6, m0.span) * r.width;
                    if (nearestHalf >= 0 && pxDiff <= 6) {
                        finalLen = nearestHalf;
                        snapTag = nearestHalf === 0 ? 'Fade off' : `${nearestHalf.toFixed(1)} s`;
                    }
                }
                state.activeSnap = sn.label ? { t: sn.t, label: sn.label } : null;
                setFade(state.edge === 'head' ? 'in' : 'out', finalLen, (ev.shiftKey || sn.label) ? 0.001 : 0.01);
                const len = fadeLen(state.edge === 'head' ? 'in' : 'out');
                const at = state.edge === 'head' ? keptStart() + len : keptEnd() - len;
                state.dragTip = {
                    x: curX, y: curY,
                    text: `${state.edge === 'head' ? 'Full' : 'Start'} ${fmtClock(at)} · ${len.toFixed(ev.shiftKey ? 3 : 2)} s${snapTag ? ` · ${snapTag}` : ''}`,
                };
                refreshState();
                draw();
            } else {
                // Edge IN / OUT — strictly clamped to [0, durationS] with magnetic snap
                const free = ev.altKey || ev.shiftKey;
                const rawT = hit === 'edge' ? (startMarker + dtS) : m0.tFor(curX);
                const sn = snapDetailTime(rawT, m0.xFor, free, m0.win);
                state.activeSnap = sn.label ? { t: sn.t, label: sn.label } : null;
                setMarker(sn.t);
                const nowT = state.edge === 'head' ? keptStart() : keptEnd();
                state.dragTip = {
                    x: curX, y: curY,
                    text: `${state.edge === 'head' ? 'IN' : 'OUT'} ${fmtClock(nowT)}${sn.label ? ` · ${sn.label}` : ''}`,
                };
                draw();
            }
        };

        if (!hit) move(e);
        const up = () => {
            canvas.removeEventListener('pointermove', move);
            canvas.removeEventListener('pointerup', up);
            state.holdWin = false;
            state.dragTip = null;
            state.activeSnap = null;
            fitZoom();
            loadEnvelope();
        };
        canvas.addEventListener('pointermove', move);
        canvas.addEventListener('pointerup', up);
        canvas.focus();
    });

    canvas.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && state.loopSel) {
            state.loopSel = null;
            state.loopBadgeBox = null;
            stopAudition();
            draw();
            e.preventDefault();
            return;
        }
        const step = (e.shiftKey ? 0.010 : 0.001);
        const cur = state.edge === 'head' ? keptStart() : keptEnd();
        if (e.key === 'ArrowLeft') { setMarker(cur - step); e.preventDefault(); }
        else if (e.key === 'ArrowRight') { setMarker(cur + step); e.preventDefault(); }
        else return;
        loadEnvelope();
    });

    inMs.addEventListener('change', () => {
        const v = parseClock(inMs.value);
        state.edge = 'head';
        syncEdgeButtons();
        if (v == null) { refreshState(); return; }
        pushUndo();
        setMarker(v);
        loadEnvelope();
    });
    outMs.addEventListener('change', () => {
        const text = outMs.value.trim();
        const v = text === '' ? state.durationS : parseClock(text);
        state.edge = 'tail';
        syncEdgeButtons();
        if (v == null) { refreshState(); return; }
        pushUndo();
        setMarker(v);
        loadEnvelope();
    });
    for (const el of [inMs, outMs]) {
        el.addEventListener('keydown', (e) => { if (e.key === 'Enter') el.blur(); });
    }

    // ── Real-Time Audition (with Loop & Live Playhead + dB Readout) ──

    function stopAudition() {
        clearTimeout(state.auditionLoopTimer);
        cancelAnimationFrame(state.auditionRaf);
        if (state.auditionViaPlayer) {
            state.auditionViaPlayer = false;
            if (onStopAudition) onStopAudition();
        }
        if (state.audio && !state.audio.paused) state.audio.pause();
        if (state.audio) state.audio.volume = 1;
        state.auditionS = null;
        if (gainLiveEl) gainLiveEl.hidden = true;
        if (auditionBtn) auditionBtn.textContent = 'Audition';
        draw();
    }

    function auditionRange(customFrom = null) {
        if (state.loopSel && (state.loopSel.end - state.loopSel.start) >= MIN_LOOP_SEL_S) {
            const from = customFrom != null
                ? Math.max(state.loopSel.start, Math.min(state.loopSel.end - 0.02, customFrom))
                : state.loopSel.start;
            return { from, until: state.loopSel.end, isCustomLoop: true };
        }
        const f = fadeSpan();
        let from, until;
        if (state.edge === 'head') {
            from = keptStart();
            until = from + Math.max(AUDITION_S, f ? (f.b - f.a) + 1.5 : 0);
        } else if (f) {
            from = Math.max(keptStart(), f.a - FADE_LEAD_S);
            until = keptEnd();
        } else {
            from = Math.max(0, keptEnd() - PREROLL_S);
            until = keptEnd();
        }
        if (customFrom != null) {
            from = Math.max(keptStart(), Math.min(until - 0.1, customFrom));
        }
        return { from, until, isCustomLoop: false };
    }

    function auditionFrom(customFrom = null, { keepActiveTrack = false, forceLoop = false } = {}) {
        if (!state.blobUrl) return;
        const alreadyRunning = state.auditionViaPlayer || (state.audio && !state.audio.paused);
        if (alreadyRunning && customFrom == null && !forceLoop) { stopAudition(); return; }
        clearTimeout(state.auditionLoopTimer);
        cancelAnimationFrame(state.auditionRaf);

        const gainAt = (t) => {
            const f = fadeSpan();
            if (!f) return 1;
            if (t < f.a) return f.out ? 1 : 0;
            if (t >= f.b) return f.out ? 0 : 1;
            const u = (t - f.a) / Math.max(1e-6, f.b - f.a);
            return gainAtU(u, f.out);
        };

        // Prefer auditioning through the main Web Audio player so playback stays
        // synced with Processed/Original/Removed monitoring, Transport, and Space.
        if (onAuditionProcessed && getPlayhead) {
            const runPlayerPass = (startAt) => {
                const { from } = auditionRange(startAt);
                if (!onAuditionProcessed(from, { keepActiveTrack })) return false;
                state.auditionViaPlayer = true;
                auditionBtn.textContent = 'Stop';
                const frame = () => {
                    if (!state.auditionViaPlayer) return;
                    const now = Number(getPlayhead()) || 0;
                    const { until: liveUntil, isCustomLoop } = auditionRange();
                    const wantLoop = forceLoop || isCustomLoop || !!(loopChk && loopChk.checked);
                    const playing = isPlayerPlaying ? isPlayerPlaying() : true;
                    if (now >= liveUntil - 0.015 || !playing) {
                        if (wantLoop && now >= liveUntil - 0.05) {
                            if (isCustomLoop) {
                                // Seamless wrap right back to custom loop start
                                runPlayerPass(null);
                                return;
                            }
                            if (onStopAudition) onStopAudition();
                            state.auditionS = liveUntil;
                            if (gainLiveEl) gainLiveEl.textContent = '−∞ dB';
                            draw();
                            state.auditionLoopTimer = setTimeout(() => {
                                if (state.auditionViaPlayer) runPlayerPass(null);
                            }, LOOP_GAP_MS);
                        } else {
                            stopAudition();
                        }
                        return;
                    }
                    const g = Math.max(0, Math.min(1, gainAt(now)));
                    state.auditionS = now;
                    if (gainLiveEl) {
                        gainLiveEl.hidden = false;
                        gainLiveEl.textContent = g < 1e-4 ? '−∞ dB' : `${(20 * Math.log10(g)).toFixed(1)} dB`;
                    }
                    draw();
                    state.auditionRaf = requestAnimationFrame(frame);
                };
                state.auditionRaf = requestAnimationFrame(frame);
                return true;
            };
            if (runPlayerPass(customFrom)) return;
        }

        if (!state.audio) state.audio = new Audio();
        const a = state.audio;
        if (a.src !== state.blobUrl) a.src = state.blobUrl;

        const runPass = (startAt) => {
            const { from, until } = auditionRange(startAt);
            const frame = () => {
                if (a.paused) return;
                const now = a.currentTime;
                const { until: liveUntil, isCustomLoop } = auditionRange();
                const wantLoop = forceLoop || isCustomLoop || !!(loopChk && loopChk.checked);
                if (now >= liveUntil) {
                    if (wantLoop) {
                        if (isCustomLoop) {
                            runPass(null);
                            return;
                        }
                        a.pause();
                        a.volume = 0;
                        state.auditionS = liveUntil;
                        if (gainLiveEl) gainLiveEl.textContent = '−∞ dB';
                        draw();
                        state.auditionLoopTimer = setTimeout(() => runPass(null), LOOP_GAP_MS);
                    } else {
                        stopAudition();
                    }
                    return;
                }
                const g = Math.max(0, Math.min(1, gainAt(now)));
                a.volume = g;
                state.auditionS = now;
                if (gainLiveEl) {
                    gainLiveEl.hidden = false;
                    gainLiveEl.textContent = g < 1e-4 ? '−∞ dB' : `${(20 * Math.log10(g)).toFixed(1)} dB`;
                }
                draw();
                state.auditionRaf = requestAnimationFrame(frame);
            };
            const begin = () => {
                document.dispatchEvent(new CustomEvent('shimmer:audio-play', { detail: { source: 'trim' } }));
                a.currentTime = from;
                a.volume = Math.max(0, Math.min(1, gainAt(from)));
                a.play().then(() => { state.auditionRaf = requestAnimationFrame(frame); }).catch(() => stopAudition());
            };
            if (a.readyState >= 1) begin();
            else a.addEventListener('loadedmetadata', begin, { once: true });
        };

        auditionBtn.textContent = 'Stop';
        runPass(customFrom);
    }

    // ── Wiring ──────────────────────────────────────────────────────
    document.addEventListener('shimmer:audio-play', (e) => {
        const src = e.detail && e.detail.source;
        if (src === 'trim') return;
        if (src === 'main' && state.auditionViaPlayer) return;
        if (state.auditionViaPlayer || (state.audio && !state.audio.paused)) {
            stopAudition();
        }
    });

    function syncEdgeButtons() {
        headBtn.classList.toggle('active', state.edge === 'head');
        tailBtn.classList.toggle('active', state.edge === 'tail');
        if (snapBoundBtn) {
            snapBoundBtn.textContent = state.edge === 'head' ? 'Snap 0:00' : 'Snap End';
        }
        if (snapMusicBtn) {
            snapMusicBtn.textContent = state.edge === 'head' ? 'Music start' : 'Music end';
        }
        if (resetEdgeBtn) {
            resetEdgeBtn.textContent = state.edge === 'head' ? 'Reset Head' : 'Reset Tail';
            resetEdgeBtn.title = state.edge === 'head'
                ? 'Reset only Head cut & Fade In (keeps Tail intact)'
                : 'Reset only Tail cut & Fade Out (keeps Head intact)';
        }
        if (autoEdgeBtn) {
            const head = state.edge === 'head';
            autoEdgeBtn.textContent = head ? '✦ Auto-Start' : '✦ Auto-End';
            const plan = state.smartTrim ? state.smartTrim[head ? 'head' : 'tail'] : null;
            autoEdgeBtn.disabled = !plan;
            autoEdgeBtn.title = plan && plan.reason
                ? `${head ? 'Auto-Start' : 'Auto-End'}: ${plan.reason} (optional, 1-click undoable)`
                : `Suggest & apply smart ${head ? 'start' : 'ending'} cut + fade (optional, undoable)`;
        }
        renderFade();
    }

    function applySmartTrim(which = 'active') {
        const st = state.smartTrim;
        if (!st || !(state.durationS > 0)) return;
        pushUndo();
        const doHead = which === 'both' || (which === 'active' && state.edge === 'head') || which === 'head';
        const doTail = which === 'both' || (which === 'active' && state.edge === 'tail') || which === 'tail';
        let note = '';
        if (doHead && st.head) {
            const hp = st.head;
            state.inS = Math.max(0, Math.min(state.durationS - 0.5, Number(hp.in_s) || 0));
            state.fadeInS = Math.max(0, Number(hp.fade_in_s) || 0);
            state.fadeInShape = hp.fade_in_shape || 'smooth';
            state.fadeInTension = 0;
            if (state.edge === 'head' || !doTail) note = hp.reason || '';
        }
        if (doTail && st.tail) {
            const tp = st.tail;
            state.outS = (tp.out_s != null && Number(tp.out_s) < state.durationS - 0.02)
                ? Math.max(state.inS + 0.5, Number(tp.out_s)) : null;
            state.fadeOutS = Math.max(0, Number(tp.fade_out_s) || 0);
            state.fadeOutShape = tp.fade_out_shape || 'scurve';
            state.fadeOutTension = 0;
            if (state.edge === 'tail' || !doHead) note = tp.reason || '';
        }
        state.smartNote = note;
        fitZoom();
        refreshState();
        loadEnvelope();
    }

    if (autoEdgeBtn) {
        autoEdgeBtn.addEventListener('click', () => applySmartTrim('active'));
    }

    if (accWhole) {
        accWhole.addEventListener('toggle', () => {
            requestAnimationFrame(() => { if (!body.hidden) draw(); });
        });
    }

    if (undoBtn) {
        undoBtn.addEventListener('click', () => applyUndo());
    }
    document.addEventListener('keydown', (e) => {
        if (body.hidden) return;
        if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z') {
            const tag = (e.target && e.target.tagName || '').toLowerCase();
            if (tag === 'input' || tag === 'textarea') return;
            if (state.undoStack.length > 0) {
                e.preventDefault();
                applyUndo();
            }
        }
    });

    if (resetEdgeBtn) {
        resetEdgeBtn.addEventListener('click', () => {
            pushUndo();
            stopAudition();
            if (state.edge === 'head') {
                state.inS = 0;
                state.fadeInS = 0;
                state.fadeInShape = 'smooth';
                state.fadeInTension = 0;
            } else {
                state.outS = null;
                state.fadeOutS = 0;
                state.fadeOutShape = 'scurve';
                state.fadeOutTension = 0;
            }
            refreshState();
            loadEnvelope();
        });
    }

    if (snapBoundBtn) {
        snapBoundBtn.addEventListener('click', () => {
            if (!(state.durationS > 0)) return;
            pushUndo();
            setMarker(state.edge === 'head' ? 0 : state.durationS);
            loadEnvelope();
        });
    }
    if (snapMusicBtn) {
        snapMusicBtn.addEventListener('click', () => {
            if (!(state.durationS > 0)) return;
            const t = musicEdge(state.edge);
            if (t != null) {
                pushUndo();
                setMarker(t);
                loadEnvelope();
            }
        });
    }

    function setOpen(open) {
        body.hidden = !open;
        toggleBtn.textContent = open ? 'Close' : 'Open';
        toggleBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
        if (open) {
            if (!state.ovEnv) loadOverview();
            loadEnvelope();
            drawOverview();
        } else {
            stopAudition();
        }
    }

    toggleBtn.addEventListener('click', () => setOpen(body.hidden));
    headBtn.addEventListener('click', () => {
        state.edge = 'head'; syncEdgeButtons(); fitZoom(); loadEnvelope();
    });
    tailBtn.addEventListener('click', () => {
        state.edge = 'tail'; syncEdgeButtons(); fitZoom(); loadEnvelope();
    });
    zoomSel.addEventListener('change', () => {
        state.spanS = parseFloat(zoomSel.value) || 3;
        state.win = null;
        loadEnvelope();
    });
    auditionBtn.addEventListener('click', () => auditionFrom(null));
    clearBtn.addEventListener('click', () => {
        pushUndo();
        stopAudition();
        state.inS = 0;
        state.outS = null;
        state.fadeInS = 0;
        state.fadeOutS = 0;
        state.fadeInShape = 'smooth';
        state.fadeOutShape = 'scurve';
        state.fadeInTension = 0;
        state.fadeOutTension = 0;
        refreshState();
        loadEnvelope();
    });

    if (fadeInput) {
        fadeInput.addEventListener('change', () => {
            pushUndo();
            const v = parseFloat(fadeInput.value);
            setFade(state.edge === 'head' ? 'in' : 'out', Number.isFinite(v) && v > 0 ? v : 0, 0.001);
            fitZoom();
            refreshState();
            loadEnvelope();
        });
    }

    // Curve shape buttons
    if (curveHost) {
        curveHost.querySelectorAll('[data-shape]').forEach((b) => {
            b.addEventListener('click', () => {
                pushUndo();
                if (state.edge === 'head') state.fadeInShape = b.dataset.shape;
                else state.fadeOutShape = b.dataset.shape;
                // If fade was off when user clicked a shape, arm a sensible default length!
                const cur = state.edge === 'head' ? state.fadeInS : state.fadeOutS;
                if (!(cur > 0)) setFade(state.edge === 'head' ? 'in' : 'out', state.edge === 'head' ? 0.5 : 4, 0.01);
                fitZoom();
                refreshState();
                draw();
            });
        });
    }

    if (tensionResetBtn) {
        tensionResetBtn.addEventListener('click', () => {
            pushUndo();
            if (state.edge === 'head') state.fadeInTension = 0;
            else state.fadeOutTension = 0;
            refreshState();
            draw();
        });
    }

    // Fine fade length nudgers (-100ms, -10ms, +10ms, +100ms)
    card.querySelectorAll('[data-nudge-fade]').forEach((b) => {
        b.addEventListener('click', () => {
            pushUndo();
            const d = parseFloat(b.dataset.nudgeFade) || 0;
            const which = state.edge === 'head' ? 'in' : 'out';
            const cur = which === 'in' ? state.fadeInS : state.fadeOutS;
            setFade(which, cur + d, 0.001);
            fitZoom();
            refreshState();
            loadEnvelope();
        });
    });

    // Fine IN/OUT timecode nudgers (-10ms, +10ms)
    card.querySelectorAll('[data-nudge-edge]').forEach((b) => {
        b.addEventListener('click', () => {
            pushUndo();
            const edge = b.dataset.nudgeEdge === 'tail' ? 'tail' : 'head';
            const d = parseFloat(b.dataset.nudgeS) || 0;
            state.edge = edge;
            syncEdgeButtons();
            const cur = edge === 'head' ? keptStart() : keptEnd();
            setMarker(cur + d);
            loadEnvelope();
        });
    });

    fixBtn.addEventListener('click', () => {
        pushUndo();
        const e = state.edges || {};
        if (e.head) state.inS = e.head.suggested_s;
        if (e.tail) state.outS = e.tail.suggested_s;
        state.edgesReviewed = true;
        notice.hidden = true;
        refreshState();
        setOpen(true);
    });
    reviewBtn.addEventListener('click', () => {
        state.edgesReviewed = true;
        notice.hidden = true;
        refreshState();
        setOpen(true);
        canvas.focus();
    });

    window.addEventListener('resize', () => { if (!body.hidden) draw(); });
    if (typeof ResizeObserver !== 'undefined' && (canvasWrap || overview)) {
        const ro = new ResizeObserver(() => { if (!body.hidden) draw(); });
        if (canvasWrap) ro.observe(canvasWrap);
        if (overview) ro.observe(overview);
    }

    // ── Public surface ──────────────────────────────────────────────

    function getTrim() {
        return {
            inS: state.inS > 0 ? state.inS : 0,
            outS: (state.outS != null && state.outS < state.durationS) ? state.outS : null,
            fadeInS: state.fadeInS > 0 ? state.fadeInS : 0,
            fadeOutS: state.fadeOutS > 0 ? state.fadeOutS : 0,
            fadeInShape: state.fadeInShape,
            fadeOutShape: state.fadeOutShape,
            fadeInTension: state.fadeInTension,
            fadeOutTension: state.fadeOutTension,
            edgesReviewed: !!state.edgesReviewed,
        };
    }

    return {
        getTrim,
        stopAudition,

        reset(blobUrl) {
            stopAudition();
            state.sessionId = null;
            state.durationS = 0;
            state.edges = null;
            state.edge = 'head';
            state.inS = 0;
            state.outS = null;
            state.fadeInS = 0;
            state.fadeOutS = 0;
            state.fadeInShape = 'smooth';
            state.fadeOutShape = 'scurve';
            state.fadeInTension = 0;
            state.fadeOutTension = 0;
            state.undoStack = [];
            state.smartTrim = null;
            state.smartNote = '';
            state.edgesReviewed = false;
            syncUndoBtn();
            state.spanS = 3;
            syncZoomSelect();
            state.env = null;
            state.envKey = '';
            state.win = null;
            state.ovEnv = null;
            state.dips = [];
            state.playheadS = null;
            state.loopSel = null;
            state.loopBadgeBox = null;
            state.blobUrl = blobUrl || null;
            notice.hidden = true;
            setOpen(false);
            syncEdgeButtons();
            card.hidden = false;
            stateEl.className = 'trim-state';
            stateEl.textContent = 'scanning…';
            stateEl.title = 'Checking both ends for render artifacts.';
        },

        setSession(sessionId, durationS, edges, dips, smartTrim = null, { suppressNotice = false } = {}) {
            state.sessionId = sessionId;
            state.durationS = durationS || 0;
            state.edges = edges || { found: false, head: null, tail: null };
            state.dips = Array.isArray(dips) ? dips : [];
            state.smartTrim = smartTrim || null;
            state.smartNote = '';
            if (suppressNotice) {
                notice.hidden = true;
            } else {
                showNotice();
            }
            syncEdgeButtons();
            refreshState();
            // Strictly opt-in: only auto-apply when the user explicitly ticked "Auto-end on drop".
            if (autoDropChk && autoDropChk.checked && state.smartTrim) {
                applySmartTrim('both');
            }
            if (state.edges.found && !suppressNotice && !state.edgesReviewed) setOpen(true);
            else if (!body.hidden) { loadOverview(); loadEnvelope(); }
        },

        revealPendingEdgeNotice() {
            if (state.edgesReviewed) return;
            showNotice();
            if (state.edges && state.edges.found) setOpen(true);
        },

        setScanFailed() {
            state.edges = null;
            stateEl.className = 'trim-state';
            stateEl.textContent = 'edge scan unavailable';
            stateEl.title = 'Shimmer could not scan the edges of this file.';
        },

        setPlayhead(t) {
            const v = Number.isFinite(t) ? t : null;
            if (v === state.playheadS) return;
            state.playheadS = v;
            if (body.hidden) return;
            drawOverview();
            drawDetail();
            // Update live -dB attenuation badge when main transport sweeps through the fade
            if (gainLiveEl && state.auditionS == null) {
                const f = fadeSpan();
                const playing = isPlayerPlaying ? isPlayerPlaying() : false;
                if (playing && f && v != null && v >= f.a && v <= f.b) {
                    const u = (v - f.a) / Math.max(1e-6, f.b - f.a);
                    const g = Math.max(0, Math.min(1, gainAtU(u, f.out)));
                    gainLiveEl.hidden = false;
                    gainLiveEl.textContent = g < 1e-4 ? '−∞ dB' : `${(20 * Math.log10(g)).toFixed(1)} dB`;
                } else {
                    gainLiveEl.hidden = true;
                }
            }
        },

        setTrim(t) {
            if (!t || typeof t !== 'object') return;
            const dur = state.durationS || 0;
            const clampT = (v) => (dur > 0 ? Math.max(0, Math.min(dur, v)) : Math.max(0, v));
            state.inS = Number.isFinite(Number(t.in_s)) ? clampT(Number(t.in_s)) : 0;
            state.outS = (t.out_s != null && Number.isFinite(Number(t.out_s)))
                ? clampT(Number(t.out_s)) : null;
            if (state.outS != null && state.outS <= state.inS + 0.05) state.outS = null;
            state.fadeInS = Number.isFinite(Number(t.fade_in_s)) ? Math.max(0, Number(t.fade_in_s)) : 0;
            state.fadeOutS = Number.isFinite(Number(t.fade_out_s)) ? Math.max(0, Number(t.fade_out_s)) : 0;
            if (typeof t.fade_in_shape === 'string' && t.fade_in_shape) state.fadeInShape = t.fade_in_shape;
            if (typeof t.fade_out_shape === 'string' && t.fade_out_shape) state.fadeOutShape = t.fade_out_shape;
            if (Number.isFinite(Number(t.fade_in_tension))) {
                state.fadeInTension = Math.max(-1, Math.min(1, Number(t.fade_in_tension)));
            }
            if (Number.isFinite(Number(t.fade_out_tension))) {
                state.fadeOutTension = Math.max(-1, Math.min(1, Number(t.fade_out_tension)));
            }
            state.smartNote = '';
            const hasSavedEdit = (
                state.inS > 0.001
                || (state.outS != null && (dur <= 0 || state.outS < dur - 0.001))
                || state.fadeInS > 0.001
                || state.fadeOutS > 0.001
            );
            // Any restored recipe with explicit `edges_reviewed` OR saved trim/fade edits
            // suppresses the "Use suggested cut" nag while keeping Trim 100% editable.
            if (t.edges_reviewed === true || hasSavedEdit) {
                state.edgesReviewed = true;
                notice.hidden = true;
            }
            syncEdgeButtons();
            refreshState();
            if (!body.hidden) { drawOverview(); drawDetail(); }
        },

        hide() { stopAudition(); card.hidden = true; },
    };
}
