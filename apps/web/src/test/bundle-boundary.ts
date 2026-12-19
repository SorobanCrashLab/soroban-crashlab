import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';

export interface ModuleViolation {
  entryFile: string;
  importerFile: string;
  specifier: string;
  resolvedFile?: string;
  reason: 'node-builtin' | 'server-only-module';
  chain: string[];
}

export interface ChunkViolation {
  file: string;
  specifier: string;
  line: number;
  snippet: string;
}

export interface ClientGraphScanResult {
  entryCount: number;
  visitedCount: number;
  violations: ModuleViolation[];
}

export interface ClientChunkScanResult {
  exists: boolean;
  scannedFiles: number;
  violations: ChunkViolation[];
}

const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.js', '.jsx', '.mjs', '.cjs'] as const;
const INDEX_FILES = ['index.ts', 'index.tsx', 'index.mts', 'index.js', 'index.mjs'] as const;
const CHUNK_NODE_PATTERNS = [
  /(?:from|import)\s*['"](node:[a-zA-Z0-9_/-]+)['"]/g,
  /\bimport\s*\(\s*['"](node:[a-zA-Z0-9_/-]+)['"]\s*\)/g,
  /\brequire\s*\(\s*['"](node:[a-zA-Z0-9_/-]+)['"]\s*\)/g,
  /\b(__WEBPACK_EXTERNAL_MODULE_node_[a-zA-Z0-9_]+__)\b/g,
];

function walkFiles(dir: string, predicate: (name: string, fullPath: string) => boolean, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(full, predicate, out);
    else if (predicate(ent.name, full)) out.push(full);
  }
  return out;
}

function isSourceFile(name: string): boolean {
  return /\.(ts|tsx|mts|js|jsx|mjs)$/.test(name) && !/\.test\.(ts|tsx|js|jsx)$/.test(name) && !name.endsWith('.d.ts');
}

export function hasUseClientDirective(sourceText: string, fileName = 'file.tsx'): boolean {
  const sourceFile = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true);
  for (const stmt of sourceFile.statements) {
    if (!ts.isExpressionStatement(stmt)) break;
    if (ts.isStringLiteral(stmt.expression)) {
      if (stmt.expression.text === 'use client') return true;
      continue;
    }
    break;
  }
  return false;
}

export function collectClientEntrypoints(
  srcRoot: string,
  scanSubdirs: readonly string[] = ['app', 'components', 'features', 'lib/utils', 'lib/streaming', 'lib/timeline-sync'],
): string[] {
  const entries = new Set<string>();

  for (const subdir of scanSubdirs) {
    const targetDir = path.join(srcRoot, subdir);
    if (!fs.existsSync(targetDir)) continue;

    for (const file of walkFiles(targetDir, (name) => isSourceFile(name))) {
      const rel = path.relative(srcRoot, file).replaceAll('\\', '/');
      if (rel.startsWith('lib/utils/') && !rel.endsWith('server-only.ts') && !rel.includes('lib/utils/server/')) {
        entries.add(file);
        continue;
      }
      const text = fs.readFileSync(file, 'utf8');
      if (hasUseClientDirective(text, file)) {
        entries.add(file);
      }
    }
  }

  return [...entries].sort();
}

export function extractRuntimeImportSpecifiers(sourceText: string, fileName = 'file.ts'): string[] {
  const sourceFile = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true);
  const specifiers: string[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const isTypeOnly =
        Boolean(clause?.isTypeOnly) ||
        (clause?.namedBindings !== undefined &&
          ts.isNamedImports(clause.namedBindings) &&
          clause.namedBindings.elements.length > 0 &&
          clause.namedBindings.elements.every((el) => el.isTypeOnly));
      if (!isTypeOnly && ts.isStringLiteral(node.moduleSpecifier)) {
        specifiers.push(node.moduleSpecifier.text);
      }
    } else if (ts.isExportDeclaration(node)) {
      const isTypeOnly =
        node.isTypeOnly ||
        (node.exportClause !== undefined &&
          ts.isNamedExports(node.exportClause) &&
          node.exportClause.elements.length > 0 &&
          node.exportClause.elements.every((el) => el.isTypeOnly));
      if (!isTypeOnly && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        specifiers.push(node.moduleSpecifier.text);
      }
    } else if (ts.isCallExpression(node)) {
      const firstArg = node.arguments[0];
      if (firstArg && ts.isStringLiteral(firstArg)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          specifiers.push(firstArg.text);
        } else if (ts.isIdentifier(node.expression) && node.expression.text === 'require') {
          specifiers.push(firstArg.text);
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return specifiers;
}

function resolveLocalModule(fromFile: string, specifier: string, srcRoot: string): string | null {
  let base: string | null = null;
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    base = path.resolve(path.dirname(fromFile), specifier);
  } else if (specifier.startsWith('@/')) {
    base = path.resolve(srcRoot, specifier.slice(2));
  }
  if (!base) return null;

  const candidates = [base];
  if (/\.(js|jsx|mjs)$/.test(base)) {
    const stem = base.replace(/\.(js|jsx|mjs)$/, '');
    for (const ext of SOURCE_EXTENSIONS) candidates.push(`${stem}${ext}`);
  } else {
    for (const ext of SOURCE_EXTENSIONS) candidates.push(`${base}${ext}`);
  }
  for (const idx of INDEX_FILES) {
    candidates.push(path.join(base, idx));
  }

  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

function isServerOnlyPath(resolvedFile: string, srcRoot: string): boolean {
  const rel = path.relative(srcRoot, resolvedFile).replaceAll('\\', '/');
  return (
    rel === 'lib/utils/server-only.ts' ||
    rel.startsWith('lib/utils/server/') ||
    rel.endsWith('.server.ts') ||
    rel.endsWith('.server.tsx')
  );
}

export function scanClientModuleGraph(
  srcRoot: string,
  entryFiles: readonly string[] = collectClientEntrypoints(srcRoot),
): ClientGraphScanResult {
  const visited = new Set<string>();
  const violations: ModuleViolation[] = [];

  for (const entry of entryFiles) {
    const entryRel = path.relative(srcRoot, entry).replaceAll('\\', '/');
    const stack: Array<{ file: string; chain: string[] }> = [{ file: entry, chain: [entryRel] }];
    const entryVisited = new Set<string>([entry]);

    while (stack.length > 0) {
      const current = stack.pop()!;
      visited.add(current.file);
      const sourceText = fs.readFileSync(current.file, 'utf8');
      const importerRel = path.relative(srcRoot, current.file).replaceAll('\\', '/');
      const specifiers = extractRuntimeImportSpecifiers(sourceText, current.file);

      for (const spec of specifiers) {
        if (spec.startsWith('node:')) {
          violations.push({
            entryFile: entryRel,
            importerFile: importerRel,
            specifier: spec,
            reason: 'node-builtin',
            chain: [...current.chain, spec],
          });
          continue;
        }

        const resolved = resolveLocalModule(current.file, spec, srcRoot);
        if (!resolved) continue;

        const resolvedRel = path.relative(srcRoot, resolved).replaceAll('\\', '/');
        if (isServerOnlyPath(resolved, srcRoot)) {
          violations.push({
            entryFile: entryRel,
            importerFile: importerRel,
            specifier: spec,
            resolvedFile: resolvedRel,
            reason: 'server-only-module',
            chain: [...current.chain, resolvedRel],
          });
          continue;
        }

        if (!entryVisited.has(resolved)) {
          entryVisited.add(resolved);
          stack.push({ file: resolved, chain: [...current.chain, resolvedRel] });
        }
      }
    }
  }

  return {
    entryCount: entryFiles.length,
    visitedCount: visited.size,
    violations,
  };
}

export function scanClientChunks(chunksDir: string): ClientChunkScanResult {
  if (!fs.existsSync(chunksDir)) {
    return { exists: false, scannedFiles: 0, violations: [] };
  }

  const files = walkFiles(chunksDir, (name) => /\.(js|mjs|cjs)$/.test(name));
  const violations: ChunkViolation[] = [];

  for (const file of files) {
    const rel = path.relative(chunksDir, file).replaceAll('\\', '/');
    const src = fs.readFileSync(file, 'utf8');
    const seen = new Set<string>();

    for (const basePattern of CHUNK_NODE_PATTERNS) {
      const pattern = new RegExp(basePattern.source, basePattern.flags);
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(src)) !== null) {
        const specifier = match[1];
        const key = `${rel}:${specifier}:${match.index}`;
        if (seen.has(key)) continue;
        seen.add(key);

        const line = src.slice(0, match.index).split('\n').length;
        const snippet = src
          .slice(Math.max(0, match.index - 24), Math.min(src.length, match.index + match[0].length + 24))
          .replace(/\s+/g, ' ')
          .trim();

        violations.push({ file: rel, specifier, line, snippet });
      }
    }
  }

  return {
    exists: true,
    scannedFiles: files.length,
    violations,
  };
}

export function evaluateTsInBrowserSandbox(tsFilePath: string): Record<string, unknown> {
  const source = fs.readFileSync(tsFilePath, 'utf8');
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: tsFilePath,
  }).outputText;

  const moduleExports: Record<string, unknown> = {};
  const sandbox: Record<string, unknown> = {
    exports: moduleExports,
    module: { exports: moduleExports },
    document: {},
    Math,
    Array,
    Number,
    String,
    Boolean,
    Object,
    JSON,
    Error,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  const context = vm.createContext(sandbox);
  vm.runInContext(transpiled, context, { filename: tsFilePath });
  return (sandbox.module as { exports: Record<string, unknown> }).exports;
}
