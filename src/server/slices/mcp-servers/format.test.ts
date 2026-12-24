import { expect, it } from 'vitest';
import {
  parseImport,
  secretReferences,
  ServerInvalid,
  serverTarget,
  validateServerDefinition,
} from './format.js';

const refused = (...fields: { field: string; code: string }[]) => expect.objectContaining({ fields });
const notEchoing = (text: RegExp) => expect.objectContaining({ message: expect.not.stringMatching(text) });
const server = (config: unknown) => ({ mcpServers: { x: config } });

it('imports mcpServers and VS Code servers alike, moving literal secrets into references', () => {
  const copilot = parseImport(JSON.stringify({ mcpServers: { sentry: { type: 'http', url: 'https://mcp.sentry.dev/mcp',
    headers: { Authorization: 'Bearer example-1', 'X-Org': '${env:ORG}' }, tools: ['get_issue'] } } }));
  const vscode = parseImport(JSON.stringify({ servers: { docs: { type: 'stdio', command: 'npx',
    args: ['-y', '@acme/docs', '--key', '${input:api-key}'], env: { LOG_LEVEL: 'debug' } } } }), [
    { server: 'docs', kind: 'env', key: 'LOG_LEVEL' }]);
  expect(copilot[0]).toEqual({
    definition: { name: 'sentry', transport: 'http', timeoutMs: 60_000, declaredTools: [{ name: 'get_issue' }],
      settings: { url: 'https://mcp.sentry.dev/mcp', headers: { Authorization: '${AUTHORIZATION}', 'X-Org': '${ORG}' } } },
    secretValues: { AUTHORIZATION: 'Bearer example-1' },
    literalSecrets: [{ kind: 'header', key: 'Authorization', secretName: 'AUTHORIZATION' }],
  });
  expect(vscode[0]?.definition).toMatchObject({ transport: 'local',
    settings: { command: 'npx', args: ['-y', '@acme/docs', '--key', '${API_KEY}'], env: { LOG_LEVEL: 'debug' } } });
  expect(serverTarget(vscode[0]!.definition)).toBe('["npx","-y","@acme/docs","--key","${API_KEY}"]');
  expect(secretReferences(copilot[0]!.definition.settings)).toEqual(['AUTHORIZATION', 'ORG']);
});

it.each([
  [{ mcpServers: { x: { url: 'http://insecure.example' } } }, 'servers.x.url', 'URL_INVALID'],
  [{ mcpServers: { x: { url: 'https://${HOST}/mcp' } } }, 'servers.x.url', 'URL_INVALID'],
  [{ mcpServers: { x: { command: 'run', args: ['${lower}'] } } }, 'servers.x.args[0]', 'REFERENCE_UNSUPPORTED'],
  [{ mcpServers: { 'Bad Name': { command: 'run' } } }, 'servers.Bad Name.name', 'NAME_INVALID'],
  [{ other: {} }, 'json', 'SERVERS_MISSING'],
  [[], 'json', 'SERVERS_MISSING'],
  [{ mcpServers: [] }, 'json', 'SERVERS_MISSING'],
  [{ mcpServers: {} }, 'json', 'SERVERS_MISSING'],
  [{ servers: { docs: { command: 'run', args: ['a', 'b', 'c\u0000'] } } }, 'servers.docs.args[2]', 'TEXT_INVALID'],
  [{ servers: { sentry: { url: 'https://mcp.sentry.dev', headers: { Authorization: 'Bearer ${workspaceFolder}' } } } },
    'servers.sentry.headers.Authorization', 'REFERENCE_UNSUPPORTED'],
  [{ mcpServers: { [`a${'b'.repeat(64)}`]: { command: 'run' } } }, `servers.a${'b'.repeat(64)}.name`, 'NAME_INVALID'],
  [{ mcpServers: { 'a\u0000': { command: 'run' } } }, 'servers.a\u0000.name', 'TEXT_INVALID'],
])('refuses %j', (config, field, code) => {
  expect(() => parseImport(JSON.stringify(config))).toThrow(expect.objectContaining({ fields: [expect.objectContaining({ field, code })] }));
});

it.each([
  [{ url: 'https://user:pw@mcp.example/mcp' }, 'url', 'URL_INVALID'],
  [{ url: 'https://user@mcp.example/mcp' }, 'url', 'URL_INVALID'],
  [{ url: 'https://:pw@mcp.example/mcp' }, 'url', 'URL_INVALID'],
  [{ url: 'not a url' }, 'url', 'URL_INVALID'],
  [{ url: 'https://mcp.example/\u0000' }, 'url', 'TEXT_INVALID'],
  [{ url: ' https://mcp.example/mcp' }, 'url', 'URL_INVALID'],
  [{ url: 'https://mcp.example/mcp ' }, 'url', 'URL_INVALID'],
  [{ url: 'https://mcp.exa\tmple/mcp' }, 'url', 'URL_INVALID'],
  [{ url: 'https://mcp.example/\u007Fmcp' }, 'url', 'URL_INVALID'],
  [{ url: 'https://mcp.example\\@evil.example/mcp' }, 'url', 'URL_INVALID'],
  [{ type: 'http' }, 'url', 'URL_INVALID'],
  [{ type: 'sse', url: 5 }, 'url', 'URL_INVALID'],
  [{}, 'command', 'COMMAND_INVALID'],
  ['npx docs', 'command', 'COMMAND_INVALID'],
  [{ command: ' ' }, 'command', 'COMMAND_INVALID'],
  [{ command: '${TOOL}' }, 'command', 'COMMAND_INVALID'],
  [{ command: 'run\u0000' }, 'command', 'TEXT_INVALID'],
  [{ type: 'websocket', url: 'https://mcp.example' }, 'transport', 'TRANSPORT_INVALID'],
  [{ type: 'builtin' }, 'transport', 'TRANSPORT_INVALID'],
  [{ command: 'run', timeout: 999 }, 'timeoutMs', 'TIMEOUT_INVALID'],
  [{ command: 'run', timeout: 600_001 }, 'timeoutMs', 'TIMEOUT_INVALID'],
  [{ command: 'run', timeout: 1_500.5 }, 'timeoutMs', 'TIMEOUT_INVALID'],
  [{ command: 'run', timeout: '60000' }, 'timeoutMs', 'TIMEOUT_INVALID'],
  [{ command: 'run', tools: ['bad name'] }, 'declaredTools[0]', 'TOOL_NAME_INVALID'],
  [{ command: 'run', tools: ['*', 'get'] }, 'declaredTools[0]', 'TOOL_NAME_INVALID'],
  [{ command: 'run', tools: ['get', 'get'] }, 'declaredTools[1]', 'TOOL_NAME_INVALID'],
  [{ command: 'run', tools: [{ name: 'get', roles: ['planner'] }] }, 'declaredTools[0]', 'TOOL_NAME_INVALID'],
  [{ command: 'run', tools: ['get\u0000'] }, 'declaredTools[0]', 'TEXT_INVALID'],
  [{ command: 'run', tools: '*' }, 'declaredTools', 'TOOL_NAME_INVALID'],
  [{ command: 'run', args: ['${A'] }, 'args[0]', 'REFERENCE_UNSUPPORTED'],
  [{ command: 'run', args: ['--', '${}'] }, 'args[1]', 'REFERENCE_UNSUPPORTED'],
  [{ command: 'run', args: [5] }, 'args[0]', 'TEXT_INVALID'],
  [{ command: 'run', args: '--verbose' }, 'args', 'TEXT_INVALID'],
  [{ command: 'run', env: { TOKEN: '${env:my var}' } }, 'env.TOKEN', 'REFERENCE_UNSUPPORTED'],
  [{ command: 'run', env: { TOKEN: '${input:1st}' } }, 'env.TOKEN', 'REFERENCE_UNSUPPORTED'],
  [{ command: 'run', env: { '${KEY}': '${VALUE}' } }, 'env.${KEY}', 'REFERENCE_UNSUPPORTED'],
  [{ command: 'run', env: { LOG_LEVEL: 'debug\u0000' } }, 'env.LOG_LEVEL', 'TEXT_INVALID'],
  [{ command: 'run', env: { 'LOG\u0000LEVEL': '${LEVEL}' } }, 'env.LOG\u0000LEVEL', 'TEXT_INVALID'],
  [{ command: 'run', env: { PORT: 8080 } }, 'env.PORT', 'TEXT_INVALID'],
  [{ command: 'run', env: ['A=1'] }, 'env', 'TEXT_INVALID'],
  [{ url: 'https://mcp.example', headers: { Authorization: 'Bearer \uD800' } }, 'headers.Authorization', 'TEXT_INVALID'],
  [{ url: 'https://mcp.example', headers: 'Authorization: x' }, 'headers', 'TEXT_INVALID'],
  [{ url: 'https://mcp.example', headers: { 'Bad Header': 'x' } }, 'headers.Bad Header', 'HEADER_INVALID'],
  [{ url: 'https://mcp.example', headers: { 'X-Note': 'a\r\nInjected: 1' } }, 'headers.X-Note', 'HEADER_INVALID'],
  [{ url: 'https://mcp.example', headers: { '${H}': 'x' } }, 'headers.${H}', 'REFERENCE_UNSUPPORTED'],
  [{ url: 'https://mcp.example', headers: { 'X\u0000': 'x' } }, 'headers.X\u0000', 'TEXT_INVALID'],
  [{ url: 'https://mcp.example', headers: { 'X-Note': 'a\u0000' } }, 'headers.X-Note', 'TEXT_INVALID'],
])('refuses the server %j', (config, field, code) => {
  expect(() => parseImport(JSON.stringify(server(config)))).toThrow(refused({ field: `servers.x.${field}`, code }));
});

it('refuses JSON that does not parse, without echoing it', () => {
  const attempt = () => parseImport('{"mcpServers": {"x": {"headers": {"A": "example-hidden" oops}}}}');
  expect(attempt).toThrow(ServerInvalid);
  expect(attempt).toThrow(refused({ field: 'json', code: 'JSON_INVALID' }));
  expect(attempt).toThrow(notEchoing(/example-hidden/));
});

it('infers transports, keeps sse, applies the timeout and reads tools ["*"] as no declared tools', () => {
  const servers = parseImport(JSON.stringify({ mcpServers: {
    plain: { command: 'run' },
    local: { type: 'local', command: 'run', timeout: 1_000 },
    remote: { url: 'https://mcp.example/mcp', timeout: 600_000, tools: ['*'] },
    events: { type: 'sse', url: 'https://events.example:8443/sse', command: 'ignored', env: { IGNORED: 'x' } },
  } }));
  expect(servers.map(({ definition }) => definition)).toStrictEqual([
    { name: 'plain', transport: 'local', settings: { command: 'run', args: [], env: {} }, timeoutMs: 60_000, declaredTools: [] },
    { name: 'local', transport: 'local', settings: { command: 'run', args: [], env: {} }, timeoutMs: 1_000, declaredTools: [] },
    { name: 'remote', transport: 'http', settings: { url: 'https://mcp.example/mcp', headers: {} }, timeoutMs: 600_000, declaredTools: [] },
    { name: 'events', transport: 'sse', settings: { url: 'https://events.example:8443/sse', headers: {} }, timeoutMs: 60_000,
      declaredTools: [] },
  ]);
  expect(servers.every(({ secretValues, literalSecrets }) => Object.keys(secretValues).length === 0 && literalSecrets.length === 0))
    .toBe(true);
  expect(serverTarget(servers[3]!.definition)).toBe('https://events.example:8443');
});

it('turns VS Code env and input references into secret references without failing the import', () => {
  const [docs] = parseImport(JSON.stringify({ servers: { docs: { command: 'run',
    args: ['--token=${input:api-key}', '${input:my.token}${env:HOME}', '--config=${env:AppData}/docs.json'],
    env: { API_KEY: '${env:API_KEY}', MIXED: 'Bearer ${input:Api-Key}', HTTPS_PROXY: '${env:https_proxy}' } } } }));
  expect(docs).toStrictEqual({
    definition: { name: 'docs', transport: 'local', timeoutMs: 60_000, declaredTools: [], settings: { command: 'run',
      args: ['--token=${API_KEY}', '${MY_TOKEN}${HOME}', '--config=${APPDATA}/docs.json'],
      env: { API_KEY: '${API_KEY}', MIXED: 'Bearer ${API_KEY}', HTTPS_PROXY: '${HTTPS_PROXY}' } } },
    secretValues: {},
    literalSecrets: [],
  });
  expect(secretReferences(docs!.definition.settings)).toEqual(['API_KEY', 'APPDATA', 'HOME', 'HTTPS_PROXY', 'MY_TOKEN']);
});

it('moves literal env and header values into secrets, except the values kept as plain text', () => {
  const [local, remote] = parseImport(JSON.stringify({ mcpServers: {
    local: { command: 'run', args: ['--key', 'example-arg'], env: { API_KEY: 'example-env', DEBUG: '1', TOKEN: '${TOKEN}' } },
    remote: { url: 'https://mcp.example/mcp', headers: { 'x-api-key': 'example-header', 'X-Trace': 'on', Authorization: 'Bearer ${TOKEN}',
      'X-Copy': 'same', X_COPY: 'same' } },
  } }), [
    { server: 'local', kind: 'env', key: 'DEBUG' },
    { server: 'remote', kind: 'header', key: 'X-Trace' },
    { server: 'remote', kind: 'env', key: 'API_KEY' },
    { server: 'local', kind: 'header', key: 'API_KEY' },
  ]);
  expect(local).toStrictEqual({
    definition: { name: 'local', transport: 'local', timeoutMs: 60_000, declaredTools: [],
      settings: { command: 'run', args: ['--key', 'example-arg'], env: { API_KEY: '${API_KEY}', DEBUG: '1', TOKEN: '${TOKEN}' } } },
    secretValues: { API_KEY: 'example-env' },
    literalSecrets: [{ kind: 'env', key: 'API_KEY', secretName: 'API_KEY' }],
  });
  expect(remote?.definition.settings).toStrictEqual({ url: 'https://mcp.example/mcp', headers: {
    'x-api-key': '${X_API_KEY}', 'X-Trace': 'on', Authorization: 'Bearer ${TOKEN}', 'X-Copy': '${X_COPY}', X_COPY: '${X_COPY}' } });
  expect(remote?.secretValues).toStrictEqual({ X_API_KEY: 'example-header', X_COPY: 'same' });
  expect(remote?.literalSecrets).toStrictEqual([
    { kind: 'header', key: 'x-api-key', secretName: 'X_API_KEY' },
    { kind: 'header', key: 'X-Copy', secretName: 'X_COPY' },
    { kind: 'header', key: 'X_COPY', secretName: 'X_COPY' },
  ]);
  expect(secretReferences(remote!.definition.settings)).toEqual(['TOKEN', 'X_API_KEY', 'X_COPY']);
});

it('names a literal secret after its key in upper case, with - and . turned into _, and keeps the key as written', () => {
  const [local, remote] = parseImport(JSON.stringify({ mcpServers: {
    local: { command: 'run', env: { http_proxy: 'http://proxy.internal', 'my-app.token': 'example-1' } },
    remote: { url: 'https://mcp.example', headers: { 'X.Api-Key': 'example-2' } },
  } }));
  expect(local).toStrictEqual({
    definition: { name: 'local', transport: 'local', timeoutMs: 60_000, declaredTools: [],
      settings: { command: 'run', args: [], env: { http_proxy: '${HTTP_PROXY}', 'my-app.token': '${MY_APP_TOKEN}' } } },
    secretValues: { HTTP_PROXY: 'http://proxy.internal', MY_APP_TOKEN: 'example-1' },
    literalSecrets: [
      { kind: 'env', key: 'http_proxy', secretName: 'HTTP_PROXY' },
      { kind: 'env', key: 'my-app.token', secretName: 'MY_APP_TOKEN' },
    ],
  });
  expect(remote?.definition.settings).toStrictEqual({ url: 'https://mcp.example', headers: { 'X.Api-Key': '${X_API_KEY}' } });
  expect(remote?.literalSecrets).toStrictEqual([{ kind: 'header', key: 'X.Api-Key', secretName: 'X_API_KEY' }]);
});

it.each([
  [{ command: 'run', env: { '1ST_VAR': 'example-1' } }, 'env.1ST_VAR', 'SECRET_NAME_INVALID'],
  [{ command: 'run', env: { [`K${'E'.repeat(64)}`]: 'example-1' } }, `env.K${'E'.repeat(64)}`, 'SECRET_NAME_INVALID'],
  [{ url: 'https://mcp.example', headers: { 'X~Key': 'example-1' } }, 'headers.X~Key', 'SECRET_NAME_INVALID'],
  [{ command: 'run', env: { 'api-key': 'first', API_KEY: 'second' } }, 'env.API_KEY', 'SECRET_NAME_CONFLICT'],
  [{ url: 'https://mcp.example', headers: { 'X-Key': 'first', X_KEY: 'second' } }, 'headers.X_KEY', 'SECRET_NAME_CONFLICT'],
])('refuses a literal whose secret name is invalid or taken, in %j', (config, field, code) => {
  const attempt = () => parseImport(JSON.stringify(server(config)));
  expect(attempt).toThrow(refused({ field: `servers.x.${field}`, code }));
  expect(attempt).toThrow(notEchoing(/example-1|first|second/));
});

it('keeps such literals as plain text when asked to', () => {
  const [kept] = parseImport(JSON.stringify(server({ command: 'run',
    env: { '1ST_VAR': 'plain', 'api-key': 'first', API_KEY: 'second' } })), [
    { server: 'x', kind: 'env', key: '1ST_VAR' },
    { server: 'x', kind: 'env', key: 'API_KEY' },
  ]);
  expect(kept?.definition.settings).toStrictEqual({ command: 'run', args: [],
    env: { '1ST_VAR': 'plain', 'api-key': '${API_KEY}', API_KEY: 'second' } });
  expect(kept?.secretValues).toStrictEqual({ API_KEY: 'first' });
});

it.each(['mcpServers', 'servers'])('checks every server under %s and names each one in its errors, never echoing values', (shape) => {
  const json = JSON.stringify({ [shape]: {
    fine: { command: 'run', env: { TOKEN: 'example-fine' } },
    'Bad Name': { type: 'http', url: 'http://mcp.example', timeout: 5, tools: ['a b'],
      headers: { Authorization: 'example-hidden ${x}', 'X-Key': 'example-c', X_KEY: 'example-d' } },
    later: { type: 'nope' },
    docs: { command: 'run', env: { 'api-key': 'example-a', API_KEY: 'example-b' } },
  } });
  expect(() => parseImport(json)).toThrow(refused(
    { field: 'servers.Bad Name.name', code: 'NAME_INVALID' },
    { field: 'servers.Bad Name.url', code: 'URL_INVALID' },
    { field: 'servers.Bad Name.headers.Authorization', code: 'REFERENCE_UNSUPPORTED' },
    { field: 'servers.Bad Name.timeoutMs', code: 'TIMEOUT_INVALID' },
    { field: 'servers.Bad Name.declaredTools[0]', code: 'TOOL_NAME_INVALID' },
    { field: 'servers.Bad Name.headers.X_KEY', code: 'SECRET_NAME_CONFLICT' },
    { field: 'servers.later.transport', code: 'TRANSPORT_INVALID' },
    { field: 'servers.docs.env.API_KEY', code: 'SECRET_NAME_CONFLICT' },
  ));
  expect(() => parseImport(json)).toThrow(notEchoing(/example-/));
});

it('validates a normalized definition by the same rules, keeping plain values plain and applying the defaults', () => {
  expect(validateServerDefinition({ name: 'docs', transport: 'local', settings: { command: 'npx', args: ['--key', '${API_KEY}'],
    env: { MODE: 'plain' } } })).toStrictEqual({ name: 'docs', transport: 'local',
    settings: { command: 'npx', args: ['--key', '${API_KEY}'], env: { MODE: 'plain' } }, timeoutMs: 60_000, declaredTools: [] });
  expect(validateServerDefinition({ name: 'docs', transport: 'local', settings: { command: 'npx' } }).settings)
    .toStrictEqual({ command: 'npx', args: [], env: {} });
  const headers = { Authorization: 'Bearer plain-token', 'X-Odd_Name.~!#$%&\'*+^`|': 'tab\tand caf\u00E9 \u00FF' };
  const remote = { name: 'sentry', transport: 'sse', timeoutMs: 5_000,
    settings: { url: 'https://mcp.sentry.dev/sse', headers, command: 'dropped' },
    declaredTools: [{ name: 'get_issue', description: 'Gets an issue.', extra: true }, { name: 'list.issues-v2' }] };
  expect(validateServerDefinition(remote)).toStrictEqual({ name: 'sentry', transport: 'sse', timeoutMs: 5_000,
    settings: { url: 'https://mcp.sentry.dev/sse', headers },
    declaredTools: [{ name: 'get_issue', description: 'Gets an issue.' }, { name: 'list.issues-v2' }] });
  expect(validateServerDefinition({ ...remote, name: 'a'.repeat(64), transport: 'http', settings: { url: 'https://mcp.sentry.dev' },
    declaredTools: [] }).settings).toStrictEqual({ url: 'https://mcp.sentry.dev', headers: {} });
});

const valid = { name: 'docs', transport: 'local', settings: { command: 'npx', args: [], env: {} }, timeoutMs: 60_000, declaredTools: [] };
const remoteWith = (settings: { url?: string; headers?: Record<string, string> }) =>
  ({ ...valid, transport: 'http', settings: { url: 'https://mcp.example', headers: {}, ...settings } });

it.each([
  [{ ...valid, transport: 'stdio' }, 'transport', 'TRANSPORT_INVALID'],
  [{ ...valid, transport: 'builtin' }, 'transport', 'TRANSPORT_INVALID'],
  [{ ...valid, name: undefined }, 'name', 'NAME_INVALID'],
  [{ ...valid, settings: undefined }, 'command', 'COMMAND_INVALID'],
  [{ ...valid, timeoutMs: 0 }, 'timeoutMs', 'TIMEOUT_INVALID'],
  [{ ...valid, declaredTools: [{ name: 'submit_plan', roles: ['planner'] }] }, 'declaredTools[0]', 'ROLES_NOT_ALLOWED'],
  [{ ...valid, declaredTools: [{ name: 'x'.repeat(129) }] }, 'declaredTools[0]', 'TOOL_NAME_INVALID'],
  [{ ...valid, declaredTools: ['get'] }, 'declaredTools[0]', 'TOOL_NAME_INVALID'],
  [{ ...valid, declaredTools: [{ name: 'get', description: 'a\u0000b' }] }, 'declaredTools[0].description', 'TEXT_INVALID'],
  [{ ...valid, declaredTools: [{ name: 'get', description: 5 }] }, 'declaredTools[0].description', 'TEXT_INVALID'],
  [remoteWith({ headers: { 'Bad Header': 'x' } }), 'headers.Bad Header', 'HEADER_INVALID'],
  [remoteWith({ headers: { 'X:Note': 'x' } }), 'headers.X:Note', 'HEADER_INVALID'],
  [remoteWith({ headers: { 'X-Note': 'a\nb' } }), 'headers.X-Note', 'HEADER_INVALID'],
  [remoteWith({ headers: { 'X-Note': 'a\rb' } }), 'headers.X-Note', 'HEADER_INVALID'],
  [remoteWith({ headers: { 'X-Note': 'a\u0001b' } }), 'headers.X-Note', 'HEADER_INVALID'],
  [remoteWith({ headers: { 'X-Note': 'a\u007Fb' } }), 'headers.X-Note', 'HEADER_INVALID'],
  [remoteWith({ headers: { 'X-Note': 'price \u20AC' } }), 'headers.X-Note', 'HEADER_INVALID'],
  [remoteWith({ headers: { 'X-Note': 'a\u0000b' } }), 'headers.X-Note', 'TEXT_INVALID'],
  [remoteWith({ url: 'https://mcp.example/mcp\n' }), 'url', 'URL_INVALID'],
  [remoteWith({ url: 'https://mcp.example\\@evil.example/mcp' }), 'url', 'URL_INVALID'],
])('refuses the definition %j', (definition, field, code) => {
  expect(() => validateServerDefinition(definition)).toThrow(refused({ field, code }));
});

it('refuses something that is not a definition at all', () => {
  expect(() => validateServerDefinition(null)).toThrow(refused(
    { field: 'name', code: 'NAME_INVALID' },
    { field: 'transport', code: 'TRANSPORT_INVALID' },
  ));
});

it('derives the target from the origin or the command line', () => {
  expect(serverTarget({ transport: 'http', settings: { url: 'https://MCP.Example:443/a/b?q=1#f', headers: { A: '${A}' } } }))
    .toBe('https://mcp.example');
  expect(serverTarget({ transport: 'sse', settings: { url: 'https://mcp.example:8443/sse', headers: {} } })).toBe('https://mcp.example:8443');
  expect(serverTarget({ transport: 'local', settings: { command: 'npx', args: [], env: { A: '${A}' } } })).toBe('["npx"]');
});

it('lists the secret references sorted and once each, from the places that allow them', () => {
  expect(secretReferences({ command: 'run', args: ['${B}', '${A}-${B}'], env: { X: '${C}', Y: 'plain' } })).toEqual(['A', 'B', 'C']);
  expect(secretReferences({ url: 'https://mcp.example', headers: { A: 'Bearer ${TOKEN}', B: '${TOKEN}' } })).toEqual(['TOKEN']);
  expect(secretReferences({ command: 'run', args: ['${lower}'], env: {} })).toEqual([]);
});
