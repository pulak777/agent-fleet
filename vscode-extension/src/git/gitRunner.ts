import { execFile, spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const IGNORED_COMMIT_PATHSPECS = [
  ':(exclude)__pycache__',
  ':(exclude)**/__pycache__',
  ':(exclude)*.pyc',
  ':(exclude)*.pyo',
  ':(exclude).pytest_cache',
  ':(exclude)**/.pytest_cache',
  ':(exclude)node_modules',
  ':(exclude)**/node_modules',
  ':(exclude).DS_Store',
];

export interface GitCommandResult {
  returncode: number;
  stdout: string;
  stderr: string;
}

export class GitError extends Error {
  constructor(
    message: string,
    public readonly returncode: number,
    public readonly stdout: string,
    public readonly stderr: string
  ) {
    super(message);
    this.name = 'GitError';
  }
}

export async function runGit(
  cwd: string,
  args: string[],
  options: { check?: boolean; timeoutMs?: number } = {}
): Promise<GitCommandResult> {
  const timeout = options.timeoutMs ?? 30_000;
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      timeout,
      maxBuffer: 10 * 1024 * 1024,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    });
    return { returncode: 0, stdout: stdout ?? '', stderr: stderr ?? '' };
  } catch (err: unknown) {
    const e = err as {
      code?: number | string;
      stdout?: string;
      stderr?: string;
      message?: string;
    };
    const returncode = typeof e.code === 'number' ? e.code : 1;
    const stdout = e.stdout ?? '';
    const stderr = e.stderr ?? e.message ?? '';
    if (options.check) {
      throw new GitError(
        `git ${args.join(' ')} failed (exit ${returncode}): ${(stderr || stdout).trim()}`,
        returncode,
        stdout,
        stderr
      );
    }
    return { returncode, stdout, stderr };
  }
}

export async function detectBaseBranch(repoDir: string, override?: string): Promise<string> {
  if (override && override.trim()) {
    return override.trim();
  }

  const inside = await runGit(repoDir, ['rev-parse', '--is-inside-work-tree']);
  if (inside.returncode !== 0 || inside.stdout.trim() !== 'true') {
    const detail = (inside.stderr || inside.stdout).trim();
    throw new GitError(
      `Workspace folder "${repoDir}" is not a Git repository. Initialize Git and make an initial commit first.${detail ? ` (${detail})` : ''}`,
      inside.returncode || 1,
      inside.stdout,
      inside.stderr
    );
  }

  const hasHead = await runGit(repoDir, ['rev-parse', '--verify', 'HEAD']);
  if (hasHead.returncode !== 0) {
    throw new GitError(
      'Git repository has no commits yet. Create an initial commit (e.g. `git add -A && git commit -m "Initial commit"`) before running Agent Fleet.',
      hasHead.returncode || 1,
      hasHead.stdout,
      hasHead.stderr
    );
  }

  const head = await runGit(repoDir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (head.returncode === 0) {
    const branch = head.stdout.trim();
    if (branch && branch !== 'HEAD') {
      return branch;
    }
  }

  // Detached HEAD: try common default branches, then any local branch, then short commit SHA
  for (const candidate of ['main', 'master']) {
    const res = await runGit(repoDir, ['show-ref', '--verify', '--quiet', `refs/heads/${candidate}`]);
    if (res.returncode === 0) {
      return candidate;
    }
  }

  const anyLocal = await runGit(repoDir, [
    'for-each-ref',
    '--format=%(refname:short)',
    '--count=1',
    'refs/heads/',
  ]);
  if (anyLocal.returncode === 0 && anyLocal.stdout.trim()) {
    return anyLocal.stdout.trim();
  }

  const shortSha = await runGit(repoDir, ['rev-parse', '--short', 'HEAD']);
  if (shortSha.returncode === 0 && shortSha.stdout.trim()) {
    return shortSha.stdout.trim();
  }

  throw new GitError('Could not detect a valid Git base branch in repository.', 1, '', '');
}

export async function isWorkingTreeDirty(repoDir: string): Promise<boolean> {
  const res = await runGit(repoDir, ['status', '--porcelain']);
  return res.returncode === 0 && res.stdout.trim().length > 0;
}

export async function getHeadCommit(repoDir: string): Promise<string> {
  const res = await runGit(repoDir, ['rev-parse', 'HEAD'], { check: true });
  return res.stdout.trim();
}

export async function branchExists(repoDir: string, branch: string): Promise<boolean> {
  const res = await runGit(repoDir, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
  return res.returncode === 0;
}

export async function runShellCommand(
  command: string,
  cwd: string,
  timeoutMs: number
): Promise<{
  status: 'passed' | 'failed' | 'timeout' | 'error';
  returncode: number;
  stdout: string;
  stderr: string;
}> {
  if (!command || !command.trim()) {
    return { status: 'error', returncode: -1, stdout: '', stderr: 'Command must be non-empty.' };
  }

  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 2000).unref();
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      if (stdout.length > 50_000) {
        stdout = stdout.slice(-50_000);
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 50_000) {
        stderr = stderr.slice(-50_000);
      }
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ status: 'error', returncode: -1, stdout, stderr: err.message });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) {
        resolve({
          status: 'timeout',
          returncode: -1,
          stdout: stdout.slice(-3000),
          stderr: `Command timed out after ${Math.round(timeoutMs / 1000)}s.\n${stderr.slice(-2500)}`.trim(),
        });
        return;
      }
      const rc = code ?? 1;
      resolve({
        status: rc === 0 ? 'passed' : 'failed',
        returncode: rc,
        stdout: stdout.slice(-3000),
        stderr: stderr.slice(-3000),
      });
    });
  });
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export async function detectTestCommand(repoDir: string, configuredOverride?: string): Promise<string> {
  if (configuredOverride && configuredOverride.trim()) {
    return configuredOverride.trim();
  }
  if (await fileExists(path.join(repoDir, 'package.json'))) {
    try {
      const pkg = JSON.parse(await fs.readFile(path.join(repoDir, 'package.json'), 'utf8')) as {
        scripts?: Record<string, string>;
      };
      if (pkg.scripts?.test && !pkg.scripts.test.includes('no test specified')) {
        return 'npm test';
      }
    } catch {
      // ignore malformed package.json
    }
  }
  if (
    (await fileExists(path.join(repoDir, 'pyproject.toml'))) ||
    (await fileExists(path.join(repoDir, 'pytest.ini'))) ||
    (await fileExists(path.join(repoDir, 'requirements.txt')))
  ) {
    return 'pytest';
  }
  if (await fileExists(path.join(repoDir, 'Cargo.toml'))) {
    return 'cargo test';
  }
  if (await fileExists(path.join(repoDir, 'go.mod'))) {
    return 'go test ./...';
  }
  return 'pytest';
}
