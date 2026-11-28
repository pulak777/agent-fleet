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

        for (const msg of messages) {
          try {
            totalInputTokens += await model.countTokens(msg, source.token);
          } catch {
            // Token counting is best-effort across providers
          }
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

        // Execute requested tools and append results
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

          resultParts.push(
            new vscode.LanguageModelToolResultPart(call.callId, [
              new vscode.LanguageModelTextPart(JSON.stringify(output)),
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
