import { listIssues, syncWorkItem } from './issues';
import { mkdirSync, openSync, writeSync, fsyncSync, closeSync, renameSync, unlinkSync, existsSync, readFileSync, readdirSync, appendFileSync } from 'node:fs';
import { dirname, join, resolve, basename } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { withLock } from './lock';
import { readProgressSettings } from './progress-settings';
import {
  BoardError, Conflict, FeatureSyncError, FIELD_TYPES, IssueSyncError, BOARD_KEYS, COLUMN_KEYS, ENTRY_ID_RE, ENTRY_KEYS, ENTRY_KINDS, FEATURE_ID_RE, FEATURE_KEYS, FEATURE_WRITABLE, ID_RE, ITEM_KEYS, LIMITS,
  PRIORITIES, SLUG_RE, TIMESTAMP_RE, WRITABLE,
  type Board, type Feature, type FieldDef, type FieldType, type FeatureChanges, type Changes, type Column, type Entry, type EntryChanges, type Item, type NewEntry, type Snapshot,
} from './types';
import { CURRENT, DEFAULT_COLUMNS, DEFAULT_FEATURE_COLUMNS, upgrade, type FileKind } from './versions';
import {
  applyFieldChange, findField, hasValue, orderFieldValues, validateFieldDefs, validateFieldValues, type FieldChange,
} from './fields';

/**
 * Sources of time and randomness, and an observer for upgrade-on-read writes. Production code never
 * changes these; tests replace them to get deterministic files (tests/ts/format.test.ts) or to count
 * upgrades (tests/ts/fixtures/upgrade-reader.ts).
 */
export const seams = {
  now: (): string => new Date().toISOString(),
  randomHex: (bytes: number): string => randomBytes(bytes).toString('hex').toUpperCase(),
  beforeFeatureWrite: (_feature: Feature): void => {},
  onUpgrade: (_path: string, _from: string, _to: string): void => {},
};

/** Read options. `persist: false` upgrades older files in memory only: no lock, no write. */
export type ReadOptions = { persist?: boolean };

export function now(): string {
  return seams.now();
}

export function encode(value: unknown): Uint8Array {
  return Buffer.from(JSON.stringify(value, null, 2) + '\n', 'utf8');
}

export function renameWithRetry(source: string, target: string, platform = process.platform,
  rename: typeof renameSync = renameSync, sleep: (ms: number) => void = Bun.sleepSync): void {
  let original: unknown;
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      rename(source, target);
      return;
    } catch (error) {
      original ??= error;
      const code = (error as NodeJS.ErrnoException).code;
      if (platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(code ?? '') || attempt === 9) {
        throw original;
      }
      sleep(20);
    }
  }
}

export function atomicWrite(path: string, value: unknown): void {
  const data = encode(value);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.tmp-${process.pid}-${randomBytes(8).toString('hex')}`);
  let fd: number | undefined;
  try {
    fd = openSync(tmp, 'wx');
    writeSync(fd, data);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameWithRetry(tmp, path);
  } catch (e) {
    if (fd !== undefined) closeSync(fd);
    throw e;
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
}

export function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new BoardError(`Cannot read ${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export function locate(start: string, stopAtRepository = false): string {
  let p = resolve(start);
  while (true) {
    if (existsSync(join(p, '.agentboard', 'board.json'))) return p;
    if (stopAtRepository && existsSync(join(p, '.agentboard'))) {
      throw new BoardError(`Incomplete board at ${join(p, '.agentboard')}: board.json is missing. Repair the board before continuing.`);
    }
    if (stopAtRepository && existsSync(join(p, '.git'))) {
      throw new BoardError(`No board found between ${resolve(start)} and repository root ${p}. Pass --root with the directory containing the intended .agentboard, or initialize a board here if desired.`);
    }
    const parent = dirname(p);
    if (parent === p) break;
    p = parent;
  }
  throw new BoardError('No board found. Run init in the project root, or use --root.');
}

export function boardPath(root: string): string {
  return join(root, '.agentboard', 'board.json');
}

export function itemPath(root: string, id: string): string {
  if (typeof id !== 'string' || !ID_RE.test(id)) throw new BoardError('Invalid item ID');
  return join(root, '.agentboard', 'items', `${id}.json`);
}

const isInt = (x: unknown): x is number => typeof x === 'number' && Number.isInteger(x);
const isObject = (x: unknown): x is Record<string, any> => !!x && typeof x === 'object' && !Array.isArray(x);
const sameKeys = (x: object, keys: readonly string[]) => Object.keys(x).sort().join('\0') === [...keys].sort().join('\0');

// ---- Validation (current format only; older files are upgraded first, see versions.ts) ----

function validateColumns(columns: unknown, what: string): Column[] {
  if (!Array.isArray(columns) || !columns.length) throw new BoardError(`Invalid ${what}`);
  const label = what === 'columns' ? 'column' : what;
  const ids: string[] = [];
  const normalized: Column[] = [];
  for (const column of columns) {
    if (!isObject(column)) throw new BoardError(`Invalid ${label}`);
    const unknown = Object.keys(column).filter(key => !(COLUMN_KEYS as readonly string[]).includes(key));
    if (unknown.length) {
      const target = typeof column.id === 'string' && column.id ? `${label} "${column.id}"` : label;
      throw new BoardError(`Unknown keys in ${target}: ${unknown.sort().join(', ')}`);
    }
    if (typeof column.id !== 'string' || !SLUG_RE.test(column.id)
      || typeof column.name !== 'string' || !column.name.trim()) {
      throw new BoardError(`Invalid ${label}`);
    }
    const collapsible = 'collapsible' in column ? column.collapsible : false;
    if (typeof collapsible !== 'boolean') {
      throw new BoardError(`Invalid collapsible flag on ${label} "${column.id}"`);
    }
    const wipLimit = 'wipLimit' in column ? column.wipLimit : null;
    if (wipLimit !== null && (typeof wipLimit !== 'number' || !Number.isSafeInteger(wipLimit) || wipLimit < 1)) {
      throw new BoardError(`Invalid wipLimit on ${label} "${column.id}": expected null or a positive integer`);
    }
    ids.push(column.id);
    normalized.push({ id: column.id, name: column.name, collapsible, wipLimit });
  }
  if (new Set(ids).size !== ids.length) throw new BoardError(`Duplicate ${label} ids`);
  return normalized;
}

export function validateBoard(value: unknown): Board {
  if (!isObject(value) || value.version !== CURRENT.board) throw new BoardError('Invalid or unsupported board configuration');
  const unknown = Object.keys(value).filter(key => !(BOARD_KEYS as readonly string[]).includes(key));
  if (unknown.length) throw new BoardError(`Unknown keys in board.json: ${unknown.sort().join(', ')}`);
  if (typeof value.name !== 'string') throw new BoardError('Invalid board name');
  const columns = validateColumns(value.columns, 'columns');
  const featureColumns = validateColumns(value.featureColumns, 'featureColumns');
  validateFieldDefs(value.fields);
  return { version: value.version, name: value.name, columns, featureColumns, fields: value.fields as FieldDef[] };
}

function validateThread(thread: unknown): Entry[] {
  if (!Array.isArray(thread)) throw new BoardError('Invalid thread');
  if (thread.length > LIMITS.entries) throw new BoardError(`A thread holds at most ${LIMITS.entries} entries`);
  const kinds = new Map<string, string>();
  for (const entry of thread) {
    if (!isObject(entry) || !sameKeys(entry, ENTRY_KEYS)) throw new BoardError('Invalid thread entry structure');
    if (typeof entry.id !== 'string' || !ENTRY_ID_RE.test(entry.id)) throw new BoardError('Invalid thread entry ID');
    if (kinds.has(entry.id)) throw new BoardError(`Duplicate thread entry ID ${entry.id}`);
    if (!(ENTRY_KINDS as readonly unknown[]).includes(entry.kind)) throw new BoardError('Unknown thread entry kind');
    if (entry.author !== null && (typeof entry.author !== 'string' || !entry.author.trim() || entry.author.length > LIMITS.author)) {
      throw new BoardError(`Author must be 1–${LIMITS.author} characters`);
    }
    if (typeof entry.body !== 'string' || !entry.body.trim() || entry.body.length > LIMITS.body) {
      throw new BoardError(`Entry body must be 1–${LIMITS.body.toLocaleString('en-US')} characters`);
    }
    // replyTo points at an earlier entry of the same card (entries are only ever appended).
    if (entry.kind === 'question' && entry.replyTo !== null) throw new BoardError('A question cannot reply to an entry');
    if (entry.kind === 'answer' && kinds.get(entry.replyTo) !== 'question') {
      throw new BoardError('An answer must reply to a question on this card');
    }
    if (entry.kind === 'comment' && entry.replyTo !== null && !kinds.has(entry.replyTo)) {
      throw new BoardError('A comment can only reply to an existing entry on this card');
    }
    for (const key of ['createdAt', 'updatedAt']) {
      if (typeof entry[key] !== 'string' || !TIMESTAMP_RE.test(entry[key])) throw new BoardError(`Invalid entry ${key}`);
    }
    kinds.set(entry.id, entry.kind);
  }
  return thread as Entry[];
}

export function validate(value: unknown, cfg: Board): Item {
  const x = value as any;
  if (!isObject(x) || !sameKeys(x, ITEM_KEYS) || x.version !== CURRENT.item) throw new BoardError('Invalid item structure or version');
  if (typeof x.id !== 'string' || !ID_RE.test(x.id)) throw new BoardError('Invalid item ID');
  if (!isInt(x.revision) || x.revision < 1) throw new BoardError('Invalid revision');
  if (typeof x.title !== 'string' || !x.title.trim() || x.title.length > 300) throw new BoardError('Title must be 1–300 characters');
  if (!cfg.columns.some(c => c.id === x.status)) throw new BoardError('Unknown status');
  if (!(PRIORITIES as readonly unknown[]).includes(x.priority)) throw new BoardError('Unknown priority');
  if (x.assignee !== null && (typeof x.assignee !== 'string' || !x.assignee.trim() || x.assignee.length > 120)) throw new BoardError('Invalid assignee');
  for (const k of ['description', 'notes']) {
    if (typeof x[k] !== 'string' || x[k].length > 100000) throw new BoardError(`Invalid ${k}`);
  }
  if (!Array.isArray(x.labels) || x.labels.length > 50
    || x.labels.some((v: unknown) => typeof v !== 'string' || !v.trim() || v.length > 80)
    || new Set(x.labels).size !== x.labels.length) {
    throw new BoardError('Invalid labels');
  }
  if (!Array.isArray(x.acceptanceCriteria) || x.acceptanceCriteria.length > 200
    || x.acceptanceCriteria.some((v: any) => !isObject(v) || !sameKeys(v, ['done', 'text'])
      || typeof v.text !== 'string' || !v.text.trim() || v.text.length > 1000 || typeof v.done !== 'boolean')) {
    throw new BoardError('Invalid acceptance criteria');
  }
  if (typeof x.archived !== 'boolean') throw new BoardError('Invalid archived flag');
  for (const k of ['createdAt', 'updatedAt']) {
    if (typeof x[k] !== 'string' || !TIMESTAMP_RE.test(x[k])) throw new BoardError(`Invalid ${k}`);
  }
  if (x.feature !== null && (typeof x.feature !== 'string' || !FEATURE_ID_RE.test(x.feature))) throw new BoardError('Invalid feature');
  if (!Array.isArray(x.dependencies) || x.dependencies.some((id: unknown) => typeof id !== 'string' || !ID_RE.test(id) || id === x.id) || new Set(x.dependencies).size !== x.dependencies.length) {
    throw new BoardError('Invalid dependencies');
  }
  validateThread(x.thread);
  validateFieldValues(x.fields, cfg.fields);
  return x;
}

// ---- Upgrade-on-read ----

/**
 * Reads one board file in the current format. An older file is upgraded in memory and validated; with
 * `persist` (the default) it is then rewritten on disk right away, under the lock, re-reading it there
 * because another process may have upgraded it meanwhile. Files already current are read without the lock.
 * A pure format upgrade keeps `revision` and `updatedAt`.
 */
function load<T>(root: string, path: string, kind: FileKind, check: (value: unknown) => T, options: ReadOptions): T {
  const read = () => {
    const result = upgrade(kind, readJson(path));
    return { ...result, value: check(result.value) };
  };
  const first = read();
  if (!first.upgraded || options.persist === false) return first.value;
  return withLock(root, () => {
    const again = read();
    if (again.upgraded) {
      atomicWrite(path, again.value);
      seams.onUpgrade(path, again.from, CURRENT[kind]);
    }
    return again.value;
  });
}

export function config(root: string, options: ReadOptions = {}): Board {
  return load(root, boardPath(root), 'board', validateBoard, options);
}

export function get(root: string, id: string, cfg?: Board, options: ReadOptions = {}): Item {
  const path = itemPath(root, id);
  const c = cfg ?? config(root, options);
  return load(root, path, 'item', value => {
    const x = validate(value, c);
    if (x.id !== id) throw new BoardError('Item ID does not match filename');
    return x;
  }, options);
}

export function snapshot(root: string, options: ReadOptions = {}): Snapshot {
  const c = config(root, options);
  const dir = join(root, '.agentboard', 'items');
  const names = readdirSync(dir).filter(n => n.endsWith('.json')).sort();
  const items: Item[] = [];
  for (const name of names) {
    const stem = name.slice(0, -5);
    if (!ID_RE.test(stem)) throw new BoardError(`Invalid item filename: ${name}`);
    items.push(get(root, stem, c, options));
  }
  const featureDir = join(root, '.agentboard', 'features');
  const features: Feature[] = [];
  if (existsSync(featureDir)) {
    for (const name of readdirSync(featureDir).filter(n => !n.startsWith('.tmp-') && n.endsWith('.json')).sort()) {
      const id = name.slice(0, -5);
      if (!FEATURE_ID_RE.test(id)) throw new BoardError(`Invalid feature filename: ${name}`);
      features.push(getFeature(root, id, c, options));
    }
  }
  return { config: c, items, features };
}

export function hashItem(root: string, id: string): string {
  return createHash('sha256').update(readFileSync(itemPath(root, id))).digest('hex');
}

// ---- Writes ----

const allowed = new Set<string>(WRITABLE);

export function create(root: string, values: Changes, opts: { warnings?: string[] } = {}): Item {
  return withLock(root, () => createUnlocked(root, values, opts));
}

/** Create a card while the caller holds the board lock. */
export function createUnlocked(root: string, values: Changes, opts: { warnings?: string[] } = {}): Item {
  const extra = Object.keys(values as any).filter(k => !allowed.has(k)).sort();
  if (extra.length) throw new BoardError('Unknown item fields: ' + extra.join(', '));
  const c = config(root);
  const stamp = now();
  const id = 'AB-' + seams.randomHex(6);
  const x: any = {
    version: CURRENT.item, id, revision: 1, title: '', status: c.columns[0].id, priority: 'medium', assignee: null,
    labels: [], description: '', acceptanceCriteria: [], notes: '', createdAt: stamp, updatedAt: stamp, archived: false,
    feature: null, thread: [], fields: {}, dependencies: [],
  };
  Object.assign(x, values);
  validate(x, c);
  x.fields = orderFieldValues(x.fields, c.fields);
  checkDependencies(root, x, []);
  if (x.feature !== null) checkFeatureLink(root, x.feature, c);
  const p = itemPath(root, id);
  if (existsSync(p)) throw new Conflict('ID collision; retry');
  const updates = x.archived ? [] : planFeatures(root, c, null, x);
  atomicWrite(p, x);
  writeFeatureUpdates(root, x.id, updates);
  if (opts.warnings) {
    collectWipWarnings(root, c, {
      cardColumn: x.archived ? null : x.status,
      featureColumns: updates.map(feature => feature.status),
    }, opts.warnings);
  }
  return x;
}

/** Validate new links and cycles while holding the board lock. Existing dangling links remain readable. */
function checkDependencies(root: string, item: Item, previous: string[]): void {
  const added = item.dependencies.filter(id => !previous.includes(id));
  if (!added.length) return;
  const items = snapshot(root, { persist: false }).items;
  const byId = new Map(items.map(card => [card.id, card]));
  for (const id of added) {
    if (!byId.has(id)) throw new BoardError(`Dependency ${id} does not exist`);
    // A new edge creates a cycle only if its target already reaches this card.
    // Visited nodes bound traversal even when a pre-existing cycle is present.
    const visited = new Set<string>();
    const pending = [id];
    while (pending.length) {
      const next = pending.pop()!;
      if (next === item.id) throw new BoardError('Dependency cycle');
      if (visited.has(next)) continue;
      visited.add(next);
      pending.push(...(byId.get(next)?.dependencies ?? []));
    }
  }
}

type WriteOptions = { expectedHash?: string | null; warnings?: string[] };

/**
 * Counts active non-archived cards or features inside the caller's board lock to emit advisory WIP
 * warnings. Reads only the relevant directory and ignores corrupt unrelated files so a warning
 * check never masks a completed write.
 */
function collectWipWarnings(
  root: string,
  cfg: Board,
  touched: { cardColumn?: string | null; featureColumns?: string[] },
  out: string[],
): void {
  if (touched.cardColumn) {
    const column = cfg.columns.find(candidate => candidate.id === touched.cardColumn);
    if (column && column.wipLimit !== null) {
      const count = countActiveInDir(join(root, '.agentboard', 'items'), ID_RE, column.id);
      if (count > column.wipLimit) {
        out.push(`Warning: column "${column.id}" has ${count} active cards (WIP limit ${column.wipLimit})`);
      }
    }
  }
  const featureStatuses = [...new Set(touched.featureColumns ?? [])];
  for (const status of featureStatuses) {
    const column = cfg.featureColumns.find(candidate => candidate.id === status);
    if (!column || column.wipLimit === null) continue;
    const count = countActiveInDir(join(root, '.agentboard', 'features'), FEATURE_ID_RE, column.id);
    if (count > column.wipLimit) {
      out.push(`Warning: feature column "${column.id}" has ${count} active features (WIP limit ${column.wipLimit})`);
    }
  }
}

function countActiveInDir(dir: string, idPattern: RegExp, status: string): number {
  if (!existsSync(dir)) return 0;
  let count = 0;
  let names: string[];
  try { names = readdirSync(dir); } catch { return 0; }
  for (const name of names) {
    if (name.startsWith('.tmp-') || !name.endsWith('.json')) continue;
    if (!idPattern.test(name.slice(0, -5))) continue;
    try {
      const raw = readJson(join(dir, name));
      if (isObject(raw) && raw.archived === false && raw.status === status) count++;
    } catch { /* ignore unreadable unrelated files */ }
  }
  return count;
}

/**
 * The one write path for existing items: under the lock, reads (upgrading if needed), checks the
 * expected hash and revision, applies `change`, bumps revision and updatedAt, validates, writes atomically.
 */
function mutate(root: string, id: string, revision: number | null, opts: WriteOptions & { recalculate?: boolean }, change: (x: Item, stamp: string) => void): Item {
  return withLock(root, () => {
    const c = config(root);
    const x = get(root, id, c);
    if (opts.expectedHash != null && hashItem(root, id) !== opts.expectedHash) throw new Conflict('Item file changed since it was read');
    if (revision !== null && (!isInt(revision) || revision !== x.revision)) throw new Conflict(`Revision mismatch; current revision is ${x.revision}`);
    const before = { ...x };
    const stamp = now();
    change(x, stamp);
    x.revision++;
    x.updatedAt = stamp;
    validate(x, c);
    x.fields = orderFieldValues(x.fields, c.fields);
    if (x.dependencies !== before.dependencies) checkDependencies(root, x, before.dependencies);
    const updates = (!before.archived || !x.archived) && (before.feature !== x.feature || before.status !== x.status || before.archived !== x.archived || opts.recalculate)
      ? planFeatures(root, c, before, x) : [];
    const syncIssues = before.status !== x.status || (before.archived && !x.archived) || opts.recalculate;
    if (syncIssues) listIssues(root); // Validate before saving the work item.
    atomicWrite(itemPath(root, id), x);
    writeFeatureUpdates(root, x.id, updates);
    try {
      if (syncIssues) syncWorkItem(root, before, x, c.columns[c.columns.length - 1].id);
    } catch (error) {
      throw new IssueSyncError(id, error instanceof Error ? error.message : String(error));
    }
    if (opts.warnings) {
      const enteredCardCol = !x.archived && (before.status !== x.status || before.archived) ? x.status : null;
      collectWipWarnings(root, c, {
        cardColumn: enteredCardCol,
        featureColumns: updates.map(feature => feature.status),
      }, opts.warnings);
    }
    return x;
  });
}

/**
 * `fieldChange` sets and clears single custom field values inside the same locked write (the CLI path);
 * `changes.fields` replaces the whole values object (the bridge path).
 */
export function update(root: string, id: string, revision: number | null, changes: Changes,
  opts: WriteOptions & { claim?: boolean; fieldChange?: FieldChange | null } = {}): Item {
  if (!isObject(changes) || Object.keys(changes).some(k => !allowed.has(k)) || (!Object.keys(changes).length && !opts.fieldChange)) {
    throw new BoardError('Invalid or empty changes');
  }
  return mutate(root, id, revision, {...opts, recalculate: 'status' in changes}, x => {
    if (opts.claim && x.assignee !== null && x.assignee !== changes.assignee) throw new Conflict(`Already claimed by ${x.assignee}`);
    if ('feature' in changes && changes.feature !== null) checkFeatureLink(root, changes.feature, config(root));
    Object.assign(x, changes);
    if (opts.fieldChange) x.fields = applyFieldChange(x.fields, opts.fieldChange);
  });
}

/** Summarize direct dependencies against one consistent board snapshot. */
export function dependencySummary(snap: Snapshot, id: string) {
  const byId = new Map(snap.items.map(item => [item.id, item]));
  const item = byId.get(id);
  if (!item) throw new BoardError(`Card ${id} does not exist`);
  const done = snap.config.columns[snap.config.columns.length - 1].id;
  const dependencies = item.dependencies.map(dependencyId => {
    const card = byId.get(dependencyId);
    return {
      id: dependencyId,
      title: card?.title ?? null,
      status: card?.status ?? null,
      archived: card?.archived ?? false,
      missing: !card,
      satisfied: !card || card.archived || card.status === done,
    };
  });
  const dependents = snap.items
    .filter(card => card.dependencies.includes(item.id))
    .map(card => ({ id: card.id, title: card.title, status: card.status, archived: card.archived }));
  return {
    id: item.id,
    title: item.title,
    dependencies,
    blockers: dependencies.filter(dependency => !dependency.satisfied),
    dependents,
  };
}

/** Readiness covers dependencies only; assignment and questions remain independent. */
export function readyCards(snap: Snapshot) {
  const done = snap.config.columns[snap.config.columns.length - 1].id;
  return snap.items
    .filter(item => !item.archived && item.status !== done)
    .map(item => dependencySummary(snap, item.id))
    .filter(item => item.blockers.length === 0);
}

/** Add or remove a single dependency inside the locked card mutation. */
export function changeDependency(root: string, id: string, dependency: string, revision: number | null, add: boolean): Item {
  return mutate(root, id, revision, {}, item => {
    if (add && item.dependencies.includes(dependency)) {
      throw new BoardError('Dependency already exists');
    }
    if (!add && !item.dependencies.includes(dependency)) {
      throw new BoardError('Dependency does not exist');
    }
    item.dependencies = add
      ? [...item.dependencies, dependency]
      : item.dependencies.filter(value => value !== dependency);
  });
}

// ---- Custom field definitions (board.json) ----

/** Writes board.json; the lock serializes it with card writes. board.json has no revision. */
function changeBoard(root: string, change: (board: Board) => void): Board {
  return withLock(root, () => {
    const board = config(root);
    change(board);
    const validated = validateBoard(board);
    atomicWrite(boardPath(root), validated);
    return validated;
  });
}

export function addField(root: string, def: { id: string; type: string; name?: string | null }): FieldDef {
  if (!(FIELD_TYPES as readonly string[]).includes(def.type)) throw new BoardError(`Field type must be one of: ${FIELD_TYPES.join(', ')}`);
  const created: FieldDef = { id: def.id, name: def.name ?? def.id, type: def.type as FieldType };
  changeBoard(root, board => {
    if (board.fields.some(field => field.id === created.id)) throw new BoardError(`Field ${created.id} already exists`);
    board.fields.push(created);
  });
  return created;
}

/** Only the display name can change; the type is fixed so existing values stay valid. */
export function editField(root: string, id: string, changes: { name: string }): FieldDef {
  let edited!: FieldDef;
  changeBoard(root, board => {
    edited = findField(board.fields, id);
    edited.name = changes.name;
  });
  return edited;
}

/**
 * Removes a definition and, in the same locked operation, the field's value from every card (archived
 * ones too; each affected card gets revision + 1). Refuses when cards hold values unless `force` is set.
 * Cards are written first and board.json last, so a crash leaves a valid board and the command can be repeated.
 */
export function removeField(root: string, id: string, force: boolean): { field: FieldDef; cards: string[] } {
  return withLock(root, () => {
    const snap = snapshot(root);
    const field = findField(snap.config.fields, id);
    let progressField: string | null;
    try {
      progressField = readProgressSettings(root).settings.field;
    } catch (error) {
      throw new BoardError(`Cannot remove field while progress settings are invalid; repair .agentboard/progress-settings.json first: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (progressField === id) {
      throw new BoardError(`Field ${id} is the default progress field; clear or change it with progress-settings-set before removing the field`);
    }
    const holders = snap.items.filter(item => hasValue(item.fields, id));
    if (holders.length && !force) {
      throw new BoardError(`${holders.length} card(s) hold a value for ${id}; repeat with --yes to delete the field and those values`);
    }
    const stamp = now();
    for (const item of holders) {
      delete item.fields[id];
      item.revision++;
      item.updatedAt = stamp;
      atomicWrite(itemPath(root, item.id), item);
    }
    const board = { ...snap.config, fields: snap.config.fields.filter(candidate => candidate.id !== id) };
    atomicWrite(boardPath(root), board);
    return { field, cards: holders.map(item => item.id) };
  });
}

function newEntryId(thread: Entry[]): string {
  for (let attempt = 0; attempt < 10; attempt++) {
    const id = 'TH-' + seams.randomHex(6);
    if (!thread.some(entry => entry.id === id)) return id;
  }
  throw new Conflict('ID collision; retry');
}

/** Appends a comment, question or answer to the card's thread (a normal card write: revision + 1). */
export function addEntry(root: string, id: string, revision: number | null, entry: NewEntry, opts: WriteOptions = {}): Item {
  if (!isObject(entry) || Object.keys(entry).some(k => !['kind', 'body', 'author', 'replyTo'].includes(k))
    || !('kind' in entry) || !('body' in entry)) {
    throw new BoardError('Expected an entry with kind and body (author and replyTo optional)');
  }
  return mutate(root, id, revision, opts, (x, stamp) => {
    if (x.archived && entry.kind === 'question') throw new BoardError('Unarchive the card first before asking a question');
    if (x.thread.length >= LIMITS.entries) throw new BoardError(`A thread holds at most ${LIMITS.entries} entries`);
    x.thread.push({
      id: newEntryId(x.thread),
      kind: entry.kind,
      author: entry.author ?? null,
      body: entry.body,
      replyTo: entry.replyTo ?? null,
      createdAt: stamp,
      updatedAt: stamp,
    });
  });
}

/** Changes the body and/or author of an existing entry. Entries are never deleted. */
export function editEntry(root: string, id: string, entryId: string, revision: number | null, changes: EntryChanges, opts: WriteOptions = {}): Item {
  if (typeof entryId !== 'string' || !ENTRY_ID_RE.test(entryId)) throw new BoardError('Invalid thread entry ID');
  if (!isObject(changes) || !Object.keys(changes).length || Object.keys(changes).some(k => k !== 'body' && k !== 'author')) {
    throw new BoardError('Invalid or empty entry changes (body, author)');
  }
  return mutate(root, id, revision, opts, (x, stamp) => {
    const target = x.thread.find(entry => entry.id === entryId);
    if (!target) throw new BoardError(`No thread entry ${entryId} on ${id}`);
    if ('body' in changes) target.body = changes.body as string;
    if ('author' in changes) target.author = changes.author ?? null;
    target.updatedAt = stamp;
  });
}

/** Questions on this card that no answer replies to yet. */
export function openQuestions(item: Item): Entry[] {
  const answered = new Set(item.thread.filter(entry => entry.kind === 'answer').map(entry => entry.replyTo));
  return item.thread.filter(entry => entry.kind === 'question' && !answered.has(entry.id));
}

export function init(path: string): { root: string; board: string } {
  const root = resolve(path);
  const board = join(root, '.agentboard');
  mkdirSync(root, { recursive: true });
  withLock(root, () => {
    if (existsSync(join(board, 'board.json'))) throw new BoardError('Board already exists');
    mkdirSync(join(board, 'items'), { recursive: true });
    atomicWrite(join(board, 'board.json'), {
      version: CURRENT.board,
      name: basename(root),
      columns: DEFAULT_COLUMNS.map(column => ({ ...column })),
      featureColumns: DEFAULT_FEATURE_COLUMNS.map(column => ({ ...column })),
      fields: [],
    });
    const ex = join(root, '.git', 'info', 'exclude');
    if (existsSync(dirname(ex))) appendFileSync(ex, '\n/.agentboard.lock\n', 'utf8');
  });
  return { root, board };
}


export function featurePath(root: string, id: string): string {
  if (typeof id !== 'string' || !FEATURE_ID_RE.test(id)) throw new BoardError('Invalid feature ID');
  return join(root, '.agentboard', 'features', `${id}.json`);
}

export function validateFeature(value: unknown, cfg: Board): Feature {
  if (!isObject(value) || !sameKeys(value, FEATURE_KEYS) || value.version !== CURRENT.feature) throw new BoardError('Invalid feature structure or version');
  if (typeof value.id !== 'string' || !FEATURE_ID_RE.test(value.id)) throw new BoardError('Invalid feature ID');
  if (!isInt(value.revision) || value.revision < 1) throw new BoardError('Invalid revision');
  if (typeof value.title !== 'string' || !value.title.trim() || value.title.length > 300) throw new BoardError('Title must be 1–300 characters');
  if (!cfg.featureColumns.some(column => column.id === value.status)) throw new BoardError(`Feature ${value.id} has unknown status: ${String(value.status)}`);
  if (typeof value.description !== 'string' || value.description.length > 100000) throw new BoardError('Invalid description');
  if (typeof value.archived !== 'boolean') throw new BoardError('Invalid archived flag');
  for (const key of ['createdAt', 'updatedAt']) {
    if (typeof value[key] !== 'string' || !TIMESTAMP_RE.test(value[key])) throw new BoardError(`Invalid ${key}`);
  }
  return value as Feature;
}

export function getFeature(root: string, id: string, cfg?: Board, options: ReadOptions = {}): Feature {
  const path = featurePath(root, id);
  const c = cfg ?? config(root, options);
  return load(root, path, 'feature', value => {
    const feature = validateFeature(value, c);
    if (feature.id !== id) throw new BoardError('Feature ID does not match filename');
    return feature;
  }, options);
}

export function hashFeature(root: string, id: string): string {
  return createHash('sha256').update(readFileSync(featurePath(root, id))).digest('hex');
}

function checkFeatureLink(root: string, id: unknown, cfg: Board): void {
  if (typeof id !== 'string' || !FEATURE_ID_RE.test(id)) throw new BoardError('Invalid feature ID');
  if (!existsSync(featurePath(root, id))) throw new BoardError(`Feature ${id} does not exist`);
  if (getFeature(root, id, cfg).archived) throw new BoardError(`Feature ${id} is archived`);
}

export function createFeature(root: string, values: FeatureChanges, opts: { warnings?: string[] } = {}): Feature {
  if (!isObject(values) || Object.keys(values).some(key => !['title', 'status', 'description'].includes(key))) {
    throw new BoardError('Invalid feature fields');
  }
  return withLock(root, () => {
    const cfg = config(root);
    const stamp = now();
    let id = '';
    for (let attempt = 0; attempt < 10; attempt++) {
      id = 'FT-' + seams.randomHex(6);
      if (!existsSync(featurePath(root, id))) break;
      id = '';
    }
    if (!id) throw new Conflict('ID collision; retry');
    const feature: Feature = { version: CURRENT.feature, id, revision: 1, title: '', status: cfg.featureColumns[0].id,
      description: '', createdAt: stamp, updatedAt: stamp, archived: false };
    Object.assign(feature, values);
    validateFeature(feature, cfg);
    atomicWrite(featurePath(root, id), feature);
    if (opts.warnings && !feature.archived) {
      collectWipWarnings(root, cfg, { featureColumns: [feature.status] }, opts.warnings);
    }
    return feature;
  });
}

export function updateFeature(root: string, id: string, revision: number | null, changes: FeatureChanges, opts: WriteOptions = {}): Feature {
  if (!isObject(changes) || !Object.keys(changes).length || Object.keys(changes).some(key => !FEATURE_WRITABLE.includes(key))) {
    throw new BoardError('Invalid or empty feature changes');
  }
  return withLock(root, () => {
    const cfg = config(root);
    const feature = getFeature(root, id, cfg);
    if (opts.expectedHash != null && hashFeature(root, id) !== opts.expectedHash) throw new Conflict('Feature file changed since it was read');
    if (revision !== null && (!isInt(revision) || revision !== feature.revision)) throw new Conflict(`Revision mismatch; current revision is ${feature.revision}`);
    const beforeStatus = feature.status;
    const beforeArchived = feature.archived;
    Object.assign(feature, changes);
    feature.revision++;
    feature.updatedAt = now();
    validateFeature(feature, cfg);
    atomicWrite(featurePath(root, id), feature);
    if (opts.warnings && !feature.archived && (beforeStatus !== feature.status || beforeArchived)) {
      collectWipWarnings(root, cfg, { featureColumns: [feature.status] }, opts.warnings);
    }
    return feature;
  });
}

// Preflight all reads before committing the card. Older unrelated cards are upgraded in memory only.
function planFeatures(root: string, cfg: Board, before: Item | null, after: Item): Feature[] {
  const ids = [...new Set([before?.feature, after.feature].filter((id): id is string => !!id))];
  if (!ids.length) return [];
  const features: Feature[] = [];
  for (const id of ids) {
    if (!existsSync(featurePath(root, id))) continue;
    try {
      const feature = getFeature(root, id, cfg, {persist: false});
      if (!feature.archived) features.push(feature);
    } catch (error) {
      // A broken old link must not prevent removing or replacing it.
      if (id !== before?.feature || id === after.feature || !(error instanceof BoardError)) throw error;
    }
  }
  if (!features.length) return [];
  const dir = join(root, '.agentboard', 'items');
  const items: Item[] = [];
  for (const name of readdirSync(dir).filter(name => name.endsWith('.json') && !name.startsWith('.tmp-'))) {
    const id = name.slice(0, -5);
    if (!ID_RE.test(id)) throw new BoardError(`Invalid item filename: ${name}`);
    if (id !== after.id) items.push(get(root, id, cfg, {persist: false}));
  }
  items.push(after);
  const updates: Feature[] = [];
  for (const feature of features) {
    const linked = items.filter(item => item.feature === feature.id && !item.archived);
    if (!linked.length) continue;
    const last = cfg.columns.length - 1;
    const unfinished = linked.map(item => cfg.columns.findIndex(column => column.id === item.status)).filter(index => index !== last);
    let index = unfinished.length
      ? Math.floor(Math.max(...unfinished) * (cfg.featureColumns.length - 1) / last)
      : cfg.featureColumns.length - 1;
    const inProgress = cfg.columns.findIndex(column => column.id === 'in-progress');
    const active = cfg.featureColumns.findIndex(column => column.id === 'active');
    if (unfinished.length && inProgress >= 0 && active > 0 && active < cfg.featureColumns.length - 1) {
      index = Math.max(...unfinished) >= inProgress ? Math.max(index, active) : Math.min(index, active - 1);
    }
    const status = cfg.featureColumns[index].id;
    if (feature.status === status) continue;
    feature.status = status;
    feature.revision++;
    feature.updatedAt = now();
    updates.push(feature);
  }
  return updates;
}

function writeFeatureUpdates(root: string, itemId: string, updates: Feature[]): void {
  try {
    for (const feature of updates) {
      seams.beforeFeatureWrite(feature);
      atomicWrite(featurePath(root, feature.id), feature);
    }
  } catch (error) {
    throw new FeatureSyncError(itemId, updates.map(feature => feature.id), error instanceof Error ? error.message : String(error));
  }
}

export function featureSummary(feature: Feature, items: Item[], columns: Column[]) {
  const linked = items.filter(item => item.feature === feature.id && !item.archived);
  const counts = Object.fromEntries(columns.map(column => [column.id, 0]));
  for (const item of linked) counts[item.status]++;
  return { id: feature.id, title: feature.title, status: feature.status, archived: feature.archived,
    progress: { done: counts[columns[columns.length - 1].id] ?? 0, total: linked.length }, counts };
}
