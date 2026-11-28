import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { detectBaseBranch, runGit } from '../git/gitRunner';

describe('detectBaseBranch', () => {
  const tempDirs: string[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('gives an actionable error when folder is not a Git repository', async () => {
    const dir = await makeTempDir('fleet-nogit-');
    await expect(detectBaseBranch(dir)).rejects.toThrow(/not a Git repository/i);
  });

  it('gives an actionable error when Git repo has no commits yet', async () => {
    const dir = await makeTempDir('fleet-emptygit-');
    await runGit(dir, ['init'], { check: true });
    await expect(detectBaseBranch(dir)).rejects.toThrow(/no commits yet/i);
  });

  it('detects the active branch and falls back cleanly on detached HEAD', async () => {
    const dir = await makeTempDir('fleet-detached-');
    await runGit(dir, ['init', '-b', 'develop'], { check: true });
    await runGit(dir, ['config', 'user.email', 'test@example.com'], { check: true });
    await runGit(dir, ['config', 'user.name', 'Test'], { check: true });
    await fs.writeFile(path.join(dir, 'README.md'), 'hello\n', 'utf8');
    await runGit(dir, ['add', '.'], { check: true });
    await runGit(dir, ['commit', '-m', 'init'], { check: true });

    expect(await detectBaseBranch(dir)).toBe('develop');

    // Detach HEAD — should still resolve 'develop' instead of failing
    await runGit(dir, ['checkout', '--detach', 'HEAD'], { check: true });
    expect(await detectBaseBranch(dir)).toBe('develop');
  });
});
