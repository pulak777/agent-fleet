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
  ':(exclude).venv',
  ':(exclude)**/.venv',
  ':(exclude)venv',
  ':(exclude)**/venv',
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

export interface DetectedTestRunner {
  location: string;
  command: string;
  ecosystem: string;
}

export interface ProjectTestProfile {
  defaultCommand: string;
  detectedRunners: DetectedTestRunner[];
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
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        PYTHONDONTWRITEBYTECODE: '1',
      },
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
    const useProcessGroup = process.platform !== 'win32';
    const child = spawn(command, {
      cwd,
      shell: true,
      detached: useProcessGroup,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        CI: 'true',
        GIT_TERMINAL_PROMPT: '0',
        PYTHONDONTWRITEBYTECODE: '1',
      },
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let hardForceResolveTimer: ReturnType<typeof setTimeout> | undefined;

    const killTree = (sig: NodeJS.Signals) => {
      if (useProcessGroup && child.pid) {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {
          // fall back to direct child kill
        }
      }
      try {
        child.kill(sig);
      } catch {
        // ignore already-exited child
      }
    };

    const finish = (result: {
      status: 'passed' | 'failed' | 'timeout' | 'error';
      returncode: number;
      stdout: string;
      stderr: string;
    }) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (hardForceResolveTimer) {
        clearTimeout(hardForceResolveTimer);
      }
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree('SIGTERM');
      setTimeout(() => killTree('SIGKILL'), 1500).unref();
      // Guarantee resolution even if a grandchild keeps stdout/stderr pipes open
      hardForceResolveTimer = setTimeout(() => {
        finish({
          status: 'timeout',
          returncode: -1,
          stdout: stdout.slice(-3000),
          stderr: `Command timed out after ${Math.round(timeoutMs / 1000)}s.\n${stderr.slice(-2500)}`.trim(),
        });
      }, 2500);
      hardForceResolveTimer.unref();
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
      finish({ status: 'error', returncode: -1, stdout, stderr: err.message });
    });

    child.on('close', (code) => {
      if (timedOut) {
        finish({
          status: 'timeout',
          returncode: -1,
          stdout: stdout.slice(-3000),
          stderr: `Command timed out after ${Math.round(timeoutMs / 1000)}s.\n${stderr.slice(-2500)}`.trim(),
        });
        return;
      }
      const rc = code ?? 1;
      finish({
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

async function readTextIfExists(p: string): Promise<string> {
  try {
    return await fs.readFile(p, 'utf8');
  } catch {
    return '';
  }
}

function prefixDirCommand(relDir: string, cmd: string): string {
  if (!relDir || relDir === '.') {
    return cmd;
  }
  const safeRel = relDir.includes(' ') ? `"${relDir}"` : relDir;
  return `cd ${safeRel} && ${cmd}`;
}

async function detectNodePackageManager(dir: string): Promise<'pnpm' | 'yarn' | 'bun' | 'npm'> {
  if (await fileExists(path.join(dir, 'pnpm-lock.yaml'))) {
    return 'pnpm';
  }
  if (await fileExists(path.join(dir, 'yarn.lock'))) {
    return 'yarn';
  }
  if ((await fileExists(path.join(dir, 'bun.lockb'))) || (await fileExists(path.join(dir, 'bun.lock')))) {
    return 'bun';
  }
  return 'npm';
}

async function detectRunnerInDirectory(
  dirPath: string,
  relDir: string
): Promise<DetectedTestRunner | null> {
  const loc = relDir || '.';

  // 1. Node / TypeScript / JavaScript
  const pkgJsonPath = path.join(dirPath, 'package.json');
  if (await fileExists(pkgJsonPath)) {
    try {
      const pkg = JSON.parse(await fs.readFile(pkgJsonPath, 'utf8')) as {
        scripts?: Record<string, string>;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const pm = await detectNodePackageManager(dirPath);
      const execPrefix = pm === 'npm' ? 'npx' : pm;
      const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };

      if (pkg.scripts?.test && !pkg.scripts.test.includes('no test specified')) {
        return {
          location: loc,
          command: prefixDirCommand(relDir, `${pm} test`),
          ecosystem: 'node',
        };
      }
      if (deps.vitest) {
        return {
          location: loc,
          command: prefixDirCommand(relDir, `${execPrefix} vitest run`),
          ecosystem: 'node',
        };
      }
      if (deps.jest) {
        return {
          location: loc,
          command: prefixDirCommand(relDir, `${execPrefix} jest`),
          ecosystem: 'node',
        };
      }
      if (deps.mocha) {
        return {
          location: loc,
          command: prefixDirCommand(relDir, `${execPrefix} mocha`),
          ecosystem: 'node',
        };
      }
      if (pkg.scripts?.typecheck) {
        return {
          location: loc,
          command: prefixDirCommand(relDir, `${pm} run typecheck`),
          ecosystem: 'node',
        };
      }
      if (await fileExists(path.join(dirPath, 'tsconfig.json'))) {
        return {
          location: loc,
          command: prefixDirCommand(relDir, `${execPrefix} tsc --noEmit`),
          ecosystem: 'typescript',
        };
      }
    } catch {
      // ignore malformed package.json
    }
  }

  // 2. Rust
  if (await fileExists(path.join(dirPath, 'Cargo.toml'))) {
    return {
      location: loc,
      command: prefixDirCommand(relDir, 'cargo test'),
      ecosystem: 'rust',
    };
  }

  // 3. Go
  if (await fileExists(path.join(dirPath, 'go.mod'))) {
    return {
      location: loc,
      command: prefixDirCommand(relDir, 'go test ./...'),
      ecosystem: 'go',
    };
  }

  // 4. JVM (Maven / Gradle)
  if (await fileExists(path.join(dirPath, 'pom.xml'))) {
    const hasWrapper = await fileExists(path.join(dirPath, 'mvnw'));
    return {
      location: loc,
      command: prefixDirCommand(relDir, hasWrapper ? './mvnw test' : 'mvn test'),
      ecosystem: 'maven',
    };
  }
  if (
    (await fileExists(path.join(dirPath, 'build.gradle'))) ||
    (await fileExists(path.join(dirPath, 'build.gradle.kts')))
  ) {
    const hasWrapper = await fileExists(path.join(dirPath, 'gradlew'));
    return {
      location: loc,
      command: prefixDirCommand(relDir, hasWrapper ? './gradlew test' : 'gradle test'),
      ecosystem: 'gradle',
    };
  }

  // 5. Python (inspect project config rather than blindly assuming pytest)
  const hasPytestIni =
    (await fileExists(path.join(dirPath, 'pytest.ini'))) ||
    (await fileExists(path.join(dirPath, 'conftest.py')));
  const pyprojectText = await readTextIfExists(path.join(dirPath, 'pyproject.toml'));
  const reqText = await readTextIfExists(path.join(dirPath, 'requirements.txt'));
  const setupCfgText = await readTextIfExists(path.join(dirPath, 'setup.cfg'));

  if (
    hasPytestIni ||
    /\bpytest\b/i.test(pyprojectText) ||
    /\bpytest\b/i.test(reqText) ||
    /\[tool:pytest\]/i.test(setupCfgText)
  ) {
    return {
      location: loc,
      command: prefixDirCommand(relDir, 'pytest'),
      ecosystem: 'python',
    };
  }
  if (await fileExists(path.join(dirPath, 'manage.py'))) {
    return {
      location: loc,
      command: prefixDirCommand(relDir, 'python3 manage.py test'),
      ecosystem: 'python-django',
    };
  }
  if (pyprojectText || reqText || (await fileExists(path.join(dirPath, 'setup.py')))) {
    if (
      (await fileExists(path.join(dirPath, 'tests'))) ||
      (await fileExists(path.join(dirPath, 'test')))
    ) {
      return {
        location: loc,
        command: prefixDirCommand(relDir, 'python3 -m unittest discover'),
        ecosystem: 'python',
      };
    }
  }

  // 6. .NET / C# / F#
  try {
    const entries = await fs.readdir(dirPath);
    if (entries.some((e) => /\.(sln|csproj|fsproj)$/i.test(e))) {
      return {
        location: loc,
        command: prefixDirCommand(relDir, 'dotnet test'),
        ecosystem: 'dotnet',
      };
    }
  } catch {
    // ignore unreadable directory
  }

  // 7. Ruby / PHP / Elixir / Swift / Dart / Makefile
  if (await fileExists(path.join(dirPath, 'Gemfile'))) {
    if (await fileExists(path.join(dirPath, 'spec'))) {
      return {
        location: loc,
        command: prefixDirCommand(relDir, 'bundle exec rspec'),
        ecosystem: 'ruby',
      };
    }
    if (await fileExists(path.join(dirPath, 'test'))) {
      return {
        location: loc,
        command: prefixDirCommand(relDir, 'bundle exec rake test'),
        ecosystem: 'ruby',
      };
    }
  }
  if (
    (await fileExists(path.join(dirPath, 'composer.json'))) &&
    ((await fileExists(path.join(dirPath, 'phpunit.xml'))) ||
      (await fileExists(path.join(dirPath, 'phpunit.xml.dist'))))
  ) {
    return {
      location: loc,
      command: prefixDirCommand(relDir, './vendor/bin/phpunit'),
      ecosystem: 'php',
    };
  }
  if (await fileExists(path.join(dirPath, 'mix.exs'))) {
    return {
      location: loc,
      command: prefixDirCommand(relDir, 'mix test'),
      ecosystem: 'elixir',
    };
  }
  if (await fileExists(path.join(dirPath, 'Package.swift'))) {
    return {
      location: loc,
      command: prefixDirCommand(relDir, 'swift test'),
      ecosystem: 'swift',
    };
  }
  if (await fileExists(path.join(dirPath, 'pubspec.yaml'))) {
    const pubspec = await readTextIfExists(path.join(dirPath, 'pubspec.yaml'));
    return {
      location: loc,
      command: prefixDirCommand(relDir, /\bflutter\s*:/i.test(pubspec) ? 'flutter test' : 'dart test'),
      ecosystem: 'dart',
    };
  }
  if (await fileExists(path.join(dirPath, 'Makefile'))) {
    const makefile = await readTextIfExists(path.join(dirPath, 'Makefile'));
    if (/^test\s*:/m.test(makefile)) {
      return {
        location: loc,
        command: prefixDirCommand(relDir, 'make test'),
        ecosystem: 'make',
      };
    }
  }

  return null;
}

const IGNORED_SUBPROJECT_DIRS = new Set([
  '.git',
  '.github',
  '.vscode',
  '.idea',
  'node_modules',
  'dist',
  'build',
  'out',
  'target',
  'vendor',
  '.venv',
  'venv',
  '__pycache__',
  'assets',
  'media',
  'docs',
]);

/**
 * Inspects the workspace root and immediate subprojects (monorepo packages/apps/subfolders)
 * to discover project-native test commands without any hardcoded language fallback.
 */
export async function detectProjectTestProfile(
  repoDir: string,
  configuredOverride?: string
): Promise<ProjectTestProfile> {
  if (configuredOverride && configuredOverride.trim()) {
    const trimmed = configuredOverride.trim();
    return {
      defaultCommand: trimmed,
      detectedRunners: [{ location: '.', command: trimmed, ecosystem: 'configured' }],
    };
  }

  const runners: DetectedTestRunner[] = [];
  const rootRunner = await detectRunnerInDirectory(repoDir, '');
  if (rootRunner) {
    runners.push(rootRunner);
  }

  // Also scan immediate child directories (and monorepo containers like packages/*, apps/*, services/*)
  try {
    const topEntries = await fs.readdir(repoDir, { withFileTypes: true });
    topEntries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of topEntries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || IGNORED_SUBPROJECT_DIRS.has(entry.name)) {
        continue;
      }
      const subFull = path.join(repoDir, entry.name);
      const subRunner = await detectRunnerInDirectory(subFull, entry.name);
      if (subRunner) {
        runners.push(subRunner);
        continue;
      }
      if (['packages', 'apps', 'services', 'crates'].includes(entry.name)) {
        const nestedEntries = await fs.readdir(subFull, { withFileTypes: true }).catch(() => []);
        nestedEntries.sort((a, b) => a.name.localeCompare(b.name));
        for (const nested of nestedEntries) {
          if (!nested.isDirectory() || nested.name.startsWith('.')) {
            continue;
          }
          const nestedRel = `${entry.name}/${nested.name}`;
          const nestedRunner = await detectRunnerInDirectory(
            path.join(subFull, nested.name),
            nestedRel
          );
          if (nestedRunner) {
            runners.push(nestedRunner);
          }
        }
      }
    }
  } catch {
    // ignore directory scan errors
  }

  let defaultCommand = '';
  if (rootRunner && runners.length === 1) {
    defaultCommand = rootRunner.command;
  } else if (!rootRunner && runners.length === 1) {
    defaultCommand = runners[0].command;
  } else if (rootRunner) {
    defaultCommand = rootRunner.command;
  }

  return {
    defaultCommand,
    detectedRunners: runners,
  };
}

export async function detectTestCommand(
  repoDir: string,
  configuredOverride?: string
): Promise<string> {
  const profile = await detectProjectTestProfile(repoDir, configuredOverride);
  return profile.defaultCommand;
}

export interface QuickCompileCheck {
  command: string;
  cwd: string;
  ecosystem: string;
}

/**
 * Walks up from a changed file's directory to `rootDir` to find the nearest ancestor containing
 * any of the specified marker filenames (e.g. `tsconfig.json`, `pom.xml`, `Cargo.toml`, `go.mod`).
 */
async function findNearestProjectDir(
  rootDir: string,
  relFile: string,
  markerFiles: string[]
): Promise<string | null> {
  const resolvedRoot = path.resolve(rootDir);
  let dir = path.dirname(path.resolve(resolvedRoot, relFile));
  while (dir.startsWith(resolvedRoot)) {
    for (const marker of markerFiles) {
      if (await fileExists(path.join(dir, marker))) {
        return dir;
      }
    }
    if (dir === resolvedRoot) {
      break;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  return null;
}

function quoteShellArg(arg: string): string {
  return `"${arg.replace(/(["\\$`])/g, '\\$1')}"`;
}

/**
 * Deterministically selects fast, zero-LLM-token syntax/compile checks for a worker's
 * changed files inside its worktree (tsc --noEmit, mvn test-compile, cargo check, go build,
 * py_compile, node --check) to catch typos & import bugs before committing.
 */
export async function detectQuickCompileChecks(
  worktreeDir: string,
  changedRelFiles: string[]
): Promise<QuickCompileCheck[]> {
  const checks: QuickCompileCheck[] = [];
  const seenKeys = new Set<string>();
  const resolvedRoot = path.resolve(worktreeDir);

  const existingFiles: string[] = [];
  for (const rel of changedRelFiles) {
    if (await fileExists(path.join(resolvedRoot, rel))) {
      existingFiles.push(rel);
    }
  }
  if (existingFiles.length === 0) {
    return checks;
  }

  const addCheck = (check: QuickCompileCheck) => {
    const key = `${check.cwd}::${check.command}`;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      checks.push(check);
    }
  };

  // TypeScript: tsc --noEmit in nearest tsconfig.json directory
  for (const rel of existingFiles.filter((f) => /\.(ts|tsx|mts|cts)$/i.test(f))) {
    const dir = await findNearestProjectDir(resolvedRoot, rel, ['tsconfig.json']);
    if (dir) {
      const pm = await detectNodePackageManager(dir);
      const execPrefix = pm === 'npm' ? 'npx' : pm;
      addCheck({ command: `${execPrefix} tsc --noEmit`, cwd: dir, ecosystem: 'typescript' });
    }
  }

  // Java / Kotlin (Maven or Gradle)
  for (const rel of existingFiles.filter((f) => /\.(java|kt|kts)$/i.test(f))) {
    const mavenDir = await findNearestProjectDir(resolvedRoot, rel, ['pom.xml']);
    if (mavenDir) {
      const hasWrapper = await fileExists(path.join(mavenDir, 'mvnw'));
      addCheck({
        command: hasWrapper ? './mvnw test-compile -q' : 'mvn test-compile -q',
        cwd: mavenDir,
        ecosystem: 'maven',
      });
      continue;
    }
    const gradleDir = await findNearestProjectDir(resolvedRoot, rel, [
      'build.gradle',
      'build.gradle.kts',
    ]);
    if (gradleDir) {
      const hasWrapper = await fileExists(path.join(gradleDir, 'gradlew'));
      addCheck({
        command: hasWrapper ? './gradlew testClasses -q' : 'gradle testClasses -q',
        cwd: gradleDir,
        ecosystem: 'gradle',
      });
    }
  }

  // Rust: cargo check
  for (const rel of existingFiles.filter((f) => /\.rs$/i.test(f))) {
    const dir = await findNearestProjectDir(resolvedRoot, rel, ['Cargo.toml']);
    if (dir) {
      addCheck({ command: 'cargo check', cwd: dir, ecosystem: 'rust' });
    }
  }

  // Go: go build ./...
  for (const rel of existingFiles.filter((f) => /\.go$/i.test(f))) {
    const dir = await findNearestProjectDir(resolvedRoot, rel, ['go.mod']);
    if (dir) {
      addCheck({ command: 'go build ./...', cwd: dir, ecosystem: 'go' });
    }
  }

  // Python: fast syntax check via py_compile
  const pyFiles = existingFiles.filter((f) => /\.py$/i.test(f));
  if (pyFiles.length > 0) {
    addCheck({
      command: `python3 -m py_compile ${pyFiles.map(quoteShellArg).join(' ')}`,
      cwd: resolvedRoot,
      ecosystem: 'python',
    });
  }

  // JavaScript / ESM: fast syntax check via node --check
  const jsFiles = existingFiles.filter((f) => /\.(mjs|cjs|js)$/i.test(f));
  if (jsFiles.length > 0) {
    for (const jsFile of jsFiles) {
      addCheck({
        command: `node --check ${quoteShellArg(jsFile)}`,
        cwd: resolvedRoot,
        ecosystem: 'javascript',
      });
    }
  }

  return checks;
}
