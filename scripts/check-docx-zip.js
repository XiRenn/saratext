'use strict';

/**
 * Unit checks for Word (.docx) package reading in main.js.
 *
 * Importing main.js would boot Electron, so `readZipEntries` and
 * `writeDocxMedia` are extracted from source, like check-image-source.js
 * does. Covers stored + deflated entries, archive safety, and the media
 * files the importer writes beside a .docx.
 *
 * Usage:  node scripts/check-docx-zip.js
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const MAIN = path.join(__dirname, '..', 'main.js');
const source = fs.readFileSync(MAIN, 'utf8');
const typesMatch = source.match(/const IMAGE_TYPES = \{[\s\S]*?\};/);
const maxMatch = source.match(/const MAX_IMAGE_BYTES = [^;]+;/);
const zipMatch = source.match(/function readZipEntries\(buffer\) \{[\s\S]*?\n\}/);
const mediaMatch = source.match(/async function writeDocxMedia\(docxPath, entries\) \{[\s\S]*?\n\}/);

if (!typesMatch || !maxMatch || !zipMatch || !mediaMatch) {
  console.error('FAIL: could not locate DOCX helpers in main.js');
  process.exit(1);
}

const prelude = `${typesMatch[0]}\n${maxMatch[0]}\n`;
// eslint-disable-next-line no-new-func
const readZipEntries = new Function(
  'Buffer', 'zlib', 'ZIP_MAX_ENTRIES', 'ZIP_MAX_UNCOMPRESSED',
  `${zipMatch[0]}\nreturn readZipEntries;`,
)(Buffer, zlib, 2000, 64 * 1024 * 1024);
// eslint-disable-next-line no-new-func
const writeDocxMedia = new Function(
  'path', 'fsp',
  `${prelude}${mediaMatch[0]}\nreturn writeDocxMedia;`,
)(path, fsp);

let failures = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) console.log(`  ok   ${label}`);
  else {
    console.log(`  FAIL ${label}\n         expected ${e}\n         actual   ${a}`);
    failures += 1;
  }
}
function throws(label, fn) {
  let threw = false;
  try { fn(); } catch (err) { threw = true; }
  check(label, threw, true);
}

/** Minimal ZIP builder with per-entry method control. */
function makeZip(entries, opts = {}) {
  const local = [];
  const central = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data));
    const method = entry.method === undefined ? 0 : entry.method;
    const packed = entry.packed || (method === 8 ? zlib.deflateRawSync(raw) : raw);
    const rawSize = entry.rawSize === undefined ? raw.length : entry.rawSize;
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(method, 8);
    head.writeUInt32LE(packed.length, 18);
    head.writeUInt32LE(rawSize, 22);
    head.writeUInt16LE(name.length, 26);
    local.push(head, name, packed);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(packed.length, 20);
    cd.writeUInt32LE(rawSize, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, name);
    offset += head.length + name.length + packed.length;
  }
  const cdBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, cdBuf, eocd]);
}

console.log('readZipEntries:');
const basic = readZipEntries(makeZip([
  { name: 'word/document.xml', data: '<document/>' },
  { name: 'word/styles.xml', data: '<styles/>', method: 8 },
  { name: 'word\\media\\image1.png', data: Buffer.from([1, 2, 3]) },
]));
check('stored and deflated entries', basic.get('word/document.xml').toString() === '<document/>'
  && basic.get('word/styles.xml').toString() === '<styles/>', true);
check('entry names are normalized', basic.has('word/media/image1.png')
  && basic.get('word/media/image1.png').length === 3, true);
check('missing entry is undefined', basic.has('word/numbering.xml'), false);

throws('traversal entry rejected', () => readZipEntries(makeZip([
  { name: '../word/document.xml', data: 'x' },
])));
throws('absolute entry rejected', () => readZipEntries(makeZip([
  { name: '/word/document.xml', data: 'x' },
])));
throws('unsupported compression rejected', () => readZipEntries(makeZip([
  { name: 'word/document.xml', data: 'x', method: 99 },
])));
throws('garbage is not a package', () => readZipEntries(Buffer.alloc(64, 7)));
throws('bad deflate stream rejected', () => readZipEntries(makeZip([
  {
    name: 'word/document.xml',
    packed: Buffer.from([0xff, 0xff, 0xff, 0xff]),
    rawSize: 4,
    method: 8,
  },
])));

check('buffer input accepted',
  readZipEntries(makeZip([{ name: 'word/document.xml', data: 'x' }])).get('word/document.xml').toString(), 'x');

(async () => {
  console.log('\nwriteDocxMedia:');
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'saratext-docx-'));
  try {
    const docPath = path.join(dir, 'report.docx');
    const png = Buffer.from('PNG-A');
    const first = await writeDocxMedia(docPath, new Map([
      ['word/document.xml', Buffer.from('<doc/>')],
      ['word/media/image1.png', png],
      ['word/media/notes.txt', Buffer.from('nope')],
      ['word/media/huge.png', Buffer.alloc(13 * 1024 * 1024)],
    ]));
    check('media written to images/ with relative src',
      JSON.stringify(first) === JSON.stringify({ 'word/media/image1.png': 'images/image1.png' }), true);
    check('file bytes copied', (await fsp.readFile(path.join(dir, 'images', 'image1.png'))).toString(), 'PNG-A');

    const again = await writeDocxMedia(docPath, new Map([['word/media/image1.png', png]]));
    check('identical media reused', again['word/media/image1.png'], 'images/image1.png');

    const clash = await writeDocxMedia(docPath, new Map([['word/media/image1.png', Buffer.from('PNG-B')]]));
    check('collision gets a numeric suffix', clash['word/media/image1.png'], 'images/image1-2.png');

    const svg = await writeDocxMedia(docPath, new Map([['word/media/logo.svg', Buffer.from('<svg/>')]]));
    check('svg media is kept', svg['word/media/logo.svg'], 'images/logo.svg');
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }

  if (failures) {
    console.log(`\n${failures} DOCX package check(s) failed.`);
    process.exit(1);
  }
  console.log('\nAll DOCX package checks passed.');
})().catch((err) => {
  console.error('DOCX package checks crashed:', err.message);
  process.exit(1);
});
