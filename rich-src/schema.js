'use strict';

/**
 * SaraText rich mode - ProseMirror schema
 *
 * The schema is deliberately the mirror image of what `markdown.js` renders:
 * headings, paragraphs, quotes, fenced code, bullet/ordered/task lists, GFM
 * tables, rules, links, emphasis, strikethrough, inline code and image
 * placeholders. Nothing here can express something markdown cannot, which is
 * what keeps the round trip lossless.
 *
 * Alignment is the one feature markdown proper has no syntax for. It is
 * carried in-band: a paragraph or heading stores `align` and serializes as a
 * `<!-- align: center -->` comment line in front of it, and table cells use
 * GFM's own `:---` / `:---:` / `---:` column alignment.
 */

import { Schema } from 'prosemirror-model';
import { tableNodes } from 'prosemirror-tables';

/**
 * Alignment helpers.
 *
 * `normAlign` is for paragraphs/headings: left is the default, so it is
 * stored as `null` and never written to markdown. `cellAlign` is for table
 * cells: GFM has an explicit `:---` spelling for left, which has to survive
 * a round trip, so left is kept distinct from "no alignment".
 */
function normAlign(value) {
  const v = String(value == null ? '' : value).trim().toLowerCase();
  return v === 'center' || v === 'right' || v === 'justify' ? v : null;
}

function cellAlign(value) {
  const v = String(value == null ? '' : value).trim().toLowerCase();
  return v === 'left' || v === 'center' || v === 'right' ? v : null;
}

const table = tableNodes({
  tableGroup: 'block',
  cellContent: 'paragraph+',
  cellAttributes: {
    align: {
      default: null,
      getFromDOM: (dom) => cellAlign(dom.style && dom.style.textAlign),
      setDOMAttr: (value, attrs) => {
        const align = cellAlign(value);
        if (align) attrs.style = 'text-align: ' + align;
      },
    },
  },
});

/** Reject URLs that could execute when a document is exported or previewed. */
function safeHref(href) {
  const url = String(href == null ? '' : href).trim();
  if (!url) return null;
  if (/^(?:javascript|data|vbscript|file):/i.test(url)) return null;
  return url;
}

export const schema = new Schema({
  nodes: {
    doc: {
      content: 'block+',
      toDOM() { return ['div', { class: 'richDoc' }, 0]; },
    },

    paragraph: {
      group: 'block',
      content: 'inline*',
      attrs: { align: { default: null } },
      parseDOM: [{
        tag: 'p',
        getAttrs: (dom) => ({ align: normAlign(dom.style && dom.style.textAlign) }),
      }],
      toDOM(node) {
        const align = normAlign(node.attrs.align);
        return align ? ['p', { style: 'text-align: ' + align }, 0] : ['p', 0];
      },
    },

    heading: {
      group: 'block',
      content: 'inline*',
      defining: true,
      attrs: {
        level: { default: 1 },
        align: { default: null },
      },
      parseDOM: [1, 2, 3, 4, 5, 6].map((level) => ({
        tag: 'h' + level,
        getAttrs: (dom) => ({ level, align: normAlign(dom.style && dom.style.textAlign) }),
      })),
      toDOM(node) {
        const align = normAlign(node.attrs.align);
        const tag = 'h' + node.attrs.level;
        return align ? [tag, { style: 'text-align: ' + align }, 0] : [tag, 0];
      },
    },

    blockquote: {
      group: 'block',
      content: 'block+',
      defining: true,
      parseDOM: [{ tag: 'blockquote' }],
      toDOM() { return ['blockquote', 0]; },
    },

    code_block: {
      group: 'block',
      content: 'text*',
      marks: '',
      code: true,
      defining: true,
      attrs: { language: { default: '' } },
      parseDOM: [{ tag: 'pre', preserveWhitespace: 'full' }],
      toDOM(node) {
        const cls = node.attrs.language ? 'language-' + node.attrs.language : null;
        return ['pre', ['code', cls ? { class: cls } : {}, 0]];
      },
    },

    horizontal_rule: {
      group: 'block',
      parseDOM: [{ tag: 'hr' }],
      toDOM() { return ['hr']; },
    },

    bullet_list: {
      group: 'block',
      content: '(list_item | task_item)+',
      parseDOM: [{ tag: 'ul' }],
      toDOM() { return ['ul', 0]; },
    },

    ordered_list: {
      group: 'block',
      content: 'list_item+',
      attrs: { start: { default: 1 } },
      parseDOM: [{
        tag: 'ol',
        getAttrs: (dom) => ({ start: dom.hasAttribute('start') ? Number(dom.getAttribute('start')) || 1 : 1 }),
      }],
      toDOM(node) {
        return node.attrs.start === 1 ? ['ol', 0] : ['ol', { start: node.attrs.start }, 0];
      },
    },

    list_item: {
      content: 'paragraph block*',
      defining: true,
      parseDOM: [{ tag: 'li' }],
      toDOM() { return ['li', 0]; },
    },

    task_list: {
      group: 'block',
      content: 'task_item+',
      parseDOM: [{ tag: 'ul[data-task-list]' }],
      toDOM() { return ['ul', { class: 'rich-tasks', 'data-task-list': 'true' }, 0]; },
    },

    task_item: {
      content: 'paragraph block*',
      defining: true,
      attrs: { checked: { default: false } },
      parseDOM: [{
        tag: 'li[data-checked]',
        getAttrs: (dom) => ({ checked: dom.getAttribute('data-checked') === 'true' }),
      }],
      toDOM(node) {
        return [
          'li',
          {
            class: 'rich-task' + (node.attrs.checked ? ' rich-task--done' : ''),
            'data-checked': String(node.attrs.checked),
          },
          ['span', { class: 'rich-task__box', contenteditable: 'false' }],
          ['div', { class: 'rich-task__body' }, 0],
        ];
      },
    },

    ...table,

    text: { group: 'inline' },

    hard_break: {
      inline: true,
      group: 'inline',
      selectable: false,
      parseDOM: [{ tag: 'br' }],
      toDOM() { return ['br']; },
    },

    /**
     * Images are atoms that round-trip their source untouched. The schema's
     * toDOM (used by print fallback paths) renders the placeholder label;
     * the editor's node view and the print/.docx exporters swap in the real
     * picture once the host resolves the source to a data: URI.
     */
    image: {
      inline: true,
      group: 'inline',
      atom: true,
      draggable: true,
      attrs: {
        src: { default: '' },
        alt: { default: '' },
        title: { default: null },
      },
      parseDOM: [{
        tag: 'img[src]',
        getAttrs: (dom) => ({
          src: dom.getAttribute('src') || '',
          alt: dom.getAttribute('alt') || '',
          title: dom.getAttribute('title'),
        }),
      }],
      toDOM(node) {
        return [
          'span',
          { class: 'rich-img', title: node.attrs.src || '' },
          ['span', { class: 'rich-img__label' }, node.attrs.alt || node.attrs.src || 'image'],
        ];
      },
    },
  },

  marks: {
    link: {
      attrs: {
        href: { default: '' },
        title: { default: null },
      },
      inclusive: false,
      parseDOM: [{
        tag: 'a[href]',
        getAttrs: (dom) => ({ href: dom.getAttribute('href') || '', title: dom.getAttribute('title') }),
      }],
      toDOM(node) {
        const href = safeHref(node.attrs.href);
        if (!href) return ['span', 0];
        return ['a', {
          href,
          title: node.attrs.title || null,
          rel: 'noopener noreferrer',
          target: '_blank',
        }, 0];
      },
    },

    strong: {
      parseDOM: [{ tag: 'strong' }, { tag: 'b' }],
      toDOM() { return ['strong', 0]; },
    },

    em: {
      parseDOM: [{ tag: 'em' }, { tag: 'i' }],
      toDOM() { return ['em', 0]; },
    },

    strike: {
      parseDOM: [{ tag: 's' }, { tag: 'del' }],
      toDOM() { return ['s', 0]; },
    },

    code: {
      code: true,
      excludes: 'em strong strike',
      parseDOM: [{ tag: 'code' }],
      toDOM() { return ['code', 0]; },
    },
  },
});

export { safeHref, normAlign, cellAlign };
