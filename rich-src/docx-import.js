'use strict';

/**
 * SaraText rich mode - Word (.docx) import
 *
 * Reads the OOXML parts extracted by main (`file:read-docx`) and produces the
 * same markdown subset the rest of the app edits. It deliberately mirrors
 * `docx.js` (the exporter) so a document SaraText writes comes back cleanly:
 *
 *   - Heading 1-6 / Title -> ATX headings, Normal -> paragraphs,
 *   - w:jc -> `<!-- align: ... -->` directives (justify = both),
 *   - numbering.xml numFmt -> bullet / ordered lists with ilvl nesting,
 *     the ☐/☑ glyphs the exporter writes -> task list items,
 *   - Code Block paragraphs -> fenced code, left border / indent -> quote,
 *     bottom border -> horizontal rule,
 *   - bold / italic / strike / Consolas runs -> inline marks,
 *   - hyperlink relationships -> links (unsafe targets stay plain text),
 *   - drawing blips -> images using the media paths main wrote to disk,
 *   - Word tables -> GFM tables with `:---` / `:---:` / `---:` columns.
 *
 * Nothing is executed: the XML is parsed with DOMParser and only text nodes
 * are read. Unsupported Word constructs degrade to plain text rather than
 * being dropped silently where possible.
 */

import { escapeText } from './serialize.js';
import { safeHref } from './schema.js';

const NS_W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const NS_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const NS_A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const NS_WP = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing';

const CHECKED = '\u2611';    // ballot box with check
const UNCHECKED = '\u2610';  // empty ballot box

/* ------------------------------------------------------------------ *
 * XML helpers
 * ------------------------------------------------------------------ */

function parseXML(text) {
  if (!text || typeof text !== 'string') return null;
  try {
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    if (!doc || doc.getElementsByTagName('parsererror').length) return null;
    return doc;
  } catch (err) {
    return null;
  }
}

function isElement(node) {
  return Boolean(node && node.nodeType === 1);
}

/** Direct children matching a namespace/local name. */
function kids(node, ns, local) {
  if (!isElement(node)) return [];
  return Array.from(node.childNodes).filter((child) => (
    isElement(child)
    && (!ns || child.namespaceURI === ns)
    && (!local || child.localName === local)
  ));
}

function kid(node, ns, local) {
  return kids(node, ns, local)[0] || null;
}

/** Descendants at any depth (Word wraps runs in ins/smartTag/sdt often). */
function deep(node, ns, local) {
  // Accept both Document (nodeType 9) and Element (nodeType 1): the package
  // metadata parsers start at the document, not at its root element.
  if (!node || (node.nodeType !== 1 && node.nodeType !== 9)) return [];
  try { return Array.from(node.getElementsByTagNameNS(ns, local)); } catch (err) { return []; }
}

function attr(node, ns, local) {
  if (!isElement(node)) return '';
  try { return node.getAttributeNS(ns, local) || ''; } catch (err) { return ''; }
}

function val(node) {
  return attr(node, NS_W, 'val');
}

function truthy(node) {
  if (!isElement(node)) return false;
  const v = val(node).toLowerCase();
  return v !== '0' && v !== 'false' && v !== 'off';
}

function num(node, fallback = 0) {
  const n = parseInt(val(node), 10);
  return Number.isFinite(n) ? n : fallback;
}

/** Text directly under a w:t (including nested xml:space handling). */
function textOf(node) {
  if (!node) return '';
  return node.textContent || '';
}

/* ------------------------------------------------------------------ *
 * Package metadata
 * ------------------------------------------------------------------ */

function buildStyles(xml) {
  const styles = {};
  const doc = parseXML(xml);
  if (!doc) return styles;
  for (const style of deep(doc, NS_W, 'style')) {
    const id = attr(style, NS_W, 'styleId');
    if (!id) continue;
    const name = val(kid(style, NS_W, 'name')).toLowerCase();
    const heading = String(id).match(/^heading([1-6])$/i) || name.match(/^heading\s*([1-6])$/);
    styles[id] = {
      name,
      heading: heading ? Number(heading[1]) : 0,
      title: /^title$/.test(name),
      code: /code|source|preformatted/.test(name) || id === 'CodeBlock',
      quote: /quote/.test(name),
    };
  }
  return styles;
}

function buildNumbering(xml) {
  // Keep abstractNumId and numId in separate maps: Word uses the same small
  // integers for both, and collapsing them would make numId 1 overwrite
  // abstractNum 1's decimal definition with its own bullet definition.
  const abstractFormats = new Map();
  const numFormats = new Map();
  const starts = new Map();
  const doc = parseXML(xml);
  if (doc) {
    for (const levelList of deep(doc, NS_W, 'abstractNum')) {
      const id = attr(levelList, NS_W, 'abstractNumId');
      const formats = [];
      for (const level of kids(levelList, NS_W, 'lvl')) {
        const ilvl = num(kid(level, NS_W, 'ilvl'));
        const fmt = val(kid(level, NS_W, 'numFmt')) || 'bullet';
        formats[ilvl] = fmt;
      }
      abstractFormats.set(id, formats);
    }
    for (const n of deep(doc, NS_W, 'num')) {
      const id = attr(n, NS_W, 'numId');
      const abstractId = val(kid(n, NS_W, 'abstractNumId'));
      const formats = (abstractFormats.get(abstractId) || []).slice();
      const levelStarts = {};
      for (const over of kids(n, NS_W, 'lvlOverride')) {
        const ilvl = num(kid(over, NS_W, 'ilvl'));
        const start = kid(over, NS_W, 'startOverride');
        if (start) levelStarts[ilvl] = num(start, 1);
      }
      starts.set(id, levelStarts);
      numFormats.set(id, formats);
    }
  }
  // SaraText's own exporter uses numId 1 for bullets and a fresh numId per
  // ordered list. Keep that behaviour when numbering.xml is missing.
  return {
    format(numId, ilvl) {
      const formats = numFormats.get(String(numId || 1)) || [];
      return formats[ilvl] || (String(numId) === '1' ? 'bullet' : 'decimal');
    },
    start(numId, ilvl) {
      const s = starts.get(String(numId));
      return s && s[ilvl] ? s[ilvl] : 1;
    },
  };
}

function buildRels(xml) {
  const rels = new Map();
  const doc = parseXML(xml);
  if (!doc) return rels;
  for (const rel of deep(doc, NS_REL, 'Relationship')) {
    const id = rel.getAttribute('Id') || '';
    if (!id) continue;
    const type = (rel.getAttribute('Type') || '').split('/').pop();
    rels.set(id, {
      type,
      target: rel.getAttribute('Target') || '',
      external: /external/i.test(rel.getAttribute('TargetMode') || ''),
    });
  }
  return rels;
}

/* ------------------------------------------------------------------ *
 * Inline conversion
 * ------------------------------------------------------------------ */

function decoration(text, marks, table) {
  // Markdown hard breaks are a literal backslash before the newline; escape
  // the text around them, never the break itself.
  let out = String(text).split('\\\n').map((part) => escapeText(part, { table })).join('\\\n');
  if (marks.code) return out ? '`' + out + '`' : '';
  if (marks.strike) out = '~~' + out + '~~';
  if (marks.italic) out = '*' + out + '*';
  if (marks.bold) out = '**' + out + '**';
  return out;
}

function createInline(rels, media) {
  /** Map a relationship id to an image's markdown src, or null. */
  function imageSrc(run) {
    const blip = deep(run, NS_A, 'blip')[0]
      || deep(run, 'http://schemas.openxmlformats.org/officeDocument/2006/drawingml/picture', 'blip')[0];
    let embed = blip ? attr(blip, NS_R, 'embed') : '';
    // Legacy VML pictures use r:id on v:imagedata.
    if (!embed) {
      const imagedata = deep(run, 'urn:schemas-microsoft-com:vml', 'imagedata')[0];
      if (imagedata) embed = attr(imagedata, NS_R, 'id');
    }
    if (!embed) return null;
    const rel = rels.get(embed);
    if (!rel || rel.external) return null;
    let target = String(rel.target).replace(/^\//, '').replace(/\\/g, '/');
    if (!/^word\//i.test(target)) target = 'word/' + target.replace(/^\.\//, '');
    return media[target] || null;
  }

  function imageAlt(run) {
    const props = deep(run, NS_WP, 'docPr')[0];
    const alt = props ? (props.getAttribute('descr') || props.getAttribute('name') || '') : '';
    const cNv = deep(run, NS_A, 'cNvPr')[0];
    return (alt || (cNv && (cNv.getAttribute('descr') || cNv.getAttribute('name'))) || 'image')
      .replace(/[\r\n\[\]]/g, ' ').trim() || 'image';
  }

  function runText(run, table) {
    const rPr = kid(run, NS_W, 'rPr');
    const rStyle = val(kid(rPr, NS_W, 'rStyle'));
    const fonts = kid(rPr, NS_W, 'rFonts');
    const font = (attr(fonts, NS_W, 'ascii') || attr(fonts, NS_W, 'hAnsi') || '').toLowerCase();
    const marks = {
      bold: truthy(kid(rPr, NS_W, 'b')) || truthy(kid(rPr, NS_W, 'bCs')),
      italic: truthy(kid(rPr, NS_W, 'i')) || truthy(kid(rPr, NS_W, 'iCs')),
      strike: truthy(kid(rPr, NS_W, 'strike')) || truthy(kid(rPr, NS_W, 'dstrike')),
      code: /consolas|courier|mono/.test(font) || /^(code|codeinline)$/i.test(rStyle),
    };

    let text = '';
    let pictures = '';
    for (const child of Array.from(run.childNodes)) {
      if (!isElement(child)) continue;
      const local = child.localName;
      if (local === 't') text += textOf(child);
      else if (local === 'tab') text += '\t';
      else if (local === 'br' || local === 'cr') text += '\\\n';
      else if (local === 'noBreakHyphen' || local === 'softHyphen') text += '-';
      else if (local === 'sym') text += child.getAttribute('w:char') || '';
      else if (local === 'drawing' || local === 'pict') {
        const src = imageSrc(child);
        if (src) pictures += '![' + imageAlt(child) + '](' + src + ')';
      }
    }

    const parts = [];
    if (text) parts.push(decoration(text, marks, table));
    if (pictures) parts.push(pictures);
    return parts.join('');
  }

  function convert(parent, table = false) {
    let out = '';
    for (const child of Array.from(parent.childNodes)) {
      if (!isElement(child)) continue;
      const local = child.localName;
      if (local === 'r') {
        out += runText(child, table);
      } else if (local === 'hyperlink') {
        const label = convert(child, table);
        const rel = rels.get(attr(child, NS_R, 'id'));
        const href = rel && rel.external ? safeHref(rel.target) : null;
        const tooltip = attr(child, NS_W, 'tooltip');
        const tip = tooltip ? ' "' + tooltip.replace(/"/g, '\\"') + '"' : '';
        out += href ? '[' + label + '](' + href + tip + ')' : label;
      } else if (local === 'ins' || local === 'smartTag' || local === 'sdt' || local === 'sdtContent') {
        out += convert(child, table);
      }
    }
    return out;
  }

  return convert;
}

/* ------------------------------------------------------------------ *
 * Block conversion
 * ------------------------------------------------------------------ */

function blockProperties(p, styles, numbering) {
  const pPr = kid(p, NS_W, 'pPr');
  const styleId = val(kid(pPr, NS_W, 'pStyle'));
  const style = styles[styleId] || {};
  const numPr = kid(pPr, NS_W, 'numPr');
  const numId = numPr ? num(kid(numPr, NS_W, 'numId')) : 0;
  const ilvl = numPr ? num(kid(numPr, NS_W, 'ilvl')) : 0;
  const jc = val(kid(pPr, NS_W, 'jc'));
  const borders = kid(pPr, NS_W, 'pBdr');
  const leftBorder = borders && truthy(kid(borders, NS_W, 'left'));
  const bottomBorder = borders && truthy(kid(borders, NS_W, 'bottom'));
  const indent = parseInt(attr(kid(pPr, NS_W, 'ind'), NS_W, 'left'), 10) || 0;

  let heading = style.heading || (style.title ? 1 : 0);
  if (!heading) {
    const match = String(styleId).match(/^heading([1-6])$/i);
    if (match) heading = Number(match[1]);
  }

  return {
    pPr, styleId, style, numId, ilvl, hasNum: Boolean(numPr),
    heading,
    code: Boolean(style.code),
    quote: Boolean(style.quote || leftBorder || indent >= 360),
    rule: Boolean(bottomBorder && !textOf(p).trim()),
    jc,
  };
}

function alignDirective(jc) {
  if (jc === 'center') return '<!-- align: center -->\n';
  if (jc === 'right') return '<!-- align: right -->\n';
  if (jc === 'both' || jc === 'justify') return '<!-- align: justify -->\n';
  return '';
}

function cellText(tc, inline, rels) {
  let out = '';
  for (const p of kids(tc, NS_W, 'p')) {
    const value = inline(p, true);
    if (value) out += (out ? '<br>' : '') + value;
  }
  return out;
}

function convertTable(tbl, inline, numbering, styles) {
  const rows = kids(tbl, NS_W, 'tr');
  if (!rows.length) return '';
  const matrix = rows.map((row) => kids(row, NS_W, 'tc'));
  const cols = Math.max(...matrix.map((r) => r.length));
  if (!cols) return '';

  const aligns = [];
  for (let c = 0; c < cols; c++) {
    const cell = matrix[0][c];
    const p = cell ? kid(cell, NS_W, 'p') : null;
    const jc = p ? val(kid(kid(p, NS_W, 'pPr'), NS_W, 'jc')) : '';
    aligns.push(jc === 'center' ? ':---:' : jc === 'right' ? '---:' : jc === 'left' ? ':---' : '---');
  }

  const lines = [];
  matrix.forEach((cells, rowIndex) => {
    const values = [];
    for (let c = 0; c < cols; c++) values.push(cellText(cells[c], inline));
    if (rowIndex === 0) {
      // SaraText's exporter bolds the header row; the GFM header position
      // already carries that meaning, so keep the cells plain.
      for (let c = 0; c < values.length; c++) values[c] = values[c].replace(/\*\*(.*?)\*\*/g, '$1');
    }
    lines.push('| ' + values.join(' | ') + ' |');
    if (rowIndex === 0) lines.push('| ' + aligns.join(' | ') + ' |');
  });
  return lines.join('\n');
}

/**
 * Convert extracted Word parts into markdown.
 *
 * @param {{document?:string, styles?:string, numbering?:string, rels?:string}} xml
 * @param {Record<string,string>} media part name -> markdown src written by main
 * @returns {string}
 */
export function fromDocx(xml = {}, media = {}) {
  const doc = parseXML(xml.document);
  if (!doc) return '';
  const body = kid(doc.documentElement, NS_W, 'body');
  if (!body) return '';

  const styles = buildStyles(xml.styles);
  const numbering = buildNumbering(xml.numbering);
  const rels = buildRels(xml.rels);
  const inline = createInline(rels, media);

  const elements = Array.from(body.childNodes).filter(isElement);
  const blocks = [];
  let list = null;

  function flushList() {
    if (!list) return;
    blocks.push(list.items.join('\n'));
    list = null;
  }

  /** Literal paragraph text for fenced code (no markdown escaping). */
  function codeText(p) {
    let value = '';
    for (const run of deep(p, NS_W, 'r')) {
      for (const node of Array.from(run.childNodes)) {
        if (!isElement(node)) continue;
        if (node.localName === 't') value += textOf(node);
        else if (node.localName === 'tab') value += '\t';
        else if (node.localName === 'br' || node.localName === 'cr') value += '\n';
      }
    }
    return value;
  }

  for (let i = 0; i < elements.length; i++) {
    const child = elements[i];

    if (child.localName === 'tbl') {
      flushList();
      const table = convertTable(child, inline, numbering, styles);
      if (table) blocks.push(table);
      continue;
    }
    if (child.localName !== 'p') {
      flushList();
      continue;
    }

    const props = blockProperties(child, styles, numbering);
    let text = inline(child);

    // Task glyphs are emitted by the exporter as a leading symbol-font run.
    let task = null;
    if (text.startsWith(CHECKED)) {
      task = true;
      text = text.slice(CHECKED.length).replace(/^[\s\u00A0]+/, '');
    } else if (text.startsWith(UNCHECKED)) {
      task = false;
      text = text.slice(UNCHECKED.length).replace(/^[\s\u00A0]+/, '');
    }
    if (task !== null) {
      // The exporter strikes through checked task text; markdown task items
      // carry the state in the marker instead.
      text = text.replace(/~~(.*?)~~/g, '$1');
      props.quote = false;   // list indent is not a block quote
    }

    // Word puts list markers in numbering.xml, not in the text.
    if (props.hasNum || task !== null) {
      const kind = task !== null ? 'task' : numbering.format(props.numId, props.ilvl);
      if (!list || task !== list.task || props.numId !== list.numId) {
        flushList();
        list = { numId: props.numId, task, items: [], counters: {} };
      }
      const indent = '  '.repeat(Math.min(6, props.ilvl));
      if (kind === 'task') {
        list.items.push(indent + '- [' + (task ? 'x' : ' ') + '] ' + text);
      } else if (kind === 'decimal') {
        const at = list.counters[props.ilvl] || numbering.start(props.numId, props.ilvl);
        list.counters[props.ilvl] = at + 1;
        list.items.push(indent + at + '. ' + text);
      } else {
        list.items.push(indent + '- ' + text);
      }
      continue;
    }
    flushList();

    if (props.rule) {
      blocks.push('---');
      continue;
    }

    if (props.code) {
      // Consecutive Code Block paragraphs form one fenced block.
      const lines = [];
      let j = i;
      while (j < elements.length && elements[j].localName === 'p'
        && blockProperties(elements[j], styles, numbering).code) {
        lines.push(codeText(elements[j]));
        j++;
      }
      i = j - 1;
      blocks.push('```\n' + lines.join('\n').replace(/\n+$/, '') + '\n```');
      continue;
    }

    if (props.quote && !props.code && !props.rule && !props.heading) {
      // Consecutive quoted paragraphs share one block quote.
      const lines = [];
      let j = i;
      while (j < elements.length && elements[j].localName === 'p'
        && (() => {
          const p = blockProperties(elements[j], styles, numbering);
          return p.quote && !p.hasNum && !p.code && !p.rule && !p.heading;
        })()) {
        lines.push(inline(elements[j]));
        j++;
      }
      i = j - 1;
      blocks.push(lines.map((line) => line.split('\\\n').map((part) => '> ' + part).join('\n> ')).join('\n>\n'));
      continue;
    }

    let block = props.heading ? '#'.repeat(props.heading) + ' ' + text : text;
    const directive = alignDirective(props.jc);
    if (directive) block = directive + block;
    blocks.push(block);
  }
  flushList();

  return blocks.filter((b) => b !== '').join('\n\n');
}

export { parseXML, buildStyles, buildNumbering, buildRels };
