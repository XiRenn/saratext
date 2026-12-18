'use strict';

/**
 * IDE-style editing regression test.
 *
 * Drives the renderer in headless Chromium over CDP and asserts the
 * developer-oriented source-editor features:
 *
 *   AUTO-INDENT (Enter)
 *     1. the new line inherits the current line's leading whitespace,
 *     2. after an opening bracket it gains one extra indent level,
 *     3. inside an empty `{|}` pair it splits into three lines with the
 *        caret on the indented middle one,
 *     4. a selection is replaced by the newline + inherited indent.
 *
 *   AUTO-PAIR
 *     5. typing `(` inserts `()` and sits the caret between them,
 *     6. `[` and `{` behave the same,
 *     7. typing a closing bracket in front of its twin steps over it,
 *     8. a closing bracket with no twin is inserted normally,
 *     9. an opening bracket wraps the selection and keeps it selected,
 *    10. quotes are NOT auto-closed.
 *
 *   BRACKET MATCHING
 *    11. the matching pair is painted in the highlight layer (both ends),
 *    12. nesting resolves the innermost pair,
 *    13. an unmatched bracket paints nothing,
 *    14. moving the caret off the bracket clears the highlight.
 *
 *   OUTLINE / GO TO SYMBOL
 *    15. Outline.extract finds markdown headings and code definitions with
 *        the right lines/kinds and skips fenced code blocks entirely,
 *    16. the command is registered (Ctrl+Shift+G) and lives in the Search
 *        menu; running it opens the palette in symbol mode,
 *    17. typing filters the outline, Enter jumps the caret to that symbol,
 *    18. the keyboard shortcut opens it and Escape closes it,
 *    19. a document with no symbols shows a toast instead of an empty list.
 *
 *   HIGHLIGHT LAYER CACHE
 *    20. moving the caret over plain text with find matches open reuses the
 *        painted DOM (no rebuild), landing on a bracket rebuilds with the
 *        pair painted, leaving clears it, and changing the active match
 *        repaints; the layer is still correct in every state.
 *
 *   HEALTH
 *    21. no renderer console errors.
 *
 * Usage:  node scripts/test-ide.js
 * Exit code 0 = healthy, 1 = at least one failure.
 * Verification only - not shipped.
 */

const { spawn } = require('node:child_process');
const path = require('node:path');
const { launch, sleep } = require('./lib/cdp');

const PORT = Number(process.env.PORT || 5199);
const DEBUG_PORT = Number(process.env.DEBUG_PORT || 9406);
const PREVIEW = path.join(__dirname, 'preview-server.js');

/* ------------------------------------------------------------------ *
 * Reporting
 * ------------------------------------------------------------------ */

const failures = [];
let checks = 0;
const note = (ok, msg) => {
  checks++;
  if (!ok) failures.push(msg);
  return ok ? 'PASS' : 'FAIL';
};
const line = (label, ok, detail = '') =>
  console.log(`${label.padEnd(18)} ${note(ok, label)}${detail ? `  ${detail}` : ''}`);

const show = (s) => JSON.stringify(s);

/* ------------------------------------------------------------------ *
 * Fixture
 * ------------------------------------------------------------------ */

const OUTLINE_FIXTURE = [
  '# Title',
  'Intro',
  '## Setup',
  '```js',
  'function fake() {}',
  '# not a heading',
  '```',
  '### Deep',
  'function real(a) {',
  '  return a;',
  '}',
  'class Widget {',
  '  render() {',
  '  }',
  '}',
  'const arrow = (x) => x;',
  'def py_fn():',
  'class PyClass:',
  'func GoFunc() {',
  'type Thing struct {',
  'fn rust_fn() {',
].join('\n');

const lineOf = (needle) => OUTLINE_FIXTURE.split('\n').findIndex((l) => l.includes(needle)) + 1;

/* ------------------------------------------------------------------ */

(async () => {
  const server = spawn(process.execPath, [PREVIEW], {
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await sleep(700);

  const cdp = await launch({ port: PORT, debugPort: DEBUG_PORT, windowSize: '1400,940', label: 'ide' });
  const { ev } = cdp;
  await sleep(2600);

  /**
   * A genuine key press. Printable keys send a keyDown with text so the
   * browser would insert them natively unless the app prevents default;
   * non-printing keys (Enter, Escape) send rawKeyDown.
   */
  const press = async (key, code, vk, { modifiers = 0, text = '' } = {}) => {
    const base = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers };
    if (text) {
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base, text, unmodifiedText: text });
    } else {
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
    }
    await sleep(100);
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    await sleep(240);
  };

  const enter = () => press('Enter', 'Enter', 13);
  const typeChar = (ch, code, vk) => press(ch, code, vk, { text: ch });

  /** Load `text` into the active document, put the caret/selection, return it. */
  const setup = async (text, start, end = start) => {
    await ev(`(() => {
      Editor.setText(${JSON.stringify(text)});
      Editor.element.disabled = false;
      Editor.element.focus();
      Editor.element.setSelectionRange(${start}, ${end});
      Editor.refreshCaret();
    })()`);
    await sleep(320);
    return { text, start, end };
  };

  const state = () => ev(`JSON.stringify({
    text: Editor.getText(),
    start: Editor.element.selectionStart,
    end: Editor.element.selectionEnd,
    sel: Editor.getSelection().text,
  })`).then(JSON.parse);

  const marks = () => ev(`[...document.querySelectorAll('.highlightLayer mark.hl-bracket')].map((m) => m.textContent)`);

  await ev(`Commands.run('file.new')`);
  await sleep(400);

  /* ================================================================ *
   * Auto-indent (Enter)
   * ================================================================ */

  {
    await setup('    alpha', 9);
    await enter();
    const s = await state();
    line('enter keeps indent', s.text === '    alpha\n    ' && s.start === 14,
      `-> ${show(s.text)} caret ${s.start}`);
  }

  {
    await setup('if (x) {', 8);
    await enter();
    const s = await state();
    line('enter after {', s.text === 'if (x) {\n    ' && s.start === 13,
      `-> ${show(s.text)} caret ${s.start}`);
  }

  {
    const text = 'function f() {}';
    const at = text.indexOf('{') + 1;              // between { and }
    await setup(text, at);
    await enter();
    const s = await state();
    const expected = 'function f() {\n    \n}';
    line('enter splits {}', s.text === expected && s.start === at + 1 + 4,
      `-> ${show(s.text)} caret ${s.start}`);
  }

  {
    await setup('    ab', 4, 6);
    await enter();
    const s = await state();
    line('enter over sel', s.text === '    \n    ' && s.start === 9,
      `-> ${show(s.text)} caret ${s.start}`);
  }

  /* ================================================================ *
   * Auto-pair
   * ================================================================ */

  {
    await setup('', 0);
    await typeChar('(', 'Digit9', 57);
    const s = await state();
    line('pair (', s.text === '()' && s.start === 1,
      `-> ${show(s.text)} caret ${s.start}`);
  }

  {
    await setup('', 0);
    await typeChar('[', 'BracketLeft', 219);
    const a = await state();
    await typeChar('{', 'BracketLeft', 219);
    const b = await state();
    await typeChar('(', 'Digit9', 57);
    const c = await state();
    line('pair [ and {', a.text === '[]' && a.start === 1 && b.text === '[{}]' && b.start === 2,
      `[ -> ${show(a.text)} @${a.start}; { -> ${show(b.text)} @${b.start}`);
    line('pair ( nested', c.text === '[{()}]' && c.start === 3,
      `-> ${show(c.text)} caret ${c.start}`);
  }

  {
    await setup('()', 1);
    await typeChar(')', 'Digit0', 48);
    const s = await state();
    line('skip twin )', s.text === '()' && s.start === 2,
      `-> ${show(s.text)} caret ${s.start}`);
  }

  {
    await setup('()', 2);
    await typeChar(')', 'Digit0', 48);
    const s = await state();
    line('close no twin', s.text === '())' && s.start === 3,
      `-> ${show(s.text)} caret ${s.start}`);
  }

  {
    await setup('word', 0, 4);
    await typeChar('(', 'Digit9', 57);
    const s = await state();
    line('wrap selection', s.text === '(word)' && s.start === 1 && s.end === 5 && s.sel === 'word',
      `-> ${show(s.text)} sel ${s.start}..${s.end} ${show(s.sel)}`);
  }

  {
    await setup('', 0);
    await typeChar('"', 'Quote', 222);
    const s = await state();
    line('quotes untouched', s.text === '"' && s.start === 1,
      `-> ${show(s.text)} caret ${s.start}`);
  }

  /* ================================================================ *
   * Bracket matching
   * ================================================================ */

  {
    const text = '(a [b] c)';
    await setup(text, 0);
    const m = await marks();
    const pair = await ev('JSON.stringify(Editor.findBracketMatch(0))').then(JSON.parse);
    line('match outer pair', m.length === 2 && m[0] === '(' && m[1] === ')' && pair.open === 0 && pair.close === 8,
      `marks ${show(m)} pair ${show(pair)}`);

    await setup(text, text.length);               // caret just after ')'
    const after = await marks();
    line('match from after )', after.length === 2 && after[0] === '(' && after[1] === ')',
      `marks ${show(after)}`);
  }

  {
    const text = '(a [b] c)';
    await setup(text, 4);                         // between '[' and 'b'
    const m = await marks();
    const pair = await ev('JSON.stringify(Editor.findBracketMatch(4))').then(JSON.parse);
    line('match nested', m.length === 2 && m[0] === '[' && m[1] === ']' && pair.open === 3 && pair.close === 5,
      `marks ${show(m)} pair ${show(pair)}`);
  }

  {
    await setup('(a', 0);
    const m = await marks();
    line('unmatched none', m.length === 0, `marks ${show(m)}`);
  }

  {
    const text = '(a [b] c)';
    await setup(text, 0);
    const before = await marks();
    await ev('Editor.setSelection(2, 2)');        // caret on the space
    await sleep(200);
    const after = await marks();
    line('highlight clears', before.length === 2 && after.length === 0,
      `before ${show(before)} after ${show(after)}`);
  }

  /* ================================================================ *
   * Outline extraction
   * ================================================================ */

  const symbols = await ev(`Outline.extract(${JSON.stringify(OUTLINE_FIXTURE)})`);
  const byName = Object.fromEntries(symbols.map((s) => [s.text, s]));
  const expect = (name, kind, needle, extra = {}) => {
    const sym = byName[name];
    return Boolean(sym) && sym.kind === kind && sym.line === lineOf(needle)
      && Object.entries(extra).every(([k, v]) => sym[k] === v);
  };
  const outlineOk = symbols.length === 12
    && expect('Title', 'heading', '# Title', { depth: 0 })
    && expect('Setup', 'heading', '## Setup', { depth: 1 })
    && expect('Deep', 'heading', '### Deep', { depth: 2 })
    && expect('real', 'function', 'function real', { col: 9 })
    && expect('Widget', 'class', 'class Widget', { col: 6 })
    && expect('render', 'method', 'render()', { depth: 1, col: 2 })
    && expect('arrow', 'function', 'const arrow')
    && expect('py_fn', 'function', 'def py_fn')
    && expect('PyClass', 'class', 'class PyClass')
    && expect('GoFunc', 'function', 'func GoFunc')
    && expect('Thing', 'type', 'type Thing')
    && expect('rust_fn', 'function', 'fn rust_fn')
    && !byName.fake && !byName['not a heading'];
  line('outline extract', outlineOk,
    `${symbols.length} symbols: ${symbols.map((s) => `${s.kind}:${s.text}@${s.line}`).join(', ')}`);

  /* ================================================================ *
   * Go to Symbol
   * ================================================================ */

  const wiring = await ev(`JSON.stringify({
    accel: Commands.get('search.goToSymbol').accel,
    label: Commands.get('search.goToSymbol').label,
    menu: (Commands.menuLayout.find((m) => m.label === 'Search') || { items: [] }).items.includes('search.goToSymbol'),
  })`).then(JSON.parse);
  line('symbol wiring', wiring.accel === 'ctrl+shift+g' && wiring.label === 'Go to Symbol…' && wiring.menu,
    `accel=${wiring.accel} menu=${wiring.menu}`);

  {
    await setup(OUTLINE_FIXTURE, 0);
    await ev(`Commands.run('search.goToSymbol')`);
    await sleep(320);
    const openState = await ev(`JSON.stringify({
      open: Palette.isOpen(),
      hidden: document.getElementById('paletteOverlay').hidden,
      mode: document.getElementById('paletteOverlay').dataset.mode,
      placeholder: document.getElementById('paletteInput').placeholder,
      focused: document.activeElement ? document.activeElement.id : '',
      rows: [...document.querySelectorAll('#paletteList .palette__item')].map((r) => ({
        text: r.querySelector('.palette__label').textContent,
        kind: r.querySelector('.palette__cat').textContent,
        line: r.dataset.line,
      })),
    })`).then(JSON.parse);
    const rowsOk = openState.rows.length === 12
      && openState.rows[0].text === 'Title' && openState.rows[0].kind === 'heading'
      && openState.rows[0].line === '1';
    line('symbol palette', openState.open && !openState.hidden && openState.mode === 'symbols'
      && openState.focused === 'paletteInput' && rowsOk,
      `rows=${openState.rows.length} mode=${openState.mode} focused=${openState.focused}`);

    // Filter.
    await ev(`(() => {
      const i = document.getElementById('paletteInput');
      i.value = 'wid';
      i.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await sleep(160);
    const filtered = await ev(`[...document.querySelectorAll('#paletteList .palette__label')].map((e) => e.textContent)`);
    line('symbol filter', filtered.length === 1 && filtered[0] === 'Widget',
      `'wid' -> ${show(filtered)}`);

    // Enter jumps to the symbol.
    await ev(`document.getElementById('paletteInput').dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`);
    await sleep(320);
    const picked = await ev(`JSON.stringify({
      open: Palette.isOpen(),
      line: Editor.caret().line,
      col: Editor.caret().col,
    })`).then(JSON.parse);
    line('symbol jump', !picked.open && picked.line === lineOf('class Widget') && picked.col === 7,
      `caret Ln ${picked.line}, Col ${picked.col} (Widget is on line ${lineOf('class Widget')})`);
  }

  {
    await setup(OUTLINE_FIXTURE, 0);
    await press('G', 'KeyG', 71, { modifiers: 2 | 8 });     // Ctrl+Shift+G
    await sleep(320);
    const opened = await ev(`Palette.isOpen() && document.getElementById('paletteOverlay').dataset.mode === 'symbols'`);
    await press('Escape', 'Escape', 27);
    await sleep(220);
    const closed = !(await ev('Palette.isOpen()'));
    line('symbol shortcut', opened === true && closed,
      `Ctrl+Shift+G opened=${opened} Esc closed=${closed}`);
  }

  {
    await setup('just plain words\nsecond line', 0);
    await ev(`Commands.run('search.goToSymbol')`);
    await sleep(280);
    const res = await ev(`JSON.stringify({
      open: Palette.isOpen(),
      toast: ([...document.querySelectorAll('.toast')].pop() || {}).textContent || '',
    })`).then(JSON.parse);
    line('no symbols', !res.open && /No symbols/.test(res.toast), `toast=${show(res.toast)}`);
  }

  /* ================================================================ *
   * Highlight layer cache
   * ================================================================ */

  {
    const text = 'one (two) one';
    await setup(text, 0);
    await ev(`(() => {
      Editor.setMatches(Editor.findMatches('one'), 0);
      window.__hlMark = document.querySelector('#highlightLayer mark');
    })()`);
    const before = await ev(`JSON.stringify({
      marks: document.querySelectorAll('#highlightLayer mark').length,
      cur: document.querySelectorAll('#highlightLayer mark.hl-cur').length,
    })`).then(JSON.parse);

    // Moving the caret over plain text must not rebuild the layer.
    await ev(`Editor.setSelection(1, 1)`);
    await sleep(180);
    const reused = await ev(`document.querySelector('#highlightLayer mark') === window.__hlMark`);

    // Landing on a bracket does rebuild - with the pair painted on top.
    await ev(`Editor.setSelection(5, 5)`);        // just after '('
    await sleep(180);
    const onBracket = await ev(`JSON.stringify({
      brackets: [...document.querySelectorAll('#highlightLayer mark.hl-bracket')].map((m) => m.textContent),
      marks: document.querySelectorAll('#highlightLayer mark').length,
    })`).then(JSON.parse);

    // Leaving the bracket clears it again.
    await ev(`Editor.setSelection(1, 1)`);
    await sleep(180);
    const cleared = await ev(`document.querySelectorAll('#highlightLayer mark.hl-bracket').length`);

    // Changing the active match repaints (the current highlight moves).
    await ev(`Editor.setMatches(Editor.findMatches('one'), 1)`);
    await sleep(120);
    const curIndex = await ev(`[...document.querySelectorAll('#highlightLayer mark')].findIndex((m) => m.classList.contains('hl-cur'))`);

    line('hl cache skips', before.marks === 2 && before.cur === 1 && reused === true,
      `marks=${before.marks} cur=${before.cur} node reused on plain caret move=${reused}`);
    line('hl bracket rebuild', onBracket.brackets.length === 2 && onBracket.brackets[0] === '('
      && onBracket.brackets[1] === ')' && onBracket.marks === 4,
      `brackets=${show(onBracket.brackets)} total marks=${onBracket.marks}`);
    line('hl cache clears', cleared === 0, `bracket marks after leaving: ${cleared}`);
    line('hl match update', curIndex === 1, `active mark index=${curIndex}`);
  }

  /* ================================================================ *
   * Console health
   * ================================================================ */

  const uniq = [...new Set(cdp.consoleErrors)];
  console.log(`\nconsole errors: ${uniq.length}`);
  for (const e of uniq.slice(0, 8)) console.log('  - ' + String(e).split('\n')[0]);
  line('console', uniq.length === 0, 'the renderer stayed silent');

  console.log(failures.length
    ? `\nFAILED (${failures.length}/${checks}): ${failures.join(', ')}`
    : `\nAll ${checks} checks passed.`);

  await cdp.close();
  server.kill();
  process.exit(failures.length ? 1 : 0);
})().catch(async (e) => {
  console.error('\ntest could not run:', e.message);
  process.exit(1);
});
