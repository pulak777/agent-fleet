import { describe, expect, it } from 'vitest';
import {
  compactConversationState,
  extractCodeSignatures,
  isRecoverableContextError,
  shapeToolResultForContext,
  summarizeToolCallForLedger,
  type ConversationTurn,
  type LedgerEntry,
} from '../models/contextCompactor';

describe('contextCompactor', () => {
  it('extracts Java, TypeScript, and Python declarations for signature-preserving summaries', () => {
    const javaSrc = `
package com.example.scheduler;

public class JobSchedulerService {
    public Job scheduleJob(String jobId, String cron) {
        return null;
    }
    public boolean cancelJob(String jobId) {
        return true;
    }
}
`;
    const sigs = extractCodeSignatures(javaSrc);
    expect(sigs).toContain('package com.example.scheduler;');
    expect(sigs).toContain('public class JobSchedulerService');
    expect(sigs.some((s) => s.includes('scheduleJob(String jobId, String cron)'))).toBe(true);
    expect(sigs.some((s) => s.includes('cancelJob(String jobId)'))).toBe(true);
  });

  it('preserves failure tails in run_tests output rather than Maven/runner header noise', () => {
    const noisyStdout = `${'[INFO] Downloading dependencies...\n'.repeat(200)}[ERROR] Failures: SchedulerTest.testCron:42 expected:<200> but was:<500>`;
    const shaped = shapeToolResultForContext(
      'run_tests',
      { status: 'failed', returncode: 1, stdout: noisyStdout, stderr: '' },
      1200
    );
    expect(shaped.length).toBeLessThanOrEqual(1200);
    expect(shaped).toContain('SchedulerTest.testCron:42');
    expect(shaped).toContain('earlier stdout omitted');
  });

  it('compacts multi-round write_file & read_file turns within a 12K-token model budget while retaining saved files and symbols', () => {
    const maxInputTokens = 12_078; // GPT-4o mini vscode.lm limit
    const toolSchemaTokens = 750;
    const basePromptText = 'System instructions and worker task spec. '.repeat(40);
    const ledger: LedgerEntry[] = [];
    const turns: ConversationTurn[] = [];

    // Simulate 8 rounds of large read_file + write_file calls that would easily exceed 15,000+ tokens
    for (let r = 1; r <= 8; r++) {
      const bigJava = `package com.demo;\npublic class Service${r} {\n  public int compute${r}(int x) { return x + ${r}; }\n}\n${'// padding line\n'.repeat(180)}`;
      const readSummary = summarizeToolCallForLedger(
        'read_file',
        { rel_path: `src/Service${r}.java` },
        { status: 'success', content: bigJava }
      );
      const writeContent = `package com.demo;\npublic class Service${r}Test {\n  // test body\n${'  int x = 1;\n'.repeat(220)}}\n`;
      const writeSummary = summarizeToolCallForLedger(
        'write_file',
        { rel_path: `src/test/Service${r}Test.java`, content: writeContent },
        { status: 'success', path: `src/test/Service${r}Test.java` }
      );

      turns.push({
        round: r,
        assistantText: '',
        toolCalls: [
          {
            callId: `read-${r}`,
            name: 'read_file',
            input: { rel_path: `src/Service${r}.java` },
            resultText: shapeToolResultForContext('read_file', { status: 'success', content: bigJava }, 2800),
            summaryLine: readSummary.summaryLine,
            priority: readSummary.priority,
          },
          {
            callId: `write-${r}`,
            name: 'write_file',
            input: { rel_path: `src/test/Service${r}Test.java`, content: writeContent },
            resultText: JSON.stringify({ status: 'success', path: `src/test/Service${r}Test.java` }),
            summaryLine: writeSummary.summaryLine,
            priority: writeSummary.priority,
          },
        ],
      });
    }

    const normal = compactConversationState({
      basePromptText,
      ledger,
      turns,
      maxInputTokens,
      toolSchemaTokens,
      aggressiveness: 0,
    });

    expect(normal.didCompact).toBe(true);
    expect(normal.estimatedTokens).toBeLessThanOrEqual(normal.targetBudget);
    // Saved files are preserved in Working Memory ledger even after raw write_file turns are evicted
    expect(normal.workingMemoryBlock).toContain('write_file("src/test/Service1Test.java") -> SAVED');
    expect(normal.workingMemoryBlock).toContain('Service1Test');

    // Emergency level 2 (reactive 400 recovery) folds ALL raw tool turns cleanly to 0
    const emergency = compactConversationState({
      basePromptText,
      ledger: normal.ledger,
      turns: normal.turns,
      maxInputTokens,
      toolSchemaTokens,
      aggressiveness: 2,
    });
    expect(emergency.turns).toHaveLength(0);
    expect(emergency.estimatedTokens).toBeLessThanOrEqual(emergency.targetBudget);
    expect(emergency.workingMemoryBlock).toContain('Service8Test.java');
  });

  it('detects 400 Bad Request and context-overflow errors as recoverable', () => {
    expect(isRecoverableContextError(new Error('Request Failed: 400 Bad Request'))).toBe(true);
    expect(isRecoverableContextError(new Error('This model maximum context length is 12078 tokens'))).toBe(true);
    expect(isRecoverableContextError(new Error('Request cancelled by user.'))).toBe(false);
    expect(isRecoverableContextError(new Error('401 Unauthorized'))).toBe(false);
  });
});
