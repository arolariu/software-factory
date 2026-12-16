import Value from 'typebox/value';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ACCOUNT_SESSION_LIMIT,
  MAX_ACCOUNT_SESSION_LIMIT,
  MAX_PAIRING_TICKET_LENGTH,
  MAX_RELAY_URL_LENGTH,
  MAX_RUNNER_NAME_LENGTH,
  MIN_ACCOUNT_SESSION_LIMIT,
} from './constants.js';
import {
  ByocSettingsDto,
  EmptyBody,
  GatewayState,
  GatewayStatusDto,
  LinkPath,
  PairingCreatedDto,
  PairingIdParam,
  PairingState,
  PairingStatusDto,
  RelayMode,
  RunnerArch,
  RunnerCopilotGrantState,
  RunnerFlowParam,
  RunnerIdParam,
  RunnerPlatform,
  RunnersResponseDto,
  RunnerState,
  RunnerSummaryDto,
  RunnerUnpairedDto,
  UpdateByocSettingsBody,
  UpdateRunnerBody,
} from './schemas.js';

const validUuid = '11111111-2222-4333-8444-555555555555';
const validUuid2 = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

const validGateway = {
  state: 'ready',
  reason: null,
  endpointId: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  directAddresses: ['127.0.0.1:41234'],
  relayUrl: 'https://relay.example.com',
};

const validSettings = {
  version: 2,
  relayMode: 'url',
  relayUrl: 'https://relay.example.com',
  accountSessionLimit: 4,
};

const validFlowStart = {
  flowId: validUuid2,
  expiresAt: 1_700_000_000_000,
  browserInstructions: {
    url: 'https://github.com/login/device',
    userCode: 'ABCD-1234',
  },
};

const validRunner = {
  id: validUuid,
  name: 'build-box-1',
  publicKey: '0123456789abcdef0123456789abcdef',
  platform: 'windows',
  arch: 'x64',
  version: '0.1.0',
  state: 'paired',
  isDefault: true,
  online: true,
  linkPath: 'direct',
  capacity: 4,
  runningSessions: 1,
  parkedSessions: 0,
  copilotGrantState: 'active',
  activeCopilotFlow: null,
  lastHeartbeatAt: 1_700_000_000_000,
  createdAt: 1_699_999_000_000,
};

describe('runners shared schemas & constants', () => {
  it('exports canonical runner schema bounds from constants.ts', () => {
    expect(MIN_ACCOUNT_SESSION_LIMIT).toBe(1);
    expect(MAX_ACCOUNT_SESSION_LIMIT).toBe(64);
    expect(DEFAULT_ACCOUNT_SESSION_LIMIT).toBe(3);
    expect(MAX_RELAY_URL_LENGTH).toBe(512);
    expect(MAX_RUNNER_NAME_LENGTH).toBe(64);
    expect(MAX_PAIRING_TICKET_LENGTH).toBe(4096);
  });

  it('accepts canonical platform and arch values and rejects non-canonical ones', () => {
    for (const p of ['windows', 'macos', 'linux']) {
      expect(Value.Check(RunnerPlatform, p)).toBe(true);
    }
    for (const bad of ['win32', 'darwin', 'Linux', '']) {
      expect(Value.Check(RunnerPlatform, bad)).toBe(false);
    }

    for (const a of ['x64', 'arm64']) {
      expect(Value.Check(RunnerArch, a)).toBe(true);
    }
    for (const bad of ['x86_64', 'aarch64', 'arm', 'ia32', '']) {
      expect(Value.Check(RunnerArch, bad)).toBe(false);
    }
  });

  it('validates LinkPath, RelayMode, RunnerState, PairingState, RunnerCopilotGrantState, and GatewayState', () => {
    expect(Value.Check(LinkPath, 'direct')).toBe(true);
    expect(Value.Check(LinkPath, 'relay')).toBe(true);
    expect(Value.Check(LinkPath, 'quic')).toBe(false);

    for (const m of ['none', 'n0', 'url']) expect(Value.Check(RelayMode, m)).toBe(true);
    expect(Value.Check(RelayMode, 'custom')).toBe(false);

    for (const s of ['needs_copilot', 'paired', 'unpaired']) expect(Value.Check(RunnerState, s)).toBe(true);
    expect(Value.Check(RunnerState, 'waiting')).toBe(false);

    for (const s of ['waiting', 'needs_copilot', 'paired', 'expired']) expect(Value.Check(PairingState, s)).toBe(true);
    expect(Value.Check(PairingState, 'unpaired')).toBe(false);

    for (const s of ['active', 'needs_reauth', 'revoked']) expect(Value.Check(RunnerCopilotGrantState, s)).toBe(true);
    expect(Value.Check(RunnerCopilotGrantState, 'pending')).toBe(false);

    for (const s of ['ready', 'starting', 'unavailable']) expect(Value.Check(GatewayState, s)).toBe(true);
    expect(Value.Check(GatewayState, 'stopped')).toBe(false);
  });
});

describe('GatewayStatusDto and ByocSettingsDto', () => {
  it('validates GatewayStatusDto and rejects extra properties', () => {
    expect(Value.Check(GatewayStatusDto, validGateway)).toBe(true);
    expect(Value.Check(GatewayStatusDto, {
      state: 'unavailable',
      reason: 'binary missing',
      endpointId: null,
      directAddresses: [],
      relayUrl: null,
    })).toBe(true);
    expect(Value.Check(GatewayStatusDto, { ...validGateway, extra: true })).toBe(false);
  });

  it('validates ByocSettingsDto and rejects out-of-range limits or extra properties', () => {
    expect(Value.Check(ByocSettingsDto, validSettings)).toBe(true);
    expect(Value.Check(ByocSettingsDto, { ...validSettings, version: 0, accountSessionLimit: 1, relayUrl: null })).toBe(true);
    expect(Value.Check(ByocSettingsDto, { ...validSettings, accountSessionLimit: 64 })).toBe(true);
    expect(Value.Check(ByocSettingsDto, { ...validSettings, accountSessionLimit: 0 })).toBe(false);
    expect(Value.Check(ByocSettingsDto, { ...validSettings, accountSessionLimit: 65 })).toBe(false);
    expect(Value.Check(ByocSettingsDto, { ...validSettings, version: -1 })).toBe(false);
    expect(Value.Check(ByocSettingsDto, { ...validSettings, extra: 'nope' })).toBe(false);
  });

  it('validates UpdateByocSettingsBody and rejects non-https relayUrl, out-of-range limits, and extra keys', () => {
    expect(Value.Check(UpdateByocSettingsBody, { version: 0, relayMode: 'none' })).toBe(true);
    expect(Value.Check(UpdateByocSettingsBody, { version: 1, relayMode: 'n0', relayUrl: null })).toBe(true);
    expect(Value.Check(UpdateByocSettingsBody, {
      version: 2,
      relayMode: 'url',
      relayUrl: 'https://relay.example.com:8443/v1',
      accountSessionLimit: 64,
    })).toBe(true);

    expect(Value.Check(UpdateByocSettingsBody, { version: 1, relayMode: 'url', relayUrl: 'http://relay.example.com' })).toBe(false);
    expect(Value.Check(UpdateByocSettingsBody, { version: 1, relayMode: 'url', relayUrl: 'ftp://relay.example.com' })).toBe(false);
    expect(Value.Check(UpdateByocSettingsBody, { version: 1, relayMode: 'url', relayUrl: 'https://' })).toBe(false);
    expect(Value.Check(UpdateByocSettingsBody, { version: 1, relayMode: 'url', relayUrl: 'https://relay.example.com/has space' })).toBe(false);
    expect(Value.Check(UpdateByocSettingsBody, { version: 1, relayMode: 'url', relayUrl: `https://${'a'.repeat(505)}` })).toBe(false);
    expect(Value.Check(UpdateByocSettingsBody, { version: 1, relayMode: 'none', accountSessionLimit: 0 })).toBe(false);
    expect(Value.Check(UpdateByocSettingsBody, { version: 1, relayMode: 'none', accountSessionLimit: 65 })).toBe(false);
    expect(Value.Check(UpdateByocSettingsBody, { version: 1, relayMode: 'none', extra: 1 })).toBe(false);
  });
});

describe('RunnerSummaryDto and RunnersResponseDto', () => {
  it('validates RunnerSummaryDto with and without activeCopilotFlow, and rejects invalid fields or extra keys', () => {
    expect(Value.Check(RunnerSummaryDto, validRunner)).toBe(true);
    expect(Value.Check(RunnerSummaryDto, { ...validRunner, engineAvailable: true })).toBe(true);
    expect(Value.Check(RunnerSummaryDto, { ...validRunner, engineAvailable: false })).toBe(true);
    expect(Value.Check(RunnerSummaryDto, { ...validRunner, engineAvailable: 'yes' })).toBe(false);
    expect(Value.Check(RunnerSummaryDto, {
      ...validRunner,
      state: 'needs_copilot',
      online: false,
      linkPath: null,
      copilotGrantState: null,
      activeCopilotFlow: validFlowStart,
      lastHeartbeatAt: null,
    })).toBe(true);

    expect(Value.Check(RunnerSummaryDto, { ...validRunner, state: 'unpaired' })).toBe(false);
    expect(Value.Check(RunnerSummaryDto, { ...validRunner, arch: 'x86_64' })).toBe(false);
    expect(Value.Check(RunnerSummaryDto, { ...validRunner, platform: 'darwin' })).toBe(false);
    expect(Value.Check(RunnerSummaryDto, { ...validRunner, id: 'not-a-uuid' })).toBe(false);
    expect(Value.Check(RunnerSummaryDto, { ...validRunner, capacity: -1 })).toBe(false);
    expect(Value.Check(RunnerSummaryDto, { ...validRunner, runningSessions: 1.5 })).toBe(false);
    expect(Value.Check(RunnerSummaryDto, { ...validRunner, extra: true })).toBe(false);
  });

  it('validates RunnersResponseDto and rejects extra keys', () => {
    const response = { gateway: validGateway, settings: validSettings, runners: [validRunner] };
    expect(Value.Check(RunnersResponseDto, response)).toBe(true);
    expect(Value.Check(RunnersResponseDto, { ...response, extra: true })).toBe(false);
    expect(Value.Check(RunnersResponseDto, { ...response, runners: [{ ...validRunner, extra: true }] })).toBe(false);
  });
});

describe('Pairing, UpdateRunner, Unpair, and route param schemas', () => {
  it('validates PairingCreatedDto and PairingStatusDto and rejects malformed UUIDs or oversized tickets', () => {
    const created = { pairingId: validUuid, ticket: 'sf-pair-1.abc123', expiresAt: 1_700_000_600_000 };
    expect(Value.Check(PairingCreatedDto, created)).toBe(true);
    expect(Value.Check(PairingCreatedDto, { ...created, pairingId: 'bad-id' })).toBe(false);
    expect(Value.Check(PairingCreatedDto, { ...created, ticket: '' })).toBe(false);
    expect(Value.Check(PairingCreatedDto, { ...created, ticket: 'x'.repeat(4097) })).toBe(false);
    expect(Value.Check(PairingCreatedDto, { ...created, extra: true })).toBe(false);

    const status = { pairingId: validUuid, state: 'waiting', expiresAt: 1_700_000_600_000, runnerId: null };
    expect(Value.Check(PairingStatusDto, status)).toBe(true);
    expect(Value.Check(PairingStatusDto, { ...status, state: 'paired', runnerId: validUuid2 })).toBe(true);
    expect(Value.Check(PairingStatusDto, { ...status, runnerId: 'not-a-uuid' })).toBe(false);
    expect(Value.Check(PairingStatusDto, { ...status, extra: 1 })).toBe(false);
  });

  it('validates UpdateRunnerBody and RunnerUnpairedDto', () => {
    expect(Value.Check(UpdateRunnerBody, {})).toBe(true);
    expect(Value.Check(UpdateRunnerBody, { name: 'work-mac', isDefault: true })).toBe(true);
    expect(Value.Check(UpdateRunnerBody, { name: '' })).toBe(false);
    expect(Value.Check(UpdateRunnerBody, { name: 'a'.repeat(65) })).toBe(false);
    expect(Value.Check(UpdateRunnerBody, { name: 'ok', extra: true })).toBe(false);

    expect(Value.Check(RunnerUnpairedDto, { runnerId: validUuid, state: 'unpaired' })).toBe(true);
    expect(Value.Check(RunnerUnpairedDto, { runnerId: 'bad', state: 'unpaired' })).toBe(false);
    expect(Value.Check(RunnerUnpairedDto, { runnerId: validUuid, state: 'paired' })).toBe(false);
    expect(Value.Check(RunnerUnpairedDto, { runnerId: validUuid, state: 'unpaired', extra: 1 })).toBe(false);
  });

  it('validates route param schemas and EmptyBody', () => {
    expect(Value.Check(RunnerIdParam, { id: validUuid })).toBe(true);
    expect(Value.Check(RunnerIdParam, { id: 'not-a-uuid' })).toBe(false);
    expect(Value.Check(RunnerIdParam, { id: validUuid2.toUpperCase() })).toBe(false);
    expect(Value.Check(RunnerIdParam, { id: '------------------------------------' })).toBe(false);
    expect(Value.Check(RunnerIdParam, { id: validUuid, extra: 1 })).toBe(false);

    expect(Value.Check(PairingIdParam, { id: validUuid })).toBe(true);
    expect(Value.Check(PairingIdParam, { id: '123' })).toBe(false);

    expect(Value.Check(RunnerFlowParam, { id: validUuid, flowId: validUuid2 })).toBe(true);
    expect(Value.Check(RunnerFlowParam, { id: validUuid, flowId: 'bad' })).toBe(false);
    expect(Value.Check(RunnerFlowParam, { id: validUuid, flowId: validUuid2, extra: true })).toBe(false);

    expect(Value.Check(EmptyBody, {})).toBe(true);
    expect(Value.Check(EmptyBody, { extra: true })).toBe(false);
  });
});
