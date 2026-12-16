import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));

function sources(dir: string): string[] {
  return readdirSync(join(SRC, dir), { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? sources(join(dir, entry.name)) : entry.name.endsWith('.ts') ? [join(dir, entry.name)] : [],
  );
}

const read = (file: string) => readFileSync(join(SRC, file), 'utf8');

describe('layout', () => {
  it('keeps the reusable core free of the example', () => {
    for (const file of sources('core')) {
      expect(read(file), file).not.toMatch(/from ['"]\.\.\/example/);
    }
  });

  it('keeps the agent and the eval runner free of the example, and the core free of both', () => {
    for (const file of [...sources('agent'), ...sources('eval')]) {
      expect(read(file), file).not.toMatch(/from ['"]\.\.\/example/);
    }
    for (const file of sources('agent')) {
      expect(read(file), file).not.toMatch(/from ['"]\.\.\/eval/);
    }
    for (const file of sources('core')) {
      expect(read(file), file).not.toMatch(/from ['"]\.\.\/(agent|eval)/);
    }
  });

  it('keeps the agent free of Node-only modules, so it runs in Workers too', () => {
    for (const file of sources('agent')) {
      expect(read(file), file).not.toMatch(/from ['"]node:/);
    }
  });

  it('keeps the Node-only stdio entry out of the core index used by Workers', () => {
    expect(read('core/index.ts')).not.toMatch(/['"]\.\/stdio['"]/);
  });

  it('gives tools no network access except the guarded upstream client', () => {
    for (const file of ['example/tools.ts']) {
      const code = read(file);
      expect(code, file).not.toMatch(/\bfetch\s*\(|XMLHttpRequest|WebSocket|node:https?|node:net|createUpstreamClient/);
    }
  });
});
