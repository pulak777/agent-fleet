import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  class MockTextPart {
    constructor(public readonly value: string) {}
  }
  class MockToolCallPart {
    constructor(
      public readonly callId: string,
      public readonly name: string,
      public readonly input: object
    ) {}
  }
  class MockToolResultPart {
    constructor(
      public readonly callId: string,
      public readonly content: unknown[]
    ) {}
  }

  class MockCancellationTokenSource {
    private cancelled = false;
    private readonly listeners: Array<() => void> = [];
    public readonly token: {
      readonly isCancellationRequested: boolean;
      onCancellationRequested: (cb: () => void) => { dispose: () => void };
    };

    constructor() {
      this.token = {
        get isCancellationRequested() {
          return false;
        },
        onCancellationRequested: (cb: () => void) => {
          if (this.cancelled) {
            cb();
          } else {
            this.listeners.push(cb);
          }
          return {
            dispose: () => {
              const idx = this.listeners.indexOf(cb);
              if (idx >= 0) {
                this.listeners.splice(idx, 1);
              }
            },
          };
        },
      };
      Object.defineProperty(this.token, 'isCancellationRequested', {
        get: () => this.cancelled,
      });
    }

    cancel(): void {
      if (this.cancelled) {
        return;
      }
      this.cancelled = true;
      for (const cb of [...this.listeners]) {
        cb();
      }
    }

    dispose(): void {
      this.listeners.length = 0;
    }
  }

  return { MockTextPart, MockToolCallPart, MockToolResultPart, MockCancellationTokenSource };
});

vi.mock('vscode', () => ({
  LanguageModelTextPart: mocks.MockTextPart,
  LanguageModelToolCallPart: mocks.MockToolCallPart,
  LanguageModelToolResultPart: mocks.MockToolResultPart,
  LanguageModelChatToolMode: { Auto: 1 },
  LanguageModelChatMessage: {
    User: (content: unknown) => ({ role: 'user', content }),
    Assistant: (content: unknown) => ({ role: 'assistant', content }),
  },
  CancellationTokenSource: mocks.MockCancellationTokenSource,
  lm: {
    selectChatModels: vi.fn(async () => []),
  },
}));

import { VsCodeLmClient, VsCodeModelCatalog } from '../models/lmClient';

describe('VsCodeLmClient stream watchdog & retry', () => {
  it('unblocks and retries when a vscode.lm stream stalls mid-round without resolving', async () => {
    let sendCalls = 0;
    const logs: string[] = [];

    const fakeModel = {
      id: 'mai-code-2-flash',
      name: 'MAI Code 2 Flash',
      vendor: 'copilot',
      family: 'vscModelF',
      version: '1',
      maxInputTokens: 921_790,
      countTokens: vi.fn(async () => 100),
      sendRequest: vi.fn(async () => {
        sendCalls += 1;
        if (sendCalls === 1) {
          // Simulate a stalled stream iterator that NEVER yields or closes
          const hungStream: AsyncIterable<unknown> = {
            [Symbol.asyncIterator]() {
              return {
                next: () => new Promise(() => {}),
              };
            },
          };
          return { stream: hungStream };
        }
        const okStream: AsyncIterable<unknown> = {
          async *[Symbol.asyncIterator]() {
            yield new mocks.MockTextPart('Completed unit tests cleanly.');
          },
        };
        return { stream: okStream };
      }),
    };

    const fakeCatalog = {
      resolveChatModel: vi.fn(async () => fakeModel),
    } as unknown as VsCodeModelCatalog;

    const client = new VsCodeLmClient(
      fakeCatalog,
      () => undefined,
      (src, msg) => logs.push(`[${src}] ${msg}`)
    );

    const res = await client.sendRequest({
      role: 'worker',
      tier: 'low',
      label: 'git-worktree-unit-tests',
      systemPrompt: 'You are a worker.',
      userPrompt: 'Write unit tests.',
      firstChunkTimeoutMs: 80,
      streamIdleTimeoutMs: 80,
    });

    expect(sendCalls).toBe(2);
    expect(res.text).toBe('Completed unit tests cleanly.');
    expect(logs.some((l) => l.includes('[LM:worker:git-worktree-unit-tests]'))).toBe(true);
    expect(logs.some((l) => l.includes('Model stream timed out on round 1'))).toBe(true);
  });
});
