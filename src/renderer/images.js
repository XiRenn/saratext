'use strict';

/**
 * SaraText - document images
 *
 * Markdown documents reference local images relative to their own folder
 * (`![diagram](images/flow.png)`). The renderer cannot read files and the
 * page CSP only allows `img-src 'self' data:`, so this module is the single
 * place that turns an image `src` into something a view can display:
 *
 *   - `data:image/...` sources are used as they are,
 *   - local paths go through `window.sara.readImage`, which resolves them
 *     against the document's folder and returns a data: URI (main only
 *     serves image files inside that folder),
 *   - remote URLs are never fetched - they stay placeholders, like in the
 *     print page and the Word export.
 *
 * Results are cached per (document folder, src) and shared by the rich
 * editor, the preview pane, PDF export and .docx export. `invalidate()`
 * clears the cache (after a save the document may have a new folder, and
 * the file on disk may have changed) and tells subscribed node views to
 * reload.
 */

const Images = (() => {
  /** key -> Promise<{url, width, height} | null> */
  const cache = new Map();
  const listeners = new Set();

  function isDataImage(src) {
    return /^data:image\//i.test(src);
  }

  function isRemote(src) {
    return /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(src);
  }

  function keyFor(src, docPath) {
    return `${docPath || ''}\u0000${src}`;
  }

  /** Decode the image to learn its natural size; null when it cannot load. */
  function measure(url) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve({ width: img.naturalWidth || 0, height: img.naturalHeight || 0 });
      img.onerror = () => resolve(null);
      img.src = url;
    });
  }

  async function resolveDataUri(src, docPath) {
    if (isDataImage(src)) return src;
    if (isRemote(src) || !docPath) return null;
    if (!window.sara || typeof window.sara.readImage !== 'function') return null;
    try {
      const res = await window.sara.readImage({ docPath, src });
      if (!res || !res.ok || typeof res.dataUri !== 'string') return null;
      return res.dataUri;
    } catch (err) {
      return null;
    }
  }

  /**
   * Load an image for a document. Always resolves (never rejects):
   * `{ url, width, height }` on success, `null` when the source cannot be
   * resolved (no document path, missing file, remote URL, unsupported type).
   */
  function load(src, docPath) {
    const raw = String(src == null ? '' : src).trim();
    if (!raw) return Promise.resolve(null);
    const key = keyFor(raw, docPath || null);
    if (cache.has(key)) return cache.get(key);

    const promise = (async () => {
      const dataUri = await resolveDataUri(raw, docPath || null);
      if (!dataUri) return null;
      const dims = await measure(dataUri);
      if (!dims) return null;
      return { url: dataUri, width: dims.width, height: dims.height };
    })().catch(() => null);

    cache.set(key, promise);
    return promise;
  }

  /** Subscribe to cache invalidation; returns an unsubscribe function. */
  function subscribe(fn) {
    if (typeof fn !== 'function') return () => {};
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  /** Drop every cached result and notify subscribers to reload. */
  function invalidate() {
    cache.clear();
    for (const fn of [...listeners]) {
      try { fn(); } catch (err) { /* a stale view must not break the others */ }
    }
  }

  /**
   * Upgrade preview placeholders inside `root` to real images as their
   * data arrives. Elements already replaced or detached are skipped.
   */
  function enhance(root, docPath) {
    if (!root) return;
    for (const el of root.querySelectorAll('.md-img[data-src]')) {
      const src = el.dataset.src;
      if (!src) continue;
      const alt = el.dataset.alt || '';
      load(src, docPath || null).then((info) => {
        if (!el.isConnected) return;
        if (!info) { el.classList.add('md-img--missing'); return; }
        const img = document.createElement('img');
        img.className = 'md-img__pic';
        img.src = info.url;
        img.alt = alt;
        img.draggable = false;
        el.classList.add('md-img--ready');
        el.replaceChildren(img);
      });
    }
  }

  /**
   * Resolve every image referenced by `markdown` for export (print / docx).
   * @returns {Promise<Object<string, {url:string, width:number, height:number}>>}
   */
  async function collect(markdown, docPath) {
    const out = {};
    if (!window.SaraRich || typeof window.SaraRich.parseMarkdown !== 'function') return out;
    let doc;
    try { doc = window.SaraRich.parseMarkdown(String(markdown == null ? '' : markdown)); } catch (err) { return out; }
    const srcs = new Set();
    doc.descendants((node) => {
      if (node.type.name === 'image' && node.attrs.src) srcs.add(node.attrs.src);
    });
    await Promise.all([...srcs].map(async (src) => {
      const info = await load(src, docPath || null);
      if (info) out[src] = info;
    }));
    return out;
  }

  return { load, enhance, collect, subscribe, invalidate, isRemote, isDataImage };
})();
