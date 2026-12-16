import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import type SQLite from 'better-sqlite3';
import { MAX_DEVICE_LABEL_LENGTH } from '../../../shared/slices/settings/constants.js';
import { ApiFailure } from '../../core/http/problems.js';
import { neutralizeGitHubText } from '../../core/security/text-neutralizer.js';
import { CONTROL_CHARACTERS_PATTERN, DEFAULT_DEVICE_LABEL } from './constants.js';
import type { FactoryInstanceIdentity, FactoryInstanceStoreOptions } from './types.js';

export type { FactoryInstanceIdentity, FactoryInstanceStoreOptions };

function clipDeviceLabel(text: string): string {
  if (text.length <= MAX_DEVICE_LABEL_LENGTH) return text;
  let clipped = '';
  for (const ch of text) {
    if (clipped.length + ch.length > MAX_DEVICE_LABEL_LENGTH) break;
    clipped += ch;
  }
  return clipped.trim();
}

/**
 * Strips control characters, neutralizes GitHub mentions/HTML comments, bounds length to 64 UTF-16
 * code units without splitting surrogate pairs, and falls back to `'Software Factory'` when empty.
 */
export function sanitizeDeviceLabel(raw: string): string {
  const cleaned = raw.replace(CONTROL_CHARACTERS_PATTERN, '').trim();
  if (cleaned.length === 0) return DEFAULT_DEVICE_LABEL;
  return clipDeviceLabel(neutralizeGitHubText(cleaned)).trim();
}

function readSafeHostname(defaultHostname: () => string): string {
  try {
    return defaultHostname();
  } catch {
    return '';
  }
}

type InstanceRow = {
  instance_id: string;
  device_label: string;
  created_at: number;
  updated_at: number;
};

const toIdentity = (row: InstanceRow): FactoryInstanceIdentity => ({
  instanceId: row.instance_id,
  deviceLabel: row.device_label,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

/**
 * Creates the singleton `factory_instance` store managing this host's immutable `instanceId`
 * and owner-editable sanitized `deviceLabel`.
 */
export function createFactoryInstanceStore(
  db: SQLite.Database,
  options: FactoryInstanceStoreOptions = {},
) {
  const defaultHostname = options.defaultHostname ?? hostname;
  const newId = options.newId ?? randomUUID;
  const now = options.now ?? Date.now;

  const selectRow = db.prepare<[], InstanceRow>(
    'SELECT instance_id, device_label, created_at, updated_at FROM factory_instance WHERE singleton = 1',
  );
  const insertRow = db.prepare<[string, string, number, number]>(
    'INSERT OR IGNORE INTO factory_instance (singleton, instance_id, device_label, created_at, updated_at) VALUES (1, ?, ?, ?, ?)',
  );
  const updateLabel = db.prepare<[string, number]>(
    'UPDATE factory_instance SET device_label = ?, updated_at = ? WHERE singleton = 1',
  );

  function ensure(): FactoryInstanceIdentity {
    const existing = selectRow.get();
    if (existing) return toIdentity(existing);
    const at = now();
    insertRow.run(newId(), sanitizeDeviceLabel(readSafeHostname(defaultHostname)), at, at);
    return toIdentity(selectRow.get()!);
  }

  const ensureTxn = db.transaction(ensure);

  function applyLabel(sanitized: string): FactoryInstanceIdentity {
    ensure();
    updateLabel.run(sanitized, now());
    return toIdentity(selectRow.get()!);
  }

  const applyLabelTxn = db.transaction(applyLabel);

  return {
    get(): FactoryInstanceIdentity {
      const existing = selectRow.get();
      if (existing) return toIdentity(existing);
      return db.inTransaction ? ensure() : ensureTxn.immediate();
    },
    setDeviceLabel(label: string): FactoryInstanceIdentity {
      const cleaned = label.replace(CONTROL_CHARACTERS_PATTERN, '').trim();
      if (cleaned.length === 0 || cleaned.length > MAX_DEVICE_LABEL_LENGTH) {
        throw new ApiFailure('INVALID_REQUEST');
      }
      const sanitized = clipDeviceLabel(neutralizeGitHubText(cleaned)).trim();
      return db.inTransaction ? applyLabel(sanitized) : applyLabelTxn.immediate(sanitized);
    },
  };
}

/** Return type of {@link createFactoryInstanceStore}. */
export type FactoryInstanceStore = ReturnType<typeof createFactoryInstanceStore>;
