import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root);

// FOSSA 23844556: highlight.js ships six CC-BY-SA-4.0 theme files. TerraCode must not
// import or distribute them; this check makes that exclusion reproducible and verifiable.
const FLAGGED_FILES = [
  'styles/nnfx-light.min.css',
  'styles/nnfx-light.css',
  'scss/nnfx-light.scss',
  'styles/nnfx-dark.min.css',
  'styles/nnfx-dark.css',
  'scss/nnfx-dark.scss',
];

const FORBIDDEN_SOURCE_PATTERNS = [
  /nnfx/i,
  /highlight\.js\/styles\//,
  /highlight\.js\/scss\//,
];

async function walk(directory) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(entries.map(entry => {
    const full = path.join(directory, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  }));
  return nested.flat();
}

const violations = [];

// 1. Source scan: no source, config, or doc file may reference the flagged themes.
const sourceRoots = ['src', 'public', 'docs', 'examples', '.github'];
const sourceFiles = [];
for (const rootDir of sourceRoots) {
  try {
    sourceFiles.push(...await walk(rootDir));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}
sourceFiles.push('index.html', 'vite.config.ts', 'vitest.config.ts');
for (const file of sourceFiles) {
  let content;
  try {
    content = await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    continue;
  }
  for (const pattern of FORBIDDEN_SOURCE_PATTERNS) {
    if (pattern.test(content)) violations.push(`source reference to flagged theme in ${file} (${pattern})`);
  }
}

// 2. Production assets: dist/ must not contain the flagged themes or their notice markers.
let distFiles = [];
try {
  distFiles = await walk('dist');
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
const NOTICE_MARKERS = ['nnfx', 'Jim Mason', 'RocketMan', 'jmason@ibinx.com'];
for (const file of distFiles) {
  const content = await fs.readFile(file);
  for (const marker of NOTICE_MARKERS) {
    if (content.includes(Buffer.from(marker))) violations.push(`flagged theme marker "${marker}" in production asset ${file}`);
  }
}

// 3. Pilot distribution: release/ (when built) must not contain the flagged themes anywhere,
// including inside the packaged executable and archive.
let releaseFiles = [];
try {
  releaseFiles = await walk('release');
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
for (const file of releaseFiles) {
  const content = await fs.readFile(file);
  if (content.includes(Buffer.from('nnfx'))) violations.push(`flagged theme marker "nnfx" in pilot artifact ${file}`);
}

// 4. Upstream preservation: the six files must still exist in node_modules with their
// CC-BY-SA notices intact (they are upstream content, not removed or modified locally).
for (const flagged of FLAGGED_FILES) {
  const full = path.join('node_modules', 'highlight.js', flagged);
  try {
    const content = await fs.readFile(full, 'utf8');
    if (!content.includes('CC BY-SA 4.0') || !content.includes('Jim Mason')) {
      violations.push(`upstream notice missing or altered in ${flagged}`);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    violations.push(`expected upstream file missing: node_modules/highlight.js/${flagged}`);
  }
}

if (violations.length) {
  console.error('check-packaging FAILED:');
  for (const violation of violations) console.error('  - ' + violation);
  process.exit(1);
}

console.log('check-packaging PASSED:');
console.log(`  source files scanned: ${sourceFiles.filter(f => !f.endsWith('.map')).length}`);
console.log(`  production assets scanned: ${distFiles.length}${distFiles.length ? '' : ' (dist/ not built)'}`);
console.log(`  pilot artifacts scanned: ${releaseFiles.length}${releaseFiles.length ? '' : ' (release/ not built)'}`);
console.log(`  flagged upstream files verified with notices intact: ${FLAGGED_FILES.length}`);