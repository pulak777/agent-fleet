import * as vscode from 'vscode';
import type {
  AgentToolDefinition,
  LmClient,
  LmRequestOptions,
  LmResponse,
  ModelDescriptor,
  ModelRole,
} from '../types';
import {
  compactConversationState,
  estimateTextTokens,
  estimateToolSchemaTokens,
  getToolResultCharLimit,
  isRecoverableContextError,
  planChatMessageLayout,
  shapeToolResultForContext,
  summarizeToolCallForLedger,
  type CompactableToolCall,
  type ConversationTurn,
  type LedgerEntry,
} from './contextCompactor';
import { classifyModelTier, selectDefaultModelForRole } from './modelRegistry';

export class VsCodeModelCatalog {
  async listModels(): Promise<ModelDescriptor[]> {
    const models = await vscode.lm.selectChatModels();
    return models.map((m) => {
      const base = {
        id: m.id,
        name: m.name,
        vendor: m.vendor,
        family: m.family,
        version: m.version,
        maxInputTokens: m.maxInputTokens,
      };
      return {
        ...base,
        suggestedTier: classifyModelTier(base),
      };
    });
  }

  async resolveChatModel(
    role: ModelRole,
    configuredModelId?: string
  ): Promise<vscode.LanguageModelChat> {
    const available = await vscode.lm.selectChatModels();
    if (available.length === 0) {
      throw new Error(
        'No VS Code Language Models are available. Ensure GitHub Copilot or another VS Code LM provider is signed in.'
      );
    }

    const descriptors: ModelDescriptor[] = available.map((m) => ({
      id: m.id,
      name: m.name,
      vendor: m.vendor,
      family: m.family,
      version: m.version,
      maxInputTokens: m.maxInputTokens,
      suggestedTier: classifyModelTier(m),
    }));

    const picked = selectDefaultModelForRole(descriptors, role, configuredModelId);
    const resolved = available.find((m) => m.id === picked?.id) ?? available[0];
    return resolved;
  }
}

function toCancellationToken(signal?: AbortSignal): {
  source: vscode.CancellationTokenSource;
  dispose: () => void;
} {
  const source = new vscode.CancellationTokenSource();
  const onAbort = () => source.cancel();
  if (signal) {
    if (signal.aborted) {
      source.cancel();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  }
  return {
    source,
    dispose: () => {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      source.dispose();
    },
  };
}

/**
 * Reconstructs strictly protocol-compliant `vscode.LanguageModelChatMessage[]` from
 * compacted state while keeping `messages[0]` strictly immutable (`[SYSTEM INSTRUCTIONS] + [USER TASK]`)
 * to preserve provider prompt prefix caching across rounds and compaction events.
 * Guarantees zero orphaned tool_call_ids, zero consecutive User messages, and zero dangling
 * tool_call history when `tools` is omitted on the final round.
 */
function buildChatMessages(params: {
  basePromptText: string;
  workingMemoryBlock: string;
  turns: ConversationTurn[];
  rawCallParts: Map<string, vscode.LanguageModelToolCallPart>;
  finalInstruction?: string;
}): vscode.LanguageModelChatMessage[] {
  const { basePromptText, workingMemoryBlock, turns, rawCallParts, finalInstruction } = params;
  const layout = planChatMessageLayout({
    basePromptText,
    workingMemoryBlock,
    turns,
    finalInstruction,
  });

  const messages: vscode.LanguageModelChatMessage[] = [];
  for (const item of layout) {
    if (!item.turn) {
      const content = item.text ?? '';
      messages.push(
        item.role === 'user'
          ? vscode.LanguageModelChatMessage.User(content)
          : vscode.LanguageModelChatMessage.Assistant(content)
      );
      continue;
    }

    if (item.role === 'assistant') {
      const assistantParts: Array<vscode.LanguageModelTextPart | vscode.LanguageModelToolCallPart> =
        [];
      if (item.turn.assistantText) {
        assistantParts.push(new vscode.LanguageModelTextPart(item.turn.assistantText));
      }
      for (const call of item.turn.toolCalls) {
        const rawPart =
          rawCallParts.get(call.callId) ??
          new vscode.LanguageModelToolCallPart(call.callId, call.name, call.input);
        assistantParts.push(rawPart);
      }
      messages.push(vscode.LanguageModelChatMessage.Assistant(assistantParts));
    } else {
      const resultParts: vscode.LanguageModelToolResultPart[] = item.turn.toolCalls.map(
        (call) =>
          new vscode.LanguageModelToolResultPart(call.callId, [
            new vscode.LanguageModelTextPart(call.resultText),
          ])
      );
      messages.push(vscode.LanguageModelChatMessage.User(resultParts));
    }
  }

  return messages;
}

/**
 * Executes chat completions and native tool-calling loops strictly through `vscode.lm`,
 * with proactive signature-preserving Working Memory compaction and reactive 400 recovery.
 */
export class VsCodeLmClient implements LmClient {
  constructor(
    private readonly catalog: VsCodeModelCatalog,
    private readonly getConfiguredModelId: (role: ModelRole) => string | undefined,
    private readonly onDebugLog?: (source: string, message: string) => void
  ) {}

  async sendRequest(options: LmRequestOptions): Promise<LmResponse> {
    const configuredId = options.modelId || this.getConfiguredModelId(options.role);
    const model = await this.catalog.resolveChatModel(options.role, configuredId);
    const maxInputTokens = model.maxInputTokens > 0 ? model.maxInputTokens : 32_000;

    this.onDebugLog?.(
      `LM:${options.role}`,
      `Resolved model "${model.name}" (id=${model.id}, family=${model.family}, maxInput=${maxInputTokens})`
    );

    const toolMap = new Map<string, AgentToolDefinition>();
    const lmTools: vscode.LanguageModelChatTool[] | undefined = options.tools?.length
      ? options.tools.map((t) => {
          toolMap.set(t.name, t);
          return {
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
          };
        })
      : undefined;

    const toolSchemaTokens = estimateToolSchemaTokens(
      options.tools?.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      }))
    );
    const maxToolResultChars = getToolResultCharLimit(maxInputTokens);

    let basePromptText = `[SYSTEM INSTRUCTIONS]\n${options.systemPrompt}\n\n[USER TASK]\n${options.userPrompt}`;
    let ledger: LedgerEntry[] = [];
    let turns: ConversationTurn[] = [];
    const rawCallParts = new Map<string, vscode.LanguageModelToolCallPart>();

    const maxToolRounds = options.maxToolRounds ?? 15;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let toolCallsExecuted = 0;
    let finalText = '';
    let hitToolRoundLimit = false;

    const { source, dispose } = toCancellationToken(options.signal);
    try {
      for (let round = 0; round <= maxToolRounds; round++) {
        if (source.token.isCancellationRequested) {
          throw new Error('Request cancelled by user.');
        }

        const isFinalRound = round === maxToolRounds;
        const allowToolsThisRound = Boolean(lmTools && !isFinalRound);
        const requestOptions: vscode.LanguageModelChatRequestOptions = allowToolsThisRound
          ? {
              tools: lmTools,
              toolMode: vscode.LanguageModelChatToolMode.Auto,
            }
          : {};

        let finalInstruction: string | undefined;
        const remainingToolRounds = maxToolRounds - round;
        if (isFinalRound && lmTools) {
          hitToolRoundLimit = true;
          this.onDebugLog?.(
            `LM:${options.role}`,
            `Reached max tool rounds (${maxToolRounds}); folding tool history into working memory for final response.`
          );
          if (options.role === 'planner') {
            finalInstruction =
              '[FINAL ROUND] Tool inspection rounds are complete. Do not call any more tools. Output ONLY the required valid JSON ExecutionPlan object (wrapped in ```json ... ```) now based on the workspace map and Completed Earlier Steps.';
          } else if (options.role === 'worker') {
            finalInstruction =
              '[FINAL ROUND] Tool execution rounds are complete. Do not call any more tools (any uncommitted edits to your owned files on disk will be auto-committed automatically). Provide a concise factual summary of the files you created/modified and any remaining items.';
          } else {
            finalInstruction =
              '[FINAL ROUND] Tool rounds are complete. Do not call any more tools. Produce your final required response now based on the Completed Earlier Steps in Working Memory.';
          }
        } else if (allowToolsThisRound && maxToolRounds >= 6 && round > 0 && remainingToolRounds <= 3) {
          if (options.role === 'worker') {
            finalInstruction =
              `[TOOL BUDGET WARNING — ${remainingToolRounds} tool round(s) remaining] ` +
              `Stop exploratory reading or searching. Immediately finish writing/editing your owned files and call commit_worktree now before tools are disabled.`;
          } else if (options.role === 'planner') {
            finalInstruction =
              `[TOOL BUDGET WARNING — ${remainingToolRounds} tool round(s) remaining] ` +
              `Stop calling inspection tools and output your final JSON ExecutionPlan (wrapped in \`\`\`json ... \`\`\`) now.`;
          }
        }

        // On final round (tools omitted), fold all raw tool turns into Working Memory so no provider rejects tool_calls without `tools`
        let baseAggressiveness: 0 | 1 | 2 = isFinalRound && lmTools ? 2 : 0;
        let roundText = '';
        let toolCalls: vscode.LanguageModelToolCallPart[] = [];

        // Up to 3 attempts per round: proactive compaction (0), aggressive retry (1), emergency ledger-only retry (2)
        for (let attempt = 0; attempt <= 2; attempt++) {
          const level = Math.min(2, baseAggressiveness + attempt) as 0 | 1 | 2;
          const compacted = compactConversationState({
            basePromptText,
            ledger,
            turns,
            maxInputTokens,
            toolSchemaTokens: allowToolsThisRound ? toolSchemaTokens : 0,
            aggressiveness: level,
            isFinalRound: Boolean(isFinalRound && lmTools),
          });

          basePromptText = compacted.basePromptText;
          ledger = compacted.ledger;
          turns = compacted.turns;

          if (compacted.didCompact) {
            this.onDebugLog?.(
              `LM:${options.role}`,
              `Compacted context (level ${level}): evicted ${compacted.evictedTurns} turn(s), kept ${turns.length} turn(s) + ${ledger.length} ledger item(s), est ~${compacted.estimatedTokens}/${compacted.targetBudget} tokens (maxInput=${maxInputTokens}).`
            );
          }

          const messages = buildChatMessages({
            basePromptText,
            workingMemoryBlock: compacted.workingMemoryBlock,
            turns,
            rawCallParts,
            finalInstruction,
          });

          // Estimate input tokens taking max(provider countTokens, conservative heuristic)
          let providerTokens = 0;
          for (const msg of messages) {
            try {
              providerTokens += await model.countTokens(msg, source.token);
            } catch {
              // ignore provider token count errors
            }
          }
          const roundTokens = Math.max(providerTokens, compacted.estimatedTokens);

          try {
            const response = await model.sendRequest(messages, requestOptions, source.token);

            roundText = '';
            toolCalls = [];
            for await (const part of response.stream) {
              if (part instanceof vscode.LanguageModelTextPart) {
                roundText += part.value;
                options.onTextChunk?.(part.value);
              } else if (part instanceof vscode.LanguageModelToolCallPart) {
                toolCalls.push(part);
              }
            }

            totalInputTokens += roundTokens;
            break;
          } catch (err) {
            if (source.token.isCancellationRequested || attempt === 2 || !isRecoverableContextError(err)) {
              throw err;
            }
            const errMsg = err instanceof Error ? err.message : String(err);
            this.onDebugLog?.(
              `LM:${options.role}`,
              `Recoverable context/400 error on round ${round + 1} (${errMsg}; est ~${roundTokens} tokens, ${turns.length} active turn(s)). Retrying with compaction level ${Math.min(2, level + 1)}...`
            );
            baseAggressiveness = Math.min(2, level + 1) as 0 | 1 | 2;
          }
        }

        if (roundText) {
          try {
            totalOutputTokens += await model.countTokens(roundText, source.token);
          } catch {
            totalOutputTokens += estimateTextTokens(roundText);
          }
          finalText = roundText;
        }

        this.onDebugLog?.(
          `LM:${options.role}`,
          `Round ${round + 1}: ${roundText.length} chars, ${toolCalls.length} tool call(s)`
        );

        if (toolCalls.length === 0 || isFinalRound) {
          break;
        }

        // Execute requested tools and record an atomic ConversationTurn
        const executedCalls: CompactableToolCall[] = [];
        for (const call of toolCalls) {
          rawCallParts.set(call.callId, call);
          const tool = toolMap.get(call.name);
          const inputObj =
            call.input && typeof call.input === 'object'
              ? (call.input as Record<string, unknown>)
              : {};
          options.onToolCall?.(call.name, inputObj);
          toolCallsExecuted += 1;

          let output: Record<string, unknown>;
          if (!tool) {
            output = { status: 'error', message: `Unknown tool: ${call.name}` };
          } else {
            try {
              output = await tool.execute(inputObj);
            } catch (err) {
              output = {
                status: 'error',
                message: err instanceof Error ? err.message : String(err),
              };
            }
          }

          const { summaryLine, priority } = summarizeToolCallForLedger(call.name, inputObj, output);
          const shapedResult = shapeToolResultForContext(call.name, output, maxToolResultChars);

          executedCalls.push({
            callId: call.callId,
            name: call.name,
            input: inputObj,
            resultText: shapedResult,
            summaryLine,
            priority,
          });
        }

        turns.push({
          round: round + 1,
          assistantText: roundText,
          toolCalls: executedCalls,
        });
      }
    } finally {
      dispose();
    }

    return {
      text: finalText,
      modelId: model.id,
      modelName: model.name,
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      toolCallsExecuted,
      ...(hitToolRoundLimit ? { hitToolRoundLimit: true } : {}),
    };
  }
}
