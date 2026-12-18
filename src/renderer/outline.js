'use strict';

/**
 * SaraText - document outline
 *
 * Pulls a flat list of jump targets out of the source buffer: markdown
 * headings, plus the definition forms common to the languages a plain-text
 * editor sees (JS/TS, Python, Go, Rust, and indented methods). Pure text
 * analysis - no parser, no DOM - so it is cheap to run each time Go to
 * Symbol opens and trivial to test.
 *
 * Fenced code blocks are skipped entirely: a markdown file's outline is its
 * headings, not the sample code inside its fences.
 *
 * Symbol: { line (1-based), col (0-based offset within the line), kind,
 *           text, depth }
 *   kind  'heading' | 'function' | 'class' | 'type' | 'method'
 *   depth nesting hint for display (heading level - 1, or indent / 2)
 */

const Outline = (() => {
  const FENCE = /^\s*(?:```|~~~)/;
  const HEADING = /^(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/;

  // First match wins, so the more specific forms come before the looser ones.
  const CODE_RULES = [
    { kind: 'class', re: /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/ },
    { kind: 'function', re: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/ },
    { kind: 'function', re: /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/ },
    { kind: 'function', re: /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/ },
    { kind: 'function', re: /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(/ },
    { kind: 'type', re: /^\s*type\s+([A-Za-z_]\w*)\s+(?:struct|interface)\b/ },
    { kind: 'function', re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/ },
    { kind: 'type', re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait)\s+([A-Za-z_]\w*)/ },
  ];

  // Indented `name(args) {` lines: class methods and the Java/C#/C++-style
  // form. Control keywords are excluded so `if (x) {` never becomes a symbol.
  const METHOD = /^(\s+)(?:static\s+)?(?:async\s+)?([A-Za-z_$][\w$]*)\s*\([^;]*\)\s*\{/;
  const NOT_METHOD = new Set([
    'if', 'for', 'while', 'switch', 'catch', 'with', 'return',
    'function', 'else', 'do', 'try', 'elif', 'foreach', 'using', 'lock',
  ]);

  const indentDepth = (indent) => Math.min(4, Math.floor(indent.replace(/\t/g, '    ').length / 2));

  /** @returns {Array<{line:number,col:number,kind:string,text:string,depth:number}>} */
  function extract(text) {
    const lines = String(text == null ? '' : text).split('\n');
    const symbols = [];
    let inFence = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      if (FENCE.test(line)) { inFence = !inFence; continue; }
      if (inFence) continue;

      const h = HEADING.exec(line);
      if (h) {
        symbols.push({
          line: i + 1,
          col: Math.max(0, line.indexOf(h[2])),
          kind: 'heading',
          text: h[2],
          depth: h[1].length - 1,
        });
        continue;
      }

      let found = null;
      for (const rule of CODE_RULES) {
        const m = rule.re.exec(line);
        if (m) {
          found = { kind: rule.kind, name: m[1], col: m[0].indexOf(m[1]) };
          break;
        }
      }
      if (!found) {
        const m = METHOD.exec(line);
        if (m && !NOT_METHOD.has(m[2])) {
          found = { kind: 'method', name: m[2], col: m[0].indexOf(m[2]) };
        }
      }
      if (found) {
        symbols.push({
          line: i + 1,
          col: Math.max(0, found.col),
          kind: found.kind,
          text: found.name,
          depth: indentDepth(line.match(/^\s*/)[0]),
        });
      }
    }

    return symbols;
  }

  return { extract };
})();
