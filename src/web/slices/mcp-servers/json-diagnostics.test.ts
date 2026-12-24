import { expect, it } from 'vitest';
import { diagnoseJsonSyntax } from './json-diagnostics.js';

it('locates a malformed JSON token without quoting configuration values', () => {
  expect(diagnoseJsonSyntax('{\n  "mcpServers": [\n}')).toMatchObject({ valid: false, line: 3, column: 1 });
  const extra = diagnoseJsonSyntax('{"label":"private-value"}\r\n  []');
  expect(extra).toMatchObject({ valid: false, line: 2, column: 3 });
  expect(JSON.stringify(extra)).not.toContain('private-value');
  expect(diagnoseJsonSyntax('{\n  "items": [')).toMatchObject({ valid: false, line: 2, column: 13 });
  expect(diagnoseJsonSyntax('{"servers": {}}')).toEqual({ valid: true });
});
