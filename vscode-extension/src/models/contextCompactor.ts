/**
 * Context-window budgeting, signature-preserving tool summarization, atomic turn eviction,
 * and progressive compaction for low-context `vscode.lm` models (e.g. 12K-token limits).
 */

export interface CompactableToolCall {
  callId: string;
  name: string;
  input: Record<string, unknown>;
  resultText: string;
  summaryLine: string;
  /** High-priority ledger entries (writes, commits, errors, tests) are retained longest during ledger pruning. */
  priority: 'high' | 'normal';
}

export interface ConversationTurn {
  round: number;
  assistantText: string;
  toolCalls: CompactableToolCall[];
}

export interface LedgerEntry {
  round: number;
  summary: string;
  priority: 'high' | 'normal';
}

export interface CompactionInput {
  basePromptText: string;
  ledger: LedgerEntry[];
  turns: ConversationTurn[];
  maxInputTokens: number;
  toolSchemaTokens: number;
  /** 0 = normal proactive compaction, 1 = aggressive retry, 2 = emergency flush (0 raw tool turns). */
  aggressiveness?: 0 | 1 | 2;
  /** True on the final post-tool summary round where tools are disabled. */
  isFinalRound?: boolean;
}

export interface CompactionOutcome {
  basePromptText: string;
  ledger: LedgerEntry[];
  turns: ConversationTurn[];
  workingMemoryBlock: string;
  estimatedTokens: number;
  targetBudget: number;
  didCompact: boolean;
  evictedTurns: number;
}

/**
 * Conservative token estimate for code & JSON (~3.2 chars per token).
 * Always safer than dividing by 4 and immune to `vscode.lm.countTokens` undercounting tool-call payloads.
 */
export function estimateTextTokens(text: string): number {
  if (!text) {
    return 0;
  }
  return Math.ceil(text.length / 3.2);
}

export function estimateToolSchemaTokens(
  tools?: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>
): number {
  if (!tools || tools.length === 0) {
    return 0;
  }
  let tokens = 120; // base tool-calling wrapper framing
  for (const t of tools) {
    tokens += 45 + estimateTextTokens(t.name) + estimateTextTokens(t.description);
    tokens += estimateTextTokens(JSON.stringify(t.inputSchema));
  }
  return tokens;
}

export function estimateTurnTokens(turn: ConversationTurn): number {
  let tokens = 24 + estimateTextTokens(turn.assistantText);
  for (const call of turn.toolCalls) {
    const inputJson = JSON.stringify(call.input ?? {});
    tokens +=
      48 +
      estimateTextTokens(call.name) +
      estimateTextTokens(inputJson) +
      estimateTextTokens(call.resultText);
  }
  return tokens;
}

/**
 * Extracts concise top-level declarations / method signatures from source code across common
 * languages (Java, Kotlin, TypeScript/JS, Python, Go, Rust, C#) so workers retain API contracts
 * even after raw `read_file` / `write_file` payloads are evicted from context.
 */
export function extractCodeSignatures(content: string, maxSignatures = 12): string[] {
  if (!content) {
    return [];
  }
  const signatures: string[] = [];
  const seen = new Set<string>();
  const lines = content.split(/\r?\n/);

  const patterns: RegExp[] = [
    /^\s*(package\s+[\w.]+;?)/,
    /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+|final\s+|sealed\s+|public\s+|protected\s+)?(?:class|interface|enum|record|struct|trait)\s+[\w<>.,\s]+(?:\s+(?:extends|implements)\s+[\w<>.,\s]+)?/,
    /^\s*(?:export\s+)?(?:async\s+)?function\s+[\w$]+\s*(?:<[^>]+>)?\s*\([^)]*\)(?:\s*:\s*[^{;]+)?/,
    /^\s*(?:public|protected)\s+(?:static\s+|final\s+|synchronized\s+|abstract\s+)*(?:<[^>]+>\s+)?[\w<>[\], ?]+\s+\w+\s*\([^)]*\)/,
    /^\s*(?:async\s+)?def\s+\w+\s*\([^)]*\)(?:\s*->\s*[^:]+)?/,
    /^\s*func\s+(?:\([^)]+\)\s*)?\w+\s*\([^)]*\)(?:\s*[^{]+)?/,
    /^\s*(?:pub\s+)?(?:async\s+)?fn\s+\w+\s*(?:<[^>]+>)?\s*\([^)]*\)(?:\s*->\s*[^{]+)?/,
    /^\s*export\s+(?:type|const)\s+\w+/,
  ];

  for (const rawLine of lines) {
    if (signatures.length >= maxSignatures) {
      break;
    }
    const line = rawLine.trim();
    if (!line || line.startsWith('//') || line.startsWith('*') || line.startsWith('#')) {
      continue;
    }
    for (const re of patterns) {
      const m = re.exec(line);
      if (m) {
        const cleaned = line
          .replace(/\{.*$/, '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 110);
        if (cleaned && !seen.has(cleaned)) {
          seen.add(cleaned);
          signatures.push(cleaned);
        }
        break;
      }
    }
  }

  return signatures;
}

/**
 * Computes the per-tool serialized result cap scaled to the active model's context window.
 */
export function getToolResultCharLimit(maxInputTokens: number): number {
  if (maxInputTokens > 0 && maxInputTokens <= 16_000) {
    return 3_600;
  }
  if (maxInputTokens > 0 && maxInputTokens <= 32_000) {
    return 7_500;
  }
  return 14_000;
}

/**
 * Shapes raw tool output before adding it to the message history:
 * - Preserves the tail of `run_tests` stdout/stderr (where actual test failures appear)
 * - Caps large `read_file` and `list_files` payloads cleanly with metadata
 */
export function shapeToolResultForContext(
  toolName: string,
  output: Record<string, unknown>,
  maxChars: number
): string {
  const shaped: Record<string, unknown> = { ...output };

  if (toolName === 'run_tests') {
    const tailBudget = Math.max(400, Math.floor((maxChars - 250) / 2));
    if (typeof shaped.stdout === 'string' && shaped.stdout.length > tailBudget) {
      shaped.stdout = `... [earlier stdout omitted]\n${shaped.stdout.slice(-tailBudget)}`;
    }
    if (typeof shaped.stderr === 'string' && shaped.stderr.length > tailBudget) {
      shaped.stderr = `... [earlier stderr omitted]\n${shaped.stderr.slice(-tailBudget)}`;
    }
  } else if (toolName === 'read_file' && typeof shaped.content === 'string') {
    const contentBudget = Math.max(800, maxChars - 260);
    if (shaped.content.length > contentBudget) {
      const headLen = Math.floor(contentBudget * 0.72);
      const tailLen = contentBudget - headLen;
      const totalChars = shaped.content.length;
      const headSlice = shaped.content.slice(0, headLen);
      const tailSlice = shaped.content.slice(-tailLen);
      const baseStartLine = typeof shaped.startLine === 'number' ? shaped.startLine : 1;
      const totalLines =
        typeof shaped.totalLines === 'number'
          ? shaped.totalLines
          : baseStartLine + shaped.content.split(/\r?\n/).length - 1;
      const endLine = typeof shaped.endLine === 'number' ? shaped.endLine : totalLines;
      const omittedStart = baseStartLine + Math.max(1, headSlice.split(/\r?\n/).length - 1);
      const omittedEnd = Math.max(omittedStart, endLine - tailSlice.split(/\r?\n/).length + 1);
      shaped.content =
        `${headSlice}\n` +
        `... [truncated ${totalChars - contentBudget} chars (approx lines ${omittedStart}..${omittedEnd} of ${totalLines}); use read_file with start_line/end_line (e.g. start_line=${omittedStart}, end_line=${Math.min(totalLines, omittedStart + 120)}) for specific sections] ...\n` +
        `${tailSlice}`;
    }
  } else if (toolName === 'list_files' && Array.isArray(shaped.files)) {
    const maxItems = maxChars <= 3000 ? 60 : 140;
    if (shaped.files.length > maxItems) {
      shaped.totalFiles = shaped.files.length;
      shaped.files = shaped.files.slice(0, maxItems);
      shaped.truncated = true;
    }
  }

  const serialized = JSON.stringify(shaped);
  if (serialized.length <= maxChars) {
    return serialized;
  }
  return `${serialized.slice(0, maxChars - 60)}... [truncated to fit model context budget]`;
}

/**
 * Produces a compact semantic ledger entry for a completed tool call so evicted turns
 * retain exact file paths, signatures, test outcomes, and error constraints.
 */
export function summarizeToolCallForLedger(
  toolName: string,
  input: Record<string, unknown>,
  output: Record<string, unknown>
): { summaryLine: string; priority: 'high' | 'normal' } {
  const status = String(output.status ?? 'ok');
  const errMsg = typeof output.message === 'string' ? output.message.slice(0, 180) : '';

  if (toolName === 'edit_file') {
    const relPath = String(input.rel_path ?? output.path ?? '');
    if (status === 'success') {
      const added = typeof output.addedLines === 'number' ? output.addedLines : 0;
      const removed = typeof output.removedLines === 'number' ? output.removedLines : 0;
      return {
        summaryLine: `edit_file("${relPath}") -> PATCHED (+${added}/-${removed} lines)`,
        priority: 'high',
      };
    }
    return {
      summaryLine: `edit_file("${relPath}") -> ERROR: ${errMsg}`,
      priority: 'high',
    };
  }

  if (toolName === 'write_file') {
    const relPath = String(input.rel_path ?? output.path ?? '');
    const content = typeof input.content === 'string' ? input.content : '';
    const lineCount = content ? content.split(/\r?\n/).length : 0;
    if (status === 'success') {
      const sigs = extractCodeSignatures(content, 5);
      const sigNote = sigs.length > 0 ? ` | declares: ${sigs.join('; ')}` : '';
      return {
        summaryLine: `write_file("${relPath}") -> SAVED (${lineCount} lines${sigNote})`,
        priority: 'high',
      };
    }
    return {
      summaryLine: `write_file("${relPath}") -> ERROR: ${errMsg}`,
      priority: 'high',
    };
  }

  if (toolName === 'read_file') {
    const relPath = String(input.rel_path ?? '');
    if (status === 'success' && typeof output.content === 'string') {
      const lines = output.content.split(/\r?\n/).length;
      const sigs = extractCodeSignatures(output.content, 8);
      const sigNote = sigs.length > 0 ? ` | symbols: ${sigs.join('; ')}` : '';
      return {
        summaryLine: `read_file("${relPath}") -> ${lines} lines${sigNote}`,
        priority: 'normal',
      };
    }
    return {
      summaryLine: `read_file("${relPath}") -> ${status}${errMsg ? `: ${errMsg}` : ''}`,
      priority: 'normal',
    };
  }

  if (toolName === 'list_files') {
    const relDir = String(input.rel_dir ?? '.');
    if (status === 'success' && Array.isArray(output.files)) {
      const files = output.files.map(String);
      const sample = files.slice(0, 10).join(', ');
      const suffix = files.length > 10 ? `, ... (+${files.length - 10} more)` : '';
      return {
        summaryLine: `list_files("${relDir}") -> ${files.length} files [${sample}${suffix}]`,
        priority: 'normal',
      };
    }
    return {
      summaryLine: `list_files("${relDir}") -> ${status}${errMsg ? `: ${errMsg}` : ''}`,
      priority: 'normal',
    };
  }

  if (toolName === 'search_text') {
    const query = String(input.query ?? '');
    if (status === 'success' && Array.isArray(output.matches)) {
      const matches = output.matches as Array<{ file?: string; line?: number }>;
      const locs = matches
        .slice(0, 6)
        .map((m) => `${m.file ?? '?'}:${m.line ?? '?'}`)
        .join(', ');
      return {
        summaryLine: `search_text("${query}") -> ${matches.length} match(es)${locs ? ` (${locs})` : ''}`,
        priority: 'normal',
      };
    }
    return {
      summaryLine: `search_text("${query}") -> ${status}`,
      priority: 'normal',
    };
  }

  if (toolName === 'run_tests') {
    const cmd = String(input.command ?? '');
    const rc = output.returncode ?? '?';
    const tail = String(output.stderr || output.stdout || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(-220);
    return {
      summaryLine: `run_tests("${cmd}") -> ${status} (exit ${rc})${status !== 'passed' && tail ? ` | tail: ${tail}` : ''}`,
      priority: 'high',
    };
  }

  if (toolName === 'commit_worktree') {
    const msg = String(input.message ?? '').slice(0, 80);
    if (status === 'compile_error') {
      const cmd = typeof output.command === 'string' ? output.command : 'compile check';
      const tail = String(output.output ?? '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(-180);
      return {
        summaryLine: `commit_worktree("${msg}") -> COMPILE_ERROR (${cmd})${tail ? ` | ${tail}` : ''}`,
        priority: 'high',
      };
    }
    return {
      summaryLine: `commit_worktree("${msg}") -> ${status}${errMsg ? `: ${errMsg}` : ''}`,
      priority: 'high',
    };
  }

  return {
    summaryLine: `${toolName}(${JSON.stringify(input).slice(0, 80)}) -> ${status}${errMsg ? `: ${errMsg}` : ''}`,
    priority: status === 'error' ? 'high' : 'normal',
  };
}

export function renderWorkingMemoryBlock(
  ledger: LedgerEntry[],
  options?: { isFinalRound?: boolean }
): string {
  if (ledger.length === 0) {
    return '';
  }
  const footer = options?.isFinalRound
    ? 'Note: Any owned files marked SAVED or PATCHED above remain on disk in the session Git worktree (and uncommitted owned edits are auto-committed automatically). Summarize your completed changes concisely without calling tools.'
    : 'Note: Files marked SAVED or PATCHED above already exist in your isolated Git worktree. Continue from here without repeating finished work; call read_file if you need to re-inspect a specific file, and call commit_worktree before finishing.';
  const lines = [
    '[COMPACTED WORKING MEMORY — Completed Earlier Steps]',
    ...ledger.map((e) => `- [R${e.round}] ${e.summary}`),
    footer,
  ];
  return lines.join('\n');
}

function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  const headLen = Math.floor(maxChars * 0.62);
  const tailLen = Math.max(120, maxChars - headLen - 90);
  return (
    `${text.slice(0, headLen)}\n\n` +
    `... [compacted ${text.length - headLen - tailLen} chars from middle to fit model context window] ...\n\n` +
    `${text.slice(-tailLen)}`
  );
}

/**
 * Progressively compacts conversation history into a strict token budget while keeping
 * every remaining `(Assistant ToolCall -> User ToolResult)` turn strictly atomic.
 */
export function compactConversationState(input: CompactionInput): CompactionOutcome {
  const maxInput = input.maxInputTokens > 0 ? input.maxInputTokens : 32_000;
  const aggressiveness = input.aggressiveness ?? 0;

  // Conservative ratios account for hidden provider system wrappers and JSON framing overhead
  const ratio = aggressiveness === 2 ? 0.34 : aggressiveness === 1 ? 0.46 : 0.60;
  const targetBudget = Math.max(1_400, Math.floor(maxInput * ratio) - input.toolSchemaTokens);

  let basePromptText = input.basePromptText;
  const ledger: LedgerEntry[] = input.ledger.map((e) => ({ ...e }));
  const turns: ConversationTurn[] = input.turns.map((t) => ({
    round: t.round,
    assistantText: t.assistantText,
    toolCalls: t.toolCalls.map((c) => ({ ...c })),
  }));

  let didCompact = false;
  let evictedTurns = 0;

  const evictOldestTurn = (): void => {
    const oldest = turns.shift();
    if (!oldest) {
      return;
    }
    evictedTurns += 1;
    didCompact = true;
    for (const c of oldest.toolCalls) {
      ledger.push({
        round: oldest.round,
        summary: c.summaryLine,
        priority: c.priority,
      });
    }
  };

  // Emergency level 2: fold ALL raw tool turns into the Working Memory ledger (0 raw tool_call/tool_result pairs)
  if (aggressiveness === 2) {
    while (turns.length > 0) {
      evictOldestTurn();
    }
  } else if (aggressiveness === 1) {
    // Aggressive retry level 1: keep at most the latest 1 turn
    while (turns.length > 1) {
      evictOldestTurn();
    }
  } else {
    // Normal proactive sliding window scaled to context capacity so large-context models
    // retain recently read files across rounds without busting prefix caches prematurely,
    // while still bounding raw turn tokens to stay lean.
    const maxKeptTurns = maxInput <= 16_000 ? 2 : maxInput <= 64_000 ? 5 : 10;
    while (turns.length > maxKeptTurns) {
      evictOldestTurn();
    }
    if (maxInput > 64_000 && turns.length > 4) {
      const softTurnTokenCap = Math.min(targetBudget, 36_000);
      let rawTurnsTokens = turns.reduce((acc, t) => acc + estimateTurnTokens(t), 0);
      while (rawTurnsTokens > softTurnTokenCap && turns.length > 4) {
        evictOldestTurn();
        rawTurnsTokens = turns.reduce((acc, t) => acc + estimateTurnTokens(t), 0);
      }
    }
  }

  const wmOptions = { isFinalRound: Boolean(input.isFinalRound) };

  const measureTotal = (): number => {
    const wm = renderWorkingMemoryBlock(ledger, wmOptions);
    let total = 32 + estimateTextTokens(basePromptText) + (wm ? 24 + estimateTextTokens(wm) : 0);
    for (const t of turns) {
      total += estimateTurnTokens(t);
    }
    return total;
  };

  let total = measureTotal();

  // Pass 1: Compact verbose resultText on non-final kept turns before evicting them
  if (total > targetBudget && turns.length > 1) {
    for (let i = 0; i < turns.length - 1 && total > targetBudget; i++) {
      for (const call of turns[i].toolCalls) {
        if (call.resultText.length > 220) {
          call.resultText = JSON.stringify({ compacted: true, summary: call.summaryLine });
          didCompact = true;
        }
      }
      total = measureTotal();
    }
  }

  // Pass 2: Evict oldest atomic turns into Working Memory ledger until within budget
  while (total > targetBudget && turns.length > 0) {
    evictOldestTurn();
    total = measureTotal();
  }

  // Pass 3: If ledger itself is large, prune oldest low-priority (read/list/search) entries first
  const ledgerBudget = Math.max(400, Math.floor(targetBudget * 0.35));
  while (
    estimateTextTokens(renderWorkingMemoryBlock(ledger, wmOptions)) > ledgerBudget &&
    ledger.length > 4
  ) {
    const normalIdx = ledger.findIndex((e) => e.priority === 'normal');
    if (normalIdx >= 0) {
      ledger.splice(normalIdx, 1);
    } else {
      ledger.shift();
    }
    didCompact = true;
  }

  total = measureTotal();

  // Pass 4: If basePromptText alone exceeds remaining budget (e.g. massive Evaluator diff on 12K model), middle-truncate it
  const wmTokens = estimateTextTokens(renderWorkingMemoryBlock(ledger, wmOptions));
  const maxBaseTokens = Math.max(800, targetBudget - wmTokens - 80);
  if (estimateTextTokens(basePromptText) > maxBaseTokens) {
    basePromptText = truncateMiddle(basePromptText, Math.floor(maxBaseTokens * 3.0));
    didCompact = true;
    total = measureTotal();
  }

  return {
    basePromptText,
    ledger,
    turns,
    workingMemoryBlock: renderWorkingMemoryBlock(ledger, wmOptions),
    estimatedTokens: total,
    targetBudget,
    didCompact,
    evictedTurns,
  };
}

export interface ChatMessagePlanItem {
  role: 'user' | 'assistant';
  text?: string;
  turn?: ConversationTurn;
}

/**
 * Computes a strictly protocol-compliant message layout that preserves an IMMUTABLE
 * `messages[0]` prefix (`[SYSTEM INSTRUCTIONS] + [USER TASK]`) across all tool rounds
 * and compaction events so OpenAI/Anthropic/Copilot provider prompt caches stay warm.
 *
 * When `workingMemoryBlock` or `finalInstruction` is non-empty, they are placed AFTER
 * `messages[0]` as a clean `[Assistant ack, User continuation]` pair rather than mutating
 * `messages[0]`, guaranteeing zero consecutive User messages and zero orphaned tool_call_ids.
 */
export function planChatMessageLayout(params: {
  basePromptText: string;
  workingMemoryBlock: string;
  turns: ConversationTurn[];
  finalInstruction?: string;
}): ChatMessagePlanItem[] {
  const { basePromptText, workingMemoryBlock, turns, finalInstruction } = params;
  const items: ChatMessagePlanItem[] = [{ role: 'user', text: basePromptText }];

  const dynamicParts: string[] = [];
  if (workingMemoryBlock) {
    dynamicParts.push(workingMemoryBlock);
  }
  if (finalInstruction) {
    dynamicParts.push(finalInstruction);
  }

  if (dynamicParts.length > 0) {
    items.push({
      role: 'assistant',
      text: 'Acknowledged. Continuing from the compacted working memory.',
    });
    items.push({
      role: 'user',
      text: dynamicParts.join('\n\n'),
    });
  }

  for (const turn of turns) {
    if (turn.toolCalls.length > 0) {
      items.push({ role: 'assistant', turn });
      items.push({ role: 'user', turn });
    }
  }

  return items;
}

/**
 * Detects HTTP 400 / context-length / payload-size errors thrown by VS Code LM providers
 * so `VsCodeLmClient` can reactively re-compact and retry instead of aborting the worker.
 */
export function isRecoverableContextError(err: unknown): boolean {
  const msg = (err instanceof Error ? `${err.name} ${err.message}` : String(err)).toLowerCase();
  return (
    msg.includes('400') ||
    msg.includes('bad request') ||
    msg.includes('context length') ||
    msg.includes('context_length') ||
    msg.includes('maximum context') ||
    msg.includes('too many tokens') ||
    msg.includes('token limit') ||
    msg.includes('prompt is too long') ||
    msg.includes('exceeds the context') ||
    msg.includes('request entity too large') ||
    msg.includes('413')
  );
}
