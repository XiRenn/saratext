'use strict';

/**
 * SaraText rich mode - ProseMirror schema
 *
 * The schema is deliberately the mirror image of what `markdown.js` renders:
 * headings, paragraphs, quotes, fenced code, bullet/ordered/task lists, GFM
 * tables, rules, links, emphasis, strikethrough, inline code and image
 * placeholders. Nothing here can express something markdown cannot, which is
 * what keeps the round trip lossless.
 */

import { Schema } from 'prosemirror-model';
import { tableNodes } from 'prosemirror-tables';

const table = tableNodes({
  tableGroup: 'block',
  cellContent: 'paragraph+',
  cellAttributes: {},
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
      parseDOM: [{ tag: 'p' }],
      toDOM() { return ['p', 0]; },
    },

    heading: {
      group: 'block',
      content: 'inline*',
      defining: true,
      attrs: { level: { default: 1 } },
      parseDOM: [1, 2, 3, 4, 5, 6].map((level) => ({ tag: 'h' + level, attrs: { level } })),
      toDOM(node) { return ['h' + node.attrs.level, 0]; },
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
     * Images stay placeholders in rich mode too: the page CSP only allows
     * `img-src 'self' data:`, so a document-relative image cannot load yet.
     * The node round-trips its source untouched.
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

export { safeHref };
