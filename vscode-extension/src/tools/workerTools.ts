import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { IGNORED_COMMIT_PATHSPECS, runGit, runShellCommand } from '../git/gitRunner';
import type { AgentToolDefinition } from '../types';
import { assertOwnedByWorker, resolveSafePath } from './pathGuard';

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
}

/**
 * File I/O, test runner, and git commit tools locked to a single worker's isolated Git worktree
 * and strictly enforced against its declared `ownedPaths`.
 */
export function makeWorkerTools(options: WorkerToolsOptions): AgentToolDefinition[] {
  const root = path.resolve(options.worktreeDir);

  return [
    {
      name: 'write_file',
      description: 'Write UTF-8 content to a file inside this worker’s isolated Git worktree.',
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
      description: 'Stage and commit all non-cache changes on this worker’s Git branch.',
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

        const addRes = await runGit(root, ['add', '-A', '--', '.', ...IGNORED_COMMIT_PATHSPECS]);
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
        return {
          status: commitRes.returncode === 0 ? 'committed' : 'error',
          branch: options.branchName,
          output: (commitRes.stdout + commitRes.stderr).trim(),
        };
      },
    },
  ];
}
