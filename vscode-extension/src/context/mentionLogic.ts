import type { MentionItem, MentionKind } from '../types';

export interface MentionTriggerMatch {
  triggerChar: '@' | '#';
  /** Index of the `@` or `#` character in `text`. */
  startOffset: number;
  /** Current cursor index in `text`. */
  endOffset: number;
  /** Substring after `@` or `#` up to `endOffset`. */
  query: string;
}

export interface ParsedLineRangeQuery {
  baseQuery: string;
  startLine?: number;
  endLine?: number;
  hasTrailingLineSep?: boolean;
}

export interface InlineMentionToken {
  raw: string;
  triggerChar: '@' | '#';
  token: string;
  baseToken: string;
  startLine?: number;
  endLine?: number;
  startOffset: number;
  endOffset: number;
}

const SPECIAL_TOKEN_ALIASES: Readonly<Record<string, { id: string; kind: MentionKind; label: string; token: string }>> = {
  selection: { id: 'selection', kind: 'selection', label: 'Current Selection', token: 'selection' },
  sel: { id: 'selection', kind: 'selection', label: 'Current Selection', token: 'selection' },
  activefile: { id: 'active_file', kind: 'active_file', label: 'Active File', token: 'activeFile' },
  file: { id: 'active_file', kind: 'active_file', label: 'Active File', token: 'activeFile' },
  openeditors: { id: 'open_editors', kind: 'open_editors', label: 'Open Editors', token: 'openEditors' },
  editors: { id: 'open_editors', kind: 'open_editors', label: 'Open Editors', token: 'openEditors' },
   tabs: { id: 'open_editors', kind: 'open_editors', label: 'Open Editors', token: 'openEditors' },
  changes: { id: 'git_changes', kind: 'git_changes', label: 'Git Changes', token: 'changes' },
  git: { id: 'git_changes', kind: 'git_changes', label: 'Git Changes', token: 'changes' },
  diff: { id: 'git_changes', kind: 'git_changes', label: 'Git Changes', token: 'changes' },
  problems: { id: 'problems', kind: 'problems', label: 'Problems', token: 'problems' },
  errors: { id: 'problems', kind: 'problems', label: 'Problems', token: 'problems' },
  diagnostics: { id: 'problems', kind: 'problems', label: 'Problems', token: 'problems' },
};

function isValidBoundaryBeforeTrigger(ch: string | undefined): boolean {
  if (!ch) {
    return true;
  }
  return /[\s([{"'`<>]/.test(ch);
}

/**
 * Parses optional `:start-end`, `:line`, `#Lstart-Lend`, or `#Lline` suffix from a mention query or token.
 */
export function parseLineRangeSuffix(raw: string): ParsedLineRangeQuery {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { baseQuery: '' };
  }

  // Match e.g. `src/foo.ts:12-34`, `src/foo.ts:12`, `src/foo.ts#L12-L34`, `src/foo.ts#L12-34`
  const hashRange = /^(.+?)#L(\d+)(?:-L?(\d+))?$/i.exec(trimmed);
  if (hashRange) {
    const s = Math.max(1, Number.parseInt(hashRange[2], 10));
    const e = hashRange[3] ? Math.max(s, Number.parseInt(hashRange[3], 10)) : s;
    return { baseQuery: hashRange[1], startLine: s, endLine: e };
  }

  const colonRange = /^(.+?):(\d+)(?:-(\d+))?$/.exec(trimmed);
  if (colonRange) {
    const s = Math.max(1, Number.parseInt(colonRange[2], 10));
    const e = colonRange[3] ? Math.max(s, Number.parseInt(colonRange[3], 10)) : s;
    return { baseQuery: colonRange[1], startLine: s, endLine: e };
  }

  // User is mid-typing a range suffix like `src/foo.ts:` or `src/foo.ts:12-` or `src/foo.ts#L`
  const pendingSuffix = /^(.+?)(?::\d*-?|#L?\d*-?L?)$/i.exec(trimmed);
  if (pendingSuffix) {
    return { baseQuery: pendingSuffix[1], hasTrailingLineSep: true };
  }

  return { baseQuery: trimmed };
}

/**
 * Detects whether the cursor is currently inside an `@mention` or `#mention` token for live autocomplete.
 */
export function detectMentionTrigger(
  text: string,
  cursorOffset: number
): MentionTriggerMatch | null {
  if (cursorOffset < 0 || cursorOffset > text.length) {
    return null;
  }

  // Scan backwards from cursor until whitespace or trigger char
  let idx = cursorOffset - 1;
  while (idx >= 0) {
    const ch = text[idx];
    if (/\s/.test(ch)) {
      return null;
    }
    if (ch === '@' || ch === '#') {
      // Note: allow `#L10-20` inside `@file.ts#L10-20` by continuing scan if `#` is preceded by path chars!
      const prev = idx > 0 ? text[idx - 1] : undefined;
      if (ch === '#' && prev && !isValidBoundaryBeforeTrigger(prev)) {
        idx -= 1;
        continue;
      }
      if (!isValidBoundaryBeforeTrigger(prev)) {
        return null;
      }
      const query = text.slice(idx + 1, cursorOffset);
      // Avoid triggering on closing punctuation
      if (/[)\]}"',;!?]$/.test(query)) {
        return null;
      }
      return {
        triggerChar: ch,
        startOffset: idx,
        endOffset: cursorOffset,
        query,
      };
    }
    idx -= 1;
  }

  return null;
}

/**
 * Computes a subsequence fuzzy match score and matched character indices in `candidate`.
 * Returns `null` if `needle` is not a subsequence of `candidate`.
 */
export function matchSubsequence(
  needleLower: string,
  candidate: string
): { score: number; indices: number[] } | null {
  if (!needleLower) {
    return { score: 0, indices: [] };
  }
  const candLower = candidate.toLowerCase();
  const indices: number[] = [];
  let nIdx = 0;
  let score = 0;
  let prevMatchIdx = -2;

  for (let cIdx = 0; cIdx < candLower.length && nIdx < needleLower.length; cIdx++) {
    if (candLower[cIdx] === needleLower[nIdx]) {
      indices.push(cIdx);
      // Consecutive match bonus
      if (cIdx === prevMatchIdx + 1) {
        score += 14;
      }
      // Word/segment boundary bonus (`/`, `.`, `-`, `_`, or camelCase)
      const prevChar = cIdx > 0 ? candidate[cIdx - 1] : '/';
      const curChar = candidate[cIdx];
      if (
        cIdx === 0 ||
        prevChar === '/' ||
        prevChar === '.' ||
        prevChar === '-' ||
        prevChar === '_' ||
        (curChar >= 'A' && curChar <= 'Z' && prevChar >= 'a' && prevChar <= 'z')
      ) {
        score += 18;
      } else {
        score += 4;
      }
      prevMatchIdx = cIdx;
      nIdx += 1;
    }
  }

  if (nIdx < needleLower.length) {
    return null;
  }
  return { score, indices };
}

function withLineRange(
  item: MentionItem,
  startLine?: number,
  endLine?: number
): MentionItem {
  if (!startLine || item.kind !== 'file' || !item.relPath) {
    return item;
  }
  const rangeStr = endLine && endLine > startLine ? `${startLine}-${endLine}` : `${startLine}`;
  return {
    ...item,
    id: `file:${item.relPath}:${rangeStr}`,
    label: `${item.label}:${rangeStr}`,
    token: `${item.relPath}:${rangeStr}`,
    startLine,
    endLine: endLine ?? startLine,
  };
}

function specialKindPriority(kind: MentionKind): number {
  switch (kind) {
    case 'selection':
      return 1;
    case 'active_file':
      return 2;
    case 'problems':
      return 3;
    case 'git_changes':
      return 4;
    case 'open_editors':
      return 5;
    case 'folder':
      return 6;
    case 'file':
      return 7;
  }
}

/**
 * Filters and ranks workspace files, folders, and special context mentions for `@` / `#` autocomplete.
 */
export function filterAndRankMentions(
  items: MentionItem[],
  rawQuery: string,
  limit = 30
): MentionItem[] {
  const { baseQuery, startLine, endLine } = parseLineRangeSuffix(rawQuery);
  const normalizedQuery = baseQuery.replace(/\\/g, '/').replace(/^\.\//, '').trim();
  const qLower = normalizedQuery.toLowerCase();

  if (!qLower) {
    // Empty query: show special context items, then recent files, then shallow folders, then files
    const sorted = [...items].sort((a, b) => {
      const aIsSpecial = a.kind !== 'file' && a.kind !== 'folder';
      const bIsSpecial = b.kind !== 'file' && b.kind !== 'folder';
      if (aIsSpecial !== bIsSpecial) {
        return aIsSpecial ? -1 : 1;
      }
      if (aIsSpecial && bIsSpecial) {
        return specialKindPriority(a.kind) - specialKindPriority(b.kind);
      }
      if (Boolean(a.isRecent) !== Boolean(b.isRecent)) {
        return a.isRecent ? -1 : 1;
      }
      const aDepth = (a.relPath ?? a.token).split('/').filter(Boolean).length;
      const bDepth = (b.relPath ?? b.token).split('/').filter(Boolean).length;
      if (aDepth !== bDepth) {
        return aDepth - bDepth;
      }
      if (a.kind !== b.kind) {
        return a.kind === 'folder' ? -1 : 1;
      }
      return a.token.localeCompare(b.token);
    });
    return sorted.slice(0, limit);
  }

  const wantsFolderDrilldown = normalizedQuery.endsWith('/');
  const qWithoutTrailingSlash = qLower.replace(/\/+$/, '');

  const scored: Array<{ item: MentionItem; score: number }> = [];

  for (const item of items) {
    // If user typed a line range (e.g. `:10-20`), only file items make sense
    if (startLine !== undefined && item.kind !== 'file') {
      continue;
    }

    const labelLower = item.label.toLowerCase();
    const labelClean = labelLower.replace(/\/$/, '');
    const tokenLower = item.token.toLowerCase();
    const pathLower = (item.relPath ?? item.token).toLowerCase();

    let bestScore = -1;

    // Folder drilldown: e.g. `@src/agents/` shows `src/agents/` first and children inside `src/agents/` right below
    if (wantsFolderDrilldown && qWithoutTrailingSlash) {
      if (item.kind === 'folder' && pathLower === qWithoutTrailingSlash) {
        bestScore = 1500;
      } else if (pathLower.startsWith(`${qWithoutTrailingSlash}/`)) {
        const remainder = pathLower.slice(qWithoutTrailingSlash.length + 1);
        const isDirectChild = !remainder.includes('/');
        bestScore = isDirectChild ? 1200 : 950;
      }
    }

    if (bestScore < 0) {
      if (tokenLower === qLower || pathLower === qWithoutTrailingSlash || labelClean === qWithoutTrailingSlash) {
        bestScore = 1100;
      } else if (labelClean.startsWith(qWithoutTrailingSlash) && qWithoutTrailingSlash.length > 0) {
        bestScore = 900 - Math.min(80, labelClean.length - qWithoutTrailingSlash.length);
      } else if (tokenLower.startsWith(qLower) || pathLower.startsWith(qLower)) {
        bestScore = 840 - Math.min(100, pathLower.length - qLower.length);
      } else if (labelLower.includes(qWithoutTrailingSlash) && qWithoutTrailingSlash.length > 0) {
        bestScore = 720 - labelLower.indexOf(qWithoutTrailingSlash) * 2;
      } else if (pathLower.includes(qLower)) {
        bestScore = 620 - Math.min(120, pathLower.indexOf(qLower));
      } else {
        const subLabel = qWithoutTrailingSlash ? matchSubsequence(qWithoutTrailingSlash, item.label) : null;
        if (subLabel) {
          bestScore = 420 + subLabel.score;
        } else {
          const subPath = matchSubsequence(qLower, item.token);
          if (subPath) {
            bestScore = 300 + subPath.score;
          } else if (item.description) {
            const subDesc = matchSubsequence(qLower, item.description);
            if (subDesc) {
              bestScore = 220 + subDesc.score;
            }
          }
        }
      }
    }

    if (bestScore < 0) {
      continue;
    }

    // Boosts & tie-breaking adjustments
    if (item.isRecent) {
      bestScore += 35;
    }
    if (wantsFolderDrilldown && item.kind === 'folder') {
      bestScore += 20;
    }
    const depth = (item.relPath ?? item.token).split('/').filter(Boolean).length;
    bestScore -= depth * 3;

    scored.push({
      item: withLineRange(item, startLine, endLine),
      score: bestScore,
    });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    return a.item.token.localeCompare(b.item.token);
  });

  return scored.slice(0, limit).map((s) => s.item);
}

/**
 * Inserts the chosen `MentionItem` at the active `@` / `#` trigger range and returns updated text + cursor offset.
 */
export function applyMentionSelection(
  text: string,
  trigger: MentionTriggerMatch,
  item: MentionItem
): { text: string; cursorOffset: number } {
  const before = text.slice(0, trigger.startOffset);
  const after = text.slice(trigger.endOffset);
  const needsTrailingSpace = !after.startsWith(' ');
  const inserted = `@${item.token}${needsTrailingSpace ? ' ' : ''}`;
  const nextText = `${before}${inserted}${after}`;
  const nextCursor = before.length + inserted.length + (needsTrailingSpace ? 0 : 1);
  return {
    text: nextText,
    cursorOffset: Math.min(nextText.length, nextCursor),
  };
}

/**
 * Extracts inline `@mention` and `#mention` references from prompt text.
 */
export function extractInlineMentionTokens(text: string): InlineMentionToken[] {
  if (!text) {
    return [];
  }
  const results: InlineMentionToken[] = [];
  // Match `@token` or `#token` preceded by start-of-string or valid boundary
  const regex = /(^|[\s([{"'`<>])([@#])([^\s)\]}"'`,;!?]+)/gm;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(text)) !== null) {
    const prefix = match[1] ?? '';
    const triggerChar = match[2] as '@' | '#';
    // Strip trailing period if sentence ends with `@src/foo.ts.`
    const rawBody = match[3].replace(/\.+$/, '');
    if (!rawBody) {
      continue;
    }

    const startOffset = match.index + prefix.length;
    const endOffset = startOffset + 1 + rawBody.length;
    const parsed = parseLineRangeSuffix(rawBody);
    const baseClean = parsed.baseQuery;

    // For `#`, avoid matching numeric issue refs (`#123`) or markdown/hex colors (`#fff`) unless it's a known alias or path-like
    if (triggerChar === '#') {
      const lower = baseClean.toLowerCase();
      const isSpecialAlias = Boolean(SPECIAL_TOKEN_ALIASES[lower]);
      const isPathLike = baseClean.includes('/') || /\.[a-z0-9]{1,8}$/i.test(baseClean);
      if (!isSpecialAlias && !isPathLike) {
        continue;
      }
    }

    results.push({
      raw: `${triggerChar}${rawBody}`,
      triggerChar,
      token: rawBody,
      baseToken: baseClean,
      startLine: parsed.startLine,
      endLine: parsed.endLine,
      startOffset,
      endOffset,
    });
  }

  return results;
}

/**
 * Resolves an inline mention token against the workspace catalog (or synthesizes a safe file/folder/special MentionItem).
 */
export function resolveInlineTokenToItem(
  inlineToken: InlineMentionToken,
  catalog: MentionItem[]
): MentionItem | null {
  const normalizedBase = inlineToken.baseToken.replace(/\\/g, '/').replace(/^\.\//, '');
  const lowerBase = normalizedBase.toLowerCase();
  const withoutSlash = lowerBase.replace(/\/+$/, '');

  // 1. Check special context aliases (`@problems`, `@changes`, `@selection`, `@activeFile`, `@openEditors`)
  const alias = SPECIAL_TOKEN_ALIASES[lowerBase];
  if (alias) {
    const fromCatalog = catalog.find((c) => c.id === alias.id);
    return (
      fromCatalog ?? {
        id: alias.id,
        kind: alias.kind,
        label: alias.label,
        token: alias.token,
      }
    );
  }

  // 2. Exact match in catalog by token or relPath (strictly file/folder items)
  const fsItems = catalog.filter((c) => c.kind === 'file' || c.kind === 'folder');
  const exact = fsItems.find((c) => {
    const cPath = (c.relPath ?? c.token).toLowerCase().replace(/\/+$/, '');
    return c.token.toLowerCase() === lowerBase || cPath === withoutSlash;
  });
  if (exact) {
    return withLineRange(exact, inlineToken.startLine, inlineToken.endLine);
  }

  // 3. Unique basename match in catalog (e.g. `@plannerAgent.ts` when only one exists)
  if (!normalizedBase.includes('/')) {
    const byLabel = fsItems.filter(
      (c) => c.label.toLowerCase().replace(/\/$/, '') === withoutSlash
    );
    if (byLabel.length === 1) {
      return withLineRange(byLabel[0], inlineToken.startLine, inlineToken.endLine);
    }
  }

  // 4. Synthesize path-like mention if user typed a relative path directly (e.g. before catalog finishes loading)
  if (
    !normalizedBase.startsWith('..') &&
    !normalizedBase.startsWith('/') &&
    (normalizedBase.includes('/') || /\.[a-z0-9]{1,8}$/i.test(normalizedBase))
  ) {
    const isFolder = normalizedBase.endsWith('/');
    const cleanRel = normalizedBase.replace(/\/+$/, '');
    const parts = cleanRel.split('/');
    const baseName = parts[parts.length - 1] || cleanRel;
    if (isFolder) {
      return {
        id: `folder:${cleanRel}`,
        kind: 'folder',
        label: `${baseName}/`,
        description: `${cleanRel}/`,
        token: `${cleanRel}/`,
        relPath: cleanRel,
      };
    }
    const baseFile: MentionItem = {
      id: `file:${cleanRel}`,
      kind: 'file',
      label: baseName,
      description: cleanRel,
      token: cleanRel,
      relPath: cleanRel,
    };
    return withLineRange(baseFile, inlineToken.startLine, inlineToken.endLine);
  }

  return null;
}

/**
 * Merges explicitly pinned context pills with inline `@mentions` present in `text`, deduplicating by `id`.
 */
export function collectEffectiveMentions(
  text: string,
  pinnedMentions: MentionItem[],
  catalog: MentionItem[]
): MentionItem[] {
  const merged = new Map<string, MentionItem>();

  for (const pinned of pinnedMentions) {
    if (pinned && pinned.id) {
      merged.set(pinned.id, pinned);
    }
  }

  const inlineTokens = extractInlineMentionTokens(text);
  for (const tok of inlineTokens) {
    const item = resolveInlineTokenToItem(tok, catalog);
    if (item && !merged.has(item.id)) {
      merged.set(item.id, item);
    }
  }

  return Array.from(merged.values());
}

/**
 * Removes a mention chip both from `pinnedMentions` and any inline `@token` / `#token` occurrences in `text`.
 */
export function removeMentionEverywhere(
  text: string,
  pinnedMentions: MentionItem[],
  target: MentionItem
): { text: string; pinnedMentions: MentionItem[] } {
  const nextPinned = pinnedMentions.filter((m) => m.id !== target.id);
  const inlineTokens = extractInlineMentionTokens(text);
  const matchingRanges = inlineTokens.filter((tok) => {
    const tokNorm = tok.token.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    const targetTokNorm = target.token.toLowerCase();
    const targetRelNorm = (target.relPath ?? '').toLowerCase();
    return (
      tokNorm === targetTokNorm ||
      (targetRelNorm && tokNorm.replace(/\/+$/, '') === targetRelNorm.replace(/\/+$/, ''))
    );
  });

  if (matchingRanges.length === 0) {
    return { text, pinnedMentions: nextPinned };
  }

  // Remove from back to front so offsets stay valid
  let updated = text;
  for (let i = matchingRanges.length - 1; i >= 0; i--) {
    const r = matchingRanges[i];
    let start = r.startOffset;
    let end = r.endOffset;
    // Tidy adjacent single space so we don't leave double spaces
    if (start > 0 && updated[start - 1] === ' ' && updated[end] === ' ') {
      end += 1;
    } else if (start === 0 && updated[end] === ' ') {
      end += 1;
    }
    updated = `${updated.slice(0, start)}${updated.slice(end)}`;
  }

  return { text: updated, pinnedMentions: nextPinned };
}

/**
 * Parses dropped URI lists or newline-separated paths from VS Code Explorer drag-and-drop into workspace-relative paths.
 */
export function extractDroppedPaths(rawDropText: string, workspaceRoot?: string): string[] {
  if (!rawDropText) {
    return [];
  }
  const normalizedWs = workspaceRoot
    ? workspaceRoot.replace(/\\/g, '/').replace(/\/+$/, '')
    : '';

  const lines = rawDropText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => Boolean(l) && !l.startsWith('#'));

  const out: string[] = [];
  for (const line of lines) {
    let candidate = line;
    if (candidate.startsWith('file://')) {
      try {
        const url = new URL(candidate);
        candidate = decodeURIComponent(url.pathname);
        // Handle Windows `/C:/path` URL pathname
        if (/^\/[a-zA-Z]:\//.test(candidate)) {
          candidate = candidate.slice(1);
        }
      } catch {
        continue;
      }
    }
    candidate = candidate.replace(/\\/g, '/');
    if (normalizedWs && candidate.startsWith(`${normalizedWs}/`)) {
      candidate = candidate.slice(normalizedWs.length + 1);
    }
    candidate = candidate.replace(/^\.\//, '');
    if (candidate && !candidate.startsWith('/') && !candidate.startsWith('..')) {
      out.push(candidate);
    }
  }

  return Array.from(new Set(out));
}
