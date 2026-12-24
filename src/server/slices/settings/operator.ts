import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { hasCurrentSchema } from '../../core/persistence/migrations.js';
import { openDatabase } from '../../core/persistence/open.js';
import { FACTORY_DATABASE_FILENAME } from './constants.js';
import { assertManagementData, managementOrigin } from './setup.js';

/**
 * Issues a single-use 10-minute setup pairing code from an interactive operator terminal
 * against an already-migrated, unclaimed Factory SQLite database.
 */
export function issueOperatorCode(dataDir: string, origin: string, terminal: boolean) {
  if (!terminal) throw new Error('Setup codes require an interactive operator terminal.');
  managementOrigin(origin);
  const file = join(dataDir, FACTORY_DATABASE_FILENAME);
  if (!existsSync(file)) {
    throw new Error('Start the Factory instance before issuing a setup code.');
  }
  const db = openDatabase(file);
  try {
    if (!hasCurrentSchema(db)) {
      throw new Error('Start the current Factory image before issuing a setup code.');
    }
    return assertManagementData(db).issueCode();
  } finally {
    db.close();
  }
}
