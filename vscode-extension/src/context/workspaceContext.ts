import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { runGit } from '../git/gitRunner';
import { extractCodeSignatures } from '../models/contextCompactor';
import { resolveSafePath } from '../tools/pathGuard';
import type { ActiveEditorSnapshot, MentionItem } from '../types';
import { collectEffectiveMentions } from './mentionLogic';

const SKIPPED_DIRS = new Set([
  '.git',
  'node_modules',
  '__pycache__',
  '.pytest_cache',
  '.venv',
  'venv',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  '.turbo',
  'coverage',
  'target',
]);

const SKIPPED_FILES = new Set(['.DS_Store', 'Thumbs.db']);

const BINARY_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.pdf',
  '.zip',
  '.tar',
  '.gz',
  '.vsix',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.mp4',
  '.mp3',
  '.wasm',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.class',
  '.jar',
]);

export interface DiagnosticSummaryItem {
  relPath: string;
  line: number;
  column: number;
  severity: 'error' | 'warning';
  message: string;
  source?: string;
}

export interface WorkspaceRuntimeContext {
  activeEditor?: (ActiveEditorSnapshot & { selectedText?: string; fullText?: string }) | null;
  openEditorRelPaths?: string[];
  recentRelPaths?: string[];
  diagnostics?: DiagnosticSummaryItem[];
}

interface CachedTree {
  workspaceRoot: string;
  timestamp: number;
  entries: MentionItem[];
}

let cachedWorkspaceTree: CachedTree | null = null;

export function invalidateWorkspaceMentionCache(): void {
  cachedWorkspaceTree = null;
}

/**
 * Walks the workspace directory to collect both folder and file `MentionItem` entries.
 */
export async function scanWorkspaceFileAndFolderItems(
  workspaceRoot: string,
  options?: { maxEntries?: number; cacheTtlMs?: number }
): Promise<MentionItem[]> {
  if (!workspaceRoot) {
    return [];
  }
  const resolvedRoot = path.resolve(workspaceRoot);
  const ttlMs = options?.cacheTtlMs ?? 6_000;
  const maxEntries = options?.maxEntries ?? 2_400;

  if (
    cachedWorkspaceTree &&
    cachedWorkspaceTree.workspaceRoot === resolvedRoot &&
    Date.now() - cachedWorkspaceTree.timestamp < ttlMs
  ) {
    return cachedWorkspaceTree.entries;
  }

  const results: MentionItem[] = [];

  async function visit(currentDir: string): Promise<void> {
    if (results.length >= maxEntries) {
      return;
    }
    let dirEntries: fsSync.Dirent[];
    try {
      dirEntries = await fs.readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    dirEntries.sort((a, b) => a.name.localeCompare(b.name));

    const subdirs: string[] = [];
    for (const entry of dirEntries) {
      if (results.length >= maxEntries) {
        break;
      }
      if (entry.isDirectory()) {
        if (SKIPPED_DIRS.has(entry.name) || entry.name.startsWith('.git')) {
          continue;
        }
        const fullDir = path.join(currentDir, entry.name);
        const relDir = path.relative(resolvedRoot, fullDir).replace(/\\/g, '/');
        results.push({
          id: `folder:${relDir}`,
          kind: 'folder',
          label: `${entry.name}/`,
          description: `${relDir}/`,
          token: `${relDir}/`,
          relPath: relDir,
        });
        subdirs.push(fullDir);
      } else if (entry.isFile()) {
        if (SKIPPED_FILES.has(entry.name)) {
          continue;
        }
        const ext = path.extname(entry.name).toLowerCase();
        if (BINARY_EXTS.has(ext)) {
          continue;
        }
        const fullFile = path.join(currentDir, entry.name);
        const relFile = path.relative(resolvedRoot, fullFile).replace(/\\/g, '/');
        const parentRel = path.dirname(relFile).replace(/\\/g, '/');
        results.push({
          id: `file:${relFile}`,
          kind: 'file',
          label: entry.name,
          description: parentRel === '.' ? relFile : parentRel,
          token: relFile,
          relPath: relFile,
        });
      }
    }

    for (const subdir of subdirs) {
      if (results.length >= maxEntries) {
        break;
      }
      await visit(subdir);
    }
  }

  await visit(resolvedRoot);
  cachedWorkspaceTree = {
    workspaceRoot: resolvedRoot,
    timestamp: Date.now(),
    entries: results,
  };
  return results;
}

/**
 * Builds the complete autocomplete catalog combining special context providers (`@selection`, `@activeFile`,
 * `@problems`, `@changes`, `@openEditors`) with workspace folders and files.
 */
export async function buildMentionCatalog(
  workspaceRoot: string,
  runtime?: WorkspaceRuntimeContext,
  options?: { maxEntries?: number; cacheTtlMs?: number }
): Promise<MentionItem[]> {
  const specialItems: MentionItem[] = [];
  const active = runtime?.activeEditor ?? null;

  if (active?.hasSelection && active.selectionStartLine) {
    const rangeTag =
      active.selectionEndLine && active.selectionEndLine > active.selectionStartLine
        ? `${active.selectionStartLine}-${active.selectionEndLine}`
        : `${active.selectionStartLine}`;
    specialItems.push({
      id: 'selection',
      kind: 'selection',
      label: 'Current Selection',
      description: `${active.relPath}:${rangeTag}`,
      token: 'selection',
      relPath: active.relPath,
      startLine: active.selectionStartLine,
      endLine: active.selectionEndLine ?? active.selectionStartLine,
    });
  }

  if (active?.relPath) {
    specialItems.push({
      id: 'active_file',
      kind: 'active_file',
      label: `Active File (${active.fileName})`,
      description: active.relPath,
      token: 'activeFile',
      relPath: active.relPath,
    });
  }

  const diags = runtime?.diagnostics ?? [];
  const errorCount = diags.filter((d) => d.severity === 'error').length;
  const warnCount = diags.filter((d) => d.severity === 'warning').length;
  const diagDesc =
    diags.length > 0
      ? `${errorCount} error(s), ${warnCount} warning(s) in workspace`
      : 'Errors & warnings in workspace';
  specialItems.push({
    id: 'problems',
    kind: 'problems',
    label: 'Problems',
    description: diagDesc,
    token: 'problems',
  });

  specialItems.push({
    id: 'git_changes',
    kind: 'git_changes',
    label: 'Git Changes',
    description: 'Uncommitted working tree diff & modified files',
    token: 'changes',
  });

  const openTabs = runtime?.openEditorRelPaths ?? [];
  if (openTabs.length > 0) {
    specialItems.push({
      id: 'open_editors',
      kind: 'open_editors',
      label: 'Open Editors',
      description: `${openTabs.length} open file tab(s)`,
      token: 'openEditors',
    });
  }

  const fsEntries = await scanWorkspaceFileAndFolderItems(workspaceRoot, options);
  const recentSet = new Set<string>([
    ...(active?.relPath ? [active.relPath] : []),
    ...(runtime?.recentRelPaths ?? []),
    ...openTabs,
  ]);

  const decoratedFsEntries = fsEntries.map((entry) =>
    entry.relPath && recentSet.has(entry.relPath) ? { ...entry, isRecent: true } : entry
  );

  return [...specialItems, ...decoratedFsEntries];
}

async function readSafeFileSnippet(
  safeRoot: string,
  relPath: string,
  options?: { startLine?: number; endLine?: number; maxChars?: number }
): Promise<string | null> {
  const maxChars = options?.maxChars ?? 8_000;
  let fullPath: string;
  try {
    fullPath = resolveSafePath(safeRoot, relPath);
  } catch {
    return null;
  }

  let raw: string;
  try {
    const stat = await fs.stat(fullPath);
    if (!stat.isFile() || stat.size > 500_000) {
      return null;
    }
    raw = await fs.readFile(fullPath, 'utf8');
  } catch {
    return null;
  }

  const lines = raw.split(/\r?\n/);
  const totalLines = lines.length;
  const hasRange = typeof options?.startLine === 'number' && options.startLine >= 1;
  const sLine = hasRange ? Math.min(totalLines, Math.max(1, options!.startLine!)) : 1;
  const eLine =
    hasRange && typeof options?.endLine === 'number'
      ? Math.min(totalLines, Math.max(sLine, options.endLine))
      : hasRange
        ? sLine
        : totalLines;

  const sliced = hasRange ? lines.slice(sLine - 1, eLine).join('\n') : raw;
  const rangeLabel = hasRange
    ? sLine === eLine
      ? ` (line ${sLine} of ${totalLines})`
      : ` (lines ${sLine}–${eLine} of ${totalLines})`
    : ` (${totalLines} lines)`;

  if (sliced.length <= maxChars) {
    return `### Referenced File: \`${relPath}\`${rangeLabel}\n\`\`\`\n${sliced}\n\`\`\``;
  }

  const sigs = extractCodeSignatures(raw, 15);
  const sigBlock = sigs.length > 0 ? `Exported/Top-level Signatures:\n- ${sigs.join('\n- ')}\n\n` : '';
  const head = sliced.slice(0, Math.floor(maxChars * 0.8));
  return (
    `### Referenced File: \`${relPath}\`${rangeLabel}\n` +
    `${sigBlock}\`\`\`\n${head}\n... [truncated; use read_file("${relPath}", start_line, end_line) to inspect remaining lines]\n\`\`\``
  );
}

async function readSafeFolderSnippet(
  safeRoot: string,
  relDir: string,
  maxChars = 5_500
): Promise<string | null> {
  const cleanRel = relDir.replace(/\\/g, '/').replace(/\/+$/, '');
  let targetDir: string;
  try {
    targetDir = resolveSafePath(safeRoot, cleanRel || '.');
  } catch {
    return null;
  }

  let stat: fsSync.Stats;
  try {
    stat = await fs.stat(targetDir);
  } catch {
    return null;
  }
  if (!stat.isDirectory()) {
    return null;
  }

  const files: string[] = [];
  async function walkFolder(dir: string): Promise<void> {
    if (files.length >= 120) {
      return;
    }
    let entries: fsSync.Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= 120) {
        break;
      }
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) {
          await walkFolder(path.join(dir, entry.name));
        }
      } else if (entry.isFile() && !SKIPPED_FILES.has(entry.name)) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!BINARY_EXTS.has(ext)) {
          files.push(path.relative(safeRoot, path.join(dir, entry.name)).replace(/\\/g, '/'));
        }
      }
    }
  }
  await walkFolder(targetDir);

  if (files.length === 0) {
    return `### Referenced Folder: \`${cleanRel}/\` (empty directory)`;
  }

  const summaryLines: string[] = [`### Referenced Folder: \`${cleanRel}/\` (${files.length} file(s))`];
  let chars = summaryLines[0].length;

  for (const fileRel of files) {
    let line = `- \`${fileRel}\``;
    if (chars < maxChars * 0.78) {
      try {
        const full = path.join(safeRoot, fileRel);
        const fStat = await fs.stat(full);
        if (fStat.size <= 120_000) {
          const text = await fs.readFile(full, 'utf8');
          const sigs = extractCodeSignatures(text, 6);
          if (sigs.length > 0) {
            line = `- \`${fileRel}\` — ${sigs.join('; ')}`;
          }
        }
      } catch {
        // ignore unreadable file
      }
    }
    if (chars + line.length + 1 > maxChars) {
      summaryLines.push(`- ... (+${files.length - (summaryLines.length - 1)} more file(s) in \`${cleanRel}/\`)`);
      break;
    }
    summaryLines.push(line);
    chars += line.length + 1;
  }

  return summaryLines.join('\n');
}

/**
 * Resolves all attached pills + inline `@mentions` in `prompt` into rich context blocks
 * for the Planner, Replanner, or Refinement Workers.
 */
export async function resolvePromptContextSnippets(options: {
  workspaceRoot: string;
  prompt: string;
  attachedMentions?: MentionItem[];
  runtime?: WorkspaceRuntimeContext;
  fallbackToActiveEditor?: boolean;
  maxTotalChars?: number;
}): Promise<{ snippets: string[]; resolvedMentions: MentionItem[] }> {
  const { workspaceRoot, prompt, runtime } = options;
  if (!workspaceRoot) {
    return { snippets: [], resolvedMentions: [] };
  }

  const resolvedWorkspace = path.resolve(workspaceRoot);
  const safeRoot = fsSync.existsSync(resolvedWorkspace)
    ? fsSync.realpathSync.native(resolvedWorkspace)
    : resolvedWorkspace;

  const catalog = await buildMentionCatalog(safeRoot, runtime);
  const effective = collectEffectiveMentions(prompt, options.attachedMentions ?? [], catalog);
  const maxTotalChars = options.maxTotalChars ?? 26_000;

  const snippets: string[] = [];
  const resolvedMentions: MentionItem[] = [];
  let totalChars = 0;

  for (const item of effective) {
    if (totalChars >= maxTotalChars) {
      break;
    }
    const remainingBudget = Math.max(1_500, maxTotalChars - totalChars);
    let block: string | null = null;

    switch (item.kind) {
      case 'file': {
        if (item.relPath) {
          block = await readSafeFileSnippet(safeRoot, item.relPath, {
            startLine: item.startLine,
            endLine: item.endLine,
            maxChars: Math.min(8_500, remainingBudget),
          });
          // Fallback: if user typed `@dir` without trailing slash, check if it's actually a directory!
          if (!block) {
            block = await readSafeFolderSnippet(
              safeRoot,
              item.relPath,
              Math.min(5_500, remainingBudget)
            );
          }
        }
        break;
      }

      case 'folder': {
        if (item.relPath) {
          block = await readSafeFolderSnippet(
            safeRoot,
            item.relPath,
            Math.min(6_000, remainingBudget)
          );
        }
        break;
      }

      case 'selection': {
        const active = runtime?.activeEditor;
        if (active?.selectedText?.trim()) {
          const rangeLabel =
            active.selectionStartLine && active.selectionEndLine
              ? ` (lines ${active.selectionStartLine}–${active.selectionEndLine})`
              : '';
          block = `### Active Editor Selection: \`${active.relPath}\`${rangeLabel}\n\`\`\`\n${active.selectedText.slice(0, Math.min(6_000, remainingBudget))}\n\`\`\``;
        } else if (active?.relPath) {
          block = await readSafeFileSnippet(safeRoot, active.relPath, {
            startLine: item.startLine,
            endLine: item.endLine,
            maxChars: Math.min(6_000, remainingBudget),
          });
        }
        break;
      }

      case 'active_file': {
        const rel = item.relPath || runtime?.activeEditor?.relPath;
        if (rel) {
          block = await readSafeFileSnippet(safeRoot, rel, {
            maxChars: Math.min(7_500, remainingBudget),
          });
        }
        break;
      }

      case 'open_editors': {
        const tabs = runtime?.openEditorRelPaths ?? [];
        if (tabs.length > 0) {
          const tabLines = [`### Open Editor Tabs (${tabs.length})`, ...tabs.map((t) => `- \`${t}\``)];
          block = tabLines.join('\n');
        }
        break;
      }

      case 'git_changes': {
        const statusRes = await runGit(safeRoot, ['status', '--short'], { check: false });
        const diffRes = await runGit(safeRoot, ['diff', 'HEAD'], { check: false });
        const statusOut = statusRes.stdout.trim();
        const diffOut = diffRes.stdout.trim();
        if (statusOut || diffOut) {
          const diffCap = Math.min(7_500, Math.max(1_200, remainingBudget - 500));
          const trimmedDiff =
            diffOut.length > diffCap ? `${diffOut.slice(0, diffCap)}\n... [diff truncated]` : diffOut;
          block = [
            '### Workspace Git Changes (`@changes`)',
            statusOut ? `Status:\n\`\`\`\n${statusOut}\n\`\`\`` : '',
            trimmedDiff ? `Working Tree Diff:\n\`\`\`diff\n${trimmedDiff}\n\`\`\`` : '',
          ]
            .filter(Boolean)
            .join('\n');
        } else {
          block = '### Workspace Git Changes (`@changes`)\nWorking tree is clean (no uncommitted modifications).';
        }
        break;
      }

      case 'problems': {
        const diags = runtime?.diagnostics ?? [];
        if (diags.length === 0) {
          block = '### Workspace Problems (`@problems`)\nNo active errors or warnings reported by VS Code diagnostics.';
        } else {
          const lines = diags
            .slice(0, 50)
            .map(
              (d) =>
                `- [${d.severity.toUpperCase()}] \`${d.relPath}:${d.line}:${d.column}\`${d.source ? ` (${d.source})` : ''}: ${d.message}`
            );
          if (diags.length > 50) {
            lines.push(`- ... (+${diags.length - 50} additional diagnostic(s))`);
          }
          block = `### Workspace Problems (\`@problems\` — ${diags.length} total)\n${lines.join('\n')}`;
        }
        break;
      }
    }

    if (block) {
      snippets.push(block);
      resolvedMentions.push(item);
      totalChars += block.length;
    }
  }

  // Optional fallback to active selection / active file hint when nothing was mentioned explicitly
  if (snippets.length === 0 && options.fallbackToActiveEditor && runtime?.activeEditor) {
    const active = runtime.activeEditor;
    if (active.hasSelection && active.selectedText?.trim()) {
      snippets.push(
        `### Active Editor Selection: \`${active.relPath}\` (lines ${active.selectionStartLine ?? 1}–${active.selectionEndLine ?? 1})\n\`\`\`\n${active.selectedText.slice(0, 4_000)}\n\`\`\``
      );
    } else if (active.relPath) {
      snippets.push(`Active Open Editor File: \`${active.relPath}\``);
    }
  }

  return { snippets, resolvedMentions };
}
