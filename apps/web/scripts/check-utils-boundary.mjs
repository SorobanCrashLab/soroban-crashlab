#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const NODE_IMPORT_PATTERNS = [
  /(?:from|import)\s*['"](node:[a-zA-Z0-9_/-]+)['"]/g,
  /\bimport\s*\(\s*['"](node:[a-zA-Z0-9_/-]+)['"]\s*\)/g,
  /\brequire\s*\(\s*['"](node:[a-zA-Z0-9_/-]+)['"]\s*\)/g,
  /\b(__WEBPACK_EXTERNAL_MODULE_node_[a-zA-Z0-9_]+__)\b/g,
];

function walkFiles(dir, predicate, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(p, predicate, out);
    else if (predicate(ent.name, p)) out.push(p);
  }
  return out;
}

/**
 * Scans compiled client chunk JS files (e.g. `.next/static/chunks`) for any
 * leaked `node:` module specifiers or webpack node external placeholders.
 *
 * @param {string} chunksDir
 */
export function scanClientChunksForNodeImports(chunksDir) {
  if (!fs.existsSync(chunksDir)) {
    return { exists: false, scannedFiles: 0, violations: [] };
  }

  const chunkFiles = walkFiles(chunksDir, (name) => /\.(js|mjs|cjs)$/.test(name));
  const violations = [];

  for (const file of chunkFiles) {
    const rel = path.relative(chunksDir, file).replaceAll('\\', '/');
    const src = fs.readFileSync(file, 'utf8');
    const seen = new Set();

    for (const basePattern of NODE_IMPORT_PATTERNS) {
      const pattern = new RegExp(basePattern.source, basePattern.flags);
      let match;
      while ((match = pattern.exec(src)) !== null) {
        const specifier = match[1];
        const key = `${rel}:${specifier}:${match.index}`;
        if (seen.has(key)) continue;
        seen.add(key);

        const prefix = src.slice(0, match.index);
        const line = prefix.split('\n').length;
        const snippet = src
          .slice(Math.max(0, match.index - 24), Math.min(src.length, match.index + match[0].length + 24))
          .replace(/\s+/g, ' ')
          .trim();

        violations.push({
          file: rel,
          fullPath: file,
          specifier,
          line,
          snippet,
        });
      }
    }
  }

  return {
    exists: true,
    scannedFiles: chunkFiles.length,
    violations,
  };
}

/**
 * Scans `apps/web/src` for server-only util leaks and `node:` imports inside
 * browser-safe utility modules.
 *
 * @param {string} webDir
 */
export function scanUtilsSourceBoundary(webDir) {
  const webSrc = path.join(webDir, 'src');
  const serverOnly = path.join(webSrc, 'lib/utils/server-only.ts');
  const errors = [];

  if (!fs.existsSync(webSrc)) {
    errors.push(`${webSrc}: src directory missing`);
    return errors;
  }

  const files = walkFiles(webSrc, (name) => /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(name));
  for (const file of files) {
    const rel = path.relative(webDir, file).replaceAll('\\', '/');
    const src = fs.readFileSync(file, 'utf8');
    const isServerOnly =
      rel.includes('lib/utils/server-only.ts') || rel.includes('lib/utils/server/');
    const importsServerOnly =
      /from\s+['"][^'"]*lib\/utils\/server-only['"]/.test(src) ||
      /from\s+['"][^'"]*lib\/utils\/server\//.test(src);

    if (!isServerOnly && importsServerOnly && !rel.endsWith('.test.ts') && !rel.endsWith('.test.tsx')) {
      const serverContext =
        rel.includes('app/api/') ||
        rel.includes('lib/storage/') ||
        rel.includes('scripts/') ||
        rel.endsWith('.server.ts') ||
        rel.endsWith('.server.tsx');
      if (!serverContext) {
        errors.push(`${rel}: imports server-only util outside server context`);
      }
    }

    if (rel.startsWith('src/lib/utils/') && !rel.endsWith('.test.ts') && !isServerOnly) {
      if (
        /from\s+['"]node:[a-zA-Z0-9_/-]+['"]/.test(src) ||
        /\bprocess\.(env|cwd|exit)\b/.test(src) ||
        /require\(['"](?:node:)?(fs|path|crypto|child_process|os)['"]\)/.test(src)
      ) {
        errors.push(`${rel}: browser-safe utils must not use Node server APIs`);
      }
    }
  }

  if (!fs.existsSync(serverOnly)) {
    errors.push('src/lib/utils/server-only.ts missing');
  }

  return errors;
}

/** @param {string} [cwd] */
export function resolveWebDir(cwd = process.cwd()) {
  if (fs.existsSync(path.join(cwd, 'apps', 'web', 'src'))) {
    return path.join(cwd, 'apps', 'web');
  }
  return cwd;
}

/**
 * @param {{ cwd?: string; requireChunks?: boolean; chunksDir?: string }} [options]
 */
export function runBoundaryCheck({ cwd = process.cwd(), requireChunks = false, chunksDir } = {}) {
  const webDir = resolveWebDir(cwd);
  const resolvedChunksDir = chunksDir ?? path.join(webDir, '.next', 'static', 'chunks');
  const errors = scanUtilsSourceBoundary(webDir);
  const chunkResult = scanClientChunksForNodeImports(resolvedChunksDir);

  if (requireChunks && !chunkResult.exists) {
    errors.push(
      `${path.relative(cwd, resolvedChunksDir) || '.next/static/chunks'}: client chunks directory missing (run next build first)`,
    );
  }

  for (const v of chunkResult.violations) {
    errors.push(`.next/static/chunks/${v.file}:${v.line}: client chunk references ${v.specifier} (${v.snippet})`);
  }

  return {
    ok: errors.length === 0,
    errors,
    scannedChunks: chunkResult.scannedFiles,
    chunksFound: chunkResult.exists,
  };
}

const isCli =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isCli) {
  const requireChunks = process.argv.includes('--require-chunks');
  const chunksArgIndex = process.argv.indexOf('--chunks-dir');
  const chunksDir = chunksArgIndex >= 0 ? path.resolve(process.argv[chunksArgIndex + 1]) : undefined;
  const result = runBoundaryCheck({ requireChunks, chunksDir });

  if (!result.ok) {
    console.error('Browser-bundle boundary check failed:');
    for (const e of result.errors) console.error(`- ${e}`);
    process.exit(1);
  }
  const chunkSummary = result.chunksFound
    ? ` (${result.scannedChunks} client chunks verified clean)`
    : ' (no .next/static/chunks present; source boundary verified)';
  console.log(`Utils & client-chunk boundary check passed.${chunkSummary}`);
}
