'use strict';

/**
 * SaraText rich mode - editing commands
 *
 * Every formatting action the ribbon, menu and shortcuts expose is a
 * function (state, dispatch) => boolean, the ProseMirror convention, so
 * "is this available here?" and "do it" are the same call with dispatch
 * omitted. All of them work on one transaction where possible; list type
 * conversion rewrites the list node in place rather than lift + wrap, which
 * keeps the selection and undo history intact.
 */

import {
  toggleMark, setBlockType, wrapIn, lift, selectAll,
} from 'prosemirror-commands';
import {
  wrapInList, liftListItem, sinkListItem, splitListItem,
} from 'prosemirror-schema-list';
import { undo, redo, undoDepth, redoDepth } from 'prosemirror-history';
import {
  addRowAfter, addColumnAfter, deleteRow, deleteColumn, deleteTable,
  isInTable, goToNextCell, selectedRect,
} from 'prosemirror-tables';
import { TextSelection } from 'prosemirror-state';
import { schema, safeHref } from './schema.js';

/* ------------------------------------------------------------------ *
 * Queries
 * ------------------------------------------------------------------ */

/** Nearest ancestor of the selection start with the given node type. */
export function findAncestor(state, name) {
  const { $from } = state.selection;
  for (let d = $from.depth; d > 0; d--) {
    if ($from.node(d).type.name === name) {
      return { node: $from.node(d), pos: $from.before(d), depth: d };
    }
  }
  return null;
}

/** The list item type the selection sits in, or null. */
export function itemTypeAt(state) {
  const { $from } = state.selection;
  for (let d = $from.depth; d > 0; d--) {
    const n = $from.node(d);
    if (n.type.name === 'task_item') return schema.nodes.task_item;
    if (n.type.name === 'list_item') return schema.nodes.list_item;
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * Blocks
 * ------------------------------------------------------------------ */

function toggleBlock(typeName, attrs) {
  return (state, dispatch) => {
    const parent = state.selection.$from.parent;
    if (typeName === 'paragraph') return setBlockType(schema.nodes.paragraph)(state, dispatch);
    if (parent.type.name === typeName && (!attrs || Object.entries(attrs).every(([k, v]) => parent.attrs[k] === v))) {
      return setBlockType(schema.nodes.paragraph)(state, dispatch);
    }
    return setBlockType(schema.nodes[typeName], attrs)(state, dispatch);
  };
}

function toggleBlockquote(state, dispatch) {
  if (findAncestor(state, 'blockquote')) return lift(state, dispatch);
  return wrapIn(schema.nodes.blockquote)(state, dispatch);
}

function toggleCodeBlock(state, dispatch) {
  if (state.selection.$from.parent.type.name === 'code_block') {
    return setBlockType(schema.nodes.paragraph)(state, dispatch);
  }
  return setBlockType(schema.nodes.code_block, { language: '' })(state, dispatch);
}

/* ------------------------------------------------------------------ *
 * Lists
 * ------------------------------------------------------------------ */

const LIST_TYPES = ['bullet_list', 'ordered_list', 'task_list'];

function currentList(state) {
  for (const name of LIST_TYPES) {
    const hit = findAncestor(state, name);
    if (hit) return hit;
  }
  return null;
}

/**
 * Lift out of the given list type entirely - a nested item may need more
 * than one lift, so the loop keeps applying until the ancestor is gone.
 * Each intermediate transaction is dispatched, which is safe because the
 * editor applies them in order.
 */
function liftOutOfList(state, dispatch, listName) {
  const itemType = listName === 'task_list' ? schema.nodes.task_item : schema.nodes.list_item;
  let cur = state;
  let did = false;

  for (let i = 0; i < 8; i++) {
    if (!findAncestor(cur, listName)) break;
    if (!dispatch) {
      if (liftListItem(itemType)(cur, null)) did = true;
      break;
    }
    let next = null;
    const ok = liftListItem(itemType)(cur, (tr) => {
      next = cur.apply(tr);
      dispatch(tr);
    });
    if (!ok) break;
    did = true;
    if (!next) break;
    cur = next;
  }
  return did;
}

function wrapAsTaskList(state, dispatch) {
  const { $from, $to } = state.selection;
  const range = $from.blockRange($to);
  if (!range) return false;
  // Only at the top level or directly inside a blockquote: replacing the
  // first paragraph of a list item with a list would break the schema.
  const parentName = range.parent.type.name;
  if (parentName !== 'doc' && parentName !== 'blockquote') return false;

  const items = [];
  for (let i = range.startIndex; i < range.endIndex; i++) {
    const block = range.parent.child(i);
    const paragraph = block.isTextblock
      ? schema.nodes.paragraph.create(null, block.content)
      : schema.nodes.paragraph.create(null, block.textContent ? schema.text(block.textContent) : null);
    items.push(schema.nodes.task_item.create({ checked: false }, [paragraph]));
  }
  if (!items.length) return false;

  if (dispatch) {
    const list = schema.nodes.task_list.create(null, items);
    const tr = state.tr.replaceWith(range.start, range.end, list);
    tr.setSelection(TextSelection.near(tr.doc.resolve(range.start + 3)));
    dispatch(tr.scrollIntoView());
  }
  return true;
}

function toggleList(typeName) {
  return (state, dispatch) => {
    const cur = currentList(state);

    if (cur && cur.node.type.name === typeName) {
      return liftOutOfList(state, dispatch, typeName);
    }

    if (cur) {
      if (!dispatch) return true;
      const tr = state.tr;
      const listPos = cur.pos;
      const listNode = cur.node;
      const fromItem = listNode.type.name === 'task_list' ? 'task_item' : 'list_item';
      const toItem = typeName === 'task_list' ? 'task_item' : 'list_item';

      if (fromItem !== toItem) {
        const changes = [];
        listNode.descendants((child, offset) => {
          if (child.type.name === 'list_item' || child.type.name === 'task_item') {
            if (child.type.name === fromItem) {
              changes.push({ pos: listPos + 1 + offset, type: toItem });
            }
            return false; // do not descend into nested items
          }
          return true;
        });
        for (const ch of changes) {
          tr.setNodeMarkup(
            ch.pos,
            schema.nodes[ch.type],
            ch.type === 'task_item' ? { checked: false } : null
          );
        }
      }

      tr.setNodeMarkup(
        listPos,
        schema.nodes[typeName],
        typeName === 'ordered_list' ? { start: 1 } : null
      );
      dispatch(tr.scrollIntoView());
      return true;
    }

    if (typeName === 'task_list') return wrapAsTaskList(state, dispatch);
    return wrapInList(schema.nodes[typeName])(state, dispatch);
  };
}

/* ------------------------------------------------------------------ *
 * Insertions
 * ------------------------------------------------------------------ */

function makeTable(rows = 3, cols = 3) {
  const para = () => schema.nodes.paragraph.create();
  const rowNodes = [];

  const header = [];
  for (let c = 0; c < cols; c++) header.push(schema.nodes.table_header.create(null, [para()]));
  rowNodes.push(schema.nodes.table_row.create(null, header));

  for (let r = 1; r < rows; r++) {
    const cells = [];
    for (let c = 0; c < cols; c++) cells.push(schema.nodes.table_cell.create(null, [para()]));
    rowNodes.push(schema.nodes.table_row.create(null, cells));
  }
  return schema.nodes.table.create(null, rowNodes);
}

/**
 * Insert a block node (table, rule) at the selection.
 *
 * An empty paragraph is replaced outright - that is the natural "insert
 * here" case in a fresh document. Any other block is left untouched and
 * the new node goes after it: replacing the paragraph a caret sits in
 * would silently delete the user's text. A horizontal rule is always
 * followed by an empty paragraph, so the caret has somewhere to go.
 */
function insertBlock(node, caretOffset = null) {
  return (state, dispatch) => {
    const { $from, $to } = state.selection;
    const range = $from.blockRange($to);
    if (!range) return false;
    const parent = range.parent;
    if (parent.type.name !== 'doc' && parent.type.name !== 'blockquote') return false;
    if (!dispatch) return true;

    const single = range.startIndex === range.endIndex - 1 ? parent.child(range.startIndex) : null;
    const emptyParagraph = Boolean(single && single.type.name === 'paragraph' && single.content.size === 0);
    const startPos = emptyParagraph ? range.start : range.end;
    const endPos = emptyParagraph ? range.end : range.end;

    const tr = state.tr.replaceWith(startPos, endPos, node);

    if (node.type.name === 'horizontal_rule') {
      const para = schema.nodes.paragraph.create();
      const at = startPos + node.nodeSize;
      tr.insert(at, para);
      tr.setSelection(TextSelection.near(tr.doc.resolve(at + 1)));
    } else if (caretOffset !== null) {
      tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(startPos + caretOffset, tr.doc.content.size))));
    } else {
      tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(startPos + node.nodeSize, tr.doc.content.size))));
    }

    dispatch(tr.scrollIntoView());
    return true;
  };
}

/* ------------------------------------------------------------------ *
 * Alignment
 * ------------------------------------------------------------------ */

/**
 * GFM tables only carry alignment per column (`:---` / `:---:` / `---:`),
 * so aligning inside a table means rewriting every cell of the touched
 * columns. `selectedRect` gives the column span of the current text or
 * cell selection; merged cells are visited once via the `seen` set.
 */
function setTableColumnAlign(state, dispatch, align) {
  if (!isInTable(state)) return false;
  // `left..right` is a half-open column span (`right` is exclusive).
  const { map, tableStart, table, left, right } = selectedRect(state);
  if (!dispatch) return true;

  const value = align === 'left' ? null : align;
  const tr = state.tr;
  const seen = new Set();
  let changed = false;

  for (let col = left; col < right; col++) {
    // GFM alignment belongs to the whole column, not just the selected
    // rows, so every row is rewritten.
    for (let row = 0; row < map.height; row++) {
      const offset = map.map[row * map.width + col];
      if (offset == null || seen.has(offset)) continue;
      seen.add(offset);
      const cell = table.nodeAt(offset);
      if (!cell) continue;
      if ((cell.attrs.align || null) === value) continue;
      tr.setNodeMarkup(tableStart + offset, null, { ...cell.attrs, align: value });
      changed = true;
    }
  }
  if (changed) dispatch(tr.scrollIntoView());
  return true;
}

/**
 * Left / center / right / justify.
 *
 * Outside a table this sets `align` on the top-level paragraphs and
 * headings the selection touches. "Left" is the default and clears the
 * attribute, so the serializer writes no directive for it. Alignment is
 * not offered for list items, quotes or code blocks - those have no
 * markdown representation.
 */
function setAlign(align) {
  return (state, dispatch) => {
    if (isInTable(state)) return setTableColumnAlign(state, dispatch, align);

    const targets = [];
    const { $from, $to } = state.selection;

    if (state.selection.empty) {
      if ($from.depth === 1) {
        const p = $from.parent;
        if (p.type.name === 'paragraph' || p.type.name === 'heading') {
          targets.push({ node: p, pos: $from.before(1) });
        }
      }
    } else {
      state.doc.nodesBetween($from.pos, $to.pos, (node, pos) => {
        if (node.type.name === 'paragraph' || node.type.name === 'heading') {
          if (state.doc.resolve(pos).parent.type.name === 'doc') targets.push({ node, pos });
          return false;
        }
        return true;
      });
    }
    if (!targets.length) return false;
    if (!dispatch) return true;

    const value = align === 'left' ? null : align;
    const tr = state.tr;
    let changed = false;
    for (const t of targets) {
      if ((t.node.attrs.align || null) === value) continue;
      tr.setNodeMarkup(t.pos, null, { ...t.node.attrs, align: value });
      changed = true;
    }
    if (changed) dispatch(tr.scrollIntoView());
    return true;
  };
}

/* ------------------------------------------------------------------ *
 * Links
 * ------------------------------------------------------------------ */

function setLink(view, rawHref, text) {
  const href = safeHref(rawHref);
  if (!href) return false;
  const { state } = view;
  const { from, to, empty } = state.selection;
  const mark = schema.marks.link.create({ href, title: null });
  let tr = state.tr;

  if (empty) {
    if (!text) return false;
    const label = String(text);
    tr = tr.insert(from, schema.text(label, [mark]));
    tr = tr.setSelection(TextSelection.create(tr.doc, from + label.length));
  } else {
    tr = tr.removeMark(from, to, schema.marks.link).addMark(from, to, mark);
  }

  view.dispatch(tr.scrollIntoView());
  return true;
}

/* ------------------------------------------------------------------ *
 * Task checkbox
 * ------------------------------------------------------------------ */

function toggleTaskAt(view, nodePos) {
  const node = view.state.doc.nodeAt(nodePos);
  if (!node || node.type.name !== 'task_item') return false;
  view.dispatch(view.state.tr.setNodeMarkup(nodePos, null, { ...node.attrs, checked: !node.attrs.checked }));
  return true;
}

/* ------------------------------------------------------------------ *
 * Keyboard behaviour inside the rich surface
 *
 * Only keys the global shortcut layer does not own live here: Tab/Shift-Tab
 * for list nesting, table cells and code indentation, and Enter for list
 * items. Formatting shortcuts (Ctrl+B, ...) are registered as commands so
 * they also appear in the menu and command palette.
 * ------------------------------------------------------------------ */

function insertIndent(state, dispatch) {
  if (state.selection.$from.parent.type.name !== 'code_block') return false;
  if (dispatch) dispatch(state.tr.insertText('  '));
  return true;
}

export const editorKeymap = {
  Tab(state, dispatch) {
    if (isInTable(state)) return goToNextCell(1)(state, dispatch);
    const item = itemTypeAt(state);
    if (item) return sinkListItem(item)(state, dispatch);
    return insertIndent(state, dispatch);
  },
  'Shift-Tab'(state, dispatch) {
    if (isInTable(state)) return goToNextCell(-1)(state, dispatch);
    const item = itemTypeAt(state);
    if (item) return liftListItem(item)(state, dispatch);
    return false;
  },
  Enter(state, dispatch) {
    const item = itemTypeAt(state);
    if (!item) return false;
    if (item === schema.nodes.task_item) return splitListItem(item, { checked: false })(state, dispatch);
    return splitListItem(item)(state, dispatch);
  },
};

/* ------------------------------------------------------------------ *
 * Command table
 * ------------------------------------------------------------------ */

/** Map the public command names to (state, dispatch, view) handlers. */
export const richCommands = {
  bold: (state, dispatch) => toggleMark(schema.marks.strong)(state, dispatch),
  italic: (state, dispatch) => toggleMark(schema.marks.em)(state, dispatch),
  strike: (state, dispatch) => toggleMark(schema.marks.strike)(state, dispatch),
  code: (state, dispatch) => toggleMark(schema.marks.code)(state, dispatch),

  paragraph: toggleBlock('paragraph'),
  heading1: toggleBlock('heading', { level: 1 }),
  heading2: toggleBlock('heading', { level: 2 }),
  heading3: toggleBlock('heading', { level: 3 }),

  bulletList: toggleList('bullet_list'),
  orderedList: toggleList('ordered_list'),
  taskList: toggleList('task_list'),

  blockquote: toggleBlockquote,
  codeBlock: toggleCodeBlock,
  horizontalRule: insertBlock(schema.nodes.horizontal_rule.create()),
  table: insertBlock(makeTable(3, 3), 4),

  alignLeft: setAlign('left'),
  alignCenter: setAlign('center'),
  alignRight: setAlign('right'),
  alignJustify: setAlign('justify'),

  tableAddRow: (state, dispatch) => addRowAfter(state, dispatch),
  tableAddCol: (state, dispatch) => addColumnAfter(state, dispatch),
  tableDeleteRow: (state, dispatch) => deleteRow(state, dispatch),
  tableDeleteCol: (state, dispatch) => deleteColumn(state, dispatch),
  tableDelete: (state, dispatch) => deleteTable(state, dispatch),

  undo: (state, dispatch) => undo(state, dispatch),
  redo: (state, dispatch) => redo(state, dispatch),
  selectAll: (state, dispatch) => selectAll(state, dispatch),
};

export { setLink, toggleTaskAt, undoDepth, redoDepth, isInTable };
