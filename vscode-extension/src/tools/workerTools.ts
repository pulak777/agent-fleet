import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  detectQuickCompileChecks,
  IGNORED_COMMIT_PATHSPECS,
  runGit,
  runShellCommand,
} from '../git/gitRunner';
import { withWorktreeCommitLock } from '../git/worktreeManager';
import type { AgentToolDefinition } from '../types';
import {
  assertOwnedByWorker,
  isPathOwnedByWorker,
  normalizePosixPath,
  resolveSafePath,
} from './pathGuard';

const SKIPPED_DIRS = new Set(['.git', '__pycache__', '.pytest_cache', 'node_modules', 'target', 'build', 'dist']);

async function listWorktreeFiles(rootDir: string, baseDir: string, maxFiles = 250): Promise<string[]> {
  const files: string[] = [];
  async function walk(dir: string): Promise<void> {
    if (files.length >= maxFiles) {
      return;
    }
    const entries = await fs.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= maxFiles) {
        return;
      }
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) {
          await walk(path.join(dir, entry.name));
        }
      } else if (entry.isFile()) {
        files.push(path.relative(rootDir, path.join(dir, entry.name)).replace(/\\/g, '/'));
      }
    }
  }
  await walk(baseDir);
  return files;
}

export interface WorkerToolsOptions {
  worktreeDir: string;
  branchName: string;
  ownedPaths: string[];
  testTimeoutMs: number;
  onCommitted?: () => void;
}

/**
 * Parses `git status --porcelain -uall` output to extract relative POSIX paths of modified,
 * added, untracked, or deleted files.
 */
function parsePorcelainPaths(stdout: string): string[] {
  const paths: string[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (rawLine.length < 4) {
      continue;
    }
    let filePart = rawLine.slice(3).trim();
    const arrowIdx = filePart.indexOf(' -> ');
    if (arrowIdx >= 0) {
      filePart = filePart.slice(arrowIdx + 4).trim();
    }
    if (filePart.startsWith('"') && filePart.endsWith('"')) {
      filePart = filePart.slice(1, -1);
    }
    const norm = normalizePosixPath(filePart);
    if (norm) {
      paths.push(norm);
    }
  }
  return Array.from(new Set(paths));
}

function isIgnoredArtifactPath(relPath: string): boolean {
  const norm = normalizePosixPath(relPath);
  return (
    norm === '.DS_Store' ||
    norm.endsWith('/.DS_Store') ||
    norm.includes('__pycache__/') ||
    norm.startsWith('__pycache__/') ||
    norm.endsWith('.pyc') ||
    norm.endsWith('.pyo') ||
    norm.includes('.pytest_cache/') ||
    norm.startsWith('.pytest_cache/') ||
    norm.includes('node_modules/') ||
    norm.startsWith('node_modules/')
  );
}

/**
 * File I/O, surgical edit, test runner, and git commit tools locked to the session's
 * Git worktree and strictly enforced against this worker's declared `ownedPaths`.
 */
export function makeWorkerTools(options: WorkerToolsOptions): AgentToolDefinition[] {
  const root = path.resolve(options.worktreeDir);

  return [
    {
      name: 'write_file',
      description:
        'Create a new file or replace the entire contents of an existing file inside this worker’s owned paths. Prefer `edit_file` for small targeted edits to existing files.',
      inputSchema: {
        type: 'object',
        properties: {
          rel_path: { type: 'string', description: 'Relative path inside the worktree.' },
          content: { type: 'string', description: 'Full UTF-8 file content.' },
        },
        required: ['rel_path', 'content'],
      },
      execute: async (input) => {
        try {
          const relPath = String(input.rel_path ?? '');
          const content = String(input.content ?? '');
          const target = resolveSafePath(root, relPath);
          assertOwnedByWorker(relPath, options.ownedPaths);
          await fs.mkdir(path.dirname(target), { recursive: true });
          await fs.writeFile(target, content, 'utf8');
          return { status: 'success', path: relPath };
        } catch (err) {
          return { status: 'error', message: err instanceof Error ? err.message : String(err) };
        }
      },
    },
    {
      name: 'edit_file',
      description:
        'Surgically replace an exact target substring in an existing file inside this worker’s owned paths. Much faster and cheaper than write_file for targeted fixes.',
      inputSchema: {
        type: 'object',
        properties: {
          rel_path: { type: 'string', description: 'Relative path to an existing file inside the worktree.' },
          target: {
            type: 'string',
            description:
              'Exact existing text block to replace (include enough surrounding context lines so it matches uniquely).',
          },
          replacement: {
            type: 'string',
            description: 'Replacement text (may be empty string to delete the target block).',
          },
        },
        required: ['rel_path', 'target', 'replacement'],
      },
      execute: async (input) => {
        try {
          const relPath = String(input.rel_path ?? '');
          const targetText = String(input.target ?? '');
          const replacement = String(input.replacement ?? '');
          if (!targetText) {
            return { status: 'error', message: 'target must be a non-empty string.' };
          }
          const targetPath = resolveSafePath(root, relPath);
          assertOwnedByWorker(relPath, options.ownedPaths);
          const original = await fs.readFile(targetPath, 'utf8');

          const firstIdx = original.indexOf(targetText);
          if (firstIdx === -1) {
            return {
              status: 'error',
              message: `Target text not found in "${relPath}". Call read_file to inspect exact contents and whitespace.`,
            };
          }
          const secondIdx = original.indexOf(targetText, firstIdx + 1);
          if (secondIdx !== -1) {
            let count = 2;
            let pos = secondIdx + 1;
            while ((pos = original.indexOf(targetText, pos)) !== -1) {
              count += 1;
              pos += 1;
            }
            return {
              status: 'error',
              message: `Target text matched ${count} occurrences in "${relPath}". Provide more surrounding context lines to uniquely identify the edit.`,
            };
          }

          const updated =
            original.slice(0, firstIdx) + replacement + original.slice(firstIdx + targetText.length);
          await fs.writeFile(targetPath, updated, 'utf8');

          const oldLines = targetText.split(/\r?\n/).length;
          const newLines = replacement ? replacement.split(/\r?\n/).length : 0;
          const totalLines = updated.split(/\r?\n/).length;
          return {
            status: 'success',
            path: relPath,
            removedLines: oldLines,
            addedLines: newLines,
            totalLines,
          };
        } catch (err) {
          return { status: 'error', message: err instanceof Error ? err.message : String(err) };
        }
      },
    },
    {
      name: 'read_file',
      description:
        'Read a UTF-8 text file inside this worker’s isolated Git worktree. Optionally pass start_line and end_line (1-based) to read a targeted slice of a large file.',
      inputSchema: {
        type: 'object',
        properties: {
          rel_path: { type: 'string', description: 'Relative path inside the worktree.' },
          start_line: { type: 'number', description: 'Optional 1-based start line.' },
          end_line: { type: 'number', description: 'Optional 1-based inclusive end line.' },
        },
        required: ['rel_path'],
      },
      execute: async (input) => {
        try {
          const relPath = String(input.rel_path ?? '');
          const target = resolveSafePath(root, relPath);
          const raw = await fs.readFile(target, 'utf8');
          const allLines = raw.split(/\r?\n/);
          const totalLines = allLines.length;

          const startLine =
            typeof input.start_line === 'number' && Number.isFinite(input.start_line)
              ? Math.max(1, Math.floor(input.start_line))
              : 1;
          const endLine =
            typeof input.end_line === 'number' && Number.isFinite(input.end_line)
              ? Math.min(totalLines, Math.max(startLine, Math.floor(input.end_line)))
              : totalLines;

          const sliced =
            startLine > 1 || endLine < totalLines
              ? allLines.slice(startLine - 1, endLine).join('\n')
              : raw;
          const content =
            sliced.length > 10_000 ? `${sliced.slice(0, 10_000)}\n... [truncated]` : sliced;
          return { status: 'success', totalLines, startLine, endLine, content };
        } catch (err) {
          return { status: 'error', message: err instanceof Error ? err.message : String(err) };
        }
      },
    },
    {
      name: 'list_files',
      description: 'List relative file paths inside this worker’s isolated Git worktree.',
      inputSchema: {
        type: 'object',
        properties: {
          rel_dir: { type: 'string', description: 'Optional relative directory (defaults to ".").' },
        },
      },
      execute: async (input) => {
        try {
          const relDir = typeof input.rel_dir === 'string' && input.rel_dir.trim() ? input.rel_dir : '.';
          const base = resolveSafePath(root, relDir);
          const files = await listWorktreeFiles(root, base);
          return { status: 'success', files };
        } catch (err) {
          return { status: 'error', message: err instanceof Error ? err.message : String(err) };
        }
      },
    },
    {
      name: 'run_tests',
      description: 'Run tests or syntax checks inside this worker’s isolated Git worktree.',
      inputSchema: {
        type: 'object',
        properties: {
          command: {
            type: 'string',
            description:
              'Shell command matching the project ecosystem (e.g. npm test, cargo test, go test, dotnet test, etc.).',
          },
        },
        required: ['command'],
      },
      execute: async (input) => {
        const command = String(input.command ?? '').trim();
        return runShellCommand(command, root, options.testTimeoutMs);
      },
    },
    {
      name: 'commit_worktree',
      description:
        'Run a fast pre-commit syntax/compile check on your owned changed files, then stage and commit them onto the session Git branch.',
      inputSchema: {
        type: 'object',
        properties: {
          message: { type: 'string', description: 'Commit message describing the changes.' },
        },
        required: ['message'],
      },
      execute: async (input) => {
        const commitMsg =
          String(input.message ?? '').trim() || `chore(${options.branchName}): update files`;
        const skipCompileCheck = Boolean(input._skipCompileCheck);

        return withWorktreeCommitLock(root, async () => {
          const statusRes = await runGit(root, ['status', '--porcelain', '-uall']);
          if (statusRes.returncode !== 0) {
            return {
              status: 'error',
              branch: options.branchName,
              output: (statusRes.stdout + statusRes.stderr).trim(),
            };
          }

          const allChanged = parsePorcelainPaths(statusRes.stdout).filter(
            (p) => !isIgnoredArtifactPath(p)
          );
          const ownedChanged = allChanged.filter((p) =>
            isPathOwnedByWorker(p, options.ownedPaths)
          );

          if (ownedChanged.length === 0) {
            return { status: 'no_changes', branch: options.branchName };
          }

          // Deterministic 0-LLM-token pre-commit compile/syntax check
          if (!skipCompileCheck) {
            const checks = await detectQuickCompileChecks(root, ownedChanged);
            for (const check of checks) {
              const checkTimeout = Math.min(options.testTimeoutMs, 60_000);
              const res = await runShellCommand(check.command, check.cwd, checkTimeout);
              if (res.status !== 'passed') {
                const combined = [res.stderr, res.stdout].filter(Boolean).join('\n').trim();
                return {
                  status: 'compile_error',
                  branch: options.branchName,
                  command: check.command,
                  ecosystem: check.ecosystem,
                  output: combined.slice(-2500),
                  message: `Pre-commit ${check.ecosystem} check (\`${check.command}\`) failed. Fix the syntax/compile errors in your owned files and call commit_worktree again.`,
                };
              }
            }
          }

          // Stage ONLY this worker's owned changed paths so parallel workers never stage each other's files
          const addRes = await runGit(root, [
            'add',
            '-A',
            '--',
            ...ownedChanged,
            ...IGNORED_COMMIT_PATHSPECS,
          ]);
          if (addRes.returncode !== 0) {
            return {
              status: 'error',
              branch: options.branchName,
              output: (addRes.stdout + addRes.stderr).trim(),
            };
          }

          const diffCheck = await runGit(root, ['diff', '--cached', '--stat']);
          if (diffCheck.returncode !== 0) {
            return {
              status: 'error',
              branch: options.branchName,
              output: (diffCheck.stdout + diffCheck.stderr).trim(),
            };
          }
          if (!diffCheck.stdout.trim()) {
            return { status: 'no_changes', branch: options.branchName };
          }

          const commitRes = await runGit(root, ['commit', '-m', commitMsg]);
          if (commitRes.returncode === 0) {
            options.onCommitted?.();
          }
          return {
            status: commitRes.returncode === 0 ? 'committed' : 'error',
            branch: options.branchName,
            committedFiles: ownedChanged,
            output: (commitRes.stdout + commitRes.stderr).trim(),
          };
        });
      },
    },
  ];
}
