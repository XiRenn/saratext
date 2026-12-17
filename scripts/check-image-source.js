'use strict';

/**
 * Unit checks for the markdown image path rules in main.js.
 *
 * `file:read-image` is the one place a document can make the app read a
 * local file on its behalf, so the rules it enforces - local paths only,
 * inside the document's own folder, image extensions only - are worth
 * pinning down. Importing main.js would boot Electron, so the function is
 * extracted from source, like check-open-with.js does.
 *
 * Usage:  node scripts/check-image-source.js
 */

const fs = require('node:fs');
const path = require('node:path');

const MAIN = path.join(__dirname, '..', 'main.js');
const source = fs.readFileSync(MAIN, 'utf8');

const typesMatch = source.match(/const IMAGE_TYPES = \{[\s\S]*?\};/);
const maxMatch = source.match(/const MAX_IMAGE_BYTES = [^;]+;/);
const fnMatch = source.match(/function resolveImageTarget\(docPath, rawSrc\) \{[\s\S]*?\n\}/);

if (!typesMatch || !maxMatch || !fnMatch) {
  console.error('FAIL: could not locate IMAGE_TYPES / MAX_IMAGE_BYTES / resolveImageTarget in main.js');
  process.exit(1);
}

// eslint-disable-next-line no-new-func
const resolveImageTarget = new Function(
  'path',
  `${typesMatch[0]}\n${maxMatch[0]}\n${fnMatch[0]}\nreturn resolveImageTarget;`,
)(path);

let failures = 0;

function check(label, actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    console.log(`  ok   ${label}`);
  } else {
    console.log(`  FAIL ${label}\n         expected ${e}\n         actual   ${a}`);
    failures += 1;
  }
}

const DOC = path.join('C:', 'docs', 'note.md');
const DIR = path.join('C:', 'docs');

const okCase = (src, ext, mime) => {
  const res = resolveImageTarget(DOC, src);
  return res.ok && res.mime === mime && res.target === path.resolve(DIR, ext);
};
const errCase = (src, code) => {
  const res = resolveImageTarget(DOC, src);
  return res.ok === false && res.error === code;
};

console.log('resolveImageTarget:');
check('relative file inside the folder', okCase('pic.png', 'pic.png', 'image/png'), true);
check('subfolder path', okCase('images/flow.png', path.join('images', 'flow.png'), 'image/png'), true);
check('backslash subfolder', okCase('images\\flow.jpg', path.join('images', 'flow.jpg'), 'image/jpeg'), true);
check('uppercase extension', okCase('PIC.JPEG', 'PIC.JPEG', 'image/jpeg'), true);
check('URL-encoded space', okCase('my%20pic.png', 'my pic.png', 'image/png'), true);
check('absolute path inside the folder', okCase(path.join(DIR, 'abs.gif'), 'abs.gif', 'image/gif'), true);
check('svg is an image', okCase('logo.svg', 'logo.svg', 'image/svg+xml'), true);
check('traversal out of the folder', errCase('../secret.png', 'outside-doc-folder'), true);
check('nested traversal', errCase('sub/../../secret.png', 'outside-doc-folder'), true);
check('absolute path outside the folder', errCase(path.join('C:', 'Windows', 'x.png'), 'outside-doc-folder'), true);
check('sibling folder with same prefix', errCase('../docs2/x.png', 'outside-doc-folder'), true);
check('https URL is not fetched', errCase('https://example.com/a.png', 'unsupported-src'), true);
check('protocol-relative URL', errCase('//example.com/a.png', 'unsupported-src'), true);
check('data URI handled in renderer', errCase('data:image/png;base64,AAAA', 'unsupported-src'), true);
check('javascript scheme', errCase('javascript:alert(1)', 'unsupported-src'), true);
check('UNC path', errCase('\\\\server\\share\\a.png', 'unsupported-src'), true);
check('non-image extension', errCase('notes.txt', 'unsupported-type'), true);
check('no extension', errCase('README', 'unsupported-type'), true);
check('null byte', errCase('a\u0000.png', 'unsupported-src'), true);
check('missing document path', resolveImageTarget('', 'pic.png'), { ok: false, error: 'no-doc' });
check('empty source', errCase('   ', 'no-src'), true);

if (failures) {
  console.log(`\n${failures} image-source check(s) failed.`);
  process.exit(1);
}
console.log('\nAll image-source checks passed.');
