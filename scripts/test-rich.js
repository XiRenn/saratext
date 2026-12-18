'use strict';

/**
 * Rich (Word-like) mode regression test.
 *
 * Drives the renderer in headless Chromium over CDP and asserts:
 *
 *   CODEC
 *     1. markdown -> rich doc -> markdown is idempotent on a full fixture
 *        (headings, emphasis, lists, tasks, quote, fence, table, rule, image),
 *     2. task lists parse to task_item nodes with the right checked state,
 *        and a mixed list keeps both item kinds,
 *     3. hostile input stays inert: raw HTML is text, javascript:/data:
 *        links never get a link mark,
 *     4. alignment: `<!-- align: ... -->` directives round-trip for
 *        paragraphs/headings (never inside fences), GFM `:---:` table
 *        columns round-trip, and the preview renders both the same way,
 *     4b. Word export: `toDocx` yields a valid stored-ZIP OOXML package
 *        (every XML part well-formed) carrying headings, marks, alignment,
 *        tables, numbering with start overrides, tasks, code and links,
 *        with unsafe links never becoming relationships,
 *     4d. Word import from those same OOXML parts gives the markdown subset
 *        back: headings, marks, alignment, lists (including start=3), tasks,
 *        code, tables, quotes, rules and safe-only links.
 *
 *   MODE SWITCHING
 *     4. Ctrl+Shift+R enters rich mode: source pane + gutter leave the
 *        layout, the ribbon and the paper page appear, markdown renders,
 *     5. Ctrl+Shift+R returns to source with the serialized buffer intact
 *        (existing VS Code features - gutter, find - still work),
 *     6. the view mode is per tab and survives a tab switch.
 *
 *   EDITING
 *     7. ribbon Bold formats the selection and the markdown buffer updates,
 *     8. Ctrl+B formats from the keyboard,
 *     9. the block-style select switches paragraph -> heading -> paragraph,
 *    9b. alignment: ribbon Center writes the directive and Ctrl+L clears it,
 *   10. list commands build bullet / task lists; clicking the task box
 *        toggles checked state and writes `- [x]`,
 *   11. table insert / add row / delete work and round-trip to GFM,
 *   11b. table column alignment writes GFM `:---:` into the delimiter row,
 *    12. undo / redo go through the rich history, not the browser's.
 *
 *   PIPELINE
 *    13. the debounced sync pushes serialized markdown into Doc.text,
 *        and Save writes exactly that buffer,
 *    14. Print / Export PDF hands main a formatted HTML page (never raw
 *        markdown, never executable markup),
 *   14b. Save as Word (.docx) hands main a base64 OOXML package that unzips
 *        cleanly and carries the current buffer (rich-mode edits included),
 *   14c. images: print embeds resolved images as data: URIs and .docx embeds
 *        them as word/media parts (unresolved / SVG keep the placeholder),
 *   14d. insert image: the picker writes an image node into rich mode,
 *        dropped image files take the import path, cancel is a no-op,
 *        source mode inserts markdown at the caret, and an unsaved document
 *        is refused before the picker opens,
 *    15. the status bar reports words in rich mode,
 *    16. find & replace works on the paper page: matches map back to the
 *        document, highlights follow navigation, replace one/all undo in a
 *        single step, and an open find bar re-scans across a mode switch,
 *    17. the document font scope applies to the paper typography,
 *    18. registry / menu / context-menu wiring, including source-only
 *        commands being disabled in rich mode,
 *    19. zero console errors.
 *
 * Usage:  node scripts/test-rich.js
 * Exit code 0 = healthy, 1 = at least one failure.
 * Verification only - not shipped.
 */

const { spawn } = require('node:child_process');
const path = require('node:path');
const zlib = require('node:zlib');
const { launch, sleep } = require('./lib/cdp');

const PORT = Number(process.env.PORT || 5199);
const DEBUG_PORT = Number(process.env.DEBUG_PORT || 9405);
const PREVIEW = path.join(__dirname, 'preview-server.js');

/* ------------------------------------------------------------------ *
 * Fixtures
 * ------------------------------------------------------------------ */

const MD = [
  '# SaraText',
  '',
  'Intro with **bold**, *italic*, `code`, ~~struck~~ and a [link](https://example.com).',
  '',
  '## Lists',
  '',
  '- one',
  '- two',
  '  - nested',
  '- [x] done',
  '- [ ] todo',
  '',
  '1. first',
  '2. second',
  '',
  '> quoted **text**',
  '',
  '```js',
  'const a = 1;',
  '```',
  '',
  '| Layer | Tech |',
  '| --- | --- |',
  '| Mono | pnpm |',
  '',
  '---',
  '',
  '![alt text](missing.png)',
  '',
  '![pic](pic.png)',
].join('\n');

const HOSTILE = [
  '# Hostile',
  '',
  '<script>window.__pwned = true</script>',
  '',
  '[safe](https://example.com)',
  '[js](javascript:window.__pwned=true)',
  '[data](data:text/html,<script>alert(1)</script>)',
].join('\n');

const ALIGNED = [
  '<!-- align: center -->',
  'Centered line',
  '',
  'Plain line',
  '',
  '<!-- align: right -->',
  '## Right heading',
].join('\n');

const ALIGN_FENCE = [
  '```',
  '<!-- align: center -->',
  '```',
].join('\n');

const ALIGN_TABLE = [
  '| a | b | c |',
  '| :--- | :---: | ---: |',
  '| 1 | 2 | 3 |',
].join('\n');

/* A real 4x3 PNG (73 bytes), small enough to inline as a data: URI. */
const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAIAAAA7ljmRAAAAEElEQVR4nGMwnnkXjhhwcgB8uBPtJdnCZQAAAABJRU5ErkJggg==';
const TINY_PNG = 'data:image/png;base64,' + TINY_PNG_B64;

const DOCX_MD = [
  '# Title & <stuff>',
  '',
  '## Section',
  '',
  '<!-- align: center -->',
  'Centered **bold**, *italic*, `code`, ~~struck~~ and a [link](https://example.com/a?x=1&y=2).',
  '',
  '<!-- align: justify -->',
  'Justified paragraph with a break  ',
  'and continuation.',
  '',
  '> Quoted **text**',
  '',
  '- one',
  '- two',
  '  - nested',
  '',
  '1. first',
  '2. second',
  '',
  'Lead-in paragraph.',
  '',
  '3. third',
  '4. fourth',
  '',
  '- [x] done',
  '- [ ] todo',
  '',
  '```js',
  'const a = 1;',
  '```',
  '',
  '| Left | Center | Right |',
  '| :--- | :---: | ---: |',
  '| a | b | c |',
  '',
  '---',
  '',
  '![alt text](missing.png)',
  '',
  '[js](javascript:window.__pwned=true)',
].join('\n');

/**
 * Read a stored ZIP the way Word would: end-of-central-directory -> central
 * headers -> local headers -> payload, verifying CRC-32 and sizes.
 */
function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return { entries: {}, bad: ['no EOCD'] };
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const entries = {};
  const raw = {};
  const bad = [];
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) { bad.push('central header'); break; }
    const method = buf.readUInt16LE(off + 10);
    const crc = buf.readUInt32LE(off + 16);
    const csize = buf.readUInt32LE(off + 20);
    const usize = buf.readUInt32LE(off + 24);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.slice(off + 46, off + 46 + nameLen).toString('utf8');
    if (buf.readUInt32LE(localOff) !== 0x04034b50) { bad.push(name + ': local header'); break; }
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const start = localOff + 30 + lNameLen + lExtraLen;
    const data = buf.slice(start, start + usize);
    if (method !== 0) bad.push(name + ': method ' + method);
    if (csize !== usize) bad.push(name + ': size');
    if (zlib.crc32(data) !== crc) bad.push(name + ': crc');
    entries[name] = data.toString('utf8');
    raw[name] = data;
    off += 46 + nameLen + extraLen + commentLen;
  }
  return { entries, raw, bad };
}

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
  console.log(`${label.padEnd(12)} ${note(ok, label)}${detail ? `  ${detail}` : ''}`);

/* ------------------------------------------------------------------ */

(async () => {
  const server = spawn(process.execPath, [PREVIEW], {
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await sleep(700);

  const cdp = await launch({ port: PORT, debugPort: DEBUG_PORT, windowSize: '1400,940', label: 'rich' });
  const { ev } = cdp;

  await sleep(2600);
  console.log('\n=== SaraText rich mode ===\n');

  /** A genuine key press with CDP modifiers (Alt 1, Ctrl 2, Meta 4, Shift 8). */
  const press = async (key, code, vk, modifiers = 0) => {
    const base = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers };
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
    await sleep(90);
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    await sleep(240);
  };

  const clickSel = async (sel) => {
    const c = await cdp.centre(sel);
    if (!c) return false;
    await cdp.click(c.x, c.y);
    await sleep(160);
    return true;
  };

  // Page-side helpers: select text inside the rich document, read the DOM.
  await ev(`(() => {
    window.__sel = (needle, occurrence = 0) => {
      const c = Rich.controller;
      if (!c) return false;
      const doc = c.view.state.doc;
      let hit = -1;
      let count = 0;
      doc.descendants((node, pos) => {
        if (hit >= 0) return false;
        if (node.isText) {
          let idx = -1;
          let from = 0;
          while ((idx = node.text.indexOf(needle, from)) !== -1) {
            if (count === occurrence) { hit = pos + idx; return false; }
            count++;
            from = idx + 1;
          }
        }
        return true;
      });
      if (hit < 0) return false;
      c.setSelection(hit, hit + needle.length);
      c.focus();
      return true;
    };
    window.__docInfo = () => {
      const root = document.querySelector('.richDoc');
      if (!root) return null;
      const n = (sel) => root.querySelectorAll(sel).length;
      return {
        h1: n('h1'), h2: n('h2'), p: n('p'), ul: n('ul'), ol: n('ol'), li: n('li'),
        strong: n('strong'), em: n('em'), s: n('s'), code: n('code'),
        blockquote: n('blockquote'), pre: n('pre'), table: n('table'),
        th: n('th'), td: n('td'), hr: n('hr'), a: n('a'),
        task: n('li.rich-task'), taskDone: n('li.rich-task--done'),
        img: n('img:not(.ProseMirror-separator)'), placeholder: n('.rich-img'),
        text: root.textContent,
      };
    };
    window.__mode = () => {
      const wrap = document.getElementById('editorWrap');
      const pane = document.getElementById('richPane');
      const ed = document.getElementById('editorPane');
      const gut = document.getElementById('gutter');
      return {
        mode: wrap.dataset.mode,
        paneHidden: pane.hidden,
        paneDisplay: getComputedStyle(pane).display,
        edDisplay: getComputedStyle(ed).display,
        gutterDisplay: getComputedStyle(gut).display,
        view: Docs.active().view,
        textarea: document.getElementById('editor').value,
        docText: Docs.active().text,
        dirty: Docs.isDirty(Docs.active()),
        words: document.getElementById('statLnCol').textContent,
      };
    };
    return true;
  })()`);

  /* ================================================================ *
   * 1-3. Codec
   * ================================================================ */

  const codec = await ev(`(() => {
    const S = window.SaraRich;
    const s1 = S.serializeMarkdown(S.parseMarkdown(${JSON.stringify(MD)}));
    const s2 = S.serializeMarkdown(S.parseMarkdown(s1));
    const d = S.parseMarkdown(${JSON.stringify(MD)});
    const types = d.content.content.map((n) => n.type.name);
    const tasks = S.parseMarkdown('- [x] done\\n- [ ] todo');
    const taskList = tasks.firstChild;
    const mixed = S.parseMarkdown('- [x] done\\n- plain').firstChild;
    const linkDoc = S.parseMarkdown(${JSON.stringify(HOSTILE)});
    let links = 0;
    let jsLinks = 0;
    linkDoc.descendants((node) => {
      for (const m of node.marks || []) {
        if (m.type.name === 'link') {
          links++;
          if (/^(javascript|data|vbscript):/i.test(m.attrs.href)) jsLinks++;
        }
      }
    });
    const printHtml = S.toPrintHTML(${JSON.stringify(HOSTILE)}, { title: 'x' });
    // Alignment: directive before paragraph/heading, fence stays literal,
    // table columns use GFM colons, and the preview agrees with the engine.
    const a1 = S.serializeMarkdown(S.parseMarkdown(${JSON.stringify(ALIGNED)}));
    const a2 = S.serializeMarkdown(S.parseMarkdown(a1));
    const aDoc = S.parseMarkdown(${JSON.stringify(ALIGNED)});
    const aBlocks = aDoc.content.content;
    const fence1 = S.serializeMarkdown(S.parseMarkdown(${JSON.stringify(ALIGN_FENCE)}));
    const fenceDoc = S.parseMarkdown(${JSON.stringify(ALIGN_FENCE)});
    const t1 = S.serializeMarkdown(S.parseMarkdown(${JSON.stringify(ALIGN_TABLE)}));
    const t2 = S.serializeMarkdown(S.parseMarkdown(t1));
    const tDoc = S.parseMarkdown(${JSON.stringify(ALIGN_TABLE)});
    const tAligns = [];
    tDoc.firstChild.firstChild.forEach((c) => tAligns.push(c.attrs.align));
    const printAligned = S.toPrintHTML(${JSON.stringify(ALIGNED)}, { title: 'x' });
    const prevFrag = Markdown.render(${JSON.stringify(ALIGNED)});
    const prevP = prevFrag.querySelector('p');
    const prevH = prevFrag.querySelector('h2');
    const prevFence = Markdown.render(${JSON.stringify(ALIGN_FENCE)});
    const prevTable = Markdown.render(${JSON.stringify(ALIGN_TABLE)});
    const prevThs = [...prevTable.querySelectorAll('th')].map((th) => th.style.textAlign);
    // Word export: a real OOXML zip, handed back as base64 for the test to unzip.
    const docxBytes = S.toDocx(${JSON.stringify(DOCX_MD)}, { title: 'Doc & Title', fontFamily: 'Georgia', fontSize: 16 });
    let docxBin = '';
    for (let i = 0; i < docxBytes.length; i += 0x8000) {
      docxBin += String.fromCharCode.apply(null, docxBytes.subarray(i, i + 0x8000));
    }
    // Images: print embeds resolved sources as data: URIs; docx embeds them
    // as media parts; unresolved / SVG keep the placeholder label.
    const imgInfo = { url: ${JSON.stringify(TINY_PNG)}, width: 200, height: 100 };
    const printImg = S.toPrintHTML(${JSON.stringify(DOCX_MD)}, { title: 'x', images: { 'missing.png': imgInfo } });
    const printNoImg = S.toPrintHTML(${JSON.stringify(DOCX_MD)}, { title: 'x' });
    const toB64 = (bytes) => {
      let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      return btoa(bin);
    };
    const docxImgB64 = toB64(S.toDocx(${JSON.stringify(DOCX_MD)}, { title: 't', images: { 'missing.png': imgInfo } }));
    const docxSvgB64 = toB64(S.toDocx('![svg](logo.svg)', {
      images: { 'logo.svg': { url: 'data:image/svg+xml;base64,PHN2Zy8+', width: 10, height: 10 } },
    }));
    const images = {
      printEmbedded: /<img[^>]+src="data:image\\/png;base64,/.test(printImg) && /alt="alt text"/.test(printImg),
      printPlaceholder: !/<img/i.test(printNoImg) && /rich-img__label/.test(printNoImg),
      docxImgB64,
      docxSvgB64,
    };
    // In-document search: a flat projection mapped back to doc positions.
    const sDoc = S.parseMarkdown(${JSON.stringify(MD)});
    const sFind = (q, opts) => S.findDocMatches(sDoc, q, opts || {});
    const sOne = sFind('one');
    const sCrossMarks = sFind('with bold');
    const sRegex = sFind('(one|two)', { regex: true });
    const hbDoc = S.parseMarkdown('line one  \\nline two');
    const search = {
      oneCount: sOne.length,
      oneText: sOne.map((m) => sDoc.textBetween(m.start, m.end)).join('|'),
      crossBlock: sFind('SaraText\\nIntro').length,
      crossMarks: sCrossMarks.length === 1
        && sDoc.textBetween(sCrossMarks[0].start, sCrossMarks[0].end) === 'with bold',
      caseInsensitive: sFind('sara').length,
      caseSensitive: sFind('sara', { matchCase: true }).length,
      wordPlain: sFind('on').length,
      wordOnly: sFind('on', { wholeWord: true }).length,
      regexCount: sRegex.length,
      regexGroups: sRegex.map((m) => (m.groups || []).join('')).join(','),
      code: sFind('const a = 1;').length,
      image: sFind('alt text').length,
      hardBreak: S.findDocMatches(hbDoc, 'one line', {}).length,
      hardBreakTail: S.findDocMatches(hbDoc, 'two', {}).length,
    };
    return {
      stable: s1 === s2,
      canonical: s1 === ${JSON.stringify(MD)},
      types,
      taskType: taskList.type.name,
      taskItems: taskList.content.content.map((i) => [i.type.name, i.attrs.checked]),
      mixedType: mixed.type.name,
      mixedItems: mixed.content.content.map((i) => i.type.name),
      links, jsLinks,
      printHasScript: /<script/i.test(printHtml),
      printHasHeading: /<h1/i.test(printHtml),
      safeNull: S.safeHref('javascript:alert(1)') === null,
      align: {
        same: a1 === ${JSON.stringify(ALIGNED)},
        stable: a1 === a2,
        blockAligns: aBlocks.map((b) => b.attrs.align || null),
        fenceSame: fence1 === ${JSON.stringify(ALIGN_FENCE)},
        fenceType: fenceDoc.firstChild.type.name,
        tableSame: t1 === ${JSON.stringify(ALIGN_TABLE)} && t1 === t2,
        tAligns,
        printStyled: /<p style="text-align: center;?">/.test(printAligned)
          && /<h2 style="text-align: right;?">/.test(printAligned),
        previewP: prevP ? prevP.style.textAlign : null,
        previewH: prevH ? prevH.style.textAlign : null,
        previewFenceHidden: prevFence.querySelector('pre').textContent.includes('<!-- align: center -->')
          && !prevFence.querySelector('p'),
        previewTable: prevThs.join(),
      },
      docxB64: btoa(docxBin),
      images,
      search,
    };
  })()`);

  line('roundtrip', codec.stable && codec.canonical,
    `parse->serialize is idempotent and matches the canonical fixture (${codec.types.length} blocks)`);
  line('tasks', codec.taskType === 'task_list'
    && codec.taskItems.length === 2
    && codec.taskItems[0][0] === 'task_item' && codec.taskItems[0][1] === true
    && codec.taskItems[1][1] === false
    && codec.mixedType === 'bullet_list' && codec.mixedItems.join() === 'task_item,list_item',
    `task_list=${JSON.stringify(codec.taskItems)} mixed=${codec.mixedType}[${codec.mixedItems}]`);
  line('safety', codec.links === 1 && codec.jsLinks === 0 && codec.safeNull
    && !codec.printHasScript && codec.printHasHeading,
    `${codec.links} live link, ${codec.jsLinks} dangerous links, print html inert`);

  const al = codec.align;
  line('align', al.same && al.stable && al.blockAligns.join() === 'center,,right'
    && al.fenceSame && al.fenceType === 'code_block'
    && al.tableSame && al.tAligns.join() === 'left,center,right'
    && al.printStyled && al.previewP === 'center' && al.previewH === 'right'
    && al.previewFenceHidden && al.previewTable === 'left,center,right',
    `directives round-trip, fence literal, table=${al.tAligns.join('/')}, preview=${al.previewP}/${al.previewH}, print styled`);

  const sr = codec.search;
  line('search-index', sr.oneCount === 2 && sr.oneText === 'one|one'
    && sr.crossBlock === 0 && sr.crossMarks
    && sr.caseInsensitive === 1 && sr.caseSensitive === 0
    && sr.wordPlain > 1 && sr.wordOnly === 0
    && sr.regexCount === 3 && sr.regexGroups === 'one,two,one'
    && sr.code === 1 && sr.image === 0
    && sr.hardBreak === 0 && sr.hardBreakTail === 1,
    `${sr.oneCount} "one" mapped to doc positions, blocks/marks/options respected, image+hard-break inert`);

  /* ---- .docx codec: unzip the package and inspect the XML parts ---- */

  const docxZip = readZip(Buffer.from(codec.docxB64, 'base64'));
  const dz = docxZip.entries;
  const docXml = dz['word/document.xml'] || '';
  const stylesXml = dz['word/styles.xml'] || '';
  const numberingXml = dz['word/numbering.xml'] || '';
  const relsXml = dz['word/_rels/document.xml.rels'] || '';
  const docxRequired = ['[Content_Types].xml', '_rels/.rels', 'docProps/core.xml',
    'word/document.xml', 'word/styles.xml', 'word/numbering.xml', 'word/_rels/document.xml.rels'];
  const xmlErrors = await ev(`(() => {
    const parts = ${JSON.stringify(dz)};
    const parser = new DOMParser();
    const bad = [];
    for (const name of Object.keys(parts)) {
      if (!/\\.(xml|rels)$/.test(name)) continue;
      const d = parser.parseFromString(parts[name], 'application/xml');
      if (d.getElementsByTagName('parsererror').length) bad.push(name);
    }
    return bad;
  })()`);

  const docxOk = docxZip.bad.length === 0
    && xmlErrors.length === 0
    && docxRequired.every((n) => typeof dz[n] === 'string' && dz[n].length > 0)
    && /<w:pStyle w:val="Heading1"\/>/.test(docXml)
    && /<w:pStyle w:val="Heading2"\/>/.test(docXml)
    && /Title &amp; &lt;stuff&gt;/.test(docXml)
    && /<w:b\/>/.test(docXml) && /<w:i\/>/.test(docXml) && /<w:strike\/>/.test(docXml)
    && /<w:jc w:val="center"\/>/.test(docXml) && /<w:jc w:val="both"\/>/.test(docXml)
    && (docXml.match(/<w:hyperlink /g) || []).length === 1
    && /Target="https:\/\/example\.com\/a\?x=1&amp;y=2" TargetMode="External"/.test(relsXml)
    && !/javascript:/i.test(relsXml)
    && /<w:tbl>/.test(docXml) && /<w:gridCol /.test(docXml)
    && /<w:shd w:val="clear" w:color="auto" w:fill="F2F4F8"\/>/.test(docXml)
    && /<w:num w:numId="2">/.test(numberingXml)
    && /<w:num w:numId="3"><w:abstractNumId w:val="1"\/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="3"\/>/.test(numberingXml)
    && /\u2611/.test(docXml) && /\u2610/.test(docXml)
    && /<w:pStyle w:val="CodeBlock"\/>/.test(docXml)
    && /w:styleId="CodeBlock"/.test(stylesXml)
    && /w:ascii="Georgia"/.test(stylesXml) && /<w:sz w:val="24"\/>/.test(stylesXml)
    && /\[alt text\]/.test(docXml);

  line('docx', docxOk,
    docxOk
      ? `${Object.keys(dz).length} parts, valid zip + XML, h1/h2, marks, alignment, table, numbering start=3, tasks, code, link`
      : `zip=${JSON.stringify(docxZip.bad)} xml=${JSON.stringify(xmlErrors)} parts=${Object.keys(dz).join(',')}`);

  /* ---- Word import: read the parts we just exported back to markdown ---- */

  const docxParts = {
    document: dz['word/document.xml'],
    styles: dz['word/styles.xml'],
    numbering: dz['word/numbering.xml'],
    rels: dz['word/_rels/document.xml.rels'],
  };
  const imported = await ev(`window.SaraRich.fromDocx(${JSON.stringify(docxParts)}, {})`);
  const mustContain = [
    '# Title & \\<stuff>', '## Section', '<!-- align: center -->',
    '**bold**', '*italic*', '`code`', '~~struck~~',
    '[link](https://example.com/a?x=1&y=2)', '<!-- align: justify -->',
    '> Quoted **text**', '- one', '- two', '  - nested',
    '1. first', '2. second', '3. third', '4. fourth',
    '- [x] done', '- [ ] todo', '```\nconst a = 1;\n```',
    '| Left | Center | Right |', '| --- | :---: | ---: |', '| a | b | c |',
    '---',
  ];
  const docxImportOk = typeof imported === 'string' && imported.length > 0
    && mustContain.every((part) => imported.includes(part))
    && !/(^|[^\\])\]\(javascript:/i.test(imported)   // unsafe URL stays escaped text
    && /^# /.test(imported);
  line('docx-import', docxImportOk,
    docxImportOk
      ? `${imported.split('\n').length} lines round-tripped from the exported OOXML parts`
      : `missing=${JSON.stringify(mustContain.filter((p) => !String(imported).includes(p)))} imported=${JSON.stringify(imported)}`);

  /* ---- image embedding: print data: URIs + docx media parts ---- */

  const docxImgZip = readZip(Buffer.from(codec.images.docxImgB64, 'base64'));
  const imgXml = docxImgZip.entries['word/document.xml'] || '';
  const imgRels = docxImgZip.entries['word/_rels/document.xml.rels'] || '';
  const imgCt = docxImgZip.entries['[Content_Types].xml'] || '';
  const mediaEntry = docxImgZip.raw['word/media/image1.png'];
  const mediaBytesOk = Boolean(mediaEntry)
    && mediaEntry.toString('base64') === TINY_PNG_B64
    && docxImgZip.bad.length === 0;
  const blip = (imgXml.match(/<a:blip r:embed="(rId\d+)"\/>/) || [])[1] || '';
  const relOk = Boolean(blip) && imgRels.includes('Id="' + blip
    + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.png"');
  const docxImgOk = mediaBytesOk && relOk
    && /<w:drawing>/.test(imgXml)
    && /<wp:extent cx="1905000" cy="952500"\/>/.test(imgXml)   // 200x100 px at 9525 EMU/px
    && /descr="alt text"/.test(imgXml)
    && /<Default Extension="png" ContentType="image\/png"\/>/.test(imgCt)
    && !imgXml.includes('[alt text]');

  const svgZip = readZip(Buffer.from(codec.images.docxSvgB64, 'base64'));
  const svgXml = svgZip.entries['word/document.xml'] || '';
  const svgOk = svgZip.bad.length === 0
    && !Object.keys(svgZip.entries).some((n) => n.startsWith('word/media/'))
    && /\[svg\]/.test(svgXml);

  line('image-export', codec.images.printEmbedded && codec.images.printPlaceholder && docxImgOk && svgOk,
    docxImgOk
      ? `print <img> data URI; docx word/media/image1.png (${mediaEntry.length} bytes) + drawing 200x100px, SVG stays placeholder`
      : `print=${codec.images.printEmbedded}/${codec.images.printPlaceholder} media=${mediaBytesOk} rel=${relOk} drawing=${/<w:drawing>/.test(imgXml)} svg=${svgOk}`);

  /* ================================================================ *
   * 4. Enter rich mode with the real shortcut
   * ================================================================ */

  await ev(`(async () => {
    Commands.run('file.new');
    await new Promise((r) => setTimeout(r, 250));
    // pic.png resolves through the mock bridge once the document has a path;
    // missing.png is not in the map, so it stays a placeholder.
    window.__mockImages = { 'pic.png': ${JSON.stringify(TINY_PNG)} };
    Editor.setText(${JSON.stringify(MD)});
    Editor.element.focus();
    await new Promise((r) => setTimeout(r, 300));
    return true;
  })()`);

  await press('R', 'KeyR', 82, 2 | 8);   // Ctrl+Shift+R

  const entered = await ev(`(() => {
    const m = window.__mode();
    const info = window.__docInfo();
    const ribbon = document.getElementById('richRibbon');
    const paper = document.querySelector('.richPaper');
    const pr = paper ? paper.getBoundingClientRect() : null;
    return {
      ...m, info,
      ribbonVisible: ribbon.getBoundingClientRect().height,
      paperWidth: pr ? Math.round(pr.width) : 0,
      ribbonButtons: ribbon.querySelectorAll('[data-cmd]').length,
    };
  })()`);

  line('enter', entered.mode === 'rich' && entered.paneDisplay === 'flex' && !entered.paneHidden
    && entered.edDisplay === 'none' && entered.gutterDisplay === 'none'
    && entered.ribbonVisible > 20 && entered.paperWidth > 400 && entered.ribbonButtons >= 15,
    `mode=${entered.mode} source=${entered.edDisplay} gutter=${entered.gutterDisplay} ribbon=${Math.round(entered.ribbonVisible)}px paper=${entered.paperWidth}px buttons=${entered.ribbonButtons}`);

  line('render', entered.info && entered.info.h1 === 1 && entered.info.h2 === 1
    && entered.info.strong === 2 && entered.info.em === 1 && entered.info.s === 1
    && entered.info.blockquote === 1 && entered.info.pre === 1
    && entered.info.table === 1 && entered.info.th === 2 && entered.info.td === 2
    && entered.info.hr === 1 && entered.info.a === 1 && entered.info.task === 2
    && entered.info.taskDone === 1 && entered.info.img === 0 && entered.info.placeholder === 2,
    `h1=${entered.info.h1} h2=${entered.info.h2} strong=${entered.info.strong} em=${entered.info.em} tasks=${entered.info.task}/${entered.info.taskDone} table=${entered.info.table} img=${entered.info.img} (unsaved doc: both images are placeholders)`);

  line('words', /^\d[\d,]* words?$/.test(entered.words.trim()),
    `status bar reports "${entered.words.trim()}"`);

  /* ================================================================ *
   * 7-8. Formatting: ribbon click + Ctrl+B
   * ================================================================ */

  await ev(`window.__sel('Intro')`);
  await clickSel('[data-cmd="format.bold"]');
  await sleep(260);

  const afterRibbonBold = await ev(`(() => {
    const root = document.querySelector('.richDoc');
    const first = root.querySelector('p');
    return {
      strong: first ? first.querySelectorAll('strong').length : 0,
      text: Docs.active().text,
      active: document.querySelector('[data-cmd="format.bold"]').classList.contains('ribbon__btn--active'),
      html: first ? first.innerHTML : '',
    };
  })()`);
  line('ribbon-bold', afterRibbonBold.strong >= 1 && /\*\*Intro\*\*/.test(afterRibbonBold.text) && afterRibbonBold.active,
    `strong=${afterRibbonBold.strong} active=${afterRibbonBold.active} md has **Intro**`);

  // Undo the ribbon bold so the next assertion starts from plain text.
  await ev(`Commands.run('edit.undo')`);
  await sleep(200);

  await ev(`window.__sel('Intro')`);
  await press('b', 'KeyB', 66, 2);   // Ctrl+B
  await sleep(260);

  const afterKeyBold = await ev(`(() => {
    const first = document.querySelector('.richDoc p');
    return {
      strong: first ? first.querySelectorAll('strong').length : 0,
      text: Docs.active().text,
      active: document.querySelector('[data-cmd="format.bold"]').classList.contains('ribbon__btn--active'),
    };
  })()`);
  line('ctrl-b', afterKeyBold.strong >= 1 && /\*\*Intro\*\*/.test(afterKeyBold.text) && afterKeyBold.active,
    `strong=${afterKeyBold.strong} active=${afterKeyBold.active}`);

  // Ctrl+Z must undo through the rich history (not the browser's).
  // The paragraph keeps its original **bold**, so only Intro loses strong.
  await press('z', 'KeyZ', 90, 2);
  await sleep(220);
  const afterUndoKey = await ev(`(() => {
    const first = document.querySelector('.richDoc p');
    return { strong: first ? first.querySelectorAll('strong').length : 0, text: Docs.active().text };
  })()`);
  line('ctrl-z', afterUndoKey.strong === 1 && !/\*\*Intro\*\*/.test(afterUndoKey.text),
    `Intro un-bolded via keyboard (strong left in paragraph: ${afterUndoKey.strong} = the original **bold**)`);

  /* ================================================================ *
   * 9. Block style select
   * ================================================================ */

  await ev(`(() => {
    window.__sel('Intro');
    const sel = document.getElementById('richBlock');
    sel.value = 'format.heading2';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await sleep(250);
  const asHeading = await ev(`(() => {
    const h2s = [...document.querySelectorAll('.richDoc h2')];
    return { count: h2s.length, hasIntro: h2s.some((h) => h.textContent.includes('Intro')), text: Docs.active().text };
  })()`);

  await ev(`(() => {
    window.__sel('Intro');
    const sel = document.getElementById('richBlock');
    sel.value = 'format.paragraph';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await sleep(250);
  const backToP = await ev(`(() => {
    const ps = [...document.querySelectorAll('.richDoc p')];
    return { count: ps.length, hasIntro: ps.some((p) => p.textContent.includes('Intro')) };
  })()`);

  line('heading', asHeading.count === 2 && asHeading.hasIntro && /^## Intro/m.test(asHeading.text)
    && backToP.hasIntro,
    `h2=${asHeading.count} with Intro, then back to paragraph (${backToP.count} p)`);

  /* ================================================================ *
   * 9b. Alignment: ribbon center, Ctrl+L back to left
   * ================================================================ */

  await ev(`window.__sel('Intro')`);
  await clickSel('[data-cmd="format.alignCenter"]');
  await sleep(240);
  const centered = await ev(`(() => {
    const p = document.querySelector('.richDoc p');
    const btn = document.querySelector('[data-cmd="format.alignCenter"]');
    return {
      dom: p ? p.style.textAlign : null,
      computed: p ? getComputedStyle(p).textAlign : null,
      md: Docs.active().text,
      active: btn.classList.contains('ribbon__btn--active'),
    };
  })()`);

  await ev(`window.__sel('Intro')`);
  await press('l', 'KeyL', 76, 2);   // Ctrl+L -> align left
  await sleep(240);
  const leftAligned = await ev(`(() => {
    const p = document.querySelector('.richDoc p');
    return {
      dom: p ? p.style.textAlign : null,
      md: Docs.active().text,
      active: document.querySelector('[data-cmd="format.alignLeft"]').classList.contains('ribbon__btn--active'),
      centerActive: document.querySelector('[data-cmd="format.alignCenter"]').classList.contains('ribbon__btn--active'),
    };
  })()`);

  line('align', centered.dom === 'center' && centered.computed === 'center' && centered.active
    && /<!-- align: center -->\nIntro/.test(centered.md)
    && leftAligned.dom === '' && leftAligned.active && !leftAligned.centerActive
    && !/<!-- align: center -->/.test(leftAligned.md),
    `center -> style "${centered.dom}" (directive written), Ctrl+L -> back to left`);

  /* ================================================================ *
   * 10. Lists + task checkbox
   * ================================================================ */

  await ev(`window.__sel('Intro')`);
  await clickSel('[data-cmd="format.bulletList"]');
  await sleep(220);
  const bullet = await ev(`(() => {
    const item = [...document.querySelectorAll('.richDoc li')].find((li) => li.textContent.includes('Intro'));
    return { inList: Boolean(item), md: Docs.active().text };
  })()`);

  await ev(`window.__sel('Intro')`);
  await clickSel('[data-cmd="format.taskList"]');
  await sleep(220);
  const taskBefore = await ev(`(() => {
    const item = [...document.querySelectorAll('.richDoc li.rich-task')].find((li) => li.textContent.includes('Intro'));
    return { found: Boolean(item), done: item ? item.classList.contains('rich-task--done') : null, md: Docs.active().text };
  })()`);

  const box = await cdp.centre('.richDoc li.rich-task .rich-task__box');
  if (box) await cdp.click(box.x, box.y);
  await sleep(260);
  const taskAfter = await ev(`(() => {
    const item = [...document.querySelectorAll('.richDoc li.rich-task')].find((li) => li.textContent.includes('Intro'));
    return {
      done: item ? item.classList.contains('rich-task--done') : null,
      md: Docs.active().text,
    };
  })()`);

  line('lists', bullet.inList && /^- Intro/m.test(bullet.md)
    && taskBefore.found && taskBefore.done === false && /^- \[ \] Intro/m.test(taskBefore.md)
    && taskAfter.done === true && /^- \[x\] Intro/m.test(taskAfter.md),
    `bullet=${bullet.inList} task=${taskBefore.found} checked ${taskBefore.done}->${taskAfter.done}`);

  // Lift the task item back out to a paragraph for the table checks.
  await ev(`window.__sel('Intro')`);
  await clickSel('[data-cmd="format.taskList"]');
  await sleep(200);

  /* ================================================================ *
   * 11-12. Table + undo/redo
   * ================================================================ */

  await ev(`window.__sel('Intro')`);
  await clickSel('[data-cmd="format.table"]');
  await sleep(240);
  // The table is inserted where the caret was (the first block), so it is
  // the first table in the DOM; the fixture's own table is the second.
  const table1 = await ev(`(() => {
    const tables = [...document.querySelectorAll('.richDoc table')];
    return { tables: tables.length, rows: tables[0] ? tables[0].querySelectorAll('tr').length : 0, md: Docs.active().text };
  })()`);

  await ev(`Commands.run('format.tableAddRow')`);
  await sleep(200);
  const table2 = await ev(`(() => {
    const tables = [...document.querySelectorAll('.richDoc table')];
    return { rows: tables[0] ? tables[0].querySelectorAll('tr').length : 0 };
  })()`);

  await ev(`Commands.run('format.tableDelete')`);
  await sleep(200);
  const table3 = await ev(`document.querySelectorAll('.richDoc table').length`);
  await ev(`Commands.run('edit.undo')`);
  await sleep(200);
  const table4 = await ev(`document.querySelectorAll('.richDoc table').length`);
  await ev(`Commands.run('edit.redo')`);
  await sleep(200);
  const table5 = await ev(`document.querySelectorAll('.richDoc table').length`);

  line('table', table1.tables === 2 && table1.rows === 3 && table2.rows === 4
    && /\| --- \| --- \| --- \|/.test(table1.md)
    && table3 === 1 && table4 === 2 && table5 === 1,
    `inserted 3x3 (tables=${table1.tables}), add row -> ${table2.rows}, delete -> ${table3}, undo -> ${table4}, redo -> ${table5}`);

  /* ================================================================ *
   * 11b. Table column alignment (GFM colons)
   * ================================================================ */

  await ev(`Commands.run('format.table')`);
  await sleep(220);
  await ev(`Commands.run('format.alignCenter')`);
  await sleep(240);
  const tableAligned = await ev(`(() => {
    const tables = [...document.querySelectorAll('.richDoc table')];
    const th = tables[0] ? tables[0].querySelector('th') : null;
    return {
      tables: tables.length,
      thAlign: th ? th.style.textAlign : null,
      active: document.querySelector('[data-cmd="format.alignCenter"]').classList.contains('ribbon__btn--active'),
      md: Docs.active().text,
    };
  })()`);
  await ev(`Commands.run('format.tableDelete')`);
  await sleep(220);

  line('table-align', tableAligned.tables === 2 && tableAligned.thAlign === 'center'
    && tableAligned.active && /\| :---: \| --- \| --- \|/.test(tableAligned.md),
    `column 0 -> "${tableAligned.thAlign}" (GFM ":---:" written), others stay default`);

  /* ================================================================ *
   * 13. Sync + save use the serialized markdown
   * ================================================================ */

  await ev(`(async () => {
    // Collapse to a caret after "Intro", then type - insertText replaces
    // the selection, so leaving "Intro" selected would overwrite it.
    window.__sel('Intro');
    const c = Rich.controller;
    const sel = c.view.state.selection;
    c.setSelection(sel.to, sel.to);
    c.insertText(' (edited)');
    await new Promise((r) => setTimeout(r, 300));
    window.__saved = null;
    const orig = window.sara.saveFile;
    window.sara.saveFile = async (p) => { window.__saved = p; return { ok: true, path: 'C:/mock/rich.md' }; };
    await Commands.run('file.save');
    window.sara.saveFile = orig;
    await new Promise((r) => setTimeout(r, 450));
    return true;
  })()`);

  const sync = await ev(`(() => {
    const live = Rich.getMarkdown();
    const doc = Docs.active();
    return {
      same: live === doc.text,
      hasEdit: doc.text.includes('Intro (edited)'),
      savedSame: Boolean(window.__saved) && window.__saved.contents === live,
      savedName: window.__saved ? window.__saved.suggestedName : null,
      dirty: Docs.isDirty(doc),
      name: doc.name,
    };
  })()`);
  line('sync+save', sync.same && sync.hasEdit && sync.savedSame && !sync.dirty,
    `doc.text matches serialized markdown, save wrote the same buffer (${sync.name})`);

  /* The save gave the document a folder (C:/mock/rich.md): the image node
     views reloaded against it, so pic.png is now a real <img> while
     missing.png keeps its placeholder. */
  const richImg = await ev(`(() => {
    const root = document.querySelector('.richDoc');
    const img = root ? root.querySelector('img.rich-img__pic') : null;
    return {
      imgs: root ? root.querySelectorAll('img.rich-img__pic').length : 0,
      ready: root ? root.querySelectorAll('.rich-img--ready').length : 0,
      missing: root ? root.querySelectorAll('.rich-img--missing').length : 0,
      placeholders: root ? root.querySelectorAll('.rich-img').length : 0,
      src: img ? img.getAttribute('src').slice(0, 22) : null,
      alt: img ? img.getAttribute('alt') : null,
      natural: img ? img.naturalWidth : 0,
      md: Docs.active().text,
    };
  })()`);
  line('image-rich', richImg.imgs === 1 && richImg.ready === 1 && richImg.missing === 1
    && richImg.placeholders === 2 && richImg.src === 'data:image/png;base64,'
    && richImg.alt === 'pic' && richImg.natural === 4
    && richImg.md.includes('![pic](pic.png)') && richImg.md.includes('![alt text](missing.png)'),
    `pic.png -> <img> (${richImg.natural}px wide), missing.png stays a placeholder, markdown unchanged`);

  /* ================================================================ *
   * 14d. Insert image: picker + dropped files (rich mode)
   * ================================================================ */

  const insertCmd = await ev(`(() => {
    const c = Commands.get('format.image');
    const fmt = Commands.menuLayout.find((m) => m.label === 'Format');
    return {
      present: Boolean(c), accel: c ? c.accel : null, enabled: c ? c.enabled() : false,
      menu: Boolean(fmt && fmt.items.includes('format.image')),
      ctx: ContextMenu.layout('rich').includes('format.image'),
      ribbon: Boolean(document.querySelector('[data-cmd="format.image"]')),
      bridge: Boolean(window.sara.pickImage && window.sara.importImage),
    };
  })()`);

  await ev(`(async () => {
    // Caret at the start of the Intro paragraph, so the image lands inline.
    window.__sel('Intro (edited)');
    const c = Rich.controller;
    const sel = c.view.state.selection;
    c.setSelection(sel.from, sel.from);
    window.__pickCalls = 0;
    window.__mockPickImage = { ok: true, src: 'images/picked.png', copied: true, path: 'C:/mock/images/picked.png' };
    await Commands.run('format.image');
    await new Promise((r) => setTimeout(r, 320));
    return true;
  })()`);

  const picked = await ev(`(() => ({
    calls: window.__pickCalls, docPath: window.__pickedDocPath, activePath: Docs.active().path,
    md: Docs.active().text,
    labels: [...document.querySelectorAll('.richDoc .rich-img__label')].map((n) => n.textContent),
  }))()`);

  await ev(`(async () => {
    // A dropped image goes through importImage, not the "open text" path.
    window.__importCalls = 0;
    window.__mockImport = { ok: true, src: 'images/dropped.jpg', copied: true, path: 'C:/mock/images/dropped.jpg' };
    const original = window.sara.pathForFile;
    window.sara.pathForFile = (f) => (f.name === 'dropped.jpg' ? 'C:/mock/drop/dropped.jpg' : null);
    const dt = new DataTransfer();
    dt.items.add(new File(['jpg'], 'dropped.jpg', { type: 'image/jpeg' }));
    window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 320));
    window.sara.pathForFile = original;
    return true;
  })()`);

  const dropped = await ev(`(() => ({
    calls: window.__importCalls, md: Docs.active().text,
    labels: [...document.querySelectorAll('.richDoc .rich-img__label')].map((n) => n.textContent),
  }))()`);

  await ev(`(async () => {
    const before = Docs.active().text;
    window.__mockPickImage = { ok: false, canceled: true };
    await Commands.run('format.image');
    await new Promise((r) => setTimeout(r, 120));
    window.__cancelSame = Docs.active().text === before;
    return true;
  })()`);
  const cancelled = await ev(`window.__cancelSame`);

  const insertRichOk = insertCmd.present && insertCmd.accel === 'ctrl+shift+i' && insertCmd.enabled
    && insertCmd.menu && insertCmd.ctx && insertCmd.ribbon && insertCmd.bridge
    && picked.calls === 1 && picked.docPath === picked.activePath
    && picked.md.includes('![picked](images/picked.png)') && picked.labels.includes('picked')
    && dropped.calls === 1 && dropped.md.includes('![dropped](images/dropped.jpg)')
    && dropped.md.includes('![picked](images/picked.png)')   // second insert keeps the first
    && dropped.labels.includes('dropped') && cancelled;
  line('insert-image', insertRichOk,
    insertRichOk
      ? 'picker + drop insert image nodes with relative markdown src; cancel leaves the buffer untouched'
      : `cmd=${JSON.stringify(insertCmd)} pick=${JSON.stringify(picked)} drop=${JSON.stringify(dropped)} cancel=${cancelled}`);

  /* ================================================================ *
   * 14. Print / Export PDF payload
   * ================================================================ */

  await ev(`(async () => {
    window.__printed = null;
    await Commands.run('file.print');
    await new Promise((r) => setTimeout(r, 200));
    return true;
  })()`);

  const printed = await ev(`(() => {
    const p = window.__printed;
    if (!p) return null;
    return {
      len: p.html.length,
      hasH1: /<h1[^>]*>SaraText<\\/h1>/.test(p.html),
      hasTable: /<table/.test(p.html),
      hasStrong: /<strong>/.test(p.html),
      noRawMarkdown: !p.html.includes('## Lists'),
      noScript: !/<script/i.test(p.html),
      paper: /background:\\s*#ffffff/i.test(p.html),
      hasImg: /<img[^>]+src="data:image\\/png;base64,[^"]+"[^>]*alt="pic"/.test(p.html),
      hasPlaceholder: /rich-img__label/.test(p.html),
      name: p.suggestedName,
    };
  })()`);

  line('print', Boolean(printed) && printed.hasH1 && printed.hasTable && printed.hasStrong
    && printed.noRawMarkdown && printed.noScript && printed.paper
    && printed.hasImg && printed.hasPlaceholder && /\.pdf$/.test(printed.name || ''),
    printed ? `${printed.len} bytes, h1/table/strong rendered, image embedded as data URI, suggested "${printed.name}"` : 'no print payload');

  /* ================================================================ *
   * 14b. Save as Word (.docx) payload
   * ================================================================ */

  await ev(`(async () => {
    window.__docx = null;
    await Commands.run('file.docx');
    await new Promise((r) => setTimeout(r, 250));
    return true;
  })()`);

  const uiDocx = await ev(`(() => {
    const p = window.__docx;
    return p ? { base64: p.base64, name: p.suggestedName } : null;
  })()`);
  let uiDocxOk = false;
  let uiDocxDetail = 'no docx payload';
  if (uiDocx) {
    const zip = readZip(Buffer.from(uiDocx.base64, 'base64'));
    const xml = zip.entries['word/document.xml'] || '';
    const media = zip.raw['word/media/image1.png'];
    const mediaOk = Boolean(media) && media.length === 73
      && media[0] === 0x89 && media[1] === 0x50 && media[2] === 0x4e && media[3] === 0x47;
    uiDocxOk = zip.bad.length === 0
      && /\.docx$/.test(uiDocx.name || '')
      && /<w:t xml:space="preserve">SaraText<\/w:t>/.test(xml)
      && /Intro \(edited\)/.test(xml)
      && !xml.includes('## Lists')
      && /<w:tbl>/.test(xml)
      && mediaOk
      && /<w:drawing>/.test(xml)
      && /descr="pic"/.test(xml)
      && !xml.includes('[pic]');
    uiDocxDetail = uiDocxOk
      ? `suggested "${uiDocx.name}", ${xml.length} chars of document.xml, zip ok, media/image1.png (${media.length} bytes)`
      : `suggested "${uiDocx.name}", bad=${JSON.stringify(zip.bad)}, media=${mediaOk}, drawing=${/<w:drawing>/.test(xml)}`;
  }
  line('docx-save', uiDocxOk, uiDocxDetail);

  /* ================================================================ *
   * 16. Find & replace on the paper page
   * ================================================================ */

  await ev(`Commands.run('search.find')`);
  await sleep(260);

  const findOpen = await ev(`(() => {
    const m = window.__mode();
    const input = document.getElementById('findInput');
    input.value = 'Intro';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return {
      mode: m.mode, view: m.view,
      findbar: !document.getElementById('findbar').hidden,
      focused: document.activeElement === input,
      count: document.getElementById('findCount').textContent,
      marks: document.querySelectorAll('.richDoc .rich-match').length,
      current: document.querySelectorAll('.richDoc .rich-match--current').length,
    };
  })()`);
  await sleep(200);

  line('find-rich', findOpen.mode === 'rich' && findOpen.view === 'rich' && findOpen.findbar
    && findOpen.focused && findOpen.count === '1 / 1'
    && findOpen.marks === 1 && findOpen.current === 1,
    `stayed in rich mode, findbar focused, count "${findOpen.count}", ${findOpen.marks} decoration(s)`);

  const findNav = await ev(`(() => {
    const input = document.getElementById('findInput');
    input.value = 'o';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const count0 = document.getElementById('findCount').textContent;
    const total = Rich.controller.search('o', {}).length;
    const marks = document.querySelectorAll('.richDoc .rich-match').length;
    document.getElementById('findNext').click();
    const countNext = document.getElementById('findCount').textContent;
    const sel = Rich.controller.view.state.selection;
    const selText = Rich.controller.view.state.doc.textBetween(sel.from, sel.to);
    const curNext = document.querySelectorAll('.richDoc .rich-match--current').length;
    document.getElementById('findPrev').click();
    const countBack = document.getElementById('findCount').textContent;
    return { count0, total, marks, countNext, selText, curNext, countBack };
  })()`);
  await sleep(200);

  const nav0 = Number((findNav.count0.match(/^(\d+)/) || [])[1]);
  const navNext = Number((findNav.countNext.match(/^(\d+)/) || [])[1]);
  line('find-nav', findNav.total > 3 && findNav.marks === findNav.total
    && findNav.count0 === nav0 + ' / ' + findNav.total
    && navNext === (nav0 % findNav.total) + 1
    && findNav.countBack === findNav.count0
    && findNav.selText === 'o' && findNav.curNext === 1,
    `${findNav.total} highlights, next ${findNav.count0} -> ${findNav.countNext}, prev back to ${findNav.countBack}, selection="${findNav.selText}"`);

  await ev(`(async () => {
    Commands.run('search.replace');
    await new Promise((r) => setTimeout(r, 160));
    const find = document.getElementById('findInput');
    const rep = document.getElementById('replaceInput');
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const setQuery = (q) => {
      find.value = q;
      find.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const snap = () => ({
      md: Rich.getMarkdown(),
      count: document.getElementById('findCount').textContent,
      marks: document.querySelectorAll('.richDoc .rich-match').length,
    });
    const out = { replaceOpen: !document.getElementById('replaceGroup').hidden };

    setQuery('Intro');
    rep.value = 'Opening';
    document.getElementById('replaceOne').click();
    await sleep(260);
    out.one = snap();
    Commands.run('edit.undo');
    await sleep(240);
    out.oneUndo = Rich.getMarkdown();

    setQuery('second');
    rep.value = '2nd';
    document.getElementById('replaceAll').click();
    await sleep(260);
    out.all = snap();
    Commands.run('edit.undo');
    await sleep(240);
    out.allUndo = Rich.getMarkdown();
    window.__replace = out;
    return true;
  })()`);

  const rep = await ev(`window.__replace`);
  line('replace-rich', rep.replaceOpen
    && rep.one.md.includes('Opening (edited)') && !rep.one.md.includes('Intro (edited)')
    && rep.one.count === 'No results' && rep.one.marks === 0
    && rep.oneUndo.includes('Intro (edited)') && !rep.oneUndo.includes('Opening (edited)')
    && rep.all.md.includes('2nd') && !rep.all.md.includes('second')
    && rep.all.count === 'No results' && rep.all.marks === 0
    && rep.allUndo.includes('second') && !rep.allUndo.includes('2nd'),
    `replace one -> "Opening (edited)", undo restores; replace all "second" -> "2nd", undo restores (${rep.all.md.length} chars)`);

  const switchBack = await ev(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    Search.close();
    const closed = {
      hidden: document.getElementById('findbar').hidden,
      marks: document.querySelectorAll('.richDoc .rich-match').length,
    };
    Commands.run('search.find');
    const input = document.getElementById('findInput');
    input.value = 'SaraText';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const richCount = document.getElementById('findCount').textContent;
    Commands.run('view.toggleRich');          // rich -> source with the bar open
    await sleep(200);
    const m = window.__mode();
    const srcMarks = document.querySelectorAll('#highlightLayer mark').length;
    const srcCur = document.querySelectorAll('#highlightLayer mark.hl-cur').length;
    const srcCount = document.getElementById('findCount').textContent;
    Search.close();
    await sleep(120);
    return {
      closed, richCount, srcMarks, srcCur, srcCount,
      mode: m.mode, view: m.view,
      findbar: !document.getElementById('findbar').hidden,
      srcMarksAfter: document.querySelectorAll('#highlightLayer mark').length,
      text: m.textarea,
    };
  })()`);

  line('find-switch', switchBack.closed.hidden && switchBack.closed.marks === 0
    && switchBack.richCount === '1 / 1'
    && switchBack.mode === 'edit' && switchBack.view === 'edit'
    && switchBack.srcCount === '1 / 1' && switchBack.srcMarks === 1 && switchBack.srcCur === 1
    && !switchBack.findbar && switchBack.srcMarksAfter === 0
    && switchBack.text.includes('Intro (edited)') && switchBack.text.includes('**bold**'),
    `bar stayed open across rich->source (${switchBack.srcCount}, ${switchBack.srcMarks} mark), closing cleared highlights`);

  /* ================================================================ *
   * 16b. Preview resolves the same images
   * ================================================================ */

  await ev(`(async () => {
    Commands.run('view.togglePreview');
    await new Promise((r) => setTimeout(r, 450));
    return true;
  })()`);
  const prevImg = await ev(`(() => {
    const body = document.getElementById('previewBody');
    const img = body.querySelector('.md-img--ready img');
    return {
      mode: window.__mode().mode,
      imgs: body.querySelectorAll('.md-img--ready img').length,
      placeholders: body.querySelectorAll('.md-img:not(.md-img--ready)').length,
      mdImg: body.querySelectorAll('.md-img').length,
      srcs: [...body.querySelectorAll('.md-img')].map((n) => n.dataset.src),
      src: img ? img.getAttribute('src').slice(0, 22) : null,
      alt: img ? img.getAttribute('alt') : null,
    };
  })()`);
  await ev(`(async () => {
    Commands.run('view.togglePreview');   // back to edit
    await new Promise((r) => setTimeout(r, 200));
    return true;
  })()`);
  line('image-preview', prevImg.mode === 'split' && prevImg.imgs === 1
    && prevImg.src === 'data:image/png;base64,' && prevImg.alt === 'pic'
    && prevImg.mdImg === 4 && prevImg.placeholders === 3,
    `preview: 1 resolved <img>, 3 placeholders, mode=${prevImg.mode}, srcs=${JSON.stringify(prevImg.srcs)}`);

  /* ================================================================ *
   * 5. Back in source: VS Code features still work
   * ================================================================ */

  const source = await ev(`(() => {
    const m = window.__mode();
    const gutterLines = document.querySelectorAll('#gutter .gutter__line').length;
    return {
      mode: m.mode, paneHidden: m.paneHidden, edDisplay: m.edDisplay, gutterDisplay: m.gutterDisplay,
      gutterLines, text: m.textarea,
    };
  })()`);
  line('source', source.mode === 'edit' && source.paneHidden && source.edDisplay !== 'none'
    && source.gutterDisplay !== 'none' && source.gutterLines > 5
    && source.text.includes('# SaraText') && source.text.includes('- [x] done'),
    `mode=${source.mode} gutter lines=${source.gutterLines}, markdown intact`);

  /* ================================================================ *
   * 14e. Insert image in source mode + unsaved document guard
   * ================================================================ */

  const sourceInsert = await ev(`(async () => {
    const ta = document.getElementById('editor');
    ta.focus();
    ta.setSelectionRange(0, 0);
    const before = ta.value;
    window.__pickCalls = 0;
    window.__mockPickImage = { ok: true, src: 'images/source file(1).png', copied: true };
    await Commands.run('format.image');
    await new Promise((r) => setTimeout(r, 180));
    return { before, after: ta.value, calls: window.__pickCalls, docText: Docs.active().text };
  })()`);

  const unsaved = await ev(`(async () => {
    Commands.run('file.new');
    await new Promise((r) => setTimeout(r, 220));
    window.__pickCalls = 0;
    window.__mockPickImage = { ok: true, src: 'images/never.png' };
    await Commands.run('format.image');
    await new Promise((r) => setTimeout(r, 160));
    const out = { calls: window.__pickCalls, path: Docs.active().path };
    await Commands.run('file.close');          // discard the clean scratch tab
    await new Promise((r) => setTimeout(r, 220));
    out.backToSaved = Boolean(Docs.active().path);
    return out;
  })()`);

  const snippet = '![source file(1)](images/source%20file%281%29.png)';
  const sourceInsertOk = sourceInsert.calls === 1
    && sourceInsert.after === snippet + sourceInsert.before
    && sourceInsert.docText === sourceInsert.after
    && !unsaved.path && unsaved.calls === 0 && unsaved.backToSaved;
  line('insert-source', sourceInsertOk,
    sourceInsertOk
      ? 'source mode wrote escaped markdown at the caret; unsaved document refused before opening the picker'
      : `pick=${sourceInsert.calls} after=${JSON.stringify(sourceInsert.after.slice(0, 80))} unsaved=${JSON.stringify(unsaved)}`);

  /* ================================================================ *
   * 6. Per-tab mode memory
   * ================================================================ */

  await ev(`(async () => {
    Commands.run('view.toggleRich');        // tab A -> rich
    await new Promise((r) => setTimeout(r, 220));
    Commands.run('file.new');               // tab B -> source
    await new Promise((r) => setTimeout(r, 220));
    window.__tabB = window.__mode();
    Commands.run('tabs.prev');              // back to A
    await new Promise((r) => setTimeout(r, 260));
    window.__tabA = window.__mode();
    Commands.run('tabs.next');              // to B again
    await new Promise((r) => setTimeout(r, 220));
    window.__tabB2 = window.__mode();
    return true;
  })()`);

  const tabs = await ev(`({ b: window.__tabB, a: window.__tabA, b2: window.__tabB2 })`);
  line('per-tab', tabs.b.mode === 'edit' && tabs.b.view === 'edit'
    && tabs.a.mode === 'rich' && tabs.a.view === 'rich' && tabs.b2.mode === 'edit'
    && tabs.a.paneHidden === false && tabs.b.paneHidden === true,
    `B=${tabs.b.mode}, A=${tabs.a.mode}, B again=${tabs.b2.mode}`);

  /* ================================================================ *
   * 17. Document font scope
   * ================================================================ */

  await ev(`(async () => {
    Commands.run('tabs.prev');              // back to rich tab A
    await new Promise((r) => setTimeout(r, 260));
    Commands.run('view.font');
    await new Promise((r) => setTimeout(r, 200));
    return true;
  })()`);

  const dialog = await ev(`(() => {
    const active = document.querySelector('#fontScope .fontScope__btn--active');
    const ligHidden = document.getElementById('fontLigatureRow').hidden;
    const input = document.getElementById('fontSize');
    input.value = '20';
    input.dispatchEvent(new Event('change', { bubbles: true }));
    document.getElementById('fontApply').click();
    return {
      open: !document.getElementById('fontOverlay').hidden,
      scope: active ? active.dataset.scope : null,
      ligHidden,
    };
  })()`);
  await sleep(220);

  const fontApplied = await ev(`(() => {
    const pane = document.getElementById('richPane');
    const doc = document.querySelector('.richDoc');
    return {
      closed: document.getElementById('fontOverlay').hidden,
      varSize: pane.style.getPropertyValue('--doc-font-size'),
      computed: doc ? getComputedStyle(doc).fontSize : null,
      pref: Store.get('docFontSize'),
    };
  })()`);
  line('doc-font', dialog.scope === 'document' && dialog.ligHidden && fontApplied.closed
    && fontApplied.varSize === '20px' && fontApplied.computed === '20px' && fontApplied.pref === 20,
    `scope=${dialog.scope} -> --doc-font-size=${fontApplied.varSize} (computed ${fontApplied.computed})`);
  await ev(`Commands.run('view.resetFont')`);

  /* ================================================================ *
   * 18. Registry / menu / context wiring
   * ================================================================ */

  const wiring = await ev(`(() => {
    const menuIds = Commands.menuLayout.find((m) => m.label === 'Format');
    const viewMenu = Commands.menuLayout.find((m) => m.label === 'View');
    const fileMenu = Commands.menuLayout.find((m) => m.label === 'File');
    const richCtx = ContextMenu.layout('rich');
    const inRich = {
      boldEnabled: Commands.get('format.bold').enabled(),
      deleteLineEnabled: Commands.get('edit.deleteLine').enabled(),
      goToLineEnabled: Commands.get('search.goToLine').enabled(),
      trimEnabled: Commands.get('edit.trimTrailing').enabled(),
    };
    Commands.run('view.toggleRich');     // back to source
    const inSource = {
      boldEnabled: Commands.get('format.bold').enabled(),
      deleteLineEnabled: Commands.get('edit.deleteLine').enabled(),
      goToLineEnabled: Commands.get('search.goToLine').enabled(),
    };
    Commands.run('view.toggleRich');     // restore rich
    return {
      accelRich: Commands.get('view.toggleRich').accel,
      accelPrint: Commands.get('file.print').accel,
      accelDocx: Commands.get('file.docx').accel,
      accelImage: Commands.get('format.image').accel,
      accelBold: Commands.get('format.bold').accel,
      alignAccels: ['alignLeft', 'alignCenter', 'alignRight', 'alignJustify']
        .map((n) => (Commands.get('format.' + n) || {}).accel || null),
      formatMenu: menuIds ? menuIds.items.length : 0,
      formatHasAlign: menuIds ? menuIds.items.includes('format.alignCenter') : false,
      viewHasRich: viewMenu ? viewMenu.items.includes('view.toggleRich') : false,
      fileHasPrint: fileMenu ? fileMenu.items.includes('file.print') : false,
      fileHasDocx: fileMenu ? fileMenu.items.includes('file.docx') : false,
      richCtx: richCtx.length,
      richCtxBold: richCtx.includes('format.bold'),
      richCtxAlign: richCtx.includes('format.alignJustify'),
      richCtxDocx: richCtx.includes('file.docx'),
      inRich, inSource,
    };
  })()`);

  line('wiring', wiring.accelRich === 'ctrl+shift+r' && wiring.accelPrint === 'ctrl+shift+p'
    && wiring.accelDocx === 'ctrl+shift+w' && wiring.accelImage === 'ctrl+shift+i'
    && wiring.accelBold === 'ctrl+b'
    && wiring.alignAccels.join() === 'ctrl+l,ctrl+e,ctrl+r,ctrl+j'
    && wiring.formatMenu >= 20 && wiring.formatHasAlign && wiring.viewHasRich && wiring.fileHasPrint
    && wiring.fileHasDocx && wiring.richCtxDocx
    && wiring.richCtxBold && wiring.richCtxAlign && wiring.richCtx >= 20
    && wiring.inRich.boldEnabled && !wiring.inRich.deleteLineEnabled
    && !wiring.inRich.goToLineEnabled && !wiring.inRich.trimEnabled
    && !wiring.inSource.boldEnabled && wiring.inSource.deleteLineEnabled
    && wiring.inSource.goToLineEnabled,
    `Format menu=${wiring.formatMenu} items, rich ctx=${wiring.richCtx} items; align=${wiring.alignAccels.join('/')}; docx=${wiring.accelDocx}, image=${wiring.accelImage}; source-only commands greyed in rich mode`);

  /* ================================================================ *
   * 18b. Word import command (wiring + new tab)
   * ================================================================ */

  const importCommand = await ev(`(() => {
    const c = Commands.get('file.importDocx');
    const file = Commands.menuLayout.find((m) => m.label === 'File');
    return {
      present: Boolean(c), accel: c ? c.accel : null,
      menu: Boolean(file && file.items.includes('file.importDocx')),
      bridge: Boolean(window.sara.readDocx),
      engine: Boolean(window.SaraRich && window.SaraRich.fromDocx),
    };
  })()`);

  const IMPORT_XML = '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
    + '<w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr>'
    + '<w:r><w:t>Imported from Word</w:t></w:r></w:p></w:body></w:document>';
  const importResult = await ev(`(async () => {
    window.__docxReads = 0;
    window.__mockDocx = ${JSON.stringify({
      ok: true,
      path: 'C:/mock/report.docx',
      xml: { document: IMPORT_XML, styles: '', numbering: '', rels: '' },
      media: {},
    })};
    const before = Docs.count();
    await Commands.run('file.importDocx');
    await new Promise((r) => setTimeout(r, 260));
    const doc = Docs.active();
    return {
      before, after: Docs.count(), reads: window.__docxReads,
      name: doc.name, path: doc.path, text: doc.text, dirty: Docs.isDirty(doc),
    };
  })()`);
  const importOk = importCommand.present && importCommand.accel === 'ctrl+shift+o'
    && importCommand.menu && importCommand.bridge && importCommand.engine
    && importResult.reads === 1 && importResult.after === importResult.before + 1
    && importResult.name === 'report.md' && importResult.path === 'C:/mock/report.md'
    && importResult.text === '# Imported from Word' && importResult.dirty;
  line('docx-import-cmd', importOk,
    importOk
      ? 'command + menu + bridge present; import opened a dirty report.md tab with the converted markdown'
      : `cmd=${JSON.stringify(importCommand)} result=${JSON.stringify(importResult)}`);

  /* ================================================================ *
   * 18c. .docx opened from the shell (Explorer) lands in Word mode
   * ================================================================ */
  const shellDocx = await ev(`(async () => {
    window.__docxReads = 0;
    window.__saveCalls = [];
    window.__mockDocx = ${JSON.stringify({
      ok: true,
      path: 'C:/shell/letter.docx',
      xml: { document: IMPORT_XML, styles: '', numbering: '', rels: '' },
      media: {},
    })};
    const before = Docs.count();
    window.__emitOpenPaths(['C:/shell/letter.docx']);
    await new Promise((r) => setTimeout(r, 400));
    const doc = Docs.active();
    const first = {
      before, after: Docs.count(), reads: window.__docxReads,
      name: doc.name, path: doc.path, text: doc.text, view: doc.view,
      imported: doc.imported, dirty: Docs.isDirty(doc),
      richShown: Rich.isShown(),
      mode: document.getElementById('editorWrap').dataset.mode,
      richPaneHidden: document.getElementById('richPane').hidden,
      ribbonButtons: document.querySelectorAll('#richRibbon button').length,
    };
    // A second open of the same file focuses the existing tab.
    window.__emitOpenPaths(['C:/shell/letter.docx']);
    await new Promise((r) => setTimeout(r, 300));
    const afterAgain = Docs.count();
    // Autosave ticks every 5 s: an imported tab must not write its .md until
    // the user saves explicitly.
    await new Promise((r) => setTimeout(r, 5300));
    const autosaved = (window.__saveCalls || [])
      .some((c) => /letter\\.md$/.test(String(c.filePath || '')));
    // Explicit Save writes the markdown and clears the imported flag.
    Commands.run('file.save');
    await new Promise((r) => setTimeout(r, 200));
    const savedDoc = Docs.active();
    const saved = (window.__saveCalls || [])
      .some((c) => String(c.filePath || '') === 'C:/shell/letter.md');
    return {
      ...first, afterAgain,
      autosaved, saved,
      afterSaveImported: savedDoc.imported, afterSaveDirty: Docs.isDirty(savedDoc),
    };
  })()`);
  const shellDocxOk = shellDocx.reads === 1 && shellDocx.after === shellDocx.before + 1
    && shellDocx.afterAgain === shellDocx.after
    && shellDocx.name === 'letter.md' && shellDocx.path === 'C:/shell/letter.md'
    && shellDocx.text === '# Imported from Word'
    && shellDocx.view === 'rich' && shellDocx.richShown
    && shellDocx.mode === 'rich' && !shellDocx.richPaneHidden
    && shellDocx.ribbonButtons > 0
    && shellDocx.imported && shellDocx.dirty
    && !shellDocx.autosaved && shellDocx.saved
    && !shellDocx.afterSaveImported && !shellDocx.afterSaveDirty;
  line('docx-shell-open', shellDocxOk,
    shellDocxOk
      ? 'shell-opened .docx imported into letter.md in rich (Word) view; re-open focused the tab; autosave did not write the .md, explicit save did'
      : JSON.stringify(shellDocx));

  /* ================================================================ *
   * 18d. File -> Open routes a .docx through the Word importer
   * ================================================================ */
  const openDialogDocx = await ev(`(async () => {
    window.__docxReads = 0;
    window.__mockDocx = ${JSON.stringify({
      ok: true,
      path: 'C:/picked/notes.docx',
      xml: { document: IMPORT_XML, styles: '', numbering: '', rels: '' },
      media: {},
    })};
    window.__mockOpenFiles = {
      ok: true,
      files: [
        { path: 'C:/picked/plain.txt', text: 'plain text', encoding: 'utf8', bom: false, size: 10 },
        { path: 'C:/picked/notes.docx', docx: true },
      ],
    };
    const before = Docs.count();
    Commands.run('file.open');
    await new Promise((r) => setTimeout(r, 500));
    const doc = Docs.active();
    const tabs = Docs.all().map((d) => d.name);
    window.__mockOpenFiles = null;
    return {
      before, after: Docs.count(), reads: window.__docxReads,
      name: doc.name, path: doc.path, text: doc.text, view: doc.view,
      imported: doc.imported, richShown: Rich.isShown(),
      mode: document.getElementById('editorWrap').dataset.mode,
      hasPlain: tabs.includes('plain.txt'), tabs,
    };
  })()`);
  const openDialogOk = openDialogDocx.reads === 1
    && openDialogDocx.after === openDialogDocx.before + 2
    && openDialogDocx.name === 'notes.md' && openDialogDocx.path === 'C:/picked/notes.md'
    && openDialogDocx.text === '# Imported from Word'
    && openDialogDocx.view === 'rich' && openDialogDocx.richShown
    && openDialogDocx.mode === 'rich' && openDialogDocx.imported
    && openDialogDocx.hasPlain;
  line('docx-open-dialog', openDialogOk,
    openDialogOk
      ? 'File -> Open opened the text file and imported the .docx into notes.md in rich view'
      : JSON.stringify(openDialogDocx));

  /* ================================================================ *
   * 19. Console health
   * ================================================================ */

  const errs = cdp.consoleErrors.slice();
  line('console', errs.length === 0, errs.length ? errs.join(' | ') : 'the renderer stayed silent');

  /* ================================================================ */

  await cdp.close();
  try { server.kill(); } catch { /* already gone */ }

  console.log(`\n${failures.length ? 'FAILED: ' + failures.join('; ') : `All ${checks} checks passed.`}\n`);
  process.exit(failures.length ? 1 : 0);
})().catch((err) => {
  console.error('\nrich suite crashed:', err);
  process.exit(1);
});
