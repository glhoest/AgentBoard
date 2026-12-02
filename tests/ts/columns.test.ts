// Configurable board and feature columns: board.json 1.3.0 schema, hand-editing defaults,
// strict validation, soft/advisory WIP warnings, and read-only CLI `validate`.
import { afterAll, describe, expect, test } from 'bun:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../../scripts/agentboard';
import * as issues from '../../scripts/lib/issues';
import * as store from '../../scripts/lib/store';
import { BoardError } from '../../scripts/lib/types';

const LEGACY = join(import.meta.dir, 'fixtures', 'v1-board');
const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'ab-columns-'));
  dirs.push(root);
  store.init(root);
  return root;
}

function cli(root: string, ...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = main(['--root', root, ...args], { out: t => out.push(t), err: t => err.push(t), env: {} });
  return { code, out: out.join('\n'), err: err.join('\n'), json: () => JSON.parse(out.join('\n')) };
}

function writeBoard(root: string, value: unknown): string {
  const text = JSON.stringify(value, null, 2) + '\n';
  writeFileSync(store.boardPath(root), text);
  return text;
}

describe('board.json 1.3.0 column configuration', () => {
  test('hand-edited 1.3.0 allows omitting collapsible and wipLimit without rewriting the file, while rejecting unknown keys and bad types', () => {
    const root = project();
    const raw = {
      version: '1.3.0',
      name: 'custom',
      columns: [
        { id: 'intake', name: 'Intake', collapsible: true },
        { id: 'build', name: 'Build', wipLimit: 2 },
        { id: 'review', name: 'Review' },
        { id: 'shipped', name: 'Shipped', collapsible: true, wipLimit: null },
      ],
      featureColumns: [
        { id: 'idea', name: 'Idea' },
        { id: 'shipping', name: 'Shipping', wipLimit: 1, collapsible: true },
      ],
      fields: [],
    };
    const before = writeBoard(root, raw);
    const loaded = store.config(root);
    expect(readFileSync(store.boardPath(root), 'utf8')).toBe(before);
    expect(loaded.columns).toEqual([
      { id: 'intake', name: 'Intake', collapsible: true, wipLimit: null },
      { id: 'build', name: 'Build', collapsible: false, wipLimit: 2 },
      { id: 'review', name: 'Review', collapsible: false, wipLimit: null },
      { id: 'shipped', name: 'Shipped', collapsible: true, wipLimit: null },
    ]);
    expect(loaded.featureColumns).toEqual([
      { id: 'idea', name: 'Idea', collapsible: false, wipLimit: null },
      { id: 'shipping', name: 'Shipping', collapsible: true, wipLimit: 1 },
    ]);

    const badColumns: unknown[] = [
      [{ id: 'a', name: 'A', collapsable: true }],
      [{ id: 'a', name: 'A', wip_limit: 2 }],
      [{ id: 'a', name: 'A', collapsible: 'yes' }],
      [{ id: 'a', name: 'A', wipLimit: 0 }],
      [{ id: 'a', name: 'A', wipLimit: -3 }],
      [{ id: 'a', name: 'A', wipLimit: 1.5 }],
      [{ id: 'a', name: 'A', wipLimit: '2' }],
      [{ id: 'a', name: 'A', wipLimit: Number.MAX_SAFE_INTEGER + 1 }],
    ];
    for (const columns of badColumns) {
      writeBoard(root, { ...raw, columns });
      expect(() => store.config(root), JSON.stringify(columns)).toThrow(BoardError);
    }
    for (const featureColumns of badColumns) {
      writeBoard(root, { ...raw, featureColumns });
      expect(() => store.config(root), JSON.stringify(featureColumns)).toThrow(BoardError);
    }
    writeBoard(root, { ...raw, columns: [{ id: 'a', name: 'A', wip_limit: 2 }] });
    expect(() => store.config(root)).toThrow('Unknown keys in column "a": wip_limit');
  });

  test('1.2.0 board upgrades to 1.3.0 with backlog and done collapsible on board only', () => {
    const root = project();
    writeBoard(root, {
      version: '1.2.0',
      name: 'old',
      columns: [
        { id: 'backlog', name: 'Backlog' },
        { id: 'working', name: 'Working' },
        { id: 'done', name: 'Done' },
      ],
      featureColumns: [
        { id: 'planned', name: 'Planned' },
        { id: 'done', name: 'Done' },
      ],
      fields: [],
    });
    const upgraded = store.config(root);
    expect(upgraded.version).toBe('1.3.0');
    expect(upgraded.columns).toEqual([
      { id: 'backlog', name: 'Backlog', collapsible: true, wipLimit: null },
      { id: 'working', name: 'Working', collapsible: false, wipLimit: null },
      { id: 'done', name: 'Done', collapsible: true, wipLimit: null },
    ]);
    expect(upgraded.featureColumns).toEqual([
      { id: 'planned', name: 'Planned', collapsible: false, wipLimit: null },
      { id: 'done', name: 'Done', collapsible: false, wipLimit: null },
    ]);
    expect(JSON.parse(readFileSync(store.boardPath(root), 'utf8'))).toEqual(upgraded);
  });
});

describe('soft WIP limit warnings in CLI', () => {
  test('card writes succeed (exit 0, clean JSON stdout) and warn on stderr when active count exceeds wipLimit', () => {
    const root = project();
    const board = store.config(root);
    board.columns = board.columns.map(col =>
      col.id === 'in-progress' ? { ...col, wipLimit: 1 } : col.id === 'backlog' ? { ...col, wipLimit: 1 } : col,
    );
    writeBoard(root, board);

    const first = cli(root, '--json', 'create', 'First', '--status', 'in-progress');
    expect(first.code).toBe(0);
    expect(first.err).toBe('');

    const second = cli(root, '--json', 'create', 'Second', '--status', 'in-progress');
    expect(second.code).toBe(0);
    expect(second.json().status).toBe('in-progress');
    expect(second.err).toContain('Warning: column "in-progress" has 2 active cards (WIP limit 1)');

    // Editing notes without changing status/archive does not re-emit WIP warning.
    const noted = cli(root, '--json', 'edit', second.json().id, '--notes', 'still working');
    expect(noted.code).toBe(0);
    expect(noted.err).toBe('');

    // --quiet suppresses the advisory warning.
    const quietThird = cli(root, '--quiet', '--json', 'create', 'Third', '--status', 'in-progress');
    expect(quietThird.code).toBe(0);
    expect(quietThird.err).toBe('');

    // Archived cards do not count toward WIP; restoring one triggers the warning again.
    expect(cli(root, '--json', 'edit', second.json().id, '--archive').code).toBe(0);
    expect(cli(root, '--json', 'edit', quietThird.json().id, '--archive').code).toBe(0);
    const restored = cli(root, '--json', 'edit', second.json().id, '--unarchive');
    expect(restored.code).toBe(0);
    expect(restored.err).toContain('Warning: column "in-progress" has 2 active cards (WIP limit 1)');

    // Moving a card into an over-WIP column warns; issue-promote creating a card in an over-WIP first column warns.
    const fourth = cli(root, '--json', 'create', 'Fourth');
    expect(fourth.code).toBe(0);
    expect(fourth.err).toBe('');
    const moved = cli(root, '--json', 'move', fourth.json().id, 'in-progress');
    expect(moved.code).toBe(0);
    expect(moved.err).toContain('Warning: column "in-progress" has 3 active cards (WIP limit 1)');

    // Backlog currently has 0 active; create 1 then promote an issue into backlog to exceed limit 1.
    expect(cli(root, '--json', 'create', 'Backlog one').err).toBe('');
    const issue = issues.createIssue(root, { title: 'Bug', observed: 'Broken', expected: 'Works', reproduction: 'Step 1' });
    issues.updateIssue(root, issue.id, issue.revision, { criteria: ['Fix it'] });
    const promoted = cli(root, '--json', 'issue-promote', issue.id);
    expect(promoted.code).toBe(0);
    expect(promoted.err).toContain('Warning: column "backlog" has 2 active cards (WIP limit 1)');
  });

  test('feature writes and automatic feature status moves emit stderr warnings when over feature wipLimit', () => {
    const root = project();
    const board = store.config(root);
    board.featureColumns = board.featureColumns.map(col =>
      col.id === 'active' ? { ...col, wipLimit: 1 } : col,
    );
    writeBoard(root, board);

    const f1 = cli(root, '--json', 'feature-create', 'Feature one', '--status', 'active');
    expect(f1.code).toBe(0);
    expect(f1.err).toBe('');

    const f2 = cli(root, '--json', 'feature-create', 'Feature two', '--status', 'active');
    expect(f2.code).toBe(0);
    expect(f2.err).toContain('Warning: feature column "active" has 2 active features (WIP limit 1)');

    expect(cli(root, '--json', 'feature-move', f2.json().id, 'planned').err).toBe('');
    const card = cli(root, '--json', 'create', 'Linked card', '--feature', f2.json().id);
    expect(card.err).toBe('');
    // Moving linked card to in-progress automatically moves f2 to active, exceeding feature WIP limit 1.
    const autoMoved = cli(root, '--json', 'move', card.json().id, 'in-progress');
    expect(autoMoved.code).toBe(0);
    expect(autoMoved.err).toContain('Warning: feature column "active" has 2 active features (WIP limit 1)');

    // Moving the card to blocked keeps f2 in active (no feature status change), so no duplicate feature WIP warning.
    const stayedActive = cli(root, '--json', 'move', card.json().id, 'blocked');
    expect(stayedActive.code).toBe(0);
    expect(stayedActive.err).toBe('');

    // A corrupt unrelated feature file must not suppress a card WIP warning.
    const board2 = store.config(root);
    board2.columns = board2.columns.map(col => col.id === 'todo' ? { ...col, wipLimit: 1 } : col);
    writeBoard(root, board2);
    writeFileSync(join(root, '.agentboard', 'features', 'FT-DEADBEEF0001.json'), '{broken');
    expect(cli(root, '--json', 'create', 'Todo 1', '--status', 'todo').err).toBe('');
    const todo2 = cli(root, '--json', 'create', 'Todo 2', '--status', 'todo');
    expect(todo2.code).toBe(0);
    expect(todo2.err).toContain('Warning: column "todo" has 2 active cards (WIP limit 1)');
  });
});

describe('CLI validate command', () => {
  test('is strictly read-only on legacy boards (no lock file created) and passes cleanly on a default board', () => {
    const root = mkdtempSync(join(tmpdir(), 'ab-val-legacy-'));
    dirs.push(root);
    cpSync(LEGACY, join(root, '.agentboard'), { recursive: true });
    const lockPath = join(root, '.agentboard.lock');
    expect(existsSync(lockPath)).toBe(false);
    const beforeBoard = readFileSync(store.boardPath(root), 'utf8');
    const beforeCard = readFileSync(store.itemPath(root, 'AB-0000000000A1'), 'utf8');

    const res = cli(root, '--quiet', '--json', 'validate');
    expect(res.code).toBe(0);
    expect(res.json()).toEqual({ valid: true, errors: [], warnings: [] });
    expect(existsSync(lockPath)).toBe(false);
    expect(readFileSync(store.boardPath(root), 'utf8')).toBe(beforeBoard);
    expect(readFileSync(store.itemPath(root, 'AB-0000000000A1'), 'utf8')).toBe(beforeCard);
  });

  test('detects removed board and feature columns in use across active and archived items, listing all affected IDs', () => {
    const root = project();
    const activeCard = store.create(root, { title: 'Active blocked', status: 'blocked' });
    const archivedCard = store.create(root, { title: 'Archived blocked', status: 'blocked', archived: true });
    const activeFeature = store.createFeature(root, { title: 'Active feat', status: 'active' });
    const archivedFeature = store.createFeature(root, { title: 'Archived feat', status: 'active' });
    store.updateFeature(root, archivedFeature.id, archivedFeature.revision, { archived: true });
    store.addField(root, { id: 'points', type: 'number', name: 'Points' });
    store.update(root, activeCard.id, null, { fields: { points: 5 } });

    const candidate = store.config(root);
    candidate.columns = candidate.columns.filter(col => col.id !== 'blocked');
    candidate.featureColumns = candidate.featureColumns.filter(col => col.id !== 'active');
    candidate.fields = [];
    const candidatePath = join(root, 'candidate-board.json');
    writeFileSync(candidatePath, JSON.stringify(candidate, null, 2) + '\n');

    const res = cli(root, '--quiet', '--json', 'validate', '--file', candidatePath);
    expect(res.code).toBe(1);
    const report = res.json();
    expect(report.valid).toBe(false);
    expect(report.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: 'column_in_use',
        column: 'blocked',
        items: [activeCard.id, archivedCard.id].sort(),
      }),
      expect.objectContaining({
        code: 'feature_column_in_use',
        column: 'active',
        features: [activeFeature.id, archivedFeature.id].sort(),
      }),
      expect.objectContaining({
        code: 'field_in_use',
        field: 'points',
        items: [activeCard.id],
      }),
    ]));
  });

  test('warns on 1-column lists, over-WIP columns, missing needs-grilling, and candidate positional role changes; --strict exits 1', () => {
    const root = project();
    const c1 = store.create(root, { title: 'One', status: 'todo' });
    const c2 = store.create(root, { title: 'Two', status: 'todo' });
    const f1 = store.createFeature(root, { title: 'F1', status: 'done' });
    const f2 = store.createFeature(root, { title: 'F2', status: 'done' });
    expect(c1.status).toBe('todo');
    expect(c2.status).toBe('todo');
    expect(f1.status).toBe('done');
    expect(f2.status).toBe('done');

    const candidate = {
      version: '1.3.0',
      name: 'risky',
      columns: [{ id: 'todo', name: 'Only column', collapsible: false, wipLimit: 1 }],
      featureColumns: [{ id: 'done', name: 'Only feature column', collapsible: false, wipLimit: 1 }],
      fields: [],
    };
    const candidatePath = join(root, 'risky-board.json');
    writeFileSync(candidatePath, JSON.stringify(candidate, null, 2) + '\n');

    const normal = cli(root, '--quiet', '--json', 'validate', '--file', candidatePath);
    expect(normal.code).toBe(0);
    const report = normal.json();
    expect(report.valid).toBe(true);
    expect(report.errors).toEqual([]);
    const codes = report.warnings.map((w: any) => w.code);
    expect(codes).toContain('terminal_column_changed');
    expect(codes).toContain('default_column_changed');
    expect(codes).toContain('default_feature_column_changed');
    expect(codes).toContain('single_column');
    expect(codes).toContain('single_feature_column');
    expect(codes).toContain('missing_needs_grilling');
    expect(codes).toContain('wip_limit_exceeded');
    expect(codes).toContain('feature_wip_limit_exceeded');

    const strict = cli(root, '--quiet', '--json', 'validate', '--file', candidatePath, '--strict');
    expect(strict.code).toBe(1);
    expect(strict.json().valid).toBe(true);
  });

  test('reports corrupt card, feature, issue, and invalid board.json cleanly', () => {
    const root = project();
    const card = store.create(root, { title: 'Valid card' });
    writeFileSync(store.itemPath(root, card.id), '{not json');
    const issue = issues.createIssue(root, { title: 'Valid issue' });
    writeFileSync(issues.issuePath(root, issue.id), JSON.stringify({ ...issue, version: '2.0.0' }));

    const corrupt = cli(root, '--quiet', '--json', 'validate');
    expect(corrupt.code).toBe(1);
    const codes = corrupt.json().errors.map((e: any) => e.code);
    expect(codes).toContain('invalid_item');
    expect(codes).toContain('invalid_issue');

    const badFile = join(root, 'bad-board.json');
    writeFileSync(badFile, JSON.stringify({
      version: '1.3.0',
      name: 'bad',
      columns: [{ id: 'backlog', name: 'Backlog', wipLimit: 0 }],
      featureColumns: [{ id: 'done', name: 'Done' }],
      fields: [],
    }));
    const badBoard = cli(root, '--quiet', '--json', 'validate', '--file', badFile);
    expect(badBoard.code).toBe(1);
    expect(badBoard.json().errors[0].code).toBe('invalid_board');

    // A non-directory file at .agentboard/features produces a structured invalid_dir error and still returns JSON.
    const damaged = project();
    writeFileSync(join(damaged, '.agentboard', 'features'), 'not a directory');
    const dirRes = cli(damaged, '--quiet', '--json', 'validate');
    expect(dirRes.code).toBe(1);
    expect(dirRes.json().valid).toBe(false);
    expect(dirRes.json().errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'invalid_dir' }),
    ]));
  });
});
