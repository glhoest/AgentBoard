import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { getIssue } from './issues';
import { boardPath, readJson, snapshot, validate, validateBoard, validateFeature } from './store';
import { FEATURE_ID_RE, ID_RE, type Board } from './types';
import { NEEDS_GRILLING, upgrade } from './versions';

export type ValidationFinding = {
  code: string;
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

function loadBoardReadOnly(path: string): Board {
  const upgraded = upgrade('board', readJson(path));
  return validateBoard(upgraded.value);
}

/**
 * Validates board configuration, cards, features and issues without writing or upgrading any file.
 * When `options.file` is supplied, validates that candidate board.json against the existing board
 * and compares key positional columns against the current board.json.
 */
export function validateBoardConfig(root: string, options: { file?: string | null } = {}): ValidationReport {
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

  if (isCandidate && existsSync(currentPath)) {
    try {
      const current = loadBoardReadOnly(currentPath);
      const oldLast = current.columns[current.columns.length - 1].id;
      const newLast = target.columns[target.columns.length - 1].id;
      if (oldLast !== newLast) {
        warnings.push({
          code: 'terminal_column_changed',
          column: newLast,
          message: `Terminal (last) board column changed from "${oldLast}" to "${newLast}"; this affects dependency satisfaction, ready work, feature progress, auto feature status, and issue synchronization`,
        });
      }
      const oldFirst = current.columns[0].id;
      const newFirst = target.columns[0].id;
      if (oldFirst !== newFirst) {
        warnings.push({
          code: 'default_column_changed',
          column: newFirst,
          message: `Default (first) board column changed from "${oldFirst}" to "${newFirst}"; new cards without --status will start there`,
        });
      }
      const oldFeatureLast = current.featureColumns[current.featureColumns.length - 1].id;
      const newFeatureLast = target.featureColumns[target.featureColumns.length - 1].id;
      if (oldFeatureLast !== newFeatureLast) {
        warnings.push({
          code: 'terminal_feature_column_changed',
          column: newFeatureLast,
          message: `Terminal (last) feature column changed from "${oldFeatureLast}" to "${newFeatureLast}"`,
        });
      }
      const oldFeatureFirst = current.featureColumns[0].id;
      const newFeatureFirst = target.featureColumns[0].id;
      if (oldFeatureFirst !== newFeatureFirst) {
        warnings.push({
          code: 'default_feature_column_changed',
          column: newFeatureFirst,
          message: `Default (first) feature column changed from "${oldFeatureFirst}" to "${newFeatureFirst}"; new features without --status will start there`,
        });
      }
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

  const colIds = new Set(target.columns.map(column => column.id));
  const fieldIds = new Set(target.fields.map(field => field.id));
  const missingCardCols = new Map<string, string[]>();
  const missingFields = new Map<string, string[]>();
  const activeCardCount = new Map<string, number>();

  const itemsDir = join(root, '.agentboard', 'items');
  if (!existsSync(itemsDir)) {
    errors.push({ code: 'missing_items_dir', file: itemsDir, message: 'Missing .agentboard/items directory' });
  } else {
    const names = readdirSync(itemsDir).filter(name => !name.startsWith('.tmp-') && name.endsWith('.json')).sort();
    for (const name of names) {
      const stem = name.slice(0, -5);
      if (!ID_RE.test(stem)) {
        errors.push({ code: 'invalid_item_file', file: name, message: `Invalid item filename: ${name}` });
        continue;
      }
      let item: Record<string, unknown>;
      try {
        item = upgrade('item', readJson(join(itemsDir, name))).value;
      } catch (error) {
        errors.push({
          code: 'invalid_item',
          file: name,
          message: `${name}: ${error instanceof Error ? error.message : String(error)}`,
        });
        continue;
      }

      const itemForCheck: Record<string, unknown> = { ...item };
      if (typeof item.status === 'string' && !colIds.has(item.status)) {
        const list = missingCardCols.get(item.status) ?? [];
        list.push(stem);
        missingCardCols.set(item.status, list);
        itemForCheck.status = target.columns[0].id;
      }
      if (item.fields && typeof item.fields === 'object' && !Array.isArray(item.fields)) {
        const filtered: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(item.fields as Record<string, unknown>)) {
          if (!fieldIds.has(key)) {
            const list = missingFields.get(key) ?? [];
            list.push(stem);
            missingFields.set(key, list);
          } else {
            filtered[key] = value;
          }
        }
        itemForCheck.fields = filtered;
      }
      try {
        const validated = validate(itemForCheck, target);
        if (validated.id !== stem) throw new Error('Item ID does not match filename');
      } catch (error) {
        errors.push({
          code: 'invalid_item',
          file: name,
          message: `${name}: ${error instanceof Error ? error.message : String(error)}`,
        });
        continue;
      }
      if (item.archived === false && typeof item.status === 'string' && colIds.has(item.status)) {
        activeCardCount.set(item.status, (activeCardCount.get(item.status) ?? 0) + 1);
      }
    }
  }

  for (const status of [...missingCardCols.keys()].sort()) {
    const items = missingCardCols.get(status)!.sort();
    errors.push({
      code: 'column_in_use',
      column: status,
      items,
      message: `Board column "${status}" is not configured but is used by ${items.length} card(s): ${items.join(', ')}`,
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
  for (const column of target.columns) {
    if (column.wipLimit === null) continue;
    const count = activeCardCount.get(column.id) ?? 0;
    if (count > column.wipLimit) {
      warnings.push({
        code: 'wip_limit_exceeded',
        column: column.id,
        message: `Board column "${column.id}" has ${count} active cards, exceeding WIP limit ${column.wipLimit}`,
      });
    }
  }

  const featureColIds = new Set(target.featureColumns.map(column => column.id));
  const missingFeatureCols = new Map<string, string[]>();
  const activeFeatureCount = new Map<string, number>();
  const featureDir = join(root, '.agentboard', 'features');
  if (existsSync(featureDir)) {
    const names = readdirSync(featureDir).filter(name => !name.startsWith('.tmp-') && name.endsWith('.json')).sort();
    for (const name of names) {
      const stem = name.slice(0, -5);
      if (!FEATURE_ID_RE.test(stem)) {
        errors.push({ code: 'invalid_feature_file', file: name, message: `Invalid feature filename: ${name}` });
        continue;
      }
      let feature: Record<string, unknown>;
      try {
        feature = upgrade('feature', readJson(join(featureDir, name))).value;
      } catch (error) {
        errors.push({
          code: 'invalid_feature',
          file: name,
          message: `${name}: ${error instanceof Error ? error.message : String(error)}`,
        });
        continue;
      }

      const featureForCheck: Record<string, unknown> = { ...feature };
      if (typeof feature.status === 'string' && !featureColIds.has(feature.status)) {
        const list = missingFeatureCols.get(feature.status) ?? [];
        list.push(stem);
        missingFeatureCols.set(feature.status, list);
        featureForCheck.status = target.featureColumns[0].id;
      }
      try {
        const validated = validateFeature(featureForCheck, target);
        if (validated.id !== stem) throw new Error('Feature ID does not match filename');
      } catch (error) {
        errors.push({
          code: 'invalid_feature',
          file: name,
          message: `${name}: ${error instanceof Error ? error.message : String(error)}`,
        });
        continue;
      }
      if (feature.archived === false && typeof feature.status === 'string' && featureColIds.has(feature.status)) {
        activeFeatureCount.set(feature.status, (activeFeatureCount.get(feature.status) ?? 0) + 1);
      }
    }
  }

  for (const status of [...missingFeatureCols.keys()].sort()) {
    const features = missingFeatureCols.get(status)!.sort();
    errors.push({
      code: 'feature_column_in_use',
      column: status,
      features,
      message: `Feature column "${status}" is not configured but is used by ${features.length} feature(s): ${features.join(', ')}`,
    });
  }
  for (const column of target.featureColumns) {
    if (column.wipLimit === null) continue;
    const count = activeFeatureCount.get(column.id) ?? 0;
    if (count > column.wipLimit) {
      warnings.push({
        code: 'feature_wip_limit_exceeded',
        column: column.id,
        message: `Feature column "${column.id}" has ${count} active features, exceeding WIP limit ${column.wipLimit}`,
      });
    }
  }

  const issuesDir = join(root, '.agentboard', 'issues');
  if (existsSync(issuesDir)) {
    const names = readdirSync(issuesDir).filter(name => !name.startsWith('.tmp-') && name.endsWith('.json')).sort();
    for (const name of names) {
      const stem = name.slice(0, -5);
      try {
        getIssue(root, stem);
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

/**
 * Advisory stderr warnings emitted after a CLI write when the target column (or affected feature's
 * column) exceeds its configured wipLimit. Read-only (`persist: false`) and never throws.
 */
export function wipWarnings(
  root: string,
  target: { cardColumn?: string | null; featureColumn?: string | null; featureIds?: string[] },
): string[] {
  try {
    const snap = snapshot(root, { persist: false });
    const lines: string[] = [];
    if (target.cardColumn) {
      const column = snap.config.columns.find(candidate => candidate.id === target.cardColumn);
      if (column && column.wipLimit !== null) {
        const count = snap.items.filter(item => !item.archived && item.status === column.id).length;
        if (count > column.wipLimit) {
          lines.push(`Warning: column "${column.id}" has ${count} active cards (WIP limit ${column.wipLimit})`);
        }
      }
    }
    const featureColumns = new Set<string>();
    if (target.featureColumn) featureColumns.add(target.featureColumn);
    for (const id of target.featureIds ?? []) {
      const feature = snap.features.find(candidate => candidate.id === id && !candidate.archived);
      if (feature) featureColumns.add(feature.status);
    }
    for (const status of featureColumns) {
      const column = snap.config.featureColumns.find(candidate => candidate.id === status);
      if (column && column.wipLimit !== null) {
        const count = snap.features.filter(feature => !feature.archived && feature.status === column.id).length;
        if (count > column.wipLimit) {
          lines.push(`Warning: feature column "${column.id}" has ${count} active features (WIP limit ${column.wipLimit})`);
        }
      }
    }
    return lines;
  } catch {
    return [];
  }
}
