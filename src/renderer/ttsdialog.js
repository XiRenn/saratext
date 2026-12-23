'use strict';

/**
 * SaraText - Read Aloud voices & speed dialog
 *
 * Picks the Burmese voice, the English voice and the speaking rate used by
 * the reader. Changes are staged and only committed on Apply, matching the
 * font dialog; "Test voice" speaks a bilingual sample with the staged
 * choices so the voice is chosen by hearing it.
 */

const TtsDialog = (() => {
  /** Bilingual sample: one Burmese sentence, then one English sentence. */
  const SAMPLE = 'မင်္ဂလာပါ။ ဒီစာက အသံဖတ်ခြင်း စမ်းသပ်မှုပါ။ Hello — this is a read-aloud test.';

  const RATE_HINTS = {
    0.5: '0.5× — very slow',
    0.75: '0.75× — slow',
    1: '1× — normal speed',
    1.25: '1.25× — a little faster',
    1.5: '1.5× — fast',
    1.75: '1.75× — very fast',
    2: '2× — fastest',
  };

  let els = null;
  let open = false;
  let onCommit = () => {};
  let onTest = () => {};
  let onClosed = () => {};

  function init(refs, options = {}) {
    els = refs;
    onCommit = options.onCommit || (() => {});
    onTest = options.onTest || (() => {});
    onClosed = options.onClosed || (() => {});

    fillSelect(els.myVoice, Tts.VOICES.my);
    fillSelect(els.enVoice, Tts.VOICES.en);
    els.rate.replaceChildren(...Tts.RATES.map((r) => {
      const opt = document.createElement('option');
      opt.value = String(r);
      opt.textContent = `${r}×`;
      return opt;
    }));
    els.sample.textContent = SAMPLE;

    els.rate.addEventListener('change', syncHint);
    els.test.addEventListener('click', () => onTest(readControls()));
    els.apply.addEventListener('click', () => {
      onCommit(readControls());
      close();
    });
    els.cancel.addEventListener('click', close);

    // Clicking the scrim (not the dialog) dismisses.
    els.overlay.addEventListener('mousedown', (e) => {
      if (e.target === els.overlay) close();
    });

    document.addEventListener('keydown', (e) => {
      if (!open) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close();
      } else if (e.key === 'Enter' && !e.target.closest('button')) {
        e.preventDefault();
        e.stopPropagation();
        els.apply.click();
      }
    }, true);
  }

  function fillSelect(select, voices) {
    select.replaceChildren(...voices.map((v) => {
      const opt = document.createElement('option');
      opt.value = v.id;
      opt.textContent = v.label;
      return opt;
    }));
  }

  function readControls() {
    return {
      myVoice: els.myVoice.value,
      enVoice: els.enVoice.value,
      rate: Number(els.rate.value) || 1,
    };
  }

  function syncHint() {
    const rate = Number(els.rate.value) || 1;
    els.rateHint.textContent = RATE_HINTS[rate] || `${rate}×`;
  }

  function openWith(opts = {}) {
    if (open) return;
    open = true;
    const d = { ...Tts.DEFAULTS, ...opts };
    els.myVoice.value = d.myVoice;
    els.enVoice.value = d.enVoice;
    els.rate.value = String(Tts.RATES.includes(Number(d.rate)) ? Number(d.rate) : 1);
    if (els.myVoice.selectedIndex < 0) els.myVoice.selectedIndex = 0;
    if (els.enVoice.selectedIndex < 0) els.enVoice.selectedIndex = 0;
    if (els.rate.selectedIndex < 0) els.rate.value = '1';
    syncHint();

    els.overlay.hidden = false;
    els.myVoice.focus();
  }

  function close() {
    if (!open) return;
    open = false;
    els.overlay.hidden = true;
    onClosed();
  }

  const isOpen = () => open;

  return {
    init, open: openWith, close, isOpen, SAMPLE,
    get draft() { return (open ? readControls() : null); },
  };
})();
