'use strict';

/**
 * Read Aloud regression test.
 *
 * Drives the reader through the real renderer with a stubbed synthesiser
 * (the network half is Microsoft's Edge speech service, which a test must
 * not depend on): a short generated WAV stands in for each MP3 chunk.
 *
 *   1. segmentation: markdown stripped, Burmese/English split per word run,
 *      range start (selection / caret) respected
 *   2. start from the status-bar button -> chunks play in order, each with
 *      the voice for its language, and the spoken sentence is highlighted
 *   3. selection-only reading
 *   4. pause / resume / Esc stop and the keyboard shortcut
 *   5. voices & speed dialog: test voice, apply, persistence
 *   6. failure path: an unreachable service stops cleanly with a toast
 *   7. rich mode reads markdown without syntax
 *
 * Usage:  node scripts/test-read-aloud.js     (starts its own preview server)
 * Exit code 0 = healthy, 1 = at least one failure.
 * Verification only - not shipped.
 */

const { spawn } = require('node:child_process');
const path = require('node:path');
const { launch, sleep } = require('./lib/cdp');

const PORT = Number(process.env.PORT || 5205);
const DEBUG_PORT = Number(process.env.DEBUG_PORT || 9411);
const PREVIEW = path.join(__dirname, 'preview-server.js');

const failures = [];
let checks = 0;
const note = (ok, msg) => {
  checks++;
  if (!ok) failures.push(msg);
  return ok ? 'PASS' : 'FAIL';
};
const line = (label, ok, detail = '') =>
  console.log(`${label.padEnd(22)} ${note(ok, label)}${detail ? `  ${detail}` : ''}`);

(async () => {
  const server = spawn(process.execPath, [PREVIEW], {
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await sleep(700);

  const cdp = await launch({ port: PORT, debugPort: DEBUG_PORT, windowSize: '1280,860', label: 'tts' });
  const { ev, send, click } = cdp;
  const teardown = async () => { await cdp.close(); server.kill(); };

  await sleep(2600);

  const until = async (expr, ms = 8000, step = 60) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (await ev(expr)) return true;
      await sleep(step);
    }
    return false;
  };

  const pressEscape = async () => {
    const base = { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 };
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
    await sleep(60);
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    await sleep(160);
  };

  const pressReadShortcut = async () => {
    const base = { key: 'A', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 2 | 8 };
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
    await sleep(60);
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    await sleep(160);
  };

  console.log('\n=== SaraText Read Aloud test ===\n');

  // Install a deterministic synthesiser: records every request, returns a
  // short tone as WAV so <audio> plays and fires "ended" like real MP3s do.
  await ev(`(() => {
    window.__wav = (seconds) => {
      const rate = 8000;
      const n = Math.floor(rate * seconds);
      const buf = new ArrayBuffer(44 + n * 2);
      const v = new DataView(buf);
      const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
      w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
      v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
      v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true);
      v.setUint16(32, 2, true); v.setUint16(34, 16, true);
      w(36, 'data'); v.setUint32(40, n * 2, true);
      for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.round(Math.sin(i / rate * 2 * Math.PI * 440) * 2500), true);
      return buf;
    };
    window.__ttsCalls = [];
    window.__ttsDelay = 25;
    window.__ttsSeconds = 0.2;
    window.__ttsFail = false;
    Tts.setSynth(async (text, voice, rate, signal) => {
      window.__ttsCalls.push({ text, voice, rate, t: Date.now() });
      await new Promise((r) => setTimeout(r, window.__ttsDelay));
      if (window.__ttsFail) throw new Error('network');
      return new Blob([window.__wav(window.__ttsSeconds)], { type: 'audio/wav' });
    });
    return true;
  })()`);

  /* ---------------------------------------------------------------- *
   * 1. Wiring + segmentation
   * ---------------------------------------------------------------- */
  const wiring = await ev(`(() => {
    const readMenu = (Commands.menuLayout.find((m) => m.label === 'Read') || { items: [] }).items;
    const ids = Commands.all().map((c) => c.id);
    return {
      menu: readMenu,
      accel: Commands.get('read.start').accel,
      editorCtx: ContextMenu.layout('editor').includes('read.start'),
      richCtx: ContextMenu.layout('rich').includes('read.start'),
      appCtx: ContextMenu.layout('app').includes('read.start') && ContextMenu.layout('app').includes('read.stop'),
      inPalette: ids.includes('read.start') && ids.includes('read.stop') && ids.includes('read.voices'),
      hiddenStop: document.getElementById('statStop').hidden,
      readLabel: document.getElementById('statRead').textContent,
    };
  })()`);
  line('menu/accel/context', wiring.menu.includes('read.start') && wiring.menu.includes('read.stop')
    && wiring.menu.includes('read.voices') && wiring.accel === 'ctrl+shift+a'
    && wiring.editorCtx && wiring.richCtx && wiring.appCtx && wiring.inPalette,
    `menu=[${wiring.menu.join(', ')}] accel=${wiring.accel}`);
  line('statusbar idle', wiring.hiddenStop && wiring.readLabel === '▶ Read',
    `button="${wiring.readLabel}" stopHidden=${wiring.hiddenStop}`);

  const seg = await ev(`(() => {
    const mixed = Tts.segment('မင်္ဂလာပါ။ ဒါက Electron app ပါ။');
    const md = Tts.segment('# ခေါင်းစဉ်\\n\\n**အရေးကြီး** စာ [link](https://x.com) ပါ။\\n~~~js\\nconst x = 1;\\n~~~');
    const en = Tts.segment('Hello world. This is a test!');
    const src = 'ပထမစာ။ ဒုတိယစာ။ တတိယစာ။';
    const range = Tts.segment(src, src.indexOf('ဒုတိယ'));
    return { mixed, md, en, range };
  })()`);
  const segTexts = seg.mixed.map((c) => c.text);
  line('segment bilingual', seg.mixed.some((c) => c.lang === 'en' && c.text === 'Electron app')
    && seg.mixed.some((c) => c.lang === 'my' && c.text.includes('မင်္ဂလာပါ'))
    && seg.mixed.some((c) => c.lang === 'my' && c.text === 'ပါ။'),
    seg.mixed.map((c) => `${c.lang}:${c.text}`).join(' | '));
  const mdJoined = seg.md.map((c) => c.text).join(' ');
  line('segment markdown', !mdJoined.includes('#') && !mdJoined.includes('**') && !mdJoined.includes('https://')
    && !mdJoined.includes('const') && mdJoined.includes('link') && mdJoined.includes('ခေါင်းစဉ်'),
    JSON.stringify(seg.md.map((c) => c.text)));
  line('segment english', seg.en.length === 2 && seg.en.every((c) => c.lang === 'en'),
    seg.en.map((c) => c.text).join(' / '));
  line('segment range', seg.range.length > 0 && seg.range[0].text.startsWith('ဒုတိယ')
    && !seg.range.some((c) => c.text.includes('ပထမ')),
    seg.range.map((c) => c.text).join(' / '));

  /* ---------------------------------------------------------------- *
   * 2. Read from the status-bar button
   * ---------------------------------------------------------------- */
  const MIXED = 'မင်္ဂလာပါ။ ဒါက Electron app ပါ။\nHello world.';
  await ev(`(() => {
    Editor.setText(${JSON.stringify(MIXED)});
    Editor.setSelection(0, 0);
    window.__ttsCalls = [];
    return true;
  })()`);

  const readBtn = await cdp.centre('#statRead');
  await click(readBtn.x, readBtn.y);      // genuine click -> user activation
  const started = await until(`Tts.getState() === 'playing'`, 4000);
  const playing = await ev(`(() => {
    const mark = document.querySelector('.highlightLayer mark.hl-read');
    return {
      state: Tts.getState(),
      label: document.getElementById('statRead').textContent,
      stopHidden: document.getElementById('statStop').hidden,
      mark: mark ? mark.textContent : null,
      title: document.getElementById('statRead').title,
    };
  })()`);
  line('start playing', started && playing.state === 'playing', `state=${playing.state}`);
  line('highlight sentence', playing.mark === 'မင်္ဂလာပါ။', `mark=${JSON.stringify(playing.mark)}`);
  line('statusbar playing', playing.label === '⏸ Pause' && !playing.stopHidden && /sentence 1 of 5/.test(playing.title),
    `label="${playing.label}" title="${playing.title}"`);

  const finished = await until(`Tts.getState() === 'idle'`, 12000);
  const calls = await ev('window.__ttsCalls');
  const after = await ev(`(() => ({
    mark: Boolean(document.querySelector('.highlightLayer mark.hl-read')),
    label: document.getElementById('statRead').textContent,
    stopHidden: document.getElementById('statStop').hidden,
  }))()`);
  const expectedTexts = ['မင်္ဂလာပါ။', 'ဒါက', 'Electron app', 'ပါ။', 'Hello world.'];
  const expectedVoices = ['my-MM-NilarNeural', 'my-MM-NilarNeural', 'en-US-AriaNeural', 'my-MM-NilarNeural', 'en-US-AriaNeural'];
  line('plays every chunk', finished && calls.length === expectedTexts.length
    && expectedTexts.every((t, i) => calls[i].text === t),
    calls.map((c) => c.text).join(' | '));
  line('voice per language', expectedVoices.every((v, i) => calls[i] && calls[i].voice === v),
    calls.map((c) => c.voice.replace(/^.*?-/, '')).join(' | '));
  line('rate default', calls.every((c) => c.rate === 1));
  line('clean finish', !after.mark && after.label === '▶ Read' && after.stopHidden,
    `label="${after.label}" mark=${after.mark}`);

  /* ---------------------------------------------------------------- *
   * 3. Selection-only reading
   * ---------------------------------------------------------------- */
  await ev(`(() => {
    const i = Editor.getText().indexOf('Electron');
    Editor.setSelection(i, i + 'Electron app'.length);
    window.__ttsCalls = [];
    return true;
  })()`);
  await ev(`Commands.run('read.start')`);
  const selDone = await until(`window.__ttsCalls.length === 1 && Tts.getState() === 'idle'`, 8000);
  const selCalls = await ev('window.__ttsCalls');
  line('selection only', selDone && selCalls.length === 1 && selCalls[0].text === 'Electron app'
    && selCalls[0].voice === 'en-US-AriaNeural', selCalls.map((c) => c.text).join(' | '));

  /* ---------------------------------------------------------------- *
   * 4. Pause / resume / Esc + shortcut
   * ---------------------------------------------------------------- */
  await ev(`(() => {
    window.__ttsSeconds = 0.45;
    Editor.setText('တစ်။ နှစ်။ သုံး။');
    Editor.setSelection(0, 0);
    window.__ttsCalls = [];
    Editor.element.focus();
    return true;
  })()`);
  await pressReadShortcut();
  const kbStarted = await until(`Tts.getState() === 'playing'`, 4000);
  line('Ctrl+Shift+A starts', kbStarted, `state=${await ev('Tts.getState()')}`);

  await pressReadShortcut();
  await sleep(120);
  const paused = await ev(`({ state: Tts.getState(), label: document.getElementById('statRead').textContent })`);
  line('pause', paused.state === 'paused' && paused.label === '▶ Resume', `state=${paused.state} label="${paused.label}"`);

  await pressReadShortcut();
  await sleep(160);
  const resumed = await ev(`Tts.getState()`);
  line('resume', resumed === 'playing', `state=${resumed}`);

  await pressEscape();
  await sleep(120);
  const stopped = await ev(`(() => ({
    state: Tts.getState(),
    mark: Boolean(document.querySelector('.highlightLayer mark.hl-read')),
    stopHidden: document.getElementById('statStop').hidden,
  }))()`);
  line('Esc stops', stopped.state === 'idle' && !stopped.mark && stopped.stopHidden,
    `state=${stopped.state} mark=${stopped.mark}`);

  /* ---------------------------------------------------------------- *
   * 5. Voices & speed dialog
   * ---------------------------------------------------------------- */
  await ev(`(() => {
    window.__ttsSeconds = 0.2;
    window.__ttsCalls = [];
    Commands.run('read.voices');
    return true;
  })()`);
  await sleep(180);
  const dlg = await ev(`(() => {
    const my = document.getElementById('ttsMyVoice');
    const en = document.getElementById('ttsEnVoice');
    const rate = document.getElementById('ttsRate');
    return {
      open: TtsDialog.isOpen(),
      hidden: document.getElementById('ttsOverlay').hidden,
      myOptions: [...my.options].map((o) => o.value),
      enOptions: [...en.options].map((o) => o.value),
      rateOptions: [...rate.options].map((o) => o.value),
      myValue: my.value,
      enValue: en.value,
      rateValue: rate.value,
      sample: document.getElementById('ttsSample').textContent,
    };
  })()`);
  line('dialog opens', dlg.open && !dlg.hidden && dlg.myOptions.length === 2 && dlg.enOptions.length === 5
    && dlg.rateOptions.length === 7, `my=${dlg.myOptions.length} en=${dlg.enOptions.length} rates=${dlg.rateOptions.length}`);
  line('dialog defaults', dlg.myValue === 'my-MM-NilarNeural' && dlg.enValue === 'en-US-AriaNeural'
    && dlg.rateValue === '1' && dlg.sample.includes('မင်္ဂလာပါ') && dlg.sample.includes('Hello'));

  // Pick other voices + a faster rate, then Test voice.
  await ev(`(() => {
    const set = (id, v) => { const el = document.getElementById(id); el.value = v; el.dispatchEvent(new Event('change', { bubbles: true })); };
    set('ttsMyVoice', 'my-MM-ThihaNeural');
    set('ttsEnVoice', 'en-GB-RyanNeural');
    set('ttsRate', '1.5');
    document.getElementById('ttsTest').click();
    return true;
  })()`);
  const testDone = await until(`window.__ttsCalls.length >= 2 && Tts.getState() === 'idle'`, 10000);
  const testCalls = await ev('window.__ttsCalls');
  const hint = await ev(`document.getElementById('ttsRateHint').textContent`);
  line('test voice', testDone && testCalls[0].voice === 'my-MM-ThihaNeural'
    && testCalls.every((c) => c.rate === 1.5)
    && testCalls.some((c) => c.voice === 'en-GB-RyanNeural')
    && testCalls.some((c) => c.voice === 'my-MM-ThihaNeural'),
    testCalls.map((c) => `${c.voice.replace(/^.*?-/, '')}@${c.rate}`).join(' | '));
  line('rate hint', hint.includes('1.5×'), `hint="${hint}"`);

  // Cancel must not persist anything.
  await ev(`document.getElementById('ttsCancel').click()`);
  await sleep(150);
  const afterCancel = await ev(`({ open: TtsDialog.isOpen(), en: Store.get('ttsEnVoice'), rate: Store.get('ttsRate') })`);
  line('cancel discards', !afterCancel.open && afterCancel.en === 'en-US-AriaNeural' && afterCancel.rate === 1,
    `en=${afterCancel.en} rate=${afterCancel.rate}`);

  // Apply persists, and the next read uses the new voices/rate.
  await ev(`(() => {
    Commands.run('read.voices');
    const set = (id, v) => { const el = document.getElementById(id); el.value = v; el.dispatchEvent(new Event('change', { bubbles: true })); };
    set('ttsMyVoice', 'my-MM-ThihaNeural');
    set('ttsEnVoice', 'en-GB-RyanNeural');
    set('ttsRate', '1.5');
    document.getElementById('ttsApply').click();
    return true;
  })()`);
  await sleep(150);
  const afterApply = await ev(`({
    open: TtsDialog.isOpen(),
    my: Store.get('ttsMyVoice'), en: Store.get('ttsEnVoice'), rate: Store.get('ttsRate'),
    saved: JSON.parse(localStorage.getItem('saratext.prefs.v1') || '{}'),
  })`);
  line('apply persists', !afterApply.open && afterApply.my === 'my-MM-ThihaNeural'
    && afterApply.en === 'en-GB-RyanNeural' && afterApply.rate === 1.5
    && afterApply.saved.ttsEnVoice === 'en-GB-RyanNeural' && afterApply.saved.ttsRate === 1.5,
    `my=${afterApply.my} en=${afterApply.en} rate=${afterApply.rate}`);

  await ev(`(() => {
    Editor.setText('မင်္ဂလာပါ။ Hello there.');
    Editor.setSelection(0, 0);
    window.__ttsCalls = [];
    Commands.run('read.start');
    return true;
  })()`);
  await until(`window.__ttsCalls.length >= 2 && Tts.getState() === 'idle'`, 10000);
  const newCalls = await ev('window.__ttsCalls');
  line('new settings used', newCalls.length >= 2 && newCalls.every((c) => c.rate === 1.5)
    && newCalls.some((c) => c.voice === 'my-MM-ThihaNeural') && newCalls.some((c) => c.voice === 'en-GB-RyanNeural'),
    newCalls.map((c) => `${c.voice.replace(/^.*?-/, '')}@${c.rate}`).join(' | '));

  /* ---------------------------------------------------------------- *
   * 6. Failure path
   * ---------------------------------------------------------------- */
  await ev(`(() => {
    window.__ttsFail = true;
    window.__ttsCalls = [];
    Editor.setText('စမ်းသပ်စာ။');
    Editor.setSelection(0, 0);
    Commands.run('read.start');
    return true;
  })()`);
  const failed = await until(`Tts.getState() === 'idle' && document.querySelectorAll('.toast--error').length > 0`, 5000);
  const failState = await ev(`(() => ({
    toast: (document.querySelector('.toast--error') || {}).textContent || '',
    mark: Boolean(document.querySelector('.highlightLayer mark.hl-read')),
    stopHidden: document.getElementById('statStop').hidden,
  }))()`);
  line('failure reported', failed && /internet connection/i.test(failState.toast) && !failState.mark && failState.stopHidden,
    `toast="${failState.toast}"`);
  await ev(`(() => { window.__ttsFail = false; return true; })()`);

  /* ---------------------------------------------------------------- *
   * 7. Rich mode reads clean text
   * ---------------------------------------------------------------- */
  await ev(`(() => {
    Editor.setText('# ခေါင်းစဉ်\\n\\n**အရေးကြီး** စာ\\n\\nHello rich.');
    Editor.setSelection(0, 0);
    Commands.run('view.toggleRich');
    window.__ttsCalls = [];
    return true;
  })()`);
  await sleep(250);
  await ev(`Commands.run('read.start')`);
  await until(`window.__ttsCalls.length >= 1 && Tts.getState() === 'idle'`, 10000);
  const richCalls = await ev(`({ calls: window.__ttsCalls, rich: document.getElementById('editorWrap').dataset.mode, mark: Boolean(document.querySelector('.highlightLayer mark.hl-read')) })`);
  const richText = richCalls.calls.map((c) => c.text).join(' ');
  line('rich mode text', richCalls.rich === 'rich' && richText.includes('ခေါင်းစဉ်')
    && richText.includes('အရေးကြီး') && richText.includes('Hello rich')
    && !richText.includes('#') && !richText.includes('**') && !richCalls.mark,
    richCalls.calls.map((c) => `${c.lang || ''}${c.text}`).join(' | '));
  await ev(`Commands.run('view.toggleRich')`);

  /* ---------------------------------------------------------------- *
   * Summary
   * ---------------------------------------------------------------- */
  const uniq = [...new Set(cdp.consoleErrors)];
  console.log(`\nconsole errors: ${uniq.length}`);
  for (const e of uniq.slice(0, 10)) console.log('  - ' + String(e).split('\n')[0]);

  console.log(failures.length
    ? `\nFAILED (${failures.length}/${checks}): ${failures.join(', ')}`
    : `\nAll ${checks} read-aloud checks passed.`);

  await teardown();
  process.exit(failures.length ? 1 : 0);
})().catch(async (e) => {
  console.error('read-aloud test could not run:', e.message);
  process.exit(1);
});
