// main.js — Entry point.  Wires tabs and boots the two panels.

import { initSingleTab } from './single.js';
import { initBatchTab }  from './batch.js';
import { initDetectorTab } from './detector.js';
import { initRemixTab } from './remix.js';
import { initHelp } from './help.js';
import { initChainTab } from './chain.js';
import { initPalette } from './palette.js';
import { initPresetBrowser } from './preset-browser.js';
import { initMasterView } from './master-view.js';
import { initRecents } from './recents.js';
import { initLoudnessCards } from './loudness-cards.js';
import { initTour } from './tour.js';
import { fillFormatCeilings, loadRules } from './rules.js';
import { createDesktopShortcut } from './api.js';
import { initErrorBoundary, reportError } from './errors.js';

const VIEW_TITLES = {
    single: ['Master', 'clean AI artifacts · master for release'],
    remix:  ['Remix', 'split into stems · rebalance · render the mix or export the parts'],
    batch:  ['Batch', 'whole folders, one pass'],
    detector: ['AI Detector', '1. scan tracks · 2. listen A/B · 3. clean AI fingerprints only'],
    chain:  ['Signal Chain', 'what actually happens to your audio'],
    settings: ['Settings', 'downloads · where finished files go'],
    help: ['Help', 'guides, controls and fixes'],
};

function wireTabs() {
    const tabs = document.querySelectorAll('.tab');
    const panels = document.querySelectorAll('.tab-panel');
    const titleEl = document.getElementById('view-title');
    const subEl = document.getElementById('view-sub');

    tabs.forEach(tab => {
        tab.addEventListener('click', () => {
            const name = tab.dataset.tab;
            tabs.forEach(t => {
                const active = t === tab;
                t.classList.toggle('active', active);
                t.setAttribute('aria-selected', active ? 'true' : 'false');
            });
            panels.forEach(p => p.classList.toggle(
                'active', p.id === `tab-${name}`));
            // The bridge (transport / monitor / loop) shows the controls of
            // the tab that owns the player: Master or Remix.
            document.body.dataset.tab = name;
            const [title, sub] = VIEW_TITLES[name] || [name, ''];
            if (titleEl) titleEl.textContent = title;
            if (subEl) subEl.textContent = sub;
        });
    });
}

async function loadBuildStamp() {
    const railEl = document.getElementById('rail-version');
    const bridgeEl = document.getElementById('bridge-version');
    if (!railEl && !bridgeEl) return;
    try {
        const res = await fetch('/api/version', { cache: 'no-store' });
        if (!res.ok) return;
        const info = await res.json();
        const label = info.label || (info.version ? `v${info.version}` : '');
        const shortLbl = info.short || label;
        const tipParts = [`Shimmer v${info.version || '?'}`];
        if (info.build != null) tipParts.push(`build #${info.build}`);
        if (info.commit) tipParts.push(`${info.commit}${info.dirty ? '+local' : ''}`);
        if (info.started_at) tipParts.push(`server started ${info.started_at}`);
        const tip = tipParts.join(' · ');
        if (railEl) {
            railEl.textContent = label;
            railEl.title = tip;
        }
        if (bridgeEl) {
            bridgeEl.textContent = shortLbl;
            bridgeEl.title = tip;
        }
    } catch (_) {
        // Non-fatal: version stamp is informational only.
    }
}

async function boot() {
    initErrorBoundary();
    wireTabs();
    loadBuildStamp();
    document.body.dataset.tab = 'single';
    // Wordmark = home: back to the Master view.
    document.getElementById('wordmark-home')?.addEventListener('click', () =>
        document.querySelector('.tab[data-tab="single"]')?.click());
    try {
        // The Loudness target as three cards, in every tab that has one.
        // First, so each menu has its choices before a tab restores into it.
        await Promise.all(['master-target', 'remix-master-target', 'batch-master-target']
            .map((id) => initLoudnessCards(document.getElementById(id))));
        // Each format's true-peak ceiling, from the engine.
        const rules = await loadRules();
        for (const id of ['output-format', 'remix-format']) {
            fillFormatCeilings(rules, document.getElementById(id));
        }
        await initSingleTab();
        await initBatchTab();
        initDetectorTab();
        await initRemixTab();
        initChainTab();
        initHelp({ presetSelect: document.getElementById('preset-select') });
        initPalette();
        await initPresetBrowser({
            selectEl: document.getElementById('preset-select'),
            hostEl: document.getElementById('preset-browser'),
        });
        initMasterView();
        initRecents();
        initTour();

        const deskBtn = document.getElementById('desktop-shortcut-btn');
        const deskState = document.getElementById('desktop-shortcut-state');
        if (deskBtn) {
            deskBtn.addEventListener('click', async () => {
                deskBtn.disabled = true;
                deskBtn.textContent = 'Creating icon…';
                if (deskState) deskState.textContent = '';
                try {
                    const res = await createDesktopShortcut();
                    deskBtn.textContent = 'Shortcut added ✓';
                    if (deskState) {
                        deskState.textContent = res && res.path
                            ? `Saved to ${res.path}`
                            : 'Shimmer icon added to your Desktop.';
                    }
                    setTimeout(() => {
                        deskBtn.disabled = false;
                        deskBtn.textContent = 'Add Shimmer icon to Desktop';
                    }, 2600);
                } catch (err) {
                    deskBtn.disabled = false;
                    deskBtn.textContent = 'Add Shimmer icon to Desktop';
                    if (deskState) deskState.textContent = err.message || 'Could not create Desktop icon.';
                }
            });
        }

        // No first-visit pop-up: the start screen shows the three steps,
        // and Help is a page in the rail.
    } catch (e) {
        reportError(e, { where: 'App Startup' });
    }
}

document.addEventListener('DOMContentLoaded', boot);
