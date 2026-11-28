import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  detectBaseBranch,
  detectProjectTestProfile,
  detectTestCommand,
  runGit,
  runShellCommand,
} from '../git/gitRunner';

describe('detectBaseBranch & detectProjectTestProfile', () => {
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

  it('never falls back to pytest on empty or non-Python projects and detects ecosystem & subproject runners', async () => {
    // 1. Empty repo -> '' (no hardcoded pytest!)
    const emptyDir = await makeTempDir('fleet-notests-');
    await fs.writeFile(path.join(emptyDir, 'index.html'), '<h1>Hello</h1>', 'utf8');
    expect(await detectTestCommand(emptyDir)).toBe('');

    // 2. npm init -y repo with placeholder test script + tsconfig -> falls back to tsc --noEmit, NOT pytest
    const tsDir = await makeTempDir('fleet-ts-');
    await fs.writeFile(
      path.join(tsDir, 'package.json'),
      JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }),
      'utf8'
    );
    await fs.writeFile(path.join(tsDir, 'tsconfig.json'), '{}', 'utf8');
    expect(await detectTestCommand(tsDir)).toBe('npx tsc --noEmit');

    // 3. Monorepo / subfolder project (e.g. vscode-extension/package.json with pnpm)
    const monoDir = await makeTempDir('fleet-mono-');
    const subDir = path.join(monoDir, 'web-app');
    await fs.mkdir(subDir, { recursive: true });
    await fs.writeFile(path.join(subDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf8');
    await fs.writeFile(
      path.join(subDir, 'package.json'),
      JSON.stringify({ scripts: { test: 'vitest run' } }),
      'utf8'
    );
    const profile = await detectProjectTestProfile(monoDir);
    expect(profile.defaultCommand).toBe('cd web-app && pnpm test');
    expect(profile.detectedRunners).toEqual([
      { location: 'web-app', command: 'cd web-app && pnpm test', ecosystem: 'node' },
    ]);

    // 4. Rust & Go projects
    const rustDir = await makeTempDir('fleet-rust-');
    await fs.writeFile(path.join(rustDir, 'Cargo.toml'), '[package]\nname = "demo"\n', 'utf8');
    expect(await detectTestCommand(rustDir)).toBe('cargo test');
  });

  it('sets CI=true and terminates hung grandchild processes promptly on timeout instead of hanging', async () => {
    const dir = await makeTempDir('fleet-shell-');
    const ciCheck = await runShellCommand('node -e "process.stdout.write(String(process.env.CI))"', dir, 5_000);
    expect(ciCheck.status).toBe('passed');
    expect(ciCheck.stdout).toBe('true');

    // Spawn a shell that forks a grandchild holding stdout open for 30s; timeout=250ms must kill the tree quickly
    const start = Date.now();
    const res = await runShellCommand(
      'node -e "setInterval(() => {}, 1000)" & wait',
      dir,
      250
    );
    const elapsed = Date.now() - start;
    expect(res.status).toBe('timeout');
    expect(elapsed).toBeLessThan(4_000);
  });
});
