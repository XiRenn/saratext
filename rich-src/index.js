'use strict';

/**
 * SaraText rich mode - engine entry point
 *
 * Bundled by scripts/build-rich.js into src/vendor/rich.bundle.js and
 * exposed as `window.SaraRich`. The renderer's rich.js owns the DOM around
 * this module; everything here is document-model work and knows nothing
 * about the rest of the app.
 */

import { EditorState, TextSelection, NodeSelection } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { keymap } from 'prosemirror-keymap';
import { history, undoDepth, redoDepth } from 'prosemirror-history';
import { baseKeymap } from 'prosemirror-commands';
import { tableEditing, isInTable } from 'prosemirror-tables';

import { schema, safeHref } from './schema.js';
import { parseMarkdown } from './parse.js';
import { serializeMarkdown } from './serialize.js';
import { toPrintHTML } from './print.js';
import { toDocx } from './docx.js';
import { fromDocx } from './docx-import.js';
import { searchPlugin, searchKey, findDocMatches, buildSearchIndex } from './search.js';
import { richCommands, editorKeymap, setLink, toggleTaskAt, findAncestor } from './commands.js';

/**
 * Replace [from, to) with plain text. A newline inside a normal text block
 * becomes a hard break (so a multi-line replacement stays inside its
 * paragraph instead of injecting a raw "\n" into a text node); inside a
 * code block the newline is literal text, which is what code wants.
 */
function replaceInline(tr, from, to, text) {
  const raw = String(text == null ? '' : text);
  if (!/\n/.test(raw) || tr.doc.resolve(from).parent.type.name === 'code_block') {
    tr.insertText(raw, from, to);
    return;
  }
  const marks = tr.doc.resolve(from).marks();
  const nodes = [];
  raw.split(/\r?\n/).forEach((line, i) => {
    if (i) nodes.push(schema.nodes.hard_break.create(null, null, marks));
    if (line) nodes.push(schema.text(line, marks));
  });
  tr.replaceWith(from, to, nodes);
}

/* ------------------------------------------------------------------ *
 * State snapshot for the ribbon + status bar
 * ------------------------------------------------------------------ */

function getStateInfo(state) {
  const { $from, empty, from, to } = state.selection;

  const markActive = (name) => {
    if (empty) {
      const stored = state.storedMarks;
      if (stored) return stored.some((m) => m.type.name === name);
      return $from.marks().some((m) => m.type.name === name);
    }
    return state.doc.rangeHasMark(from, to, schema.marks[name]);
  };

  let block = 'paragraph';
  for (let d = $from.depth; d > 0; d--) {
    const n = $from.node(d);
    if (n.type.name === 'heading') { block = 'heading' + n.attrs.level; break; }
    if (n.type.name === 'code_block') { block = 'codeBlock'; break; }
  }

  const lists = { bullet: false, ordered: false, task: false };
  let quote = false;
  for (let d = $from.depth; d > 0; d--) {
    const n = $from.node(d);
    if (n.type.name === 'bullet_list') lists.bullet = true;
    if (n.type.name === 'ordered_list') lists.ordered = true;
    if (n.type.name === 'task_list') lists.task = true;
    if (n.type.name === 'blockquote') quote = true;
  }

  // Alignment: top-level paragraph/heading, or the table column the caret
  // sits in. Anything else (list item, quote, code) is not alignable.
  let align = null;
  let alignable = false;
  if (isInTable(state)) {
    const cell = findAncestor(state, 'table_cell') || findAncestor(state, 'table_header');
    if (cell) {
      align = cell.node.attrs.align || 'left';
      alignable = true;
    }
  } else if ($from.depth === 1) {
    const p = $from.parent;
    if (p.type.name === 'paragraph' || p.type.name === 'heading') {
      align = p.attrs.align || 'left';
      alignable = true;
    }
  }

  return {
    marks: {
      strong: markActive('strong'),
      em: markActive('em'),
      code: markActive('code'),
      strike: markActive('strike'),
      link: markActive('link'),
    },
    block,
    lists,
    quote,
    align,
    alignable,
    inTable: isInTable(state),
    canUndo: undoDepth(state) > 0,
    canRedo: redoDepth(state) > 0,
  };
}

/* ------------------------------------------------------------------ *
 * Editor factory
 * ------------------------------------------------------------------ */

/**
 * Node view for an inline image.
 *
 * Starts as the same labelled placeholder the schema's toDOM produces, then
 * swaps in a real <img> once the host's resolver (`images.load`) returns a
 * data: URI. A failed load keeps the placeholder with a `--missing` marker.
 * The resolver is optional: without one every image stays a placeholder,
 * which is what the print serializer and the .docx writer fall back to.
 */
function makeImageView(node, images) {
  const dom = document.createElement('span');
  dom.className = 'rich-img';
  dom.title = node.attrs.src || '';

  let dead = false;
  let seq = 0;

  function paintPlaceholder() {
    const label = document.createElement('span');
    label.className = 'rich-img__label';
    label.textContent = node.attrs.alt || node.attrs.src || 'image';
    dom.classList.remove('rich-img--ready');
    dom.replaceChildren(label);
  }

  function paintImage(info) {
    const img = document.createElement('img');
    img.className = 'rich-img__pic';
    img.src = info.url;
    img.alt = node.attrs.alt || '';
    img.draggable = false;
    if (node.attrs.title) img.title = node.attrs.title;
    dom.classList.remove('rich-img--missing');
    dom.classList.add('rich-img--ready');
    dom.replaceChildren(img);
  }

  function load() {
    const src = node.attrs.src;
    const token = ++seq;
    if (!src || !images || typeof images.load !== 'function') {
      dom.classList.add('rich-img--missing');
      return;
    }
    Promise.resolve()
      .then(() => images.load(src))
      .then((info) => {
        if (dead || token !== seq) return;
        if (info && info.url) paintImage(info);
        else { paintPlaceholder(); dom.classList.add('rich-img--missing'); }
      })
      .catch(() => {
        if (dead || token !== seq) return;
        paintPlaceholder();
        dom.classList.add('rich-img--missing');
      });
  }

  paintPlaceholder();
  load();

  let off = null;
  if (images && typeof images.subscribe === 'function') {
    off = images.subscribe(() => { if (!dead) load(); });
  }

  return {
    dom,
    update(next) {
      return next.sameMarkup(node);
    },
    ignoreMutation() { return true; },
    destroy() {
      dead = true;
      if (typeof off === 'function') off();
    },
  };
}

/**
 * @param {object}   opts
 * @param {Element}  opts.mount    element that ProseMirror replaces with its editable
 * @param {string}   opts.markdown initial document
 * @param {Function} [opts.onChange] doc changed
 * @param {Function} [opts.onState]  selection or document changed
 * @param {Function} [opts.onLink]   Ctrl+click on a link
 * @param {{load: Function, subscribe?: Function}} [opts.images] image resolver
 */
export function createEditor({ mount, markdown = '', onChange, onState, onLink, images } = {}) {
  const doc = parseMarkdown(markdown);
  let view = null;

  const plugins = [
    history(),
    tableEditing(),
    searchPlugin(),
    keymap(editorKeymap),
    keymap(baseKeymap),
  ];

  const state = EditorState.create({ doc, plugins });

  const dispatchTransaction = (tr) => {
    const next = view.state.apply(tr);
    view.updateState(next);
    if (tr.docChanged && onChange) onChange();
    if (onState) onState(getStateInfo(next));
  };

  view = new EditorView(mount, {
    state,
    dispatchTransaction,
    nodeViews: {
      image: (node) => makeImageView(node, images),
    },
    attributes: { class: 'richDoc', spellcheck: 'false' },
    handleClickOn(v, pos, node, _nodePos, event) {
      if (!(event.ctrlKey || event.metaKey)) return false;
      const $pos = v.state.doc.resolve(pos);
      const link = $pos.marks().find((m) => m.type.name === 'link')
        || (node.marks || []).find((m) => m.type.name === 'link');
      if (link && onLink) {
        onLink(link.attrs.href);
        return true;
      }
      return false;
    },
  });

  const api = {
    view,

    getMarkdown() {
      return serializeMarkdown(view.state.doc);
    },

    getStats() {
      const text = view.state.doc.textBetween(0, view.state.doc.content.size, '\n', ' ');
      const words = (text.match(/\S+/g) || []).length;
      const chars = text.replace(/\n/g, '').length;
      return { words, chars };
    },

    getStateInfo() {
      return getStateInfo(view.state);
    },

    getSelectedText() {
      const { from, to } = view.state.selection;
      return view.state.doc.textBetween(from, to, '\n');
    },

    hasSelection() {
      return !view.state.selection.empty;
    },

    /** Run a named rich command. Returns true when it changed something. */
    run(name, arg) {
      if (name === 'link') return setLink(view, arg && arg.href, arg && arg.text);
      if (name === 'toggleTask') return toggleTaskAt(view, arg);
      const fn = richCommands[name];
      if (!fn) return false;
      let ok = false;
      try {
        ok = fn(view.state, view.dispatch, view, arg);
      } catch (err) {
        console.error('[saratext] rich command failed:', name, err);
        ok = false;
      }
      return Boolean(ok);
    },

    /** Flip the checkbox of the task item that owns the given <li>. */
    toggleTaskAt(li) {
      if (!li) return false;
      try {
        const pos = view.posAtDOM(li, 0);
        const $pos = view.state.doc.resolve(pos);
        for (let d = $pos.depth; d > 0; d--) {
          if ($pos.node(d).type.name === 'task_item') {
            return toggleTaskAt(view, $pos.before(d));
          }
        }
      } catch (err) {
        console.error('[saratext] task toggle failed:', err);
      }
      return false;
    },

    /**
     * Insert an image at the caret (or replace a selected image) and select
     * the new node, so it can be deleted or replaced immediately.
     */
    insertImage({ src, alt = '', title = null } = {}) {
      if (!src) return false;
      const image = schema.nodes.image.create({ src, alt, title });
      const sel = view.state.selection;
      let tr = view.state.tr;
      let pos;

      if (sel instanceof NodeSelection && sel.node.type.name === 'image') {
        // Keep the selected image and add the new one beside it. Replacing
        // here would silently swallow the previous image when a second one
        // is picked or dropped straight after the first.
        pos = sel.to;
        tr = tr.insert(pos, image);
      } else if (sel.$from.parent.isTextblock) {
        pos = sel.from;
        tr = tr.replaceSelectionWith(image);
      } else if (sel.$from.depth >= 1) {
        // Selection sits between blocks: add a paragraph holding the image
        // after the current top-level block.
        const after = sel.$from.after(1);
        pos = after + 1;
        tr = tr.insert(after, schema.nodes.paragraph.create(null, image));
      } else {
        return false;
      }

      try {
        view.dispatch(tr.setSelection(NodeSelection.create(tr.doc, pos)).scrollIntoView());
        return true;
      } catch (err) {
        return false;
      }
    },

    insertText(text) {
      if (!text) return;
      const raw = String(text);
      if (!/\n/.test(raw)) {
        view.dispatch(view.state.tr.insertText(raw));
        return;
      }
      // Pasted multi-line text becomes hard breaks inside the current
      // block rather than literal newlines in a text node.
      const nodes = [];
      raw.split(/\r?\n/).forEach((line, i) => {
        if (i) nodes.push(schema.nodes.hard_break.create());
        if (line) nodes.push(schema.text(line));
      });
      const { from, to } = view.state.selection;
      view.dispatch(view.state.tr.replaceWith(from, to, nodes));
    },

    deleteSelection() {
      if (view.state.selection.empty) return;
      view.dispatch(view.state.tr.deleteSelection());
    },

    setSelection(from, to = from) {
      const max = view.state.doc.content.size;
      const a = Math.max(0, Math.min(from, max));
      const b = Math.max(0, Math.min(to, max));
      try {
        view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, a, b)).scrollIntoView());
      } catch (err) {
        /* position not text-selectable */
      }
    },

    /* -- search ---------------------------------------------------- */

    /** Find every occurrence of `query`; matches carry document positions. */
    search(query, opts) {
      return findDocMatches(view.state.doc, query, opts || {});
    },

    /**
     * Paint match highlights. `query`/`opts` are remembered by the plugin
     * so the highlights follow edits until the search is cleared.
     */
    setSearch(matches, current, query, opts) {
      view.dispatch(view.state.tr.setMeta(searchKey, {
        matches: matches || [],
        current: typeof current === 'number' ? current : -1,
        query: query || '',
        opts: opts || null,
      }));
    },

    clearSearch() {
      const s = searchKey.getState(view.state);
      if (!s || (!s.matches.length && !s.query)) return;
      view.dispatch(view.state.tr.setMeta(searchKey, { matches: [], current: -1, query: '', opts: null }));
    },

    /** Replace one document range with plain text. */
    replaceRange(from, to, text) {
      const tr = view.state.tr;
      replaceInline(tr, from, to, text);
      view.dispatch(tr);
    },

    /**
     * Replace several non-overlapping ranges in one transaction (a single
     * undo step). Applied bottom-up so earlier positions stay valid.
     */
    replaceMany(replacements) {
      if (!replacements || !replacements.length) return 0;
      const tr = view.state.tr;
      const ordered = replacements.slice().sort((a, b) => b.start - a.start);
      let applied = 0;
      for (const r of ordered) {
        try {
          replaceInline(tr, r.start, r.end, r.text);
          applied++;
        } catch (err) {
          /* range no longer valid - skip it */
        }
      }
      if (applied) view.dispatch(tr);
      return applied;
    },

    /** Current selection as offsets + text (find bar seeding). */
    selectionRange() {
      const { from, to } = view.state.selection;
      return { start: from, end: to, text: view.state.doc.textBetween(from, to, '\n') };
    },

    /** Index of the match containing or following the caret. */
    matchIndexAtCaret(matches, preferAfter = false) {
      if (!matches || !matches.length) return -1;
      const sel = view.state.selection;
      const probe = preferAfter ? sel.to : sel.from;
      for (let i = 0; i < matches.length; i++) {
        if (matches[i].start <= probe && probe <= matches[i].end) return i;
      }
      for (let i = 0; i < matches.length; i++) {
        if (matches[i].start >= probe) return i;
      }
      return 0;
    },

    focus() {
      view.focus();
    },

    destroy() {
      try { view.destroy(); } catch (err) { /* already gone */ }
    },
  };

  if (onState) onState(getStateInfo(state));
  return api;
}

/* ------------------------------------------------------------------ *
 * Public surface (window.SaraRich)
 * ------------------------------------------------------------------ */

export {
  schema,
  safeHref,
  parseMarkdown,
  serializeMarkdown,
  toPrintHTML,
  toDocx,
  fromDocx,
  getStateInfo,
  findDocMatches,
  buildSearchIndex,
};
