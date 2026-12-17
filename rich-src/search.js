'use strict';

/**
 * SaraText rich mode - in-document search
 *
 * ProseMirror stores text in separate nodes, so a query is matched against
 * a flat projection of the document first and then mapped back to document
 * positions. `buildSearchIndex` walks the doc once and records, for every
 * character of the flat text, the document position it came from. Block
 * boundaries become separator slots that a match may not touch, which keeps
 * a match from spanning two paragraphs; hard breaks and image placeholders
 * are blocked the same way. Newlines that are real text (inside a code
 * block) stay searchable.
 *
 * Matches are highlighted with inline decorations owned by `searchPlugin`:
 * the document itself is never modified, so opening the find bar never
 * dirties the buffer.
 */

import { Plugin, PluginKey } from 'prosemirror-state';
import { Decoration, DecorationSet } from 'prosemirror-view';

const BLOCK_SEP = '\n';
const ATOM = '\uFFFC';   // placeholder for hard breaks / images: not searchable

export const searchKey = new PluginKey('saratextSearch');

const isBoundary = (text, i) => i < 0 || i >= text.length || !/[\w$]/.test(text[i]);

/**
 * Flat text projection of the document.
 *
 * @returns {{flat: string, posAt: number[], blocked: boolean[]}}
 *   `posAt[i]` is the document position of flat character `i`;
 *   `blocked[i]` is true for separator / placeholder slots.
 */
export function buildSearchIndex(doc) {
  let flat = '';
  const posAt = [];
  const blocked = [];

  const addSeparator = () => {
    flat += BLOCK_SEP;
    posAt.push(-1);
    blocked.push(true);
  };

  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    if (flat.length) addSeparator();
    node.forEach((child, offset) => {
      const childPos = pos + 1 + offset;
      if (child.isText) {
        const text = child.text;
        for (let i = 0; i < text.length; i++) {
          flat += text[i];
          posAt.push(childPos + i);
          blocked.push(false);
        }
      } else {
        flat += ATOM;
        posAt.push(childPos);
        blocked.push(true);
      }
    });
    return false;   // inline content is already handled
  });

  return { flat, posAt, blocked };
}

/** Same matching contract as the textarea engine (editor.js `findMatches`). */
function matchFlat(flat, query, { matchCase = false, wholeWord = false, regex = false } = {}) {
  if (!query) return [];
  const results = [];

  if (regex) {
    let re;
    try {
      re = new RegExp(query, matchCase ? 'g' : 'gi');
    } catch (err) {
      return [];   // an in-progress pattern is not an error worth showing
    }
    let m;
    let guard = 0;
    while ((m = re.exec(flat)) !== null) {
      if (m[0].length === 0) { re.lastIndex++; continue; }   // avoid infinite loop
      results.push({ start: m.index, end: m.index + m[0].length, text: m[0], groups: m.slice(1) });
      if (++guard > 20000) break;
    }
    return results;
  }

  const haystack = matchCase ? flat : flat.toLowerCase();
  const needle = matchCase ? query : query.toLowerCase();
  let idx = 0;
  while (idx <= haystack.length - needle.length) {
    const found = haystack.indexOf(needle, idx);
    if (found === -1) break;
    const end = found + needle.length;
    if (!wholeWord || (isBoundary(flat, found - 1) && isBoundary(flat, end))) {
      results.push({ start: found, end, text: flat.slice(found, end) });
    }
    idx = found + Math.max(1, needle.length);
  }
  return results;
}

/**
 * Every occurrence of `query` in `doc`, as document positions.
 *
 * @returns {Array<{start:number,end:number,text:string,groups?:string[]}>}
 */
export function findDocMatches(doc, query, opts = {}) {
  const index = buildSearchIndex(doc);
  const raw = matchFlat(index.flat, query, opts);
  const out = [];

  for (const m of raw) {
    let clean = true;
    for (let i = m.start; i < m.end; i++) {
      if (index.blocked[i]) { clean = false; break; }
    }
    if (!clean) continue;
    const start = index.posAt[m.start];
    const end = index.posAt[m.end - 1] + 1;
    if (start < 0 || end <= start) continue;
    const match = { start, end, text: m.text };
    if (m.groups) match.groups = m.groups;
    out.push(match);
  }
  return out;
}

function buildDecorations(doc, matches, current) {
  const size = doc.content.size;
  const decos = [];
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const from = Math.max(0, Math.min(m.start, size));
    const to = Math.max(0, Math.min(m.end, size));
    if (to <= from) continue;
    decos.push(Decoration.inline(from, to, {
      class: i === current ? 'rich-match rich-match--current' : 'rich-match',
    }));
  }
  return decos.length ? DecorationSet.create(doc, decos) : DecorationSet.empty;
}

/**
 * Keeps match highlights glued to the text. `setSearch` stores the query
 * alongside the matches so an edit can re-scan without the find bar having
 * to push new decorations on every keystroke.
 */
export function searchPlugin() {
  return new Plugin({
    key: searchKey,
    state: {
      init: () => ({ query: '', opts: null, matches: [], current: -1 }),
      apply(tr, prev, _old, next) {
        const meta = tr.getMeta(searchKey);
        if (meta) {
          return {
            query: meta.query !== undefined ? meta.query : prev.query,
            opts: meta.opts !== undefined ? meta.opts : prev.opts,
            matches: meta.matches || [],
            current: typeof meta.current === 'number' ? meta.current : -1,
          };
        }
        if (tr.docChanged && prev.query) {
          const matches = findDocMatches(next.doc, prev.query, prev.opts || {});
          const current = matches.length
            ? Math.max(0, Math.min(prev.current < 0 ? 0 : prev.current, matches.length - 1))
            : -1;
          return { ...prev, matches, current };
        }
        return prev;
      },
    },
    props: {
      decorations(state) {
        const s = searchKey.getState(state);
        return s && s.matches.length ? buildDecorations(state.doc, s.matches, s.current) : DecorationSet.empty;
      },
    },
  });
}
