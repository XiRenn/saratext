'use strict';

/**
 * SaraText rich mode - markdown -> ProseMirror document
 *
 * markdown-it does the block/inline tokenising (CommonMark + GFM tables);
 * this file maps its token stream onto the rich schema. Two markdown-only
 * conventions need help:
 *
 *   - task list items: `- [ ] foo` / `- [x] foo`. markdown-it parses these
 *     as ordinary list items whose first inline token starts with the
 *     checkbox text, so a pre-pass lifts that prefix into a task_item node
 *     and turns the enclosing list into a task_list.
 *   - raw HTML: markdown-it runs with `html: false`, so tags arrive as
 *     plain text. Nothing in a document can become markup.
 */

import MarkdownIt from 'markdown-it';
import { schema, safeHref } from './schema.js';

const md = new MarkdownIt({
  html: false,
  linkify: false,
  typographer: false,
  breaks: false,
});

const TASK_RE = /^\[([ xX])\]\s+/;

/* ------------------------------------------------------------------ *
 * Task list pre-pass
 * ------------------------------------------------------------------ */

function preprocessTasks(tokens) {
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.type !== 'list_item_open') continue;

    // The checkbox prefix, when present, is always in the item's first
    // inline token - before any nested list opens.
    for (let j = i + 1; j < tokens.length; j++) {
      const t = tokens[j];
      if (t.type === 'list_item_open') break;
      if (t.type !== 'inline') continue;

      const m = TASK_RE.exec(t.content);
      if (m) {
        tok.meta = Object.assign({}, tok.meta, { task: true, checked: m[1] !== ' ' });
        t.content = t.content.slice(m[0].length);
        if (t.children && t.children.length) {
          const first = t.children[0];
          if (first.type === 'text' && first.content.startsWith(m[0])) {
            first.content = first.content.slice(m[0].length);
          }
        }
      }
      break;
    }
  }
}

/* ------------------------------------------------------------------ *
 * Inline tokens
 * ------------------------------------------------------------------ */

function buildInline(inlineToken) {
  const children = (inlineToken && inlineToken.children) || [];
  const nodes = [];
  /** @type {Array<{name:string, mark:object|null}>} */
  const markStack = [];

  const currentMarks = () => markStack.map((e) => e.mark).filter(Boolean);
  const pushText = (text) => {
    if (text) nodes.push(schema.text(text, currentMarks()));
  };
  const open = (name, mark) => markStack.push({ name, mark });
  const close = (name) => {
    for (let i = markStack.length - 1; i >= 0; i--) {
      if (markStack[i].name === name) { markStack.splice(i, 1); return; }
    }
  };

  for (const tok of children) {
    switch (tok.type) {
      case 'text':
        pushText(tok.content);
        break;
      case 'code_inline':
        nodes.push(schema.text(tok.content, [...currentMarks(), schema.marks.code.create()]));
        break;
      case 'strong_open': open('strong', schema.marks.strong.create()); break;
      case 'strong_close': close('strong'); break;
      case 'em_open': open('em', schema.marks.em.create()); break;
      case 'em_close': close('em'); break;
      case 's_open': open('strike', schema.marks.strike.create()); break;
      case 's_close': close('strike'); break;
      case 'link_open': {
        const href = safeHref(tok.attrGet('href'));
        const title = tok.attrGet('title') || null;
        open('link', href ? schema.marks.link.create({ href, title }) : null);
        break;
      }
      case 'link_close': close('link'); break;
      case 'softbreak':
        pushText(' ');
        break;
      case 'hardbreak':
        nodes.push(schema.nodes.hard_break.create());
        break;
      case 'image':
        nodes.push(schema.nodes.image.create({
          src: tok.attrGet('src') || '',
          alt: tok.content || '',
          title: tok.attrGet('title') || null,
        }));
        break;
      default:
        // html_inline / html_block never occur with html:false; anything
        // else unknown is dropped rather than trusted.
        break;
    }
  }

  return nodes;
}

/* ------------------------------------------------------------------ *
 * Block tokens
 * ------------------------------------------------------------------ */

/** Index of the matching close token for the open token at `start`. */
function findClose(tokens, start, openType, closeType) {
  let depth = 0;
  for (let i = start; i < tokens.length; i++) {
    if (tokens[i].type === openType) depth++;
    else if (tokens[i].type === closeType) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return tokens.length - 1;
}

/** Index of the close token that ends the current single block. */
function skipTo(tokens, start, closeType) {
  for (let i = start + 1; i < tokens.length; i++) {
    if (tokens[i].type === closeType) return i + 1;
  }
  return tokens.length;
}

function buildTable(tokens, start, end) {
  const rows = [];
  let i = start;
  while (i < end) {
    const t = tokens[i];
    if (t.type !== 'tr_open') { i++; continue; }
    const rowClose = findClose(tokens, i, 'tr_open', 'tr_close');
    const cells = [];
    let j = i + 1;
    while (j < rowClose) {
      const c = tokens[j];
      if (c.type === 'th_open' || c.type === 'td_open') {
        const cellType = c.type === 'th_open' ? 'table_header' : 'table_cell';
        const inline = tokens[j + 1];
        const content = inline && inline.type === 'inline' ? buildInline(inline) : [];
        cells.push(schema.nodes[cellType].create(null, [schema.nodes.paragraph.create(null, content)]));
        j += 3; // open, inline, close
      } else {
        j++;
      }
    }
    if (cells.length) rows.push(schema.nodes.table_row.create(null, cells));
    i = rowClose + 1;
  }
  if (!rows.length) return null;
  return schema.nodes.table.create(null, rows);
}

function buildBlocks(tokens, start, end) {
  const blocks = [];
  let i = start;

  while (i < end) {
    const t = tokens[i];

    if (t.type === 'heading_open') {
      const level = Number(t.tag.slice(1)) || 1;
      const inline = tokens[i + 1];
      blocks.push(schema.nodes.heading.create(
        { level },
        inline && inline.type === 'inline' ? buildInline(inline) : []
      ));
      i = skipTo(tokens, i, 'heading_close');
      continue;
    }

    if (t.type === 'paragraph_open') {
      const inline = tokens[i + 1];
      blocks.push(schema.nodes.paragraph.create(
        null,
        inline && inline.type === 'inline' ? buildInline(inline) : []
      ));
      i = skipTo(tokens, i, 'paragraph_close');
      continue;
    }

    if (t.type === 'blockquote_open') {
      const close = findClose(tokens, i, 'blockquote_open', 'blockquote_close');
      const inner = buildBlocks(tokens, i + 1, close);
      blocks.push(schema.nodes.blockquote.create(null, inner.length ? inner : [schema.nodes.paragraph.create()]));
      i = close + 1;
      continue;
    }

    if (t.type === 'bullet_list_open' || t.type === 'ordered_list_open') {
      const isOrdered = t.type === 'ordered_list_open';
      const closeType = isOrdered ? 'ordered_list_close' : 'bullet_list_close';
      const close = findClose(tokens, i, t.type, closeType);
      const items = [];
      let hasTask = false;
      let hasPlain = false;
      let j = i + 1;

      while (j < close) {
        const it = tokens[j];
        if (it.type !== 'list_item_open') { j++; continue; }
        const itemClose = findClose(tokens, j, 'list_item_open', 'list_item_close');
        const content = buildBlocks(tokens, j + 1, itemClose);
        const body = content.length ? content : [schema.nodes.paragraph.create()];
        if (it.meta && it.meta.task) {
          hasTask = true;
          items.push(schema.nodes.task_item.create({ checked: Boolean(it.meta.checked) }, body));
        } else {
          hasPlain = true;
          items.push(schema.nodes.list_item.create(null, body));
        }
        j = itemClose + 1;
      }

      if (isOrdered) {
        const start = Number(t.attrGet('start')) || 1;
        blocks.push(schema.nodes.ordered_list.create({ start }, items));
      } else if (hasTask && !hasPlain) {
        blocks.push(schema.nodes.task_list.create(null, items));
      } else {
        // A mixed list keeps its plain items and task items side by side -
        // bullet_list accepts both, so the checkbox text never leaks.
        blocks.push(schema.nodes.bullet_list.create(null, items));
      }
      i = close + 1;
      continue;
    }

    if (t.type === 'fence' || t.type === 'code_block') {
      const info = String(t.info || '').trim().split(/\s+/)[0] || '';
      let content = t.content || '';
      if (content.endsWith('\n')) content = content.slice(0, -1);
      blocks.push(schema.nodes.code_block.create(
        { language: info },
        content ? schema.text(content) : null
      ));
      i++;
      continue;
    }

    if (t.type === 'hr') {
      blocks.push(schema.nodes.horizontal_rule.create());
      i++;
      continue;
    }

    if (t.type === 'table_open') {
      const close = findClose(tokens, i, 'table_open', 'table_close');
      const table = buildTable(tokens, i + 1, close);
      blocks.push(table || schema.nodes.paragraph.create());
      i = close + 1;
      continue;
    }

    i++;
  }

  return blocks;
}

/* ------------------------------------------------------------------ *
 * Public
 * ------------------------------------------------------------------ */

function plainFallback(src) {
  const lines = src.split('\n');
  const blocks = lines.map((line) => schema.nodes.paragraph.create(
    null,
    line ? [schema.text(line)] : []
  ));
  return blocks.length ? blocks : [schema.nodes.paragraph.create()];
}

export function parseMarkdown(text) {
  const src = String(text == null ? '' : text).replace(/\r\n?/g, '\n');
  let blocks = [];

  if (src.trim()) {
    try {
      const tokens = md.parse(src, {});
      preprocessTasks(tokens);
      blocks = buildBlocks(tokens, 0, tokens.length);
    } catch (err) {
      blocks = [];
    }
    if (!blocks.length) blocks = plainFallback(src);
  }

  if (!blocks.length) blocks = [schema.nodes.paragraph.create()];
  return schema.nodes.doc.create(null, blocks);
}
