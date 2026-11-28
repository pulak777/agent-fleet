import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { AgentToolDefinition } from '../types';
import { resolveSafePath } from './pathGuard';

const SKIPPED_DIRS = new Set([
  '.git',
  'node_modules',
  '__pycache__',
  '.pytest_cache',
  '.venv',
  'venv',
  'dist',
  'build',
  '.next',
  'target',
]);

async function walkFiles(
  rootDir: string,
  baseDir: string,
  maxFiles = 500
): Promise<string[]> {
  const results: string[] = [];
  async function visit(dir: string): Promise<void> {
    if (results.length >= maxFiles) {
      return;
    }
    const entries = await fs.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (results.length >= maxFiles) {
        return;
      }
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) {
          await visit(path.join(dir, entry.name));
        }
      } else if (entry.isFile()) {
        const rel = path.relative(rootDir, path.join(dir, entry.name)).replace(/\\/g, '/');
        results.push(rel);
      }
    }
  }
  await visit(baseDir);
  return results;
}

/**
 * Read-only workspace inspection tools for the High-Capability Planner agent.
 */
export function makePlannerTools(workspaceRoot: string): AgentToolDefinition[] {
  const root = path.resolve(workspaceRoot);

  return [
    {
      name: 'list_files',
      description: 'List relative file paths inside the workspace repository.',
      inputSchema: {
        type: 'object',
        properties: {
          rel_dir: {
            type: 'string',
            description: 'Relative directory path inside the workspace (defaults to ".").',
          },
        },
      },
      execute: async (input) => {
        try {
          const relDir = typeof input.rel_dir === 'string' && input.rel_dir.trim() ? input.rel_dir : '.';
          const base = resolveSafePath(root, relDir);
          const stat = await fs.stat(base);
          if (!stat.isDirectory()) {
            return { status: 'error', message: `Not a directory: ${relDir}` };
          }
          const files = await walkFiles(root, base);
          return { status: 'success', files };
        } catch (err) {
          return { status: 'error', message: err instanceof Error ? err.message : String(err) };
        }
      },
    },
    {
      name: 'read_file',
      description:
        'Read a UTF-8 text file inside the workspace repository. Optionally pass start_line and end_line (1-based) to read a targeted slice.',
      inputSchema: {
        type: 'object',
        properties: {
          rel_path: { type: 'string', description: 'Relative path to the file.' },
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
          const truncated =
            sliced.length > 14_000 ? `${sliced.slice(0, 14_000)}\n... [truncated]` : sliced;
          return { status: 'success', totalLines, startLine, endLine, content: truncated };
        } catch (err) {
          return { status: 'error', message: err instanceof Error ? err.message : String(err) };
        }
      },
    },
    {
      name: 'search_text',
      description: 'Search for a case-insensitive substring across workspace text files.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Text substring to search for.' },
          rel_dir: { type: 'string', description: 'Optional subdirectory to restrict search.' },
        },
        required: ['query'],
      },
      execute: async (input) => {
        try {
          const query = String(input.query ?? '').trim();
          if (!query) {
            return { status: 'error', message: 'Query must be non-empty.' };
          }
          const relDir = typeof input.rel_dir === 'string' && input.rel_dir.trim() ? input.rel_dir : '.';
          const base = resolveSafePath(root, relDir);
          const files = await walkFiles(root, base, 300);
          const lowerQuery = query.toLowerCase();
          const matches: Array<{ file: string; line: number; preview: string }> = [];

          for (const relFile of files) {
            if (matches.length >= 40) {
              break;
            }
            const full = path.join(root, relFile);
            let text: string;
            try {
              const stat = await fs.stat(full);
              if (stat.size > 200_000) {
                continue;
              }
              text = await fs.readFile(full, 'utf8');
            } catch {
              continue;
            }
            const lines = text.split(/\r?\n/);
            for (let i = 0; i < lines.length; i++) {
              if (lines[i].toLowerCase().includes(lowerQuery)) {
                matches.push({ file: relFile, line: i + 1, preview: lines[i].trim().slice(0, 160) });
                if (matches.length >= 40) {
                  break;
                }
              }
            }
          }
          return { status: 'success', matches };
        } catch (err) {
          return { status: 'error', message: err instanceof Error ? err.message : String(err) };
        }
      },
    },
  ];
}
