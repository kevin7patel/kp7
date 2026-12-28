// Fast privacy guard for this public repository.
// Ensures no Notion secrets (ntn_... / secret_...) appear in tracked source/test/doc files.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const SCAN_DIRS = ['src', 'config', 'tests', 'docs', 'scripts'];
const SECRET_RE = /\b(?:ntn_[A-Za-z0-9_-]{12,}|secret_[A-Za-z0-9_-]{16,})\b/g;

function walk(dir, files = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, files);
    else if (st.isFile()) files.push(full);
  }
  return files;
}

const findings = [];
for (const dir of SCAN_DIRS) {
  for (const file of walk(dir)) {
    if (file === 'scripts/check-privacy.mjs') continue;
    const text = readFileSync(file, 'utf8');
    const matches = text.match(SECRET_RE);
    if (matches) findings.push(`${file}: possible Notion token literal (${matches.length} match)`);
  }
}

if (findings.length) {
  console.error('Privacy check failed:\n' + findings.map((f) => `  - ${f}`).join('\n'));
  process.exit(1);
}
console.log('Privacy check OK — no Notion token literals found in tracked directories.');
