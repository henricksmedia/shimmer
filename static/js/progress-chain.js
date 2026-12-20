// progress-chain.js — The processing window: a chain drawn live.
import { renderInlineError } from './errors.js';
//
// One modal (#process-modal in index.html) shared by every long job on
// the page: Clean & Master, stem separation, the remix render. The caller
// hands it a list of phases; audio comes in on the left as a small
// waveform packet, each phase lights in its own colour as the server
// reports it, the active one pulses, phases not in this run are dashed,
// and the packet leaves through Out when the job finishes.
//
//   processModal.open({ title, phases, planned, stage, detail, outLabel })
//   processModal.stage(key, label, detail)   a server stage event
//   processModal.progress(frac, fallback)    the bar; `fallback(frac)` names
//                                            the stage when no stage events
//                                            have arrived (older server)
//   processModal.finish()                    every planned phase done
//   processModal.fail(message)               keep it open with a Close
//   processModal.close() / closeSoon(ms)
//   processModal.offerDownload({ title, sub, primary, secondary })
//                                            the Download step at the end
//                                            of a run: the chain stays
//                                            finished, the progress lines
//                                            give way to the file's name
//                                            and the buttons; `primary` /
//                                            `secondary` are { label,
//                                            onClick } and each takes the
//                                            window down after its action
//
// Between two runs that belong together (a two-pass plan), the window
// stays up so the gap never reads as the end:
//
//   processModal.hold({ title, stage, detail, phases, planned, outLabel })
//                                            keep the window up after a
//                                            finish: cancels a pending
//                                            closeSoon and shows the stage
//                                            as done over a busy bar; with
//                                            `phases` it draws that chain
//                                            as finished first
//   processModal.detail(text)                the line under the stage
//   processModal.countdown({ seconds, kicker, title, sub, stopLabel,
//                            phases, planned, outLabel, modalTitle })
//                                            a big 3-2-1 in front of the
//                                            next run's chain; resolves
//                                            true at zero and false on
//                                            Stop here or Escape
//
// `phases` is [[key, label, color], ...] (the Signal Chain's PHASES shape);
// `planned` is a Set of keys that will run (others draw as skipped).

function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
}

function createProcessModal() {
    const $ = (id) => document.getElementById(id);
    const els = {
        modal: $('process-modal'), title: $('process-modal-title'),
        chain: $('process-modal-chain'), stage: $('process-modal-stage'),
        detail: $('process-modal-detail'), fill: $('process-modal-fill'),
        track: $('process-modal-track'),
        pct: $('process-modal-pct'), error: $('process-modal-error'),
        close: $('process-modal-close'),
        cancel: $('process-modal-cancel'),
        // The count between passes.
        countdown: $('process-modal-countdown'), cdKicker: $('process-modal-cd-kicker'),
        cdNum: $('process-modal-cd-num'), cdDigit: $('process-modal-cd-digit'),
        cdTitle: $('process-modal-cd-title'), cdSub: $('process-modal-cd-sub'),
        cdStop: $('process-modal-cd-stop'),
        // The Download step at the end.
        download: $('process-modal-download'), dlTitle: $('process-modal-dl-title'),
        dlSub: $('process-modal-dl-sub'), dlPrimary: $('process-modal-dl-primary'),
        dlSecondary: $('process-modal-dl-secondary'), dlClose: $('process-modal-dl-close'),
        dlExtra: $('process-modal-dl-extra'),   // the size limit's suggestions
        masterStats: $('pm-master-stats'),
        // Bespoke Shimmer Release Master Card
        releaseCard: $('pm-release-card'),
        pmrcTitle: $('pmrc-title'),
        pmrcArtist: $('pmrc-artist'),
        pmrcMeta: $('pmrc-meta'),
        pmrcSeal: $('pmrc-seal'),
        pmrcSeed: $('pmrc-seed'),
        pmrcSpecs: $('pmrc-specs'),
        pmrcTagsRow: $('pmrc-tags-row'),
        pmrcDiscMono: $('pmrc-disc-mono'),
        pmrcDiscSpindle: $('pmrc-disc-spindle'),
        // Final Master Results Modal: AI Fingerprint Shield receipt (fallback when live viz wasn't shown).
        shieldReceipt: $('pm-shield-receipt'),
        pmsrIco: $('pmsr-ico'),
        pmsrTitle: $('pmsr-title'),
        pmsrScore: $('pmsr-score'),
        pmsrBadge: $('pmsr-badge'),
        pmsrDetail: $('pmsr-detail'),
        pmsrChips: $('pmsr-chips'),
        // Live AI Fingerprint Shield (comb flatten visualizer + unified Verified Clean receipt + live fix chips).
        aiWrap: $('process-modal-ai'),
        combViz: $('pm-comb-viz'),
        combTitle: $('pm-comb-title'),
        combIco: $('pm-comb-ico'),
        combMeta: $('pm-comb-meta'),
        combBadge: $('pm-comb-badge'),
        combCanvas: $('pm-comb-canvas'),
        combDetail: $('pm-comb-detail'),
        combChips: $('pm-comb-chips'),
        fixChips: $('pm-fix-chips'),
    };
    const st = {
        phases: [], nodes: new Map(), current: null, packet: null, wire: null, finished: false,
        closeTimer: null,     // a pending closeSoon
        abortCountdown: null, // ends a running countdown as "stopped"
        dlCleanup: null,      // unwires the Download step's buttons and Escape
        onCancel: null,       // active run's cancel handler (button + Esc)
        cancelling: false,
        startedAt: 0,
        lastPct: 0,
        elapsedTimer: null,
        ai: {
            active: false,
            state: 'armed',   // 'armed' | 'cleaning' | 'cleared'
            comb: null,
            teeth: [],        // [{ frac, amp }] normalized 0..1 across 1..8 kHz log axis
            sweep: 0,         // 0..1 laser sweep progress
            raf: 0,
            lastTs: 0,
            t0: 0,
        },
    };

    function setCancel(fn) {
        st.onCancel = typeof fn === 'function' ? fn : null;
        st.cancelling = false;
        if (!els.cancel) return;
        els.cancel.hidden = !st.onCancel;
        els.cancel.disabled = false;
        els.cancel.textContent = 'Cancel (Esc)';
    }

    function triggerCancel() {
        if (!st.onCancel || st.cancelling) return;
        st.cancelling = true;
        if (els.cancel) {
            els.cancel.disabled = true;
            els.cancel.textContent = 'Cancelling…';
        }
        if (els.detail) els.detail.textContent = 'Stopping cleanly…';
        try { st.onCancel(); } catch (_) { /* caller handles state */ }
    }

    if (els.close) els.close.addEventListener('click', () => close());
    if (els.cancel) els.cancel.addEventListener('click', () => triggerCancel());
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && isOpen() && st.onCancel && !st.cancelling) {
            e.preventDefault();
            triggerCancel();
        }
    });
    window.addEventListener('resize', () => {
        if (!els.modal || els.modal.hidden || !st.nodes.size) return;
        syncDensity();
        movePacket(st.finished ? 'out' : (st.current || 'in'));
        if (st.ai.active && st.ai.comb) drawCombCanvas();
    });

    // Eleven or thirteen stages in one row: when a slot gets narrower than
    // the longest label, alternate the labels over two lines.
    const DENSE_SLOT_PX = 78;
    function syncDensity() {
        if (!els.chain) return;
        const slots = st.phases.length + 2;
        const width = els.chain.getBoundingClientRect().width;
        els.chain.classList.toggle('dense', width > 0 && width / slots < DENSE_SLOT_PX);
    }

    function build(phases, planned, outLabel) {
        if (!els.chain) return;
        els.chain.innerHTML = '';
        els.chain.classList.remove('finished');
        st.phases = phases;
        st.nodes.clear();
        st.current = null;
        st.finished = false;
        const wire = el('div', 'pm-wire');
        const lit = el('div', 'pm-wire-lit');
        wire.appendChild(lit);
        st.wire = lit;
        els.chain.appendChild(wire);
        const row = el('div', 'pm-nodes');
        const port = (cls, label) => {
            const p = el('div', `pm-port ${cls}`);
            p.append(el('span', 'pm-port-glyph'), el('span', 'pm-label', label));
            return p;
        };
        row.appendChild(port('in', 'In'));
        phases.forEach(([key, label, color]) => {
            const isPlanned = !planned || planned.has(key);
            const node = el('div', `pm-node ${isPlanned ? 'pending' : 'skipped'}`);
            node.style.setProperty('--phase', color);
            node.dataset.key = key;
            node.append(el('span', 'pm-dot'), el('span', 'pm-label', label));
            node.title = isPlanned ? label : `${label}: not in this run`;
            row.appendChild(node);
            st.nodes.set(key, node);
        });
        row.appendChild(port('out', outLabel || 'Out'));
        els.chain.appendChild(row);
        const packet = el('div', 'pm-packet');
        packet.append(el('i'), el('i'), el('i'));
        els.chain.appendChild(packet);
        st.packet = packet;
        requestAnimationFrame(() => { syncDensity(); movePacket('in'); });
    }

    function centerPct(target) {
        if (!els.chain) return 0;
        const rect = els.chain.getBoundingClientRect();
        if (rect.width <= 0) return 0;
        let node = null;
        if (target === 'in') node = els.chain.querySelector('.pm-port.in .pm-port-glyph');
        else if (target === 'out') node = els.chain.querySelector('.pm-port.out .pm-port-glyph');
        else { const n = st.nodes.get(target); node = n ? n.querySelector('.pm-dot') : null; }
        if (!node) return 0;
        const r = node.getBoundingClientRect();
        return ((r.left + r.width / 2) - rect.left) / rect.width * 100;
    }

    function movePacket(target) {
        if (!st.packet) return;
        const to = centerPct(target);
        const from = centerPct('in');
        st.packet.style.setProperty('--x0', `${from}%`);
        st.packet.style.setProperty('--x1', `${to}%`);
        if (st.wire) {
            st.wire.style.left = `${from}%`;
            st.wire.style.width = `${Math.max(0, to - from)}%`;
        }
        // Restart the travel so the packet always sets off from In.
        st.packet.style.animation = 'none';
        void st.packet.offsetWidth;
        st.packet.style.animation = '';
        st.packet.classList.toggle('arrived', target === 'out');
    }

    // ── Shared housekeeping ─────────────────────────────────────────
    function cancelClose() {
        if (st.closeTimer) { clearTimeout(st.closeTimer); st.closeTimer = null; }
    }
    function abortCountdown() {
        if (st.abortCountdown) st.abortCountdown();
    }
    // The progress lines (stage, detail, bar, percent) and the countdown
    // panel take turns in the same slot under the chain.
    function showLines(on) {
        [els.stage, els.detail, els.track, els.pct].forEach((e) => { if (e) e.hidden = !on; });
        if (els.countdown && on) els.countdown.hidden = true;
        if (on) hideDownload();
    }
    function hideDownload() {
        if (st.dlCleanup) { st.dlCleanup(); st.dlCleanup = null; }
        if (els.download) els.download.hidden = true;
        if (els.title) els.title.classList.remove('is-done');
        if (els.dlTitle) els.dlTitle.classList.remove('sl-over');
        if (els.dlExtra) { els.dlExtra.hidden = true; els.dlExtra.textContent = ''; }
        if (els.masterStats) { els.masterStats.hidden = true; els.masterStats.innerHTML = ''; }
        if (els.releaseCard) { els.releaseCard.hidden = true; }
        if (els.pmrcSpecs) { els.pmrcSpecs.innerHTML = ''; }
        if (els.pmrcTagsRow) { els.pmrcTagsRow.hidden = true; els.pmrcTagsRow.innerHTML = ''; }
        if (els.pmrcSeed) { els.pmrcSeed.hidden = true; els.pmrcSeed.classList.remove('is-copied'); }
        if (els.shieldReceipt) els.shieldReceipt.hidden = true;
        if (els.combDetail) { els.combDetail.hidden = true; els.combDetail.textContent = ''; }
        if (els.combChips) { els.combChips.hidden = true; els.combChips.innerHTML = ''; }
    }
    // Undo what hold() did to the stage line and the bar.
    function clearHold() {
        if (els.stage) els.stage.classList.remove('pm-done');
        if (els.track) els.track.classList.remove('busy');
    }

    // ── Live AI Cleanup Shield (comb flatten visualizer + fix chips) ──
    const REDUCED_MOTION = () => !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

    function buildCombTeeth(comb) {
        if (!comb) return [];
        const lo = 1000, hi = 8000;
        const logLo = Math.log10(lo), logSpan = Math.log10(hi) - logLo;
        const spacing = Number(comb.spacing_hz) > 30 ? Number(comb.spacing_hz) : 200;
        const topSet = (comb.top_teeth_hz || []).map(Number).filter(Number.isFinite);
        const sev = Math.max(0.45, Math.min(1.0, Number(comb.score || 75) / 95));
        const teeth = [];
        for (let f = Math.ceil(lo / spacing) * spacing; f <= hi; f += spacing) {
            const frac = (Math.log10(f) - logLo) / logSpan;
            const isTop = topSet.some((tf) => Math.abs(tf - f) < spacing * 0.35);
            // Natural deterministic variation across the 1-8 kHz comb lattice
            const wave = 0.55 + 0.35 * Math.sin(f * 0.0023 + 0.7);
            const amp = Math.min(1.0, sev * (isTop ? 0.96 : 0.42 + 0.38 * wave));
            teeth.push({ frac, amp });
        }
        return teeth;
    }

    function stopAiAnim() {
        if (st.ai.raf) { cancelAnimationFrame(st.ai.raf); st.ai.raf = 0; }
        st.ai.lastTs = 0;
    }

    function drawCombCanvas(now = performance.now()) {
        const canvas = els.combCanvas;
        if (!canvas || !st.ai.comb) return;
        const dpr = window.devicePixelRatio || 1;
        const w = canvas.clientWidth || 540;
        const h = canvas.clientHeight || 54;
        if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
            canvas.width = Math.round(w * dpr);
            canvas.height = Math.round(h * dpr);
        }
        const ctx = canvas.getContext('2d');
        ctx.save();
        ctx.scale(dpr, dpr);
        ctx.clearRect(0, 0, w, h);

        const padX = 10;
        const plotW = Math.max(20, w - padX * 2);
        const baseY = h - 14;
        const maxH = h - 22;

        // Subtle log-frequency grid ticks (1k, 2k, 4k, 8k)
        const lo = 1000, hi = 8000;
        const logLo = Math.log10(lo), logSpan = Math.log10(hi) - logLo;
        ctx.font = '600 9px var(--font-mono, monospace)';
        ctx.textAlign = 'center';
        [1000, 2000, 4000, 8000].forEach((hz) => {
            const x = padX + ((Math.log10(hz) - logLo) / logSpan) * plotW;
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.06)';
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(x, 4);
            ctx.lineTo(x, baseY);
            ctx.stroke();
            ctx.fillStyle = 'rgba(255, 255, 255, 0.30)';
            ctx.fillText(`${hz / 1000}k`, x, h - 3);
        });

        // Baseline
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(padX, baseY);
        ctx.lineTo(padX + plotW, baseY);
        ctx.stroke();

        const sweep = st.ai.state === 'cleared' ? 1.15 : (st.ai.state === 'cleaning' ? st.ai.sweep : -0.15);
        const breathe = REDUCED_MOTION() ? 1.0 : (0.94 + 0.06 * Math.sin(now * 0.0045));
        const teeth = st.ai.teeth;

        // 1. Faint ghost trace of original comb spikes once swept/cleared
        if (st.ai.state === 'cleaning' || st.ai.state === 'cleared') {
            ctx.lineWidth = 1.25;
            for (const t of teeth) {
                if (t.frac > sweep) continue;
                const x = padX + t.frac * plotW;
                const sh = t.amp * maxH;
                ctx.strokeStyle = 'rgba(248, 113, 113, 0.22)';
                ctx.beginPath();
                ctx.moveTo(x - 2.5, baseY);
                ctx.lineTo(x, baseY - sh);
                ctx.lineTo(x + 2.5, baseY);
                ctx.stroke();
            }
        }

        // 2. Active spikes (amber/coral before sweep, morphing smoothly down to flat emerald behind sweep)
        for (const t of teeth) {
            const x = padX + t.frac * plotW;
            // Transition progress: 0 = full spike, 1 = flattened
            let flat = 0;
            if (st.ai.state === 'cleared') flat = 1;
            else if (st.ai.state === 'cleaning') {
                flat = Math.max(0, Math.min(1, (sweep - t.frac) / 0.14));
            }
            const curH = t.amp * maxH * (1 - 0.90 * flat) * (flat < 0.1 ? breathe : 1);
            if (flat < 0.85) {
                const alpha = 0.88 * (1 - flat * 0.7);
                ctx.strokeStyle = t.amp > 0.75
                    ? `rgba(248, 113, 113, ${alpha.toFixed(2)})`
                    : `rgba(251, 191, 36, ${alpha.toFixed(2)})`;
                ctx.lineWidth = 1.8;
                ctx.beginPath();
                ctx.moveTo(x - 2.8, baseY);
                ctx.lineTo(x, baseY - curH);
                ctx.lineTo(x + 2.8, baseY);
                ctx.stroke();
            }
        }

        // 3. Flattened emerald cleaned floor behind the sweep
        const cleanEnd = Math.max(0, Math.min(1, sweep));
        if (cleanEnd > 0.005) {
            const endX = padX + cleanEnd * plotW;
            const grad = ctx.createLinearGradient(padX, 0, endX, 0);
            grad.addColorStop(0, 'rgba(74, 222, 128, 0.22)');
            grad.addColorStop(1, 'rgba(56, 189, 248, 0.32)');
            ctx.fillStyle = grad;
            ctx.fillRect(padX, baseY - 5, Math.max(0, endX - padX), 5);

            ctx.strokeStyle = st.ai.state === 'cleared' ? '#4ade80' : '#38bdf8';
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.moveTo(padX, baseY - 1);
            ctx.lineTo(endX, baseY - 1);
            ctx.stroke();
        }

        // 4. Sweeping cyan laser scanline during cleaning
        if (st.ai.state === 'cleaning' && sweep >= 0 && sweep <= 1.02) {
            const sx = padX + Math.min(1, sweep) * plotW;
            const beam = ctx.createLinearGradient(sx - 28, 0, sx + 4, 0);
            beam.addColorStop(0, 'rgba(56, 189, 248, 0)');
            beam.addColorStop(0.85, 'rgba(56, 189, 248, 0.30)');
            beam.addColorStop(1, 'rgba(224, 242, 254, 0.95)');
            ctx.fillStyle = beam;
            ctx.fillRect(Math.max(padX, sx - 28), 2, Math.min(32, sx - padX + 4), baseY - 2);

            ctx.strokeStyle = '#e0f2fe';
            ctx.lineWidth = 1.6;
            ctx.beginPath();
            ctx.moveTo(sx, 2);
            ctx.lineTo(sx, baseY);
            ctx.stroke();
        }

        ctx.restore();
    }

    function startAiLoop() {
        stopAiAnim();
        if (REDUCED_MOTION() || !st.ai.comb) {
            drawCombCanvas();
            return;
        }
        const tick = (ts) => {
            if (!st.ai.active || !els.modal || els.modal.hidden) { stopAiAnim(); return; }
            const dt = st.ai.lastTs ? Math.min(0.08, (ts - st.ai.lastTs) / 1000) : 0.016;
            st.ai.lastTs = ts;
            if (st.ai.state === 'cleaning') {
                // Smooth sweep up to 0.92 while Fixes runs, holding near the right edge until cleared
                const target = 0.94;
                st.ai.sweep = Math.min(target, st.ai.sweep + dt * 0.58);
            } else if (st.ai.state === 'cleared') {
                st.ai.sweep = Math.min(1.15, st.ai.sweep + dt * 2.2);
            }
            drawCombCanvas(ts);
            if (st.ai.state === 'cleared' && st.ai.sweep >= 1.15) {
                stopAiAnim();
                return;
            }
            st.ai.raf = requestAnimationFrame(tick);
        };
        st.ai.raf = requestAnimationFrame(tick);
    }

    function updateAiChipIcons(state) {
        if (!els.fixChips) return;
        const sym = state === 'cleared' ? '✓' : (state === 'cleaning' ? '✦' : '•');
        els.fixChips.querySelectorAll('.pm-fc-ico').forEach((n) => { n.textContent = sym; });
    }

    function setAiState(nextState) {
        if (!st.ai.active || !els.aiWrap) return;
        if (st.ai.state === nextState) return;
        st.ai.state = nextState;
        els.aiWrap.dataset.state = nextState;
        updateAiChipIcons(nextState);
        if (els.combIco) {
            els.combIco.textContent = nextState === 'cleared'
                ? 'verified_user'
                : nextState === 'cleaning'
                    ? 'shield'
                    : 'gpp_maybe';
        }
        if (st.ai.comb && els.combBadge) {
            const sc = Number(st.ai.comb.score ?? 0).toFixed(1);
            if (nextState === 'armed') els.combBadge.textContent = `Armed · ${sc}`;
            else if (nextState === 'cleaning') els.combBadge.textContent = 'Removing fingerprints…';
            else if (nextState === 'cleared') els.combBadge.textContent = `✓ Verified Clean · ${sc} → Clean`;
        }
        if (nextState === 'cleaning' && st.ai.sweep <= 0) st.ai.sweep = 0.02;
        startAiLoop();
    }

    function setupAiPanel(spec) {
        stopAiAnim();
        st.ai.active = false;
        st.ai.state = 'armed';
        st.ai.comb = null;
        st.ai.teeth = [];
        st.ai.sweep = 0;
        if (!els.aiWrap) return;
        const comb = spec && spec.comb && spec.comb.detected ? spec.comb : null;
        const fixes = (spec && Array.isArray(spec.fixes)) ? spec.fixes : [];
        if (!comb && !fixes.length) {
            els.aiWrap.hidden = true;
            if (els.combViz) els.combViz.hidden = true;
            if (els.fixChips) { els.fixChips.hidden = true; els.fixChips.innerHTML = ''; }
            return;
        }
        st.ai.active = true;
        st.ai.comb = comb;
        st.ai.teeth = comb ? buildCombTeeth(comb) : [];
        els.aiWrap.hidden = false;
        els.aiWrap.dataset.state = 'armed';
        if (comb && comb.verdict === 'strong') els.aiWrap.dataset.sev = 'strong';
        else delete els.aiWrap.dataset.sev;
        if (els.combIco) els.combIco.textContent = 'gpp_maybe';

        if (els.combViz) {
            els.combViz.hidden = !comb;
            if (els.combTitle) els.combTitle.textContent = 'AI Fingerprint Shield';
            if (els.combDetail) { els.combDetail.hidden = true; els.combDetail.textContent = ''; }
            if (els.combChips) { els.combChips.hidden = true; els.combChips.innerHTML = ''; }
            if (comb) {
                const sp = comb.spacing_hz ? `${Number(comb.spacing_hz).toFixed(0)} Hz grid` : 'AI comb grid';
                const nt = Number(comb.teeth_1_8k || 0);
                if (els.combMeta) els.combMeta.textContent = nt ? `${sp} · ${nt} hidden tones found` : sp;
                if (els.combBadge) els.combBadge.textContent = `Armed · ${Number(comb.score ?? 0).toFixed(1)}`;
            }
        }
        if (els.fixChips) {
            els.fixChips.innerHTML = '';
            els.fixChips.hidden = fixes.length === 0;
            for (const f of fixes) {
                const chip = el('span', 'pm-fix-chip');
                chip.append(el('span', 'pm-fc-ico', '•'), el('span', '', f.label));
                if (f.sub) chip.append(el('span', 'pm-fc-sub', f.sub));
                els.fixChips.appendChild(chip);
            }
        }
        if (comb) requestAnimationFrame(() => startAiLoop());
    }

    function completeAiPanel({ combAfter = null } = {}) {
        if (!st.ai.active) return;
        setAiState('cleared');
        if (st.ai.comb && combAfter && els.combBadge) {
            const bScore = Number(combAfter.score ?? st.ai.comb.score ?? 0).toFixed(1);
            if (typeof combAfter.after_score === 'number') {
                const vMap = { none: 'Clean', faint: 'Faint', moderate: 'Moderate', strong: 'Strong' };
                const lbl = vMap[combAfter.after_verdict] || 'Clean';
                els.combBadge.textContent = `✓ Verified Clean · ${bScore} → ${lbl} (${combAfter.after_score.toFixed(1)})`;
            }
        }
    }

    function stopElapsed() {
        if (st.elapsedTimer) { clearInterval(st.elapsedTimer); st.elapsedTimer = null; }
    }

    function renderPctLine() {
        if (!els.pct) return;
        const sec = st.startedAt ? Math.max(0, Math.floor((Date.now() - st.startedAt) / 1000)) : 0;
        els.pct.textContent = sec >= 1 ? `${st.lastPct}% · ${sec}s` : `${st.lastPct}%`;
    }

    function startElapsed() {
        stopElapsed();
        st.startedAt = Date.now();
        st.lastPct = 0;
        renderPctLine();
        st.elapsedTimer = setInterval(renderPctLine, 1000);
    }

    function open({ title, phases, planned, stage, detail, outLabel, onCancel = null, aiPanel = null } = {}) {
        if (!els.modal) return;
        cancelClose();
        abortCountdown();
        clearHold();
        showLines(true);
        if (els.title && title) els.title.textContent = title;
        if (els.error) { els.error.hidden = true; els.error.textContent = ''; }
        if (els.close) els.close.hidden = true;
        setCancel(onCancel);
        if (els.fill) els.fill.style.width = '0%';
        if (els.track) els.track.classList.add('busy');
        startElapsed();
        if (els.stage) els.stage.textContent = stage || 'Preparing…';
        if (els.detail) els.detail.textContent = detail || '';
        els.modal.hidden = false;
        build(phases || [], planned || null, outLabel);
        setupAiPanel(aiPanel);
    }

    function setStage(key, label, detail) {
        if (label && els.stage) els.stage.textContent = label;
        if (els.detail) els.detail.textContent = detail || '';
        if (!key || !st.nodes.size) return;
        const order = st.phases.map(([k]) => k);
        const idx = order.indexOf(key);
        if (idx < 0) return;
        order.forEach((k, i) => {
            const node = st.nodes.get(k);
            if (!node || node.classList.contains('skipped')) return;
            node.classList.remove('pending', 'active', 'done');
            node.classList.add(i < idx ? 'done' : i === idx ? 'active' : 'pending');
        });
        st.current = key;
        movePacket(key);
        if (st.ai.active) {
            const fixIdx = order.indexOf('fixes');
            if (key === 'fixes') setAiState('cleaning');
            else if (fixIdx >= 0 && idx > fixIdx) setAiState('cleared');
        }
    }

    function finish() {
        setCancel(null);
        stopElapsed();
        if (els.track) els.track.classList.remove('busy');
        st.nodes.forEach((node) => {
            if (node.classList.contains('skipped')) return;
            node.classList.remove('pending', 'active');
            node.classList.add('done');
        });
        st.finished = true;
        if (els.chain) els.chain.classList.add('finished');
        movePacket('out');
        if (st.ai.active) setAiState('cleared');
    }

    function progress(frac, fallback) {
        const pct = Math.max(0, Math.min(100, Math.round(frac * 100)));
        st.lastPct = pct;
        if (pct > 0 && els.track) els.track.classList.remove('busy');
        if (els.fill) els.fill.style.width = `${pct}%`;
        renderPctLine();
        if (!st.current && fallback && frac > 0.05 && frac < 1 && els.stage) {
            const text = fallback(frac);
            if (text) els.stage.textContent = text;
        }
        if (frac >= 1) finish();
    }

    function fail(message, err = null) {
        cancelClose();
        abortCountdown();
        clearHold();
        stopElapsed();
        stopAiAnim();
        setCancel(null);
        showLines(true);
        if (els.stage) els.stage.textContent = 'Processing stopped';
        if (els.detail) els.detail.textContent = '';
        if (els.error) {
            renderInlineError(els.error, err || message || 'Unknown error', { where: 'Master Export' });
        }
        if (els.close) { els.close.hidden = false; els.close.focus(); }
    }

    function close() {
        cancelClose();
        abortCountdown();
        stopElapsed();
        stopAiAnim();
        hideDownload();
        setCancel(null);
        if (els.modal) els.modal.hidden = true;
    }

    // ── The end of the run: the Download step ────────────────────────
    // The chain stays drawn as finished (packet at Out) and the progress
    // lines give way to the file's name, where it went, and the buttons.
    // Download / Show in folder / Download a copy each run their action
    // and take the window down; Close and Escape just close it.
    // `warn` shows the title as an amber warning; `subNode` replaces the
    // plain `sub` line; `extra` (a node) goes between the line and the
    // buttons: the size limit's suggestions.
    function renderShieldReceipt(shield) {
        if (!shield) {
            if (els.shieldReceipt) els.shieldReceipt.hidden = true;
            return;
        }
        // When the live AI Fingerprint Shield visualizer card (#pm-comb-viz) is
        // already visible above, upgrade IT in-place into the Verified Clean
        // receipt so the user sees one unified Shield card instead of two.
        const mergeIntoViz = !!(
            shield.state === 'verified'
            && st.ai.active && st.ai.comb
            && els.combViz && !els.combViz.hidden
        );
        if (mergeIntoViz) {
            if (els.shieldReceipt) els.shieldReceipt.hidden = true;
            if (els.combTitle) els.combTitle.textContent = shield.title || 'AI Fingerprint Shield · Verified Clean';
            if (els.combMeta && shield.scoreLine) els.combMeta.textContent = shield.scoreLine;
            if (els.combBadge && shield.badge) els.combBadge.textContent = shield.badge;
            if (els.combDetail) {
                els.combDetail.textContent = shield.detail || '';
                els.combDetail.hidden = !shield.detail;
            }
            if (els.combChips) {
                els.combChips.innerHTML = '';
                const chips = Array.isArray(shield.chips) ? shield.chips : [];
                els.combChips.hidden = chips.length === 0;
                for (const txt of chips) {
                    els.combChips.appendChild(el('span', 'pmsr-chip', txt));
                }
            }
            return;
        }
        if (!els.shieldReceipt) return;
        els.shieldReceipt.hidden = false;
        els.shieldReceipt.dataset.state = shield.state || 'verified';
        if (els.pmsrIco) {
            els.pmsrIco.textContent = shield.state === 'off' ? 'gpp_maybe' : 'verified_user';
        }
        if (els.pmsrTitle) els.pmsrTitle.textContent = shield.title || 'AI Fingerprint Shield · Verified Clean';
        if (els.pmsrScore) els.pmsrScore.textContent = shield.scoreLine || '';
        if (els.pmsrBadge) els.pmsrBadge.textContent = shield.badge || '✓ VERIFIED';
        if (els.pmsrDetail) els.pmsrDetail.textContent = shield.detail || '';
        if (els.pmsrChips) {
            els.pmsrChips.innerHTML = '';
            const chips = Array.isArray(shield.chips) ? shield.chips : [];
            els.pmsrChips.hidden = chips.length === 0;
            for (const txt of chips) {
                els.pmsrChips.appendChild(el('span', 'pmsr-chip', txt));
            }
        }
    }

    function renderMasterStats(stats) {
        if (!els.masterStats) return;
        els.masterStats.innerHTML = '';
        const list = Array.isArray(stats) ? stats.filter((s) => s && s.label) : [];
        els.masterStats.hidden = list.length === 0;
        for (const item of list) {
            const cls = item.tone === 'ok' ? 'pm-stat-pill is-ok'
                : item.tone === 'warn' ? 'pm-stat-pill is-warn'
                : 'pm-stat-pill';
            els.masterStats.appendChild(el('span', cls, item.label));
        }
    }

    function deriveMonogram(artist, title) {
        const src = String(artist || title || '').trim();
        if (!src) return '';
        const words = src.replace(/[^A-Za-z0-9\s]/g, ' ').trim().split(/\s+/).filter(Boolean);
        if (words.length >= 2) {
            return (words[0][0] + words[1][0]).toUpperCase();
        }
        if (words.length === 1) {
            return words[0].slice(0, 2).toUpperCase();
        }
        return '';
    }

    function renderReleaseCard(release, stats) {
        const cleanups = [];
        if (!release || !els.releaseCard) {
            if (els.releaseCard) els.releaseCard.hidden = true;
            renderMasterStats(stats);
            return cleanups;
        }
        if (els.masterStats) { els.masterStats.hidden = true; els.masterStats.innerHTML = ''; }
        els.releaseCard.hidden = false;
        els.releaseCard.dataset.mode = release.mode || 'master';

        // Lacquer disc gold label monogram
        const mono = deriveMonogram(release.artist, release.title);
        if (els.pmrcDiscMono) els.pmrcDiscMono.textContent = mono || '';
        if (els.pmrcDiscSpindle) els.pmrcDiscSpindle.style.display = mono ? 'none' : '';

        if (els.pmrcTitle) els.pmrcTitle.textContent = release.title || 'Mastered Track';

        if (els.pmrcArtist) {
            els.pmrcArtist.innerHTML = '';
            if (release.artist) {
                els.pmrcArtist.hidden = false;
                els.pmrcArtist.append(
                    el('span', 'pmrc-artist-by', 'by'),
                    document.createTextNode(release.artist),
                );
            } else {
                els.pmrcArtist.hidden = true;
            }
        }

        if (els.pmrcMeta) {
            els.pmrcMeta.innerHTML = '';
            const bits = [];
            if (release.album) bits.push({ text: release.album, cls: 'pmrc-meta-album' });
            if (release.track) bits.push({ text: /^track\b/i.test(release.track) ? release.track : `Track ${release.track}` });
            if (release.year) bits.push({ text: release.year });
            if (release.genre) bits.push({ text: release.genre });
            if (bits.length) {
                els.pmrcMeta.hidden = false;
                bits.forEach((b, idx) => {
                    if (idx > 0) els.pmrcMeta.appendChild(el('span', 'pmrc-meta-sep', '·'));
                    els.pmrcMeta.appendChild(el('span', b.cls || '', b.text));
                });
            } else if (!release.artist && typeof release.onEditTags === 'function') {
                els.pmrcMeta.hidden = false;
                const nudge = el('button', 'pmrc-meta-nudge', 'Add artist & album in Tags →');
                nudge.type = 'button';
                const onNudge = () => { close(); release.onEditTags(); };
                nudge.addEventListener('click', onNudge);
                cleanups.push(() => nudge.removeEventListener('click', onNudge));
                els.pmrcMeta.appendChild(nudge);
            } else {
                els.pmrcMeta.hidden = true;
            }
        }

        if (els.pmrcSeal) {
            els.pmrcSeal.textContent = release.seal || '✦ MASTERED';
        }

        if (els.pmrcSeed) {
            if (release.seed) {
                const seedCode = `#${release.seed}`;
                els.pmrcSeed.hidden = false;
                els.pmrcSeed.classList.remove('is-copied');
                els.pmrcSeed.textContent = seedCode;
                let resetTimer = null;
                const onCopy = () => {
                    const copyOk = () => {
                        els.pmrcSeed.textContent = '✓ Copied';
                        els.pmrcSeed.classList.add('is-copied');
                        if (resetTimer) clearTimeout(resetTimer);
                        resetTimer = setTimeout(() => {
                            els.pmrcSeed.textContent = seedCode;
                            els.pmrcSeed.classList.remove('is-copied');
                            resetTimer = null;
                        }, 1500);
                    };
                    if (navigator.clipboard && navigator.clipboard.writeText) {
                        navigator.clipboard.writeText(seedCode).then(copyOk, copyOk);
                    } else {
                        copyOk();
                    }
                };
                els.pmrcSeed.addEventListener('click', onCopy);
                cleanups.push(() => {
                    els.pmrcSeed.removeEventListener('click', onCopy);
                    if (resetTimer) clearTimeout(resetTimer);
                });
            } else {
                els.pmrcSeed.hidden = true;
            }
        }

        if (els.pmrcSpecs) {
            els.pmrcSpecs.innerHTML = '';
            const allSpecs = [];
            if (Array.isArray(stats)) {
                for (const item of stats) {
                    if (item && item.label) allSpecs.push(item);
                }
            }
            if (Array.isArray(release.specs)) {
                for (const item of release.specs) {
                    if (typeof item === 'string' && item) allSpecs.push({ label: item });
                    else if (item && item.label) allSpecs.push(item);
                }
            }
            for (const item of allSpecs) {
                const cls = item.tone === 'ok' ? 'pm-stat-pill is-ok'
                    : item.tone === 'warn' ? 'pm-stat-pill is-warn'
                    : 'pm-stat-pill';
                els.pmrcSpecs.appendChild(el('span', cls, item.label));
            }
        }

        if (els.pmrcTagsRow) {
            els.pmrcTagsRow.innerHTML = '';
            const tagCount = Number(release.tagCount || 0);
            if (release.tagsEnabled && tagCount > 0) {
                els.pmrcTagsRow.appendChild(
                    el('span', 'pmrc-tag-chip is-ok', `✓ ${tagCount} tag${tagCount === 1 ? '' : 's'} embedded`),
                );
            } else if (release.tagsEnabled) {
                els.pmrcTagsRow.appendChild(el('span', 'pmrc-tag-chip is-muted', 'Filename only · no tags set'));
            } else {
                els.pmrcTagsRow.appendChild(el('span', 'pmrc-tag-chip is-muted', 'Untagged export'));
            }
            if (release.isrc) {
                els.pmrcTagsRow.appendChild(el('span', 'pmrc-tag-chip', `ISRC ${release.isrc}`));
            }
            if (release.copyright) {
                const cp = /^(\u00a9|\(c\))/i.test(release.copyright) ? release.copyright : `© ${release.copyright}`;
                els.pmrcTagsRow.appendChild(el('span', 'pmrc-tag-chip', cp));
            }
            if (typeof release.onEditTags === 'function') {
                const editBtn = el('button', 'pmrc-edit-tags', tagCount > 0 ? 'Edit tags' : 'Add tags');
                editBtn.type = 'button';
                const onEdit = () => { close(); release.onEditTags(); };
                editBtn.addEventListener('click', onEdit);
                cleanups.push(() => editBtn.removeEventListener('click', onEdit));
                els.pmrcTagsRow.appendChild(editBtn);
            }
            els.pmrcTagsRow.hidden = false;
        }
        return cleanups;
    }

    function offerDownload({
        title, modalTitle = null, sub, primary, secondary,
        closeLabel = 'Done · Back to Studio', hideClose = false,
        warn = false, subNode = null, extra = null, shield = null, stats = null,
        release = null,
    } = {}) {
        if (!els.modal || !els.download) return;
        cancelClose();
        abortCountdown();
        clearHold();
        hideDownload();
        setCancel(null);
        if (els.error) { els.error.hidden = true; els.error.textContent = ''; }
        if (els.close) els.close.hidden = true;
        els.modal.hidden = false;
        // Always settle every stage node to .done so the last stage never stays pulsing.
        if (st.nodes.size) finish();
        showLines(false);
        if (els.title && modalTitle) {
            els.title.textContent = modalTitle;
            els.title.classList.toggle('is-done', !warn);
        }
        const releaseCleanups = renderReleaseCard(release, stats);
        if (els.dlTitle) {
            els.dlTitle.textContent = title || 'Your file is ready';
            els.dlTitle.classList.toggle('sl-over', !!warn);
            if (warn) {
                const i = document.createElement('span');
                i.className = 'ms';
                i.setAttribute('aria-hidden', 'true');
                i.textContent = 'warning';
                els.dlTitle.prepend(i);
            }
        }
        if (els.dlSub) {
            els.dlSub.textContent = subNode ? '' : (sub || '');
            if (subNode) els.dlSub.append(subNode);
        }
        renderShieldReceipt(shield);
        if (els.dlExtra) {
            els.dlExtra.textContent = '';
            if (extra) els.dlExtra.append(extra);
            els.dlExtra.hidden = !extra;
        }
        const wire = (btn, spec) => {
            if (!btn) return null;
            if (!spec) { btn.hidden = true; return null; }
            btn.hidden = false;
            btn.textContent = spec.label || 'Download';
            const h = () => {
                try { if (spec.onClick) spec.onClick(); }
                finally { if (!spec.keepOpen) close(); }
            };
            btn.addEventListener('click', h);
            return () => btn.removeEventListener('click', h);
        };
        const offs = [wire(els.dlPrimary, primary), wire(els.dlSecondary, secondary)];
        const onClose = () => close();
        const onKey = (e) => {
            if (e.key !== 'Escape') return;
            e.preventDefault();
            close();
        };
        if (els.dlClose) {
            els.dlClose.hidden = !!hideClose;
            els.dlClose.textContent = closeLabel || 'Close';
            if (!hideClose) els.dlClose.addEventListener('click', onClose);
        }
        document.addEventListener('keydown', onKey);
        st.dlCleanup = () => {
            offs.forEach((off) => { if (off) off(); });
            releaseCleanups.forEach((off) => { if (off) off(); });
            if (els.dlClose) els.dlClose.removeEventListener('click', onClose);
            document.removeEventListener('keydown', onKey);
        };
        els.download.hidden = false;
        const focusTarget = (els.dlPrimary && !els.dlPrimary.hidden) ? els.dlPrimary : els.dlClose;
        if (focusTarget) { try { focusTarget.focus({ preventScroll: true }); } catch (_) { /* no focus */ } }
    }
    function closeSoon(ms = 900) {
        cancelClose();
        st.closeTimer = setTimeout(() => { st.closeTimer = null; close(); }, ms);
    }
    const isOpen = () => !!(els.modal && !els.modal.hidden);

    // ── Between the passes ───────────────────────────────────────────
    // Keep the window up after a finish. The stage reads as done (green,
    // ticked) and the bar sweeps while the caller loads the next pass.
    // A closed window opens again; with `phases` the chain is drawn as
    // finished first, so "Pass 1 done" has the pass-1 chain above it.
    function hold({ title, stage, detail, phases, planned, outLabel } = {}) {
        if (!els.modal) return;
        cancelClose();
        abortCountdown();
        setCancel(null);
        if (els.title && title) els.title.textContent = title;
        if (els.error) { els.error.hidden = true; els.error.textContent = ''; }
        if (els.close) els.close.hidden = true;
        els.modal.hidden = false;
        if (phases) { build(phases, planned || null, outLabel); finish(); }
        showLines(true);
        if (els.stage) { els.stage.textContent = stage || 'Done'; els.stage.classList.add('pm-done'); }
        if (els.detail) els.detail.textContent = detail || '';
        // The busy sweep sizes and moves the fill itself.
        if (els.fill) els.fill.style.width = '';
        if (els.track) els.track.classList.add('busy');
        if (els.pct) els.pct.hidden = true;
    }

    function setDetail(text) {
        if (els.detail) els.detail.textContent = text || '';
    }

    // The big count. With `phases` the chain is rebuilt first, pending, so
    // the next run sits loaded above the digits. Each second the digit
    // punches in and the ring drains; at zero the ring fills green, the
    // digit says Go for a beat, and the promise resolves true. Stop here
    // and Escape resolve false and put the progress lines back; the
    // caller decides whether to close the window.
    function countdown({ seconds = 3, kicker, title, sub, stopLabel,
                         phases, planned, outLabel, modalTitle } = {}) {
        return new Promise((resolve) => {
            if (!els.modal || !els.countdown || !els.cdDigit) { resolve(true); return; }
            cancelClose();
            abortCountdown();
            clearHold();
            setCancel(null);
            if (els.title && modalTitle) els.title.textContent = modalTitle;
            if (els.error) { els.error.hidden = true; els.error.textContent = ''; }
            if (els.close) els.close.hidden = true;
            els.modal.hidden = false;
            if (phases) build(phases, planned || null, outLabel);
            setupAiPanel(null);
            hideDownload();
            showLines(false);

            const n = Math.max(1, Math.round(seconds));
            let left = n;
            let timer = null;
            let settled = false;
            if (els.cdKicker) els.cdKicker.textContent = kicker || '';
            if (els.cdTitle) els.cdTitle.textContent = title || '';
            if (els.cdSub) els.cdSub.textContent = sub || `starts in ${n} second${n === 1 ? '' : 's'}`;
            if (els.cdStop) { els.cdStop.textContent = stopLabel || 'Stop here'; els.cdStop.hidden = false; }
            els.countdown.classList.remove('go', 'counting');
            els.countdown.style.setProperty('--cd-total', `${n}s`);
            els.countdown.hidden = false;

            const showDigit = (text) => {
                els.cdDigit.textContent = text;
                if (!els.cdNum) return;
                // Restart the punch-in for every digit.
                els.cdNum.classList.remove('pop');
                void els.cdNum.offsetWidth;
                els.cdNum.classList.add('pop');
            };
            const settle = (go) => {
                if (settled) return;
                settled = true;
                if (timer) clearTimeout(timer);
                timer = null;
                if (els.cdStop) els.cdStop.removeEventListener('click', onStop);
                document.removeEventListener('keydown', onKey);
                els.countdown.classList.remove('counting', 'go');
                els.countdown.hidden = true;
                showLines(true);
                st.abortCountdown = null;
                resolve(go);
            };
            const onStop = () => settle(false);
            const onKey = (e) => {
                if (e.key !== 'Escape') return;
                e.preventDefault();
                settle(false);
            };
            const tick = () => {
                if (settled) return;
                if (left > 0) {
                    showDigit(String(left));
                    left -= 1;
                    timer = setTimeout(tick, 1000);
                    return;
                }
                // Zero: a short Go beat, then the caller opens the run.
                els.countdown.classList.add('go');
                if (els.cdStop) els.cdStop.hidden = true;
                if (els.cdSub) els.cdSub.textContent = 'Starting…';
                showDigit('Go');
                timer = setTimeout(() => settle(true), 420);
            };

            st.abortCountdown = () => settle(false);
            if (els.cdStop) els.cdStop.addEventListener('click', onStop);
            document.addEventListener('keydown', onKey);
            // Focus lives in the dialog while it counts: Stop here is the
            // only control, so Enter or Space stops, Escape stops too.
            if (els.cdStop) { try { els.cdStop.focus({ preventScroll: true }); } catch (_) { /* no focus */ } }
            // Start the ring's drain on the next frame, after the panel is
            // laid out: an animation set on a just-unhidden element can
            // skip its first frames.
            requestAnimationFrame(() => { if (!settled) els.countdown.classList.add('counting'); });
            tick();
        });
    }

    return { open, stage: setStage, progress, finish, fail, close, closeSoon, isOpen,
             hold, detail: setDetail, countdown, offerDownload, setCancel, completeAiPanel };
}

export const processModal = createProcessModal();
