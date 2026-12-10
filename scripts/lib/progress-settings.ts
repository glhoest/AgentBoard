import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hasValue, findField } from './fields';
import { withLock } from './lock';
import { atomicWrite, config } from './store';
import { BoardError, Conflict, SLUG_RE, type Column, type FieldDef, type Item } from './types';

type ProgressSettings = { version: '1.0.0'; field: string | null };
const filePath = (root: string) => join(root, '.agentboard', 'progress-settings.json');

/** Reads one atomically written file. Old installations ignore this optional file. */
export function readProgressSettings(root: string): { settings: ProgressSettings; hash: string | null } {
  const file = filePath(root);
  if (!existsSync(file)) return { settings: { version: '1.0.0', field: null }, hash: null };
  const bytes = readFileSync(file);
  let value: any;
  try { value = JSON.parse(bytes.toString('utf8')); } catch { throw new BoardError('Invalid progress settings JSON'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).sort().join(',') !== 'field,version' || value.version !== '1.0.0'
      || !(value.field === null || (typeof value.field === 'string' && SLUG_RE.test(value.field)))) {
    throw new BoardError('Invalid or unsupported progress settings');
  }
  return { settings: value, hash: createHash('sha256').update(bytes).digest('hex') };
}

export function numericField(defs: FieldDef[], id: string): void {
  if (findField(defs, id).type !== 'number') throw new BoardError(`Progress field ${id} must be numeric`);
}

export function saveProgressSettings(root: string, field: string | null, hash: string | null) {
  if (hash !== null && !/^[a-f0-9]{64}$/.test(hash)) throw new BoardError('Expected progress settings hash or null');
  return withLock(root, () => {
    if (readProgressSettings(root).hash !== hash) throw new Conflict('Progress settings changed since they were read');
    if (field !== null) numericField(config(root).fields, field);
    atomicWrite(filePath(root), { version: '1.0.0', field });
    return readProgressSettings(root);
  });
}

/** Incomplete or invalid weights cannot produce a meaningful percentage. */
export function weightedProgress(featureId: string, items: Item[], columns: Column[], field: string) {
  let done = 0, total = 0, missing = 0, invalid = 0;
  let hasDoneWeight = false, hasRemainingWeight = false;
  for (const item of items) {
    if (item.archived || item.feature !== featureId) continue;
    if (!hasValue(item.fields, field)) {
      missing++;
      continue;
    }
    const weight = item.fields[field];
    if (typeof weight !== 'number' || !Number.isFinite(weight) || weight < 0) {
      invalid++;
      continue;
    }
    total += weight;
    if (item.status === columns[columns.length - 1].id) {
      done += weight;
      if (weight > 0) hasDoneWeight = true;
    } else if (weight > 0) {
      hasRemainingWeight = true;
    }
  }
  if (!Number.isFinite(total) || !Number.isFinite(done)) throw new BoardError('Progress weight total exceeds the supported number range');
  let percentage = missing || invalid || total === 0 ? null : (done / total) * 100;
  // Floating-point rounding can otherwise claim 0% or 100% despite positive work on both sides.
  if ((percentage === 100 && hasRemainingWeight) || (percentage === 0 && hasDoneWeight)) {
    percentage = null;
  }
  return { field, done, total, missing, invalid, percentage };
}
