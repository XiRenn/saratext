'use strict';

/**
 * SaraText rich mode - print / PDF HTML
 *
 * Builds a self-contained HTML page for the main process to render into
 * a PDF. It is always light ("paper") regardless of the app theme, and the
 * document is rendered through the same ProseMirror schema the editor uses,
 * so what gets printed is the formatted document, not raw markdown.
 */

import { DOMSerializer } from 'prosemirror-model';
import { schema } from './schema.js';
import { parseMarkdown } from './parse.js';

function escapeHTML(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const PRINT_CSS = `
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: #ffffff; color: #111111; }
  body { font-family: var(--print-font, Georgia, Cambria, "Times New Roman", serif); font-size: var(--print-size, 16px); line-height: 1.65; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .richDoc > :first-child { margin-top: 0; }
  .richDoc > :last-child { margin-bottom: 0; }
  h1, h2, h3, h4, h5, h6 { margin: 1.4em 0 0.55em; font-weight: 600; line-height: 1.25; }
  h1 { font-size: 1.9em; }
  h2 { font-size: 1.5em; }
  h3 { font-size: 1.25em; }
  h4, h5, h6 { font-size: 1.05em; }
  p { margin: 0 0 0.8em; }
  ul, ol { margin: 0 0 0.8em; padding-left: 1.6em; }
  li { margin: 0.15em 0; }
  li > p { margin: 0 0 0.3em; }
  blockquote { margin: 0 0 0.9em; padding: 0.1em 0 0.1em 1em; border-left: 3px solid #c8ccd4; color: #444444; }
  pre { margin: 0 0 0.9em; padding: 10px 12px; background: #f4f5f7; border: 1px solid #e1e4ea; border-radius: 4px; font-family: Consolas, "Courier New", monospace; font-size: 0.86em; line-height: 1.5; white-space: pre-wrap; word-break: break-word; }
  code { font-family: Consolas, "Courier New", monospace; font-size: 0.88em; background: #f1f2f5; padding: 0.1em 0.3em; border-radius: 3px; }
  pre code { background: none; padding: 0; font-size: 1em; }
  hr { margin: 1.4em 0; border: 0; border-top: 1px solid #cfd3db; }
  a { color: #1f4fbf; text-decoration: underline; }
  table { width: 100%; margin: 0 0 0.9em; border-collapse: collapse; font-size: 0.92em; }
  th, td { padding: 6px 10px; border: 1px solid #c3c8d2; text-align: left; vertical-align: top; }
  th { background: #f2f4f8; font-weight: 600; }
  .rich-tasks { list-style: none; padding-left: 0.2em; }
  .rich-task { display: flex; gap: 0.55em; align-items: flex-start; }
  .rich-task__body { flex: 1 1 auto; }
  .rich-task__box { flex: 0 0 auto; display: inline-block; width: 0.95em; height: 0.95em; margin-top: 0.35em; border: 1.5px solid #7a8291; border-radius: 2px; text-align: center; line-height: 0.8em; font-size: 0.9em; }
  .rich-task--done .rich-task__box { background: #2f6fd6; border-color: #2f6fd6; }
  .rich-task--done .rich-task__box::after { content: "\\2713"; color: #ffffff; font-weight: 700; }
  .rich-task--done .rich-task__body p { color: #6b7280; text-decoration: line-through; }
  .rich-img { display: inline-block; padding: 1px 6px; border: 1px dashed #9aa1b0; border-radius: 4px; color: #6b7280; font-size: 0.9em; }
  .rich-img__pic { max-width: 100%; height: auto; vertical-align: bottom; }
  img { max-width: 100%; height: auto; }
  @page { size: A4; }
`;

/**
 * @param {string} markdown
 * @param {object} [opts]
 * @param {Object<string, {url: string}>} [opts.images] resolved images keyed
 *   by markdown src; unresolved sources stay labelled placeholders.
 */
export function toPrintHTML(markdown, opts = {}) {
  const doc = parseMarkdown(markdown);
  const images = opts.images || {};
  const container = document.createElement('div');
  // Same schema serializer as before, with the image node overridden so a
  // resolved source is embedded as a data: URI and anything else keeps the
  // placeholder label.
  const base = DOMSerializer.fromSchema(schema);
  const serializer = new DOMSerializer({
    ...base.nodes,
    image(node) {
      const src = node.attrs.src || '';
      const alt = node.attrs.alt || '';
      const info = images[src];
      if (info && info.url) {
        const attrs = { src: info.url, alt, class: 'rich-img__pic' };
        if (node.attrs.title) attrs.title = node.attrs.title;
        return ['img', attrs];
      }
      return ['span', { class: 'rich-img' }, ['span', { class: 'rich-img__label' }, alt || src || 'image']];
    },
  }, base.marks);
  container.appendChild(serializer.serializeFragment(doc.content));

  const family = opts.fontFamily
    ? `"${String(opts.fontFamily).replace(/"/g, '')}", Georgia, "Times New Roman", serif`
    : 'Georgia, Cambria, "Times New Roman", serif';
  const size = Number(opts.fontSize) > 0 ? Number(opts.fontSize) : 16;
  const title = escapeHTML(opts.title || 'Document');

  return [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    `<title>${title}</title>`,
    `<style>${PRINT_CSS}</style>`,
    '</head>',
    `<body style="--print-font: ${family.replace(/"/g, '&quot;')}; --print-size: ${size}px;">`,
    container.innerHTML,
    '</body>',
    '</html>',
  ].join('\n');
}
