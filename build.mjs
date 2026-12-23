// Bundles src/ into the single index.js the host executes. The only transform is
// that relative require()s become lookups in a module table.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const LIMIT = 256 * 1024;
const REQUIRE = /\brequire\('(\.{1,2}\/[^']+)'\)/g;
const modules = new Map();

function load(id) {
  if (modules.has(id)) return;
  modules.set(id, '');
  const source = readFileSync(join(root, 'src', id + '.js'), 'utf8').replace(/^'use strict';\n/, '');
  modules.set(id, source.replace(REQUIRE, (_, specifier) => {
    const dependency = posix.normalize(posix.join(posix.dirname(id), specifier));
    load(dependency);
    return `require('${dependency}')`;
  }));
}
load('main');

const { version } = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
const table = [...modules].map(([id, code]) => `'${id}': function (module, exports, require) {\n${code.trimEnd()}\n},`);
const bundle = `// 波点音乐 source for MeiloX ${version}. Generated from src/ by build.mjs.
// SPDX-License-Identifier: MIT
(function () {
'use strict';
var modules = {
${table.join('\n')}
};
var cache = {};
function require(id) {
  if (!cache[id]) {
    var module = { exports: {} };
    cache[id] = module;
    modules[id](module, module.exports, require);
  }
  return cache[id].exports;
}
require('main');
})();
`;

const bytes = Buffer.byteLength(bundle);
if (bytes > LIMIT) throw new Error(`index.js is ${bytes} bytes; the host allows ${LIMIT}`);
writeFileSync(join(root, 'index.js'), bundle);
console.log(`index.js: ${modules.size} modules, ${bytes} bytes`);
