import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  assertOwnedByWorker,
  findOwnedPathOverlaps,
  resolveSafePath,
} from '../tools/pathGuard';

describe('pathGuard', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-pathguard-'));
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.git'), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('allows relative paths inside worktree and blocks escapes and .git', () => {
    const ok = resolveSafePath(tmpDir, 'src/index.ts');
    expect(ok.endsWith(path.join('src', 'index.ts'))).toBe(true);

    expect(() => resolveSafePath(tmpDir, '../outside.txt')).toThrow(/escape/i);
    expect(() => resolveSafePath(tmpDir, '/etc/passwd')).toThrow(/absolute/i);
    expect(() => resolveSafePath(tmpDir, '.git/config')).toThrow(/\.git/i);
  });

  it('enforces worker file ownership across exact paths, directories, and globs', () => {
    expect(() => assertOwnedByWorker('src/math.ts', ['src/math.ts'])).not.toThrow();
    expect(() => assertOwnedByWorker('src/api/routes.ts', ['src/api'])).not.toThrow();
    expect(() => assertOwnedByWorker('tests/math.test.ts', ['tests/**/*.test.ts'])).not.toThrow();

    expect(() => assertOwnedByWorker('tests/math.test.ts', ['src/math.ts'])).toThrow(
      /ownership violation/i
    );
  });

  it('detects overlapping ownedPaths between subtasks', () => {
    const disjoint = findOwnedPathOverlaps([
      { id: 'worker-1', ownedPaths: ['src/math.ts'] },
      { id: 'worker-2', ownedPaths: ['tests/math.test.ts'] },
    ]);
    expect(disjoint).toEqual([]);

    const overlapping = findOwnedPathOverlaps([
      { id: 'worker-1', ownedPaths: ['src'] },
      { id: 'worker-2', ownedPaths: ['src/math.ts'] },
    ]);
    expect(overlapping.length).toBeGreaterThan(0);
  });
});
