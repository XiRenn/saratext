'use strict';

/**
 * SaraText rich mode - ProseMirror document -> canonical markdown
 *
 * The output style is fixed so a round trip is stable: `**` for bold, `*`
 * for italic, `~~` for strike, `-` for bullets, sequential `1.` numbering,
 * `- [ ]` / `- [x]` for tasks, fenced code with a backtick fence longer
 * than any run inside the block, and GFM tables with a `---` header rule
 * (or `:---` / `:---:` / `---:` when a column is aligned). A top-level
 * aligned paragraph or heading is preceded by its own `<!-- align: ... -->`
 * directive line.
 * The regression suite asserts that parse(serialize(doc)) serializes to the
 * same string, which is what stops a mode switch from rewriting the file.
 */

import { schema } from './schema.js';

const MARK_ORDER = { link: 0, strong: 1, em: 2, strike: 3, code: 4 };

function sortMarks(marks) {
  return marks.slice().sort((a, b) => (MARK_ORDER[a.type.name] ?? 9) - (MARK_ORDER[b.type.name] ?? 9));
}

function longestRun(text, ch) {
  let best = 0;
  let cur = 0;
  for (const c of text) {
    if (c === ch) { cur++; if (cur > best) best = cur; } else cur = 0;
  }
  return best;
}

/* ------------------------------------------------------------------ *
 * Escaping
 * ------------------------------------------------------------------ */

export function escapeText(text, opts) {
  let s = String(text);
  s = s.replace(/\\/g, '\\\\');
  s = s.replace(/`/g, '\\`');
  s = s.replace(/\*/g, '\\*');
  s = s.replace(/\[/g, '\\[').replace(/\]/g, '\\]');
  s = s.replace(/(^|[\s([{])_/g, '$1\\_').replace(/_($|[\s)\]},.;:!?])/g, '\\_$1');
  s = s.replace(/~~/g, '\\~\\~');
  s = s.replace(/<(?=[A-Za-z/!?])/g, '\\<');
  if (opts && opts.table) s = s.replace(/\|/g, '\\|');
  return s;
}

function escapeUrl(url) {
  let u = String(url == null ? '' : url).trim().replace(/\s/g, '%20');
  if (/[()<>]/.test(u)) {
    u = '<' + u.replace(/</g, '%3C').replace(/>/g, '%3E') + '>';
  }
  return u;
}

function escapeTitle(title) {
  return String(title).replace(/"/g, '\\"').replace(/\s+/g, ' ');
}

/** A line of paragraph text must not start with block syntax. */
function protectLineStarts(text) {
  return text.split('\n').map((line) => {
    if (!line || line.startsWith('\\')) return line;
    return line
      .replace(/^([ \t]*)([#>+-])(?=[ \t]|$)/, '$1\\$2')
      .replace(/^([ \t]*\d+)([.)])(?=[ \t]|$)/, '$1\\$2');
  }).join('\n');
}

/* ------------------------------------------------------------------ *
 * Inline
 * ------------------------------------------------------------------ */

function serializeInline(parent, opts) {
  let out = '';

  parent.forEach((node) => {
    if (node.isText) {
      const raw = node.text;
      // Emphasis markers may not hug whitespace, so leading/trailing
      // whitespace is moved outside the marked span.
      const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(raw);
      const lead = m[1];
      const core = m[2];
      const trail = m[3];
      if (!core) { out += raw; return; }

      const marks = sortMarks(node.marks);
      const hasCode = marks.some((mk) => mk.type.name === 'code');
      let inner;

      if (hasCode) {
        const ticks = '`'.repeat(longestRun(core, '`') + 1);
        const pad = core.startsWith('`') || core.endsWith('`') ? ' ' : '';
        inner = ticks + pad + core + pad + ticks;
      } else {
        inner = escapeText(core, opts);
      }

      for (let i = marks.length - 1; i >= 0; i--) {
        const mk = marks[i];
        const name = mk.type.name;
        if (name === 'code') continue;
        if (name === 'strong') inner = '**' + inner + '**';
        else if (name === 'em') inner = '*' + inner + '*';
        else if (name === 'strike') inner = '~~' + inner + '~~';
        else if (name === 'link') {
          const title = mk.attrs.title ? ` "${escapeTitle(mk.attrs.title)}"` : '';
          inner = '[' + inner + '](' + escapeUrl(mk.attrs.href) + title + ')';
        }
      }

      out += lead + inner + trail;
      return;
    }

    if (node.type.name === 'hard_break') {
      out += '\\\n';
      return;
    }

    if (node.type.name === 'image') {
      const title = node.attrs.title ? ` "${escapeTitle(node.attrs.title)}"` : '';
      const alt = String(node.attrs.alt || '').replace(/\]/g, '\\]');
      out += '![' + alt + '](' + escapeUrl(node.attrs.src) + title + ')';
    }
  });

  return out;
}

/* ------------------------------------------------------------------ *
 * Blocks
 * ------------------------------------------------------------------ */

function serializeList(node, opts) {
  const items = [];
  let index = node.attrs.start || 1;

  node.forEach((item) => {
    let marker;
    let indentWidth;
    if (item.type.name === 'task_item') {
      // The checkbox is item *content*, not part of the list marker, so
      // continuation lines align with the 2-character "- " marker.
      marker = item.attrs.checked ? '- [x] ' : '- [ ] ';
      indentWidth = 2;
    } else if (node.type.name === 'ordered_list') {
      marker = `${index++}. `;
      indentWidth = marker.length;
    } else {
      marker = '- ';
      indentWidth = 2;
    }
    items.push(serializeListItem(item, marker, indentWidth, opts));
  });

  // A loose list (an item holding more than one paragraph) keeps blank
  // lines between items so the next parse produces the same shape.
  let loose = false;
  node.forEach((item) => {
    let idx = 0;
    item.forEach((child) => {
      if (idx === 1 && child.type.name === 'paragraph') loose = true;
      idx++;
    });
  });

  return items.join(loose ? '\n\n' : '\n');
}

function serializeListItem(item, marker, indentWidth, opts) {
  const blocks = [];
  item.forEach((b) => blocks.push(b));

  let body = '';
  for (let i = 0; i < blocks.length; i++) {
    const part = serializeBlock(blocks[i], opts);
    if (i === 0) {
      body = part;
    } else {
      const prev = blocks[i - 1].type.name;
      const cur = blocks[i].type.name;
      const tight = prev === 'paragraph' && (cur === 'bullet_list' || cur === 'ordered_list' || cur === 'task_list');
      body += (tight ? '\n' : '\n\n') + part;
    }
  }

  const indent = ' '.repeat(indentWidth);
  return body.split('\n').map((line, i) => {
    if (i === 0) return marker + line;
    return line ? indent + line : '';
  }).join('\n');
}

function serializeTable(node) {
  const rows = [];
  const aligns = [];
  let rowIndex = 0;
  node.forEach((row) => {
    const cells = [];
    row.forEach((cell) => {
      if (rowIndex === 0) {
        const a = cell.attrs.align;
        aligns.push(a === 'left' || a === 'center' || a === 'right' ? a : null);
      }
      const parts = [];
      cell.forEach((p) => parts.push(serializeInline(p, { table: true }).replace(/\n/g, ' ')));
      cells.push(parts.join(' ').trim());
    });
    rows.push(cells);
    rowIndex++;
  });
  if (!rows.length) return '';

  const cols = Math.max(...rows.map((r) => r.length));
  const pad = (r) => {
    const c = r.slice();
    while (c.length < cols) c.push('');
    return c;
  };

  const lines = [];
  const header = pad(rows[0]);
  lines.push('| ' + header.join(' | ') + ' |');
  const rule = [];
  for (let c = 0; c < cols; c++) {
    const a = aligns[c] || null;
    rule.push(a === 'center' ? ':---:' : a === 'right' ? '---:' : a === 'left' ? ':---' : '---');
  }
  lines.push('| ' + rule.join(' | ') + ' |');
  for (let r = 1; r < rows.length; r++) {
    lines.push('| ' + pad(rows[r]).join(' | ') + ' |');
  }
  return lines.join('\n');
}

/** The `<!-- align: ... -->` line for an aligned block, or ''. */
function alignDirective(node) {
  const a = node.attrs && node.attrs.align;
  return a === 'center' || a === 'right' || a === 'justify' ? `<!-- align: ${a} -->` : '';
}

function serializeBlock(node, opts) {
  switch (node.type.name) {
    case 'paragraph': {
      const text = serializeInline(node, opts);
      return protectLineStarts(text);
    }
    case 'heading':
      return '#'.repeat(node.attrs.level) + ' ' + serializeInline(node, opts);
    case 'blockquote': {
      const inner = serializeChildren(node, opts);
      return inner.split('\n').map((line) => (line ? '> ' + line : '>')).join('\n');
    }
    case 'code_block': {
      const text = node.textContent;
      const fence = '`'.repeat(Math.max(3, longestRun(text, '`') + 1));
      const lang = node.attrs.language || '';
      return text ? `${fence}${lang}\n${text}\n${fence}` : `${fence}${lang}\n${fence}`;
    }
    case 'horizontal_rule':
      return '---';
    case 'bullet_list':
    case 'ordered_list':
    case 'task_list':
      return serializeList(node, opts);
    case 'table':
      return serializeTable(node);
    default:
      return '';
  }
}

function serializeChildren(parent, opts) {
  const parts = [];
  // Alignment directives are a top-level convention only: inside a quote
  // or a list item a paragraph's align attr is not representable.
  const top = parent.type.name === 'doc';
  parent.forEach((child) => {
    let text = serializeBlock(child, opts);
    if (text !== '') {
      if (top) {
        const directive = alignDirective(child);
        if (directive) text = directive + '\n' + text;
      }
      parts.push(text);
    } else if (child.type.name === 'paragraph') {
      parts.push(text);
    }
  });
  return parts.join('\n\n');
}

export function serializeMarkdown(doc) {
  if (!doc) return '';
  return serializeChildren(doc);
}
