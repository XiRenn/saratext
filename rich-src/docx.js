'use strict';

/**
 * SaraText rich mode - Word (.docx) export
 *
 * Turns the markdown buffer into a real Office Open XML package: a ZIP of
 * XML parts that Word, LibreOffice and Google Docs open natively. The
 * document is parsed through the same schema the editor uses, so the export
 * carries what the paper page shows:
 *
 *   - headings -> Word's built-in Heading 1-6 styles (navigation pane works),
 *   - paragraphs/headings -> `<w:jc>` from the `align` attr (justify = both),
 *   - bullet / ordered / task lists -> numbering.xml definitions (each
 *     ordered list gets its own numId so its `start` survives, nesting uses
 *     ilvl), task items get a box glyph and checked text struck through,
 *   - tables -> real Word tables, GFM column alignment becomes cell `<w:jc>`,
 *   - blockquotes -> left border + indent, code blocks -> shaded Consolas
 *     style, horizontal rules -> bottom-bordered paragraph,
 *   - inline marks -> bold/italic/strike/code runs, links -> real hyperlink
 *     relationships (only for `safeHref`-approved targets, so a
 *     `javascript:` link exports as plain text),
 *   - images -> real inline pictures (word/media/*, relationships, drawing
 *     XML) when the caller resolved them to data: URIs; otherwise their
 *     placeholder label, like the editor and the print page.
 *
 * The document font (family + size, from the Font dialog's Document scope)
 * becomes the package's default run properties.
 */

import { safeHref, normAlign } from './schema.js';
import { parseMarkdown } from './parse.js';
import { makeZip } from './zip.js';

const NS_W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const NS_PKG_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const NS_CT = 'http://schemas.openxmlformats.org/package/2006/content-types';

/* A4, 1 inch margins (twips: 1/20 pt). */
const PAGE_W = 11906;
const PAGE_H = 16838;
const PAGE_MARGIN = 1440;
const CONTENT_W = PAGE_W - PAGE_MARGIN * 2;

/* Images: pixels -> EMU (1 px = 9525 EMU, 1 twip = 635 EMU). */
const EMU_PER_PX = 9525;
const MAX_IMAGE_EMU = CONTENT_W * 635;
const MEDIA_TYPES = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/bmp': 'bmp',
};

const DEFAULT_FONT = 'Georgia';
const DEFAULT_SIZE_PX = 16;
const MONO_FONT = 'Consolas';
const SYMBOL_FONT = 'Segoe UI Symbol';

const CHECKBOX = '\u2610';      // ballot box
const CHECKBOX_DONE = '\u2611'; // ballot box with check
const BULLETS = ['\u2022', '\u25E6', '\u25AA']; // bullet, white bullet, small black square

const HEADING = {
  1: { factor: 1.9, before: 280, after: 120 },
  2: { factor: 1.5, before: 260, after: 100 },
  3: { factor: 1.25, before: 220, after: 80 },
  4: { factor: 1.05, before: 200, after: 60 },
  5: { factor: 1.05, before: 200, after: 60 },
  6: { factor: 1.05, before: 200, after: 60 },
};

/* ------------------------------------------------------------------ *
 * XML helpers
 * ------------------------------------------------------------------ */

function esc(value) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escAttr(value) {
  return esc(value).replace(/"/g, '&quot;');
}

const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

/* ------------------------------------------------------------------ *
 * Package parts that do not depend on the document body
 * ------------------------------------------------------------------ */

function fontSpec(opts) {
  const raw = String(opts.fontFamily || '').replace(/["']/g, '').trim();
  const px = Number(opts.fontSize) > 0 ? Number(opts.fontSize) : DEFAULT_SIZE_PX;
  // px -> pt is x0.75; w:sz is in half-points, so px * 1.5.
  const half = Math.max(2, Math.round(px * 1.5));
  return { family: raw || DEFAULT_FONT, half };
}

function contentTypesXML(media = []) {
  const overrides = [
    ['/word/document.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml'],
    ['/word/styles.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml'],
    ['/word/numbering.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml'],
    ['/docProps/core.xml', 'application/vnd.openxmlformats-package.core-properties+xml'],
  ];
  const defaults = new Map();
  for (const m of media) defaults.set(m.ext, m.mime);
  return `${XML_HEAD}<Types xmlns="${NS_CT}">`
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + [...defaults].map(([ext, type]) => `<Default Extension="${ext}" ContentType="${type}"/>`).join('')
    + overrides.map(([part, type]) => `<Override PartName="${part}" ContentType="${type}"/>`).join('')
    + '</Types>';
}

function rootRelsXML() {
  return `${XML_HEAD}<Relationships xmlns="${NS_PKG_REL}">`
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
    + '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>'
    + '</Relationships>';
}

function coreXML(opts) {
  const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  return `${XML_HEAD}<cp:coreProperties`
    + ' xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"'
    + ' xmlns:dc="http://purl.org/dc/elements/1.1/"'
    + ' xmlns:dcterms="http://purl.org/dc/terms/"'
    + ' xmlns:dcmitype="http://purl.org/dc/dcmitype/"'
    + ' xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">'
    + `<dc:title>${esc(opts.title || 'Document')}</dc:title>`
    + '<dc:creator>SaraText</dc:creator>'
    + '<cp:lastModifiedBy>SaraText</cp:lastModifiedBy>'
    + `<dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created>`
    + `<dcterms:modified xsi:type="dcterms:W3CDTF">${now}</dcterms:modified>`
    + '</cp:coreProperties>';
}

function stylesXML(font) {
  const heading = (lvl) => {
    const h = HEADING[lvl];
    const size = Math.max(2, Math.round(font.half * h.factor));
    return '<w:style w:type="paragraph" w:styleId="Heading' + lvl + '">'
      + `<w:name w:val="heading ${lvl}"/>`
      + '<w:basedOn w:val="Normal"/>'
      + '<w:next w:val="Normal"/>'
      + '<w:qFormat/>'
      + '<w:pPr><w:keepNext/><w:keepLines/>'
      + `<w:spacing w:before="${h.before}" w:after="${h.after}"/>`
      + `<w:outlineLvl w:val="${lvl - 1}"/>`
      + '</w:pPr>'
      + '<w:rPr><w:b/><w:bCs/><w:color w:val="111111"/>'
      + `<w:sz w:val="${size}"/><w:szCs w:val="${size}"/>`
      + '</w:rPr>'
      + '</w:style>';
  };

  const codeSize = Math.max(2, Math.round(font.half * 0.86));
  const border = (side) => `<w:${side} w:val="single" w:sz="4" w:space="4" w:color="E1E4EA"/>`;

  return `${XML_HEAD}<w:styles xmlns:w="${NS_W}">`
    + '<w:docDefaults>'
    + '<w:rPrDefault><w:rPr>'
    + `<w:rFonts w:ascii="${escAttr(font.family)}" w:hAnsi="${escAttr(font.family)}" w:eastAsia="${escAttr(font.family)}" w:cs="${escAttr(font.family)}"/>`
    + `<w:sz w:val="${font.half}"/><w:szCs w:val="${font.half}"/>`
    + '<w:lang w:val="en-US"/>'
    + '</w:rPr></w:rPrDefault>'
    + '<w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault>'
    + '</w:docDefaults>'
    + '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>'
    + [1, 2, 3, 4, 5, 6].map(heading).join('')
    + '<w:style w:type="paragraph" w:styleId="CodeBlock">'
    + '<w:name w:val="Code Block"/><w:basedOn w:val="Normal"/><w:qFormat/>'
    + '<w:pPr>'
    + `<w:pBdr>${border('top')}${border('left')}${border('bottom')}${border('right')}</w:pBdr>`
    + '<w:shd w:val="clear" w:color="auto" w:fill="F4F5F7"/>'
    + '<w:spacing w:before="80" w:after="160" w:line="264" w:lineRule="auto"/>'
    + '<w:ind w:left="120" w:right="120"/>'
    + '</w:pPr>'
    + '<w:rPr>'
    + `<w:rFonts w:ascii="${MONO_FONT}" w:hAnsi="${MONO_FONT}" w:cs="${MONO_FONT}"/>`
    + `<w:sz w:val="${codeSize}"/><w:szCs w:val="${codeSize}"/>`
    + '<w:color w:val="1F2430"/>'
    + '</w:rPr>'
    + '</w:style>'
    + '<w:style w:type="character" w:styleId="Hyperlink">'
    + '<w:name w:val="Hyperlink"/><w:rPr><w:color w:val="1F4FBF"/><w:u w:val="single"/></w:rPr>'
    + '</w:style>'
    + '</w:styles>';
}

function numberingLevelXML(ilvl, format, text) {
  return `<w:lvl w:ilvl="${ilvl}">`
    + '<w:start w:val="1"/>'
    + `<w:numFmt w:val="${format}"/>`
    + `<w:lvlText w:val="${escAttr(text)}"/>`
    + '<w:lvlJc w:val="left"/>'
    + `<w:pPr><w:ind w:left="${720 + 360 * ilvl}" w:hanging="360"/></w:pPr>`
    + '</w:lvl>';
}

function numberingXML(nums) {
  const bulletLevels = [];
  const decimalLevels = [];
  for (let i = 0; i < 9; i++) {
    bulletLevels.push(numberingLevelXML(i, 'bullet', BULLETS[i % BULLETS.length]));
    decimalLevels.push(numberingLevelXML(i, 'decimal', `%${i + 1}.`));
  }
  const abstracts = '<w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/>'
    + bulletLevels.join('') + '</w:abstractNum>'
    + '<w:abstractNum w:abstractNumId="1"><w:multiLevelType w:val="hybridMultilevel"/>'
    + decimalLevels.join('') + '</w:abstractNum>';

  const numsXml = nums.map((n) => {
    const override = n.start && n.start !== 1
      ? `<w:lvlOverride w:ilvl="${n.ilvl}"><w:startOverride w:val="${n.start}"/></w:lvlOverride>`
      : '';
    return `<w:num w:numId="${n.id}"><w:abstractNumId w:val="${n.abstractId}"/>${override}</w:num>`;
  }).join('');

  return `${XML_HEAD}<w:numbering xmlns:w="${NS_W}">${abstracts}${numsXml}</w:numbering>`;
}

function documentRelsXML(hyperlinks, media = []) {
  const rels = [
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>',
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>',
    ...hyperlinks.map((h) => '<Relationship Id="' + h.id + '"'
      + ' Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink"'
      + ` Target="${escAttr(h.href)}" TargetMode="External"/>`),
    ...media.map((m) => '<Relationship Id="' + m.relId + '"'
      + ' Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image"'
      + ` Target="media/${escAttr(m.name)}"/>`),
  ];
  return `${XML_HEAD}<Relationships xmlns="${NS_PKG_REL}">${rels.join('')}</Relationships>`;
}

/* ------------------------------------------------------------------ *
 * Body converter
 * ------------------------------------------------------------------ */

/**
 * Run properties in schema order (CT_RPr): rStyle, rFonts, b/bCs, i/iCs,
 * strike, color, sz/szCs, shd. Word is lenient, but strict validators and
 * LibreOffice's importer are not, so keep the order.
 */
function rPrXML(o) {
  if (!o) return '';
  let x = '';
  if (o.style) x += `<w:rStyle w:val="${o.style}"/>`;
  if (o.font) x += `<w:rFonts w:ascii="${escAttr(o.font)}" w:hAnsi="${escAttr(o.font)}" w:cs="${escAttr(o.font)}"/>`;
  if (o.bold) x += '<w:b/><w:bCs/>';
  if (o.italic) x += '<w:i/><w:iCs/>';
  if (o.strike) x += '<w:strike/>';
  if (o.color) x += `<w:color w:val="${o.color}"/>`;
  if (o.size) x += `<w:sz w:val="${o.size}"/><w:szCs w:val="${o.size}"/>`;
  if (o.shade) x += `<w:shd w:val="clear" w:color="auto" w:fill="${o.shade}"/>`;
  return x ? `<w:rPr>${x}</w:rPr>` : '';
}

/** Paragraph properties in schema order (CT_PPr). */
function pPrXML(o) {
  let x = '';
  if (o.style) x += `<w:pStyle w:val="${o.style}"/>`;
  if (o.keepNext) x += '<w:keepNext/>';
  if (o.numPr) x += `<w:numPr><w:ilvl w:val="${o.numPr.ilvl}"/><w:numId w:val="${o.numPr.numId}"/></w:numPr>`;
  if (o.border) x += '<w:pBdr><w:left w:val="single" w:sz="18" w:space="8" w:color="C8CCD4"/></w:pBdr>';
  if (o.rule) x += '<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="CFD3DB"/></w:pBdr>';
  if (o.spacing) {
    const sp = o.spacing;
    x += `<w:spacing w:before="${sp.before || 0}" w:after="${sp.after || 0}"`
      + (sp.line ? ` w:line="${sp.line}" w:lineRule="auto"` : '') + '/>';
  }
  if (o.indent) {
    x += `<w:ind w:left="${o.indent.left}"`
      + (o.indent.hanging ? ` w:hanging="${o.indent.hanging}"` : '') + '/>';
  }
  if (o.jc) x += `<w:jc w:val="${o.jc}"/>`;
  return x ? `<w:pPr>${x}</w:pPr>` : '';
}

function createConverter(markdown, opts) {
  const font = fontSpec(opts);
  const images = (opts && opts.images) || {};
  const hyperlinks = [];
  const media = [];
  const mediaBySrc = new Map();
  // numId 1 is the shared bullet list; ordered lists each get their own so
  // their `start` attribute survives.
  const nums = [{ id: 1, abstractId: 0, ilvl: 0, start: 1 }];
  let nextNumId = 2;
  let nextRelId = 3;
  let nextMediaId = 1;

  function addHyperlink(href, title) {
    const id = 'rId' + nextRelId++;
    hyperlinks.push({ id, href, title: title || '' });
    return id;
  }

  /** Decode a data: URI (base64) into bytes; null for anything else. */
  function parseDataUri(url) {
    const raw = String(url || '');
    const comma = raw.indexOf(',');
    if (comma < 0 || !/^data:/i.test(raw)) return null;
    const head = raw.slice(5, comma).split(';');
    const mime = (head[0] || '').trim().toLowerCase();
    if (head.indexOf('base64') < 0) return null;
    try {
      const bin = atob(raw.slice(comma + 1).replace(/\s+/g, ''));
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return { mime, bytes };
    } catch (err) {
      return null;
    }
  }

  /**
   * Register an image node as a media part. Returns the entry, or null when
   * the source was not resolved / is not an embeddable raster format (an
   * unresolved or SVG image keeps its placeholder label).
   */
  function addImage(node) {
    const src = node.attrs.src || '';
    if (!src) return null;
    if (mediaBySrc.has(src)) return mediaBySrc.get(src);
    const info = images[src];
    if (!info || !info.url) return null;
    const parsed = parseDataUri(info.url);
    if (!parsed) return null;
    const ext = MEDIA_TYPES[parsed.mime];
    if (!ext) return null;
    const entry = {
      id: nextMediaId++,
      relId: 'rId' + nextRelId++,
      name: `image${media.length + 1}.${ext}`,
      ext,
      mime: parsed.mime,
      bytes: parsed.bytes,
      width: Number(info.width) || 0,
      height: Number(info.height) || 0,
    };
    media.push(entry);
    mediaBySrc.set(src, entry);
    return entry;
  }

  /** Inline drawing (DrawingML) run for a registered media entry. */
  function drawingXML(entry, node) {
    let cx;
    let cy;
    if (entry.width > 0 && entry.height > 0) {
      cx = Math.max(1, Math.round(entry.width * EMU_PER_PX));
      cy = Math.max(1, Math.round(entry.height * EMU_PER_PX));
      if (cx > MAX_IMAGE_EMU) {
        cy = Math.max(1, Math.round((cy * MAX_IMAGE_EMU) / cx));
        cx = MAX_IMAGE_EMU;
      }
    } else {
      cx = Math.min(96 * EMU_PER_PX, MAX_IMAGE_EMU);
      cy = Math.round(cx * 0.75);
    }
    const descr = escAttr(node.attrs.alt || '');
    return '<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0">'
      + `<wp:extent cx="${cx}" cy="${cy}"/>`
      + `<wp:docPr id="${entry.id}" name="Picture ${entry.id}" descr="${descr}"/>`
      + '<wp:cNvGraphicFramePr><a:graphicFrameLocks xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" noChangeAspect="1"/></wp:cNvGraphicFramePr>'
      + '<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">'
      + '<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">'
      + '<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">'
      + `<pic:nvPicPr><pic:cNvPr id="${entry.id}" name="${escAttr(entry.name)}" descr="${descr}"/><pic:cNvPicPr/></pic:nvPicPr>`
      + `<pic:blipFill><a:blip r:embed="${entry.relId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>`
      + `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>`
      + '</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>';
  }

  function newNum(abstractId, ilvl, start) {
    const id = nextNumId++;
    nums.push({ id, abstractId, ilvl, start: start || 1 });
    return id;
  }

  function makeRun(text, props, extra = {}) {
    const o = { ...props };
    if (extra.bold) o.bold = true;
    if (extra.italic) o.italic = true;
    if (extra.strike) o.strike = true;
    if (extra.color) o.color = extra.color;
    if (extra.font) o.font = extra.font;
    if (extra.size && !o.size) o.size = extra.size;

    const rp = rPrXML(o);
    const parts = String(text).split(/(\n|\t)/);
    let body = '';
    for (const part of parts) {
      if (part === '\n') body += '<w:br/>';
      else if (part === '\t') body += '<w:tab/>';
      else if (part) body += `<w:t xml:space="preserve">${esc(part)}</w:t>`;
    }
    return `<w:r>${rp}${body}</w:r>`;
  }

  function renderInline(parent, ctx, opts = {}) {
    let out = '';
    parent.forEach((child) => {
      if (child.type.name === 'hard_break') {
        out += `<w:r>${opts.bold ? rPrXML({ bold: true }) : ''}<w:br/></w:r>`;
        return;
      }
      if (child.type.name === 'image') {
        const entry = addImage(child);
        if (entry) { out += drawingXML(entry, child); return; }
        const label = child.attrs.alt || child.attrs.src || 'image';
        out += makeRun(`[${label}]`, {}, { italic: true, color: '6B7280' });
        return;
      }
      if (!child.isText) return;

      const props = {};
      let link = null;
      for (const mark of child.marks) {
        const name = mark.type.name;
        if (name === 'strong') props.bold = true;
        else if (name === 'em') props.italic = true;
        else if (name === 'strike') props.strike = true;
        else if (name === 'code') {
          props.font = MONO_FONT;
          props.shade = 'F1F2F5';
          props.size = Math.max(2, Math.round(font.half * 0.9));
        } else if (name === 'link') link = mark;
      }
      if (ctx.quote > 0 && !props.font) props.color = '444444';
      if (link) props.style = 'Hyperlink';
      if (opts.bold) props.bold = true;

      const extra = {};
      if (opts.taskChecked) { extra.strike = true; extra.color = '6B7280'; }

      const run = makeRun(child.text, props, extra);
      const href = link ? safeHref(link.attrs.href) : null;
      if (link && href) {
        const rId = addHyperlink(href, link.attrs.title);
        const tip = link.attrs.title ? ` w:tooltip="${escAttr(link.attrs.title)}"` : '';
        out += `<w:hyperlink r:id="${rId}" w:history="1"${tip}>${run}</w:hyperlink>`;
      } else {
        out += run;
      }
    });
    return out;
  }

  function renderParagraph(node, ctx, opts = {}) {
    const quoteDepth = opts.cell ? 0 : (ctx.quote || 0);
    const align = normAlign(node.attrs && node.attrs.align);
    let jc = null;
    if (opts.cellAlign === 'center' || opts.cellAlign === 'right') jc = opts.cellAlign;
    else if (!opts.cell && align) jc = align === 'justify' ? 'both' : align;

    let indent = opts.indent || null;
    if (!indent) {
      const left = (ctx.indent || 0) + 360 * quoteDepth;
      if (left > 0) indent = { left };
    }

    let content = '';
    if (opts.glyph) {
      content += makeRun(opts.glyph + ' ', {}, {
        font: SYMBOL_FONT,
        color: opts.taskChecked ? '2F6FD6' : '5B6472',
      });
    }
    content += renderInline(node, ctx, {
      bold: Boolean(opts.header),
      taskChecked: Boolean(opts.taskChecked),
    });

    const props = pPrXML({
      style: opts.style,
      keepNext: opts.keepNext,
      numPr: opts.numPr,
      border: quoteDepth > 0,
      rule: opts.rule,
      spacing: opts.spacing,
      indent,
      jc,
    });
    return `<w:p>${props}${content}</w:p>`;
  }

  function renderCode(node) {
    const text = node.textContent;
    return `<w:p>${pPrXML({ style: 'CodeBlock' })}${text ? makeRun(text, {}) : ''}</w:p>`;
  }

  function renderRule() {
    return `<w:p>${pPrXML({ rule: true, spacing: { before: 120, after: 240 } })}</w:p>`;
  }

  function listIndent(ctx, ilvl, hanging) {
    return {
      left: 720 + 360 * ilvl + (ctx.indent || 0) + 360 * (ctx.quote || 0),
      hanging: hanging ? 360 : 0,
    };
  }

  function renderTaskItem(item, ctx, ilvl) {
    const checked = Boolean(item.attrs.checked);
    const blocks = [];
    item.forEach((b) => blocks.push(b));
    let out = '';
    blocks.forEach((block, idx) => {
      if (idx === 0 && block.type.name === 'paragraph') {
        out += renderParagraph(block, ctx, {
          glyph: checked ? CHECKBOX_DONE : CHECKBOX,
          taskChecked: checked,
          indent: listIndent(ctx, ilvl, true),
        });
      } else {
        out += renderNestedBlock(block, ctx, ilvl);
      }
    });
    return out;
  }

  /** A non-first block inside a list item: nested lists deepen, others indent. */
  function renderNestedBlock(block, ctx, ilvl) {
    const name = block.type.name;
    if (name === 'bullet_list' || name === 'ordered_list' || name === 'task_list') {
      return renderBlock(block, { ...ctx, listDepth: ilvl + 1 });
    }
    return renderBlock(block, { ...ctx, indent: (ctx.indent || 0) + 720 + 360 * ilvl });
  }

  function renderList(node, ctx, ordered) {
    const ilvl = Math.min(8, ctx.listDepth || 0);
    const numId = ordered ? newNum(1, ilvl, node.attrs.start) : 1;
    let out = '';
    node.forEach((item) => {
      if (item.type.name === 'task_item') {
        out += renderTaskItem(item, ctx, ilvl);
        return;
      }
      const blocks = [];
      item.forEach((b) => blocks.push(b));
      blocks.forEach((block, idx) => {
        if (idx === 0 && block.type.name === 'paragraph') {
          out += renderParagraph(block, ctx, {
            numPr: { numId, ilvl },
            indent: listIndent(ctx, ilvl, true),
          });
        } else {
          out += renderNestedBlock(block, ctx, ilvl);
        }
      });
    });
    return out;
  }

  function renderTaskList(node, ctx) {
    const ilvl = Math.min(8, ctx.listDepth || 0);
    let out = '';
    node.forEach((item) => { out += renderTaskItem(item, ctx, ilvl); });
    return out;
  }

  function renderTable(node, ctx) {
    const rows = [];
    let cols = 0;
    node.forEach((row) => {
      rows.push(row);
      cols = Math.max(cols, row.childCount);
    });
    if (!cols) return '';

    const colW = Math.floor(CONTENT_W / cols);
    const border = (side) => `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="C3C8D2"/>`;

    let out = '<w:tbl><w:tblPr>'
      + `<w:tblW w:w="${CONTENT_W}" w:type="dxa"/>`
      + '<w:tblBorders>'
      + ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(border).join('')
      + '</w:tblBorders>'
      + '<w:tblLayout w:type="fixed"/>'
      + '<w:tblCellMar>'
      + '<w:top w:w="60" w:type="dxa"/><w:left w:w="120" w:type="dxa"/>'
      + '<w:bottom w:w="60" w:type="dxa"/><w:right w:w="120" w:type="dxa"/>'
      + '</w:tblCellMar>'
      + '</w:tblPr><w:tblGrid>';
    for (let c = 0; c < cols; c++) out += `<w:gridCol w:w="${colW}"/>`;
    out += '</w:tblGrid>';

    rows.forEach((row) => {
      const cells = [];
      row.forEach((cell) => cells.push(cell));
      out += '<w:tr>';
      for (let c = 0; c < cols; c++) {
        const cell = cells[c] || null;
        const header = Boolean(cell && cell.type.name === 'table_header');
        const align = cell && cell.attrs ? cell.attrs.align : null;
        let tcPr = `<w:tcPr><w:tcW w:w="${colW}" w:type="dxa"/>`;
        if (header) tcPr += '<w:shd w:val="clear" w:color="auto" w:fill="F2F4F8"/>';
        tcPr += '<w:vAlign w:val="top"/></w:tcPr>';

        let inner = '';
        if (cell) {
          cell.forEach((p) => {
            inner += renderParagraph(p, ctx, {
              cell: true,
              cellAlign: align,
              header,
              spacing: { before: 0, after: 40, line: 240 },
            });
          });
        }
        if (!inner) inner = '<w:p/>';
        out += `<w:tc>${tcPr}${inner}</w:tc>`;
      }
      out += '</w:tr>';
    });
    out += '</w:tbl>';
    return out;
  }

  function renderBlock(node, ctx) {
    switch (node.type.name) {
      case 'paragraph':
        return renderParagraph(node, ctx);
      case 'heading': {
        const level = Math.min(6, Math.max(1, Number(node.attrs.level) || 1));
        return renderParagraph(node, ctx, { style: 'Heading' + level, keepNext: true });
      }
      case 'blockquote':
        return renderBlocks(node, { ...ctx, quote: (ctx.quote || 0) + 1 });
      case 'code_block':
        return renderCode(node);
      case 'horizontal_rule':
        return renderRule();
      case 'bullet_list':
        return renderList(node, ctx, false);
      case 'ordered_list':
        return renderList(node, ctx, true);
      case 'task_list':
        return renderTaskList(node, ctx);
      case 'table':
        return renderTable(node, ctx);
      default:
        return '';
    }
  }

  function renderBlocks(parent, ctx) {
    let out = '';
    let lastWasTable = false;
    parent.forEach((node) => {
      out += renderBlock(node, ctx);
      lastWasTable = node.type.name === 'table';
    });
    // Word wants a paragraph after a table that ends the body.
    if (lastWasTable) out += '<w:p/>';
    return out;
  }

  function build() {
    const doc = parseMarkdown(markdown);
    const body = renderBlocks(doc, { quote: 0, listDepth: 0, indent: 0 });
    const documentXml = `${XML_HEAD}<w:document xmlns:w="${NS_W}" xmlns:r="${NS_R}"`
      + ' xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><w:body>'
      + body
      + '<w:sectPr>'
      + `<w:pgSz w:w="${PAGE_W}" w:h="${PAGE_H}"/>`
      + `<w:pgMar w:top="${PAGE_MARGIN}" w:right="${PAGE_MARGIN}" w:bottom="${PAGE_MARGIN}"`
      + ` w:left="${PAGE_MARGIN}" w:header="708" w:footer="708" w:gutter="0"/>`
      + '</w:sectPr></w:body></w:document>';

    return makeZip([
      { name: '[Content_Types].xml', data: contentTypesXML(media) },
      { name: '_rels/.rels', data: rootRelsXML() },
      { name: 'docProps/core.xml', data: coreXML(opts) },
      { name: 'word/document.xml', data: documentXml },
      { name: 'word/styles.xml', data: stylesXML(font) },
      { name: 'word/numbering.xml', data: numberingXML(nums) },
      { name: 'word/_rels/document.xml.rels', data: documentRelsXML(hyperlinks, media) },
      ...media.map((m) => ({ name: 'word/media/' + m.name, data: m.bytes })),
    ]);
  }

  return { build };
}

/**
 * Convert markdown into a .docx package.
 *
 * @param {string} markdown
 * @param {object} [opts]
 * @param {string} [opts.title]
 * @param {string} [opts.fontFamily]
 * @param {number} [opts.fontSize]
 * @param {Object<string, {url: string, width?: number, height?: number}>} [opts.images]
 *   resolved images keyed by markdown src; unresolved ones stay placeholders.
 * @returns {Uint8Array}
 */
export function toDocx(markdown, opts = {}) {
  return createConverter(String(markdown == null ? '' : markdown), opts || {}).build();
}
