import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const clientDir = join(repoRoot, 'src', 'client');

/** Modules outside `src/client` that the browser client is allowed to reach. */
const ALLOWED_EXTERNAL_MODULES = new Set(['src/contracts/api.ts']);

const IMPORT_PATTERN =
  /(?:import|export)\s[^'"]*?from\s+['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;

const toRepoPath = (file: string): string => relative(repoRoot, file).split('\\').join('/');

const resolveSpecifier = (fromFile: string, specifier: string): string =>
  resolve(dirname(fromFile), specifier.replace(/\.js$/, '.ts'));

const collectImportGraph = (entry: string): Map<string, string[]> => {
  const graph = new Map<string, string[]>();
  const pending = [entry];

  while (pending.length > 0) {
    const file = pending.pop() as string;
    if (graph.has(file)) {
      continue;
    }

    const source = readFileSync(file, 'utf8');
    const specifiers = [...source.matchAll(IMPORT_PATTERN)].map((match) => match[1] ?? match[2]);
    graph.set(file, specifiers);

    for (const specifier of specifiers) {
      if (specifier.startsWith('.')) {
        pending.push(resolveSpecifier(file, specifier));
      }
    }
  }

  return graph;
};

describe('client entry point boundary', () => {
  const graph = collectImportGraph(join(clientDir, 'index.ts'));

  it('reaches only client modules and the shared API contract', () => {
    const outside = [...graph.keys()]
      .map(toRepoPath)
      .filter((file) => !file.startsWith('src/client/') && !ALLOWED_EXTERNAL_MODULES.has(file));

    expect(outside).toEqual([]);
  });

  it('imports no packages or Node built-ins', () => {
    const bare = [...graph.values()].flat().filter((specifier) => !specifier.startsWith('.'));

    expect(bare).toEqual([]);
  });

  it('covers every client module', () => {
    const clientFiles = readdirSync(clientDir)
      .filter((file) => file.endsWith('.ts'))
      .map((file) => `src/client/${file}`);
    const reached = new Set([...graph.keys()].map(toRepoPath));

    expect(clientFiles.filter((file) => !reached.has(file))).toEqual([]);
  });

  it('keeps the shared API contract free of imports', () => {
    const contractSource = readFileSync(join(repoRoot, 'src', 'contracts', 'api.ts'), 'utf8');

    expect([...contractSource.matchAll(IMPORT_PATTERN)]).toEqual([]);
  });

  it('is published as a separate package export', () => {
    const manifest = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
      exports: Record<string, { import: string; types: string }>;
    };

    expect(manifest.exports['./client']).toEqual({
      types: './dist/client/index.d.ts',
      import: './dist/client/index.js',
    });
    expect(manifest.exports['.'].import).toBe('./dist/index.js');
  });
});
