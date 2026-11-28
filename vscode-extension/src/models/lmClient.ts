import * as vscode from 'vscode';
import type {
  AgentToolDefinition,
  LmClient,
  LmRequestOptions,
  LmResponse,
  ModelDescriptor,
  ModelRole,
} from '../types';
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

async function estimateMessageTokens(
  model: vscode.LanguageModelChat,
  msg: vscode.LanguageModelChatMessage,
  token: vscode.CancellationToken
): Promise<number> {
  try {
    return await model.countTokens(msg, token);
  } catch {
    const raw = msg.content
      .map((part) => {
        if (part instanceof vscode.LanguageModelTextPart) {
          return part.value;
        }
        if (part instanceof vscode.LanguageModelToolCallPart) {
          return JSON.stringify(part.input ?? {});
        }
        if (part instanceof vscode.LanguageModelToolResultPart) {
          return part.content
            .map((c) => (c instanceof vscode.LanguageModelTextPart ? c.value : ''))
            .join('');
        }
        return '';
      })
      .join('');
    return Math.ceil(raw.length / 4);
  }
}

/**
 * Compacts older tool-result messages in-place when conversation history approaches `model.maxInputTokens`
 * (e.g. GPT-4o mini's 12,078 token limit in vscode.lm), preventing 400 Bad Request context-overflow errors
 * while preserving the initial task prompt and the most recent tool exchanges.
 */
async function compactMessagesToBudget(
  model: vscode.LanguageModelChat,
  messages: vscode.LanguageModelChatMessage[],
  token: vscode.CancellationToken,
  onDebugLog?: (source: string, message: string) => void,
  role = 'worker'
): Promise<number> {
  const maxInput = model.maxInputTokens > 0 ? model.maxInputTokens : 32_000;
  // Reserve headroom for tool definitions JSON schema and response generation
  const targetBudget = Math.max(2000, Math.floor(maxInput * 0.72));

  const measureAll = async (): Promise<number> => {
    let sum = 0;
    for (const m of messages) {
      sum += await estimateMessageTokens(model, m, token);
    }
    return sum;
  };

  let total = await measureAll();
  if (total <= targetBudget) {
    return total;
  }

  // Pass 1: Truncate large tool-result payloads in older turns (keep initial prompt [0] and latest 2 messages intact)
  const protectedTailStart = Math.max(1, messages.length - 2);
  let compactedAny = false;
  for (let i = 1; i < protectedTailStart && total > targetBudget; i++) {
    const msg = messages[i];
    const hasToolResults = msg.content.some((p) => p instanceof vscode.LanguageModelToolResultPart);
    if (!hasToolResults) {
      continue;
    }
    const shrunkParts: Array<vscode.LanguageModelTextPart | vscode.LanguageModelToolResultPart> = [];
    for (const part of msg.content) {
      if (part instanceof vscode.LanguageModelToolResultPart) {
        const text = part.content
          .map((c) => (c instanceof vscode.LanguageModelTextPart ? c.value : ''))
          .join('');
        if (text.length > 260) {
          compactedAny = true;
          shrunkParts.push(
            new vscode.LanguageModelToolResultPart(part.callId, [
              new vscode.LanguageModelTextPart(
                `${text.slice(0, 220)}... [compacted earlier tool output to stay within ${maxInput} token limit]`
              ),
            ])
          );
        } else {
          shrunkParts.push(part);
        }
      } else if (part instanceof vscode.LanguageModelTextPart) {
        shrunkParts.push(part);
      }
    }
    messages[i] = vscode.LanguageModelChatMessage.User(shrunkParts);
    total = await measureAll();
  }

  // Pass 2: If still over budget, drop oldest assistant+tool-result pairs (always keeping index 0 and latest pair)
  while (total > targetBudget && messages.length > 3) {
    messages.splice(1, 2);
    compactedAny = true;
    total = await measureAll();
  }

  if (compactedAny) {
    onDebugLog?.(
      `LM:${role}`,
      `Compacted message history to ~${total} tokens (budget ${targetBudget} / maxInput ${maxInput}).`
    );
  }
  return total;
}

/**
 * Executes chat completions and native tool-calling loops strictly through `vscode.lm`.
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
    this.onDebugLog?.(
      `LM:${options.role}`,
      `Resolved model "${model.name}" (id=${model.id}, family=${model.family}, maxInput=${model.maxInputTokens})`
    );

    const maxToolResultChars =
      model.maxInputTokens > 0 && model.maxInputTokens <= 16_000 ? 4_500 : 14_000;

    const messages: vscode.LanguageModelChatMessage[] = [
      vscode.LanguageModelChatMessage.User(
        `[SYSTEM INSTRUCTIONS]\n${options.systemPrompt}\n\n[USER TASK]\n${options.userPrompt}`
      ),
    ];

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

    const maxToolRounds = options.maxToolRounds ?? 15;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let toolCallsExecuted = 0;
    let finalText = '';

    const { source, dispose } = toCancellationToken(options.signal);
    try {
      for (let round = 0; round <= maxToolRounds; round++) {
        if (source.token.isCancellationRequested) {
          throw new Error('Request cancelled by user.');
        }

        const isFinalRound = round === maxToolRounds;
        const requestOptions: vscode.LanguageModelChatRequestOptions =
          lmTools && !isFinalRound
            ? {
                tools: lmTools,
                toolMode: vscode.LanguageModelChatToolMode.Auto,
              }
            : {};

        if (isFinalRound && lmTools) {
          this.onDebugLog?.(
            `LM:${options.role}`,
            `Reached max tool rounds (${maxToolRounds}); requesting final text response without tools.`
          );
          messages.push(
            vscode.LanguageModelChatMessage.User(
              'You have reached the tool call limit. Do not call any more tools. Produce your final required response now based on what you have already inspected.'
            )
          );
        }

        const roundInputTokens = await compactMessagesToBudget(
          model,
          messages,
          source.token,
          this.onDebugLog,
          options.role
        );
        totalInputTokens += roundInputTokens;

        const response = await model.sendRequest(messages, requestOptions, source.token);

        let roundText = '';
        const toolCalls: vscode.LanguageModelToolCallPart[] = [];

        for await (const part of response.stream) {
          if (part instanceof vscode.LanguageModelTextPart) {
            roundText += part.value;
            options.onTextChunk?.(part.value);
          } else if (part instanceof vscode.LanguageModelToolCallPart) {
            toolCalls.push(part);
          }
        }

        if (roundText) {
          try {
            totalOutputTokens += await model.countTokens(roundText, source.token);
          } catch {
            totalOutputTokens += Math.ceil(roundText.length / 4);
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

        // Append assistant message with text + tool calls
        const assistantParts: Array<vscode.LanguageModelTextPart | vscode.LanguageModelToolCallPart> = [];
        if (roundText) {
          assistantParts.push(new vscode.LanguageModelTextPart(roundText));
        }
        assistantParts.push(...toolCalls);
        messages.push(vscode.LanguageModelChatMessage.Assistant(assistantParts));

        // Execute requested tools and append results (capped to fit model context budget)
        const resultParts: vscode.LanguageModelToolResultPart[] = [];
        for (const call of toolCalls) {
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

          let serialized = JSON.stringify(output);
          if (serialized.length > maxToolResultChars) {
            serialized = `${serialized.slice(0, maxToolResultChars)}... [truncated to fit model context window]`;
          }

          resultParts.push(
            new vscode.LanguageModelToolResultPart(call.callId, [
              new vscode.LanguageModelTextPart(serialized),
            ])
          );
        }

        messages.push(vscode.LanguageModelChatMessage.User(resultParts));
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
    };
  }
}
