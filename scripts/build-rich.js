'use strict';

/**
 * Bundles the rich-text engine (rich-src/) into src/vendor/rich.bundle.js.
 *
 * The renderer loads plain <script src> files under a `script-src 'self'`
 * CSP, so the bundle is a classic script that defines one global,
 * `SaraRich`. The committed bundle is what ships; this script is only run
 * after editing rich-src/.
 *
 * Usage: npm run build:rich
 */

const path = require('node:path');
const fs = require('node:fs');
const esbuild = require('esbuild');

const root = path.join(__dirname, '..');
const outfile = path.join(root, 'src', 'vendor', 'rich.bundle.js');

fs.mkdirSync(path.dirname(outfile), { recursive: true });

const result = esbuild.buildSync({
  entryPoints: [path.join(root, 'rich-src', 'index.js')],
  bundle: true,
  format: 'iife',
  globalName: 'SaraRich',
  target: ['chrome120'],
  minify: true,
  legalComments: 'none',
  outfile,
  metafile: true,
});

const bytes = fs.statSync(outfile).size;
console.log(`Built src/vendor/rich.bundle.js (${(bytes / 1024).toFixed(1)} kB)`);
