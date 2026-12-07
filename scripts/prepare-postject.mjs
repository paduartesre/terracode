import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root);

const cliPath = path.join(root, 'node_modules', 'postject', 'dist', 'cli.js');
const ORIGINAL_LINE = 'const program = require("commander");';
const PATCHED_LINE = 'const { program } = require("commander");';

let source;
try {
  source = await fs.readFile(cliPath, 'utf8');
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  console.log('prepare-postject: postject is not installed; nothing to patch.');
  process.exit(0);
}

const originalCount = source.split(ORIGINAL_LINE).length - 1;
const patchedCount = source.split(PATCHED_LINE).length - 1;

if (patchedCount === 1 && originalCount === 0) {
  console.log('prepare-postject: cli.js already patched for commander 15.');
} else if (originalCount === 1 && patchedCount === 0) {
  await fs.writeFile(cliPath, source.replace(ORIGINAL_LINE, PATCHED_LINE));
  console.log('prepare-postject: patched cli.js for commander 15 compatibility.');
} else {
  throw new Error(
    'prepare-postject: unexpected content in postject dist/cli.js; expected exactly one "' +
      ORIGINAL_LINE +
      '" line (or the already-patched "' +
      PATCHED_LINE +
      '" line).'
  );
}