// loudness-cards.js — the Loudness target as three cards, as approved in
// static/tmp/shimmer-loudness-cards-mockup.html (2026-09-12).
//
// The choices, their names and the default come from /api/rules, so this
// screen keeps no copy of them. The <select> stays in the page, hidden: it
// is still the value every other script reads and sets (saved settings,
// the "What do you hear?" Loudness card). The cards only show it and
// change it.

import { loadRules } from './rules.js';

/** Fill `select` with the Loudness choices, the default selected. */
function fillOptions(select, rules) {
    if (select.options.length) return;
    rules.loudness_targets.forEach((t) => {
        const o = document.createElement('option');
        o.value = t.key;
        o.textContent = `${t.label} (${String(t.lufs).replace('-', '−')} LUFS)`;
        o.title = t.sublabel;
        o.selected = !!t.default;
        select.appendChild(o);
    });
}

/** Put the cards in front of `select` (a Loudness target <select>). Call
 *  it before the tab's own script starts, so the menu has its options when
 *  saved settings are restored into it. */
export async function initLoudnessCards(select) {
    if (!select || select.dataset.cards) return;
    select.dataset.cards = '1';
    const rules = await loadRules();
    fillOptions(select, rules);
    const box = document.createElement('div');
    box.className = 'loud-cards';
    box.setAttribute('role', 'radiogroup');
    const label = select.id ? document.querySelector(`label[for="${select.id}"]`) : null;
    if (label) {
        if (!label.id) label.id = `${select.id}-label`;
        box.setAttribute('aria-labelledby', label.id);
    }
    select.hidden = true;
    select.insertAdjacentElement('beforebegin', box);

    let shown = null;
    let shownCustom = null;
    function render() {
        shown = select.value;
        shownCustom = select.dataset.custom || '';
        const isCustom = shownCustom === '1';
        box.innerHTML = '';
        rules.loudness_targets.forEach((t) => {
            const on = !isCustom && select.value === t.key;
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'loud-card' + (on ? ' on' : '');
            b.setAttribute('role', 'radio');
            b.setAttribute('aria-checked', on ? 'true' : 'false');
            b.title = t.sublabel;
            b.innerHTML = `<span class="t">${t.label}${t.default ? '<span class="def">DEFAULT</span>' : ''}</span>
                <span class="v">${String(t.lufs).replace('-', '−')} LUFS</span><span class="d">${t.sublabel}</span>`;
            b.onclick = () => {
                const wasCustom = select.dataset.custom === '1';
                delete select.dataset.custom;
                if (select.value !== t.key || wasCustom) {
                    select.value = t.key;
                    select.dispatchEvent(new Event('change', { bubbles: true }));
                }
                render();
            };
            box.appendChild(b);
        });
    }
    select.addEventListener('change', render);
    select.addEventListener('loudness-custom-sync', render);
    // Saved settings are restored by setting the value with no event, so
    // the cards also follow the value when it changes quietly.
    setInterval(() => {
        if (select.value !== shown || (select.dataset.custom || '') !== shownCustom) render();
    }, 250);
    render();
}
