#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const webSrc = path.join(root, 'apps/web/src');
const serverOnly = path.join(webSrc, 'lib/utils/server-only.ts');
const utilsDir = path.join(webSrc, 'lib/utils');

const errors = [];

function walk(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(p);
    else if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(ent.name)) yieldFile(p);
  }
}

function yieldFile(file) {
  const rel = path.relative(root, file).replaceAll('\\\\','/');
  const src = fs.readFileSync(file, 'utf8');
  // browser-facing files must not import server-only utils
  const isServerOnly = rel.includes('/lib/utils/server-only.ts') || rel.includes('/lib/utils/server/');
  const importsServerOnly = /from\s+['\"][^'\"]*lib\/utils\/server-only['\"]/.test(src) || /from\s+['\"][^'\"]*lib\/utils\/server\//.test(src);
  if (!isServerOnly && importsServerOnly) {
    // allow only server contexts
    const serverContext = rel.includes('/app/api/') || rel.includes('/lib/storage/') || rel.includes('/scripts/') || rel.endsWith('.server.ts') || rel.endsWith('.server.tsx');
    if (!serverContext) errors.push(`${rel}: imports server-only util outside server context`);
  }

  // browser-safe utils barrel/files must not use node builtins
  if (rel.startsWith('apps/web/src/lib/utils/') && !rel.endsWith('.test.ts') && !isServerOnly) {
    if (/from\s+['\"]node:(fs|path|process|child_process|os)['\"]/.test(src) || /\bprocess\.(env|cwd|exit)\b/.test(src) || /require\(['\"](fs|path)['\"]\)/.test(src)) {
      errors.push(`${rel}: browser-safe utils must not use Node server APIs`);
    }
  }
}

walk(webSrc);

if (!fs.existsSync(serverOnly)) errors.push('apps/web/src/lib/utils/server-only.ts missing');

if (errors.length) {
  console.error('Utils boundary check failed:');
  for (const e of errors) console.error(`- ${e}`);
  process.exit(1);
}
console.log('Utils boundary check passed.');
