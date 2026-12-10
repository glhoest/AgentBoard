import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { getIssue } from './issues';
import { readProgressSettings } from './progress-settings';
import { boardPath, readJson, validate, validateBoard, validateFeature } from './store';
import { FEATURE_ID_RE, ID_RE, type Board, type Column } from './types';
import { NEEDS_GRILLING, upgrade, type FileKind } from './versions';

export type ValidationCode =
  | 'invalid_json'
  | 'invalid_board'
  | 'missing_items_dir'
  | 'invalid_dir'
  | 'invalid_item_file'
  | 'invalid_item'
  | 'invalid_feature_file'
  | 'invalid_feature'
  | 'invalid_issue'
  | 'invalid_progress_settings'
  | 'invalid_progress_field'
  | 'column_in_use'
  | 'feature_column_in_use'
  | 'field_in_use'
  | 'terminal_column_changed'
  | 'default_column_changed'
  | 'terminal_feature_column_changed'
  | 'default_feature_column_changed'
  | 'single_column'
  | 'single_feature_column'
  | 'missing_needs_grilling'
  | 'wip_limit_exceeded'
  | 'feature_wip_limit_exceeded';

export type ValidationFinding = {
  code: ValidationCode;
  message: string;
  column?: string;
  field?: string;
  items?: string[];
  features?: string[];
  file?: string;
};

export type ValidationReport = {
  valid: boolean;
  errors: ValidationFinding[];
  warnings: ValidationFinding[];
};

function readBoardReadOnly(path: string): Board {
  return validateBoard(upgrade('board', readJson(path)).value);
}

function listJsonDir(dir: string, required: boolean, label: string, errors: ValidationFinding[]): string[] | null {
  if (!existsSync(dir)) {
    if (required) errors.push({ code: 'missing_items_dir', file: dir, message: `Missing ${label} directory` });
    return null;
  }
  try {
    if (!statSync(dir).isDirectory()) {
      errors.push({ code: 'invalid_dir', file: dir, message: `${label} is not a directory` });
      return null;
    }
    return readdirSync(dir).filter(name => !name.startsWith('.tmp-') && name.endsWith('.json')).sort();
  } catch (error) {
    errors.push({
      code: 'invalid_dir',
      file: dir,
      message: `Cannot read ${label} directory: ${error instanceof Error ? error.message : String(error)}`,
    });
    return null;
  }
}

function checkPositionalChange(
  oldCols: Column[],
  newCols: Column[],
  noun: 'board' | 'feature',
  warnings: ValidationFinding[],
): void {
  const oldLast = oldCols[oldCols.length - 1].id;
  const newLast = newCols[newCols.length - 1].id;
  if (oldLast !== newLast) {
    warnings.push({
      code: noun === 'board' ? 'terminal_column_changed' : 'terminal_feature_column_changed',
      column: newLast,
      message: noun === 'board'
        ? `Terminal (last) board column changed from "${oldLast}" to "${newLast}"; this affects dependency satisfaction, ready work, feature progress, auto feature status, and issue synchronization`
        : `Terminal (last) feature column changed from "${oldLast}" to "${newLast}"`,
    });
  }
  const oldFirst = oldCols[0].id;
  const newFirst = newCols[0].id;
  if (oldFirst !== newFirst) {
    warnings.push({
      code: noun === 'board' ? 'default_column_changed' : 'default_feature_column_changed',
      column: newFirst,
      message: `Default (first) ${noun} column changed from "${oldFirst}" to "${newFirst}"; new ${noun === 'board' ? 'cards' : 'features'} without --status will start there`,
    });
  }
}

function checkWipLimits(
  columns: Column[],
  counts: Map<string, number>,
  code: 'wip_limit_exceeded' | 'feature_wip_limit_exceeded',
  label: string,
  noun: string,
  warnings: ValidationFinding[],
): void {
  for (const column of columns) {
    if (column.wipLimit === null) continue;
    const count = counts.get(column.id) ?? 0;
    if (count > column.wipLimit) {
      warnings.push({
        code,
        column: column.id,
        message: `${label} "${column.id}" has ${count} active ${noun}, exceeding WIP limit ${column.wipLimit}`,
      });
    }
  }
}

function scanRecords(
  dir: string,
  spec: {
    required: boolean;
    label: string;
    kind: FileKind;
    idPattern: RegExp;
    columns: Column[];
    fileCode: 'invalid_item_file' | 'invalid_feature_file';
    recordCode: 'invalid_item' | 'invalid_feature';
    missingColCode: 'column_in_use' | 'feature_column_in_use';
    fields?: Set<string>;
    checkRecord(candidate: Record<string, unknown>, stem: string): void;
  },
  errors: ValidationFinding[],
): Map<string, number> {
  const activeCount = new Map<string, number>();
  const names = listJsonDir(dir, spec.required, spec.label, errors);
  if (!names) return activeCount;

  const colIds = new Set(spec.columns.map(column => column.id));
  const missingCols = new Map<string, string[]>();
  const missingFields = new Map<string, string[]>();

  for (const name of names) {
    const stem = name.slice(0, -5);
    if (!spec.idPattern.test(stem)) {
      errors.push({ code: spec.fileCode, file: name, message: `Invalid ${spec.kind} filename: ${name}` });
      continue;
    }
    let record: Record<string, unknown>;
    try {
      record = upgrade(spec.kind, readJson(join(dir, name))).value;
    } catch (error) {
      errors.push({
        code: spec.recordCode,
        file: name,
        message: `${name}: ${error instanceof Error ? error.message : String(error)}`,
      });
      continue;
    }

    const candidate: Record<string, unknown> = { ...record };
    if (typeof record.status === 'string' && !colIds.has(record.status)) {
      const list = missingCols.get(record.status) ?? [];
      list.push(stem);
      missingCols.set(record.status, list);
      candidate.status = spec.columns[0].id;
    }
    if (spec.fields && record.fields && typeof record.fields === 'object' && !Array.isArray(record.fields)) {
      const filtered: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(record.fields as Record<string, unknown>)) {
        if (!spec.fields.has(key)) {
          const list = missingFields.get(key) ?? [];
          list.push(stem);
          missingFields.set(key, list);
        } else {
          filtered[key] = value;
        }
      }
      candidate.fields = filtered;
    }
    try {
      spec.checkRecord(candidate, stem);
    } catch (error) {
      errors.push({
        code: spec.recordCode,
        file: name,
        message: `${name}: ${error instanceof Error ? error.message : String(error)}`,
      });
      continue;
    }
    if (record.archived === false && typeof record.status === 'string' && colIds.has(record.status)) {
      activeCount.set(record.status, (activeCount.get(record.status) ?? 0) + 1);
    }
  }

  for (const status of [...missingCols.keys()].sort()) {
    const ids = missingCols.get(status)!.sort();
    const isItem = spec.kind === 'item';
    errors.push({
      code: spec.missingColCode,
      column: status,
      ...(isItem ? { items: ids } : { features: ids }),
      message: `${isItem ? 'Board' : 'Feature'} column "${status}" is not configured but is used by ${ids.length} ${isItem ? 'card(s)' : 'feature(s)'}: ${ids.join(', ')}`,
    });
  }
  for (const field of [...missingFields.keys()].sort()) {
    const items = missingFields.get(field)!.sort();
    errors.push({
      code: 'field_in_use',
      field,
      items,
      message: `Custom field "${field}" is not configured but is used by ${items.length} card(s): ${items.join(', ')}`,
    });
  }
  return activeCount;
}

/**
 * Validates board configuration, cards, features and issues strictly read-only without creating a
 * lock file or writing/upgrading any file on disk. When `options.file` is supplied, validates that
 * candidate board.json against the existing board and compares positional roles against current board.json.
 */
export function validateBoardFiles(root: string, options: { file?: string | null } = {}): ValidationReport {
  const errors: ValidationFinding[] = [];
  const warnings: ValidationFinding[] = [];
  const currentPath = resolve(boardPath(root));
  const targetPath = options.file ? resolve(options.file) : currentPath;
  const isCandidate = options.file != null && targetPath !== currentPath;

  let rawTarget: unknown;
  try {
    rawTarget = readJson(targetPath);
  } catch (error) {
    errors.push({
      code: 'invalid_json',
      file: targetPath,
      message: error instanceof Error ? error.message : String(error),
    });
    return { valid: false, errors, warnings };
  }

  let target: Board;
  try {
    target = validateBoard(upgrade('board', rawTarget).value);
  } catch (error) {
    errors.push({
      code: 'invalid_board',
      file: targetPath,
      message: error instanceof Error ? error.message : String(error),
    });
    return { valid: false, errors, warnings };
  }

  try {
    const progressField = readProgressSettings(root).settings.field;
    if (progressField !== null && !target.fields.some(field => field.id === progressField && field.type === 'number')) {
      errors.push({
        code: 'invalid_progress_field',
        field: progressField,
        message: `Default progress field "${progressField}" is missing or not numeric in the target board; clear or change it with progress-settings-set`,
      });
    }
  } catch (error) {
    errors.push({
      code: 'invalid_progress_settings',
      file: join(root, '.agentboard', 'progress-settings.json'),
      message: `Cannot read progress settings: ${error instanceof Error ? error.message : String(error)}`,
    });
  }

  if (isCandidate && existsSync(currentPath)) {
    try {
      const current = readBoardReadOnly(currentPath);
      checkPositionalChange(current.columns, target.columns, 'board', warnings);
      checkPositionalChange(current.featureColumns, target.featureColumns, 'feature', warnings);
    } catch {
      // If the current board.json is already broken, still validate the candidate cleanly.
    }
  }

  if (target.columns.length === 1) {
    warnings.push({
      code: 'single_column',
      column: target.columns[0].id,
      message: `Board has only 1 column ("${target.columns[0].id}"); new cards will start in the terminal/done column`,
    });
  }
  if (target.featureColumns.length === 1) {
    warnings.push({
      code: 'single_feature_column',
      column: target.featureColumns[0].id,
      message: `Board has only 1 feature column ("${target.featureColumns[0].id}"); new features will start in the terminal/done column`,
    });
  }
  if (!target.columns.some(column => column.id === NEEDS_GRILLING.id)) {
    warnings.push({
      code: 'missing_needs_grilling',
      column: NEEDS_GRILLING.id,
      message: `Board has no "${NEEDS_GRILLING.id}" column; running "grill" without a card ID will fail`,
    });
  }

  const activeCards = scanRecords(join(root, '.agentboard', 'items'), {
    required: true,
    label: '.agentboard/items',
    kind: 'item',
    idPattern: ID_RE,
    columns: target.columns,
    fileCode: 'invalid_item_file',
    recordCode: 'invalid_item',
    missingColCode: 'column_in_use',
    fields: new Set(target.fields.map(field => field.id)),
    checkRecord(candidate, stem) {
      if (validate(candidate, target).id !== stem) throw new Error('Item ID does not match filename');
    },
  }, errors);
  checkWipLimits(target.columns, activeCards, 'wip_limit_exceeded', 'Board column', 'cards', warnings);

  const activeFeatures = scanRecords(join(root, '.agentboard', 'features'), {
    required: false,
    label: '.agentboard/features',
    kind: 'feature',
    idPattern: FEATURE_ID_RE,
    columns: target.featureColumns,
    fileCode: 'invalid_feature_file',
    recordCode: 'invalid_feature',
    missingColCode: 'feature_column_in_use',
    checkRecord(candidate, stem) {
      if (validateFeature(candidate, target).id !== stem) throw new Error('Feature ID does not match filename');
    },
  }, errors);
  checkWipLimits(target.featureColumns, activeFeatures, 'feature_wip_limit_exceeded', 'Feature column', 'features', warnings);

  const issueNames = listJsonDir(join(root, '.agentboard', 'issues'), false, '.agentboard/issues', errors);
  if (issueNames) {
    for (const name of issueNames) {
      try {
        getIssue(root, name.slice(0, -5));
      } catch (error) {
        errors.push({
          code: 'invalid_issue',
          file: name,
          message: `${name}: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    }
  }

  return { valid: errors.length === 0, errors, warnings };
}
