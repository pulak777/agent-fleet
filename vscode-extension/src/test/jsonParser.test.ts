import { describe, expect, it } from 'vitest';
import { extractJsonObject, parseExecutionPlan } from '../agents/jsonParser';

describe('extractJsonObject', () => {
  it('parses a fenced object whose string values contain code fences and braces', () => {
    const inner = {
      summary: 'plan',
      subtasks: [
        {
          id: 'a',
          role: 'r',
          ownedPaths: ['x.ts'],
          instructions: 'Use:\n```ts\nconst o = { a: "}" };\n```\ndone',
        },
      ],
    };
    const raw = '```json\n' + JSON.stringify(inner, null, 2) + '\n```\nTrailing prose';
    expect(extractJsonObject(raw)).toEqual(inner);
    expect(parseExecutionPlan(raw, 'npm test', 3).subtasks[0].instructions).toContain('```ts');
  });

  it('parses an object surrounded by prose', () => {
    expect(extractJsonObject('Here: {"a": 1} thanks')).toEqual({ a: 1 });
  });

  it('reports truncated output distinctly', () => {
    expect(() => extractJsonObject('```json\n{ "summary": "x", "subtasks": [ { "id": ')).toThrow(/truncated/);
    expect(() => extractJsonObject('no json here')).toThrow(/did not contain/);
  });
});
