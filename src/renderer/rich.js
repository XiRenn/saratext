'use strict';

/**
 * SaraText - rich (Word-like) view controller
 *
 * A thin DOM-side wrapper around the bundled engine (`window.SaraRich`,
 * built from rich-src/ into src/vendor/rich.bundle.js). It owns:
 *
 *   - mounting / destroying the ProseMirror view for the active tab,
 *   - the formatting ribbon: clicks go through the command registry, and
 *     active states are painted from the engine's selection snapshot,
 *   - the paper typography custom properties (document font family/size),
 *   - clipboard verbs for the menu/palette path (the keyboard path lets
 *     the browser's native contenteditable clipboard handling run).
 *
 * It never owns text. `Doc.text` stays the single source of truth: the
 * engine parses it on entry, and app.js asks `getMarkdown()` for the
 * serialized buffer when it needs to sync, save or stash.
 */

const Rich = (() => {
  let els = null;
  let controller = null;
  let onChange = () => {};
  let onState = () => {};
  let onLink = () => {};

  /* ---------------------------------------------------------------- *
   * Setup
   * ---------------------------------------------------------------- */

  function init(refs, handlers = {}) {
    els = refs;
    onChange = handlers.onChange || (() => {});
    onState = handlers.onState || (() => {});
    onLink = handlers.onLink || (() => {});

    if (!els.ribbon) return;

    // Keep the editor selection while a ribbon button is pressed: without
    // this the button would steal focus on mousedown and the command would
    // run against a collapsed, unfocused selection.
    els.ribbon.addEventListener('mousedown', (e) => {
      if (e.target.closest('button')) e.preventDefault();
    });

    els.ribbon.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-cmd]');
      if (!btn || btn.disabled) return;
      e.preventDefault();
      Commands.run(btn.dataset.cmd);
    });

    if (els.blockSelect) {
      els.blockSelect.addEventListener('change', () => {
        const id = els.blockSelect.value;
        Commands.run(id);
        if (controller) controller.focus();
      });
    }

    if (els.pane) {
      els.pane.addEventListener('click', (e) => {
        const box = e.target.closest('.rich-task__box');
        if (!box || !controller) return;
        e.preventDefault();
        controller.toggleTaskAt(box.closest('li.rich-task'));
      });
    }
  }

  /* ---------------------------------------------------------------- *
   * Ribbon state
   * ---------------------------------------------------------------- */

  const STATE_KEYS = {
    strong: (info) => info.marks.strong,
    em: (info) => info.marks.em,
    code: (info) => info.marks.code,
    strike: (info) => info.marks.strike,
    link: (info) => info.marks.link,
    bullet: (info) => info.lists.bullet,
    ordered: (info) => info.lists.ordered,
    task: (info) => info.lists.task,
    quote: (info) => info.quote,
    codeBlock: (info) => info.block === 'codeBlock',
    alignLeft: (info) => info.align === 'left',
    alignCenter: (info) => info.align === 'center',
    alignRight: (info) => info.align === 'right',
    alignJustify: (info) => info.align === 'justify',
  };

  function applyState(info) {
    if (els && els.ribbon) {
      for (const btn of els.ribbon.querySelectorAll('[data-state]')) {
        const test = STATE_KEYS[btn.dataset.state];
        const on = test ? Boolean(test(info)) : false;
        btn.classList.toggle('ribbon__btn--active', on);
        btn.setAttribute('aria-pressed', String(on));
      }

      // Alignment only exists for top-level paragraphs/headings and table
      // columns; elsewhere the four buttons grey out instead of no-oping.
      for (const btn of els.ribbon.querySelectorAll('[data-cmd^="format.align"]')) {
        btn.disabled = !info.alignable;
      }

      const undoBtn = els.ribbon.querySelector('[data-cmd="edit.undo"]');
      const redoBtn = els.ribbon.querySelector('[data-cmd="edit.redo"]');
      if (undoBtn) undoBtn.disabled = !info.canUndo;
      if (redoBtn) redoBtn.disabled = !info.canRedo;

      if (els.blockSelect) {
        const block = info.block === 'heading1' ? 'format.heading1'
          : info.block === 'heading2' ? 'format.heading2'
            : info.block === 'heading3' ? 'format.heading3'
              : 'format.paragraph';
        els.blockSelect.value = block;
      }
    }
    onState(info);
  }

  function resetRibbon() {
    if (!els || !els.ribbon) return;
    for (const btn of els.ribbon.querySelectorAll('[data-state]')) {
      btn.classList.remove('ribbon__btn--active');
      btn.setAttribute('aria-pressed', 'false');
    }
    const undoBtn = els.ribbon.querySelector('[data-cmd="edit.undo"]');
    const redoBtn = els.ribbon.querySelector('[data-cmd="edit.redo"]');
    if (undoBtn) undoBtn.disabled = true;
    if (redoBtn) redoBtn.disabled = true;
    for (const btn of els.ribbon.querySelectorAll('[data-cmd^="format.align"]')) btn.disabled = false;
    if (els.blockSelect) els.blockSelect.value = 'format.paragraph';
  }

  /* ---------------------------------------------------------------- *
   * Mount / unmount
   * ---------------------------------------------------------------- */

  function destroy() {
    if (controller) {
      try { controller.destroy(); } catch (err) { /* already gone */ }
      controller = null;
    }
    if (els && els.mount) els.mount.replaceChildren();
  }

  /** Show the rich surface for `doc`, parsing its markdown buffer. */
  function show(doc) {
    if (!els || !els.pane) return;
    destroy();
    if (!window.SaraRich) {
      console.error('[saratext] rich engine missing');
      return;
    }

    els.pane.hidden = false;
    if (els.scroll) els.scroll.scrollTop = 0;

    els.mount.replaceChildren();
    const mountPoint = document.createElement('div');
    els.mount.appendChild(mountPoint);

    controller = window.SaraRich.createEditor({
      mount: mountPoint,
      markdown: doc ? doc.text : '',
      // `doc` is captured by reference: after a save its `.path` changes,
      // and Images.invalidate() makes every image node view reload against
      // the new folder.
      images: {
        load: (src) => Images.load(src, doc ? doc.path : null),
        subscribe: (fn) => Images.subscribe(fn),
      },
      onChange: () => onChange(),
      onState: (info) => applyState(info),
      onLink: (href) => onLink(href),
    });
  }

  function hide() {
    destroy();
    if (els && els.pane) els.pane.hidden = true;
    resetRibbon();
  }

  /* ---------------------------------------------------------------- *
   * Queries + actions
   * ---------------------------------------------------------------- */

  const isShown = () => Boolean(controller) && Boolean(els && els.pane && !els.pane.hidden);
  const hasFocus = () => Boolean(controller) && controller.view.hasFocus();
  const getMarkdown = () => (controller ? controller.getMarkdown() : '');
  const getStats = () => (controller ? controller.getStats() : { words: 0, chars: 0 });
  const getStateInfo = () => (controller ? controller.getStateInfo() : null);
  const run = (name, arg) => (controller ? controller.run(name, arg) : false);
  const focus = () => { if (controller) controller.focus(); };

  /** Push document typography onto the rich pane (size already zoom-scaled). */
  function applyFont({ family = null, size = null } = {}) {
    if (!els || !els.pane) return;
    if (family) els.pane.style.setProperty('--doc-font-family', `"${family}", Georgia, "Times New Roman", serif`);
    else els.pane.style.removeProperty('--doc-font-family');
    if (size) els.pane.style.setProperty('--doc-font-size', `${size}px`);
    else els.pane.style.removeProperty('--doc-font-size');
  }

  async function copySelection() {
    if (!controller) return false;
    const text = controller.getSelectedText();
    if (!text) return false;
    try {
      if (window.sara && window.sara.clipboard) window.sara.clipboard.writeText(text);
      else await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }

  async function cutSelection() {
    const ok = await copySelection();
    if (ok && controller) controller.deleteSelection();
    return ok;
  }

  async function pasteText() {
    if (!controller) return false;
    let text = '';
    try {
      text = (window.sara && window.sara.clipboard)
        ? window.sara.clipboard.readText()
        : await navigator.clipboard.readText();
    } catch {
      return false;
    }
    if (!text) return false;
    controller.insertText(text);
    controller.focus();
    return true;
  }

  /** Insert an image node; the caller has already copied the file locally. */
  function insertImage(attrs) {
    if (!controller) return false;
    const ok = Boolean(controller.insertImage(attrs));
    if (ok) controller.focus();
    return ok;
  }

  /* ---------------------------------------------------------------- *
   * Find / replace adapter
   *
   * Search (search.js) talks to whichever view owns the buffer. In rich
   * mode these methods translate its calls onto the engine's document
   * positions; `setMatches` paints decorations instead of the textarea
   * highlight layer. Every method is safe while no editor is mounted.
   * ---------------------------------------------------------------- */

  const searchAdapter = {
    getSelection() {
      if (!controller) return { start: 0, end: 0, text: '' };
      return controller.selectionRange();
    },
    findMatches(query, opts) {
      return controller ? controller.search(query, opts) : [];
    },
    setMatches(matches, index, query, opts) {
      if (!controller) return;
      if (!matches || !matches.length) {
        controller.clearSearch();
        return;
      }
      controller.setSearch(matches, index, query, opts);
    },
    matchIndexAtCaret(matches, preferAfter) {
      return controller ? controller.matchIndexAtCaret(matches, preferAfter) : -1;
    },
    setSelection(start, end) {
      if (controller) controller.setSelection(start, end);
    },
    replaceRange(start, end, text) {
      if (controller) controller.replaceRange(start, end, text);
    },
    replaceMany(replacements) {
      return controller ? controller.replaceMany(replacements) : 0;
    },
    getText() {
      return controller ? controller.getMarkdown() : '';
    },
    focus() {
      if (controller) controller.focus();
    },
  };

  return {
    init, show, hide, destroy,
    isShown, hasFocus, getMarkdown, getStats, getStateInfo, run, focus,
    applyFont, copySelection, cutSelection, pasteText, insertImage,
    search: searchAdapter,
    get controller() { return controller; },
  };
})();
