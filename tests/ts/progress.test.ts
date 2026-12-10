import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../../scripts/agentboard';
import * as store from '../../scripts/lib/store';

const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
function cli(root: string, ...args: string[]) {
  const out: string[] = [], err: string[] = [];
  const code = main(['--root', root, '--quiet', '--json', ...args], { out: t => out.push(t), err: t => err.push(t), env: {} });
  return { code, err: err.join('\n'), json: () => JSON.parse(out.join('\n')) };
}
function project() {
  const root = mkdtempSync(join(tmpdir(), 'ab-progress-')); dirs.push(root);
  store.init(root);
  store.addField(root, { id: 'points', type: 'number' });
  store.addField(root, { id: 'hours', type: 'number' });
  store.addField(root, { id: 'team', type: 'text' });
  const feature = store.createFeature(root, { title: 'Feature' });
  return { root, feature };
}

test('weighted feature progress is opt-in and respects default, override and configuration conflicts', () => {
  const { root, feature } = project();
  store.create(root, { title: 'Done', status: 'done', feature: feature.id, fields: { points: 3, hours: 2 } });
  store.create(root, { title: 'Open', feature: feature.id, fields: { points: 1, hours: 6 } });
  store.create(root, { title: 'Archived', feature: feature.id, archived: true, fields: { points: 100 } });
  expect(cli(root, 'feature-show', feature.id).json().weightedProgress).toBeUndefined();
  const selected = cli(root, 'features', '--progress-field', 'points').json().features[0];
  expect(selected.progress).toEqual({ done: 1, total: 2 });
  expect(selected.weightedProgress).toEqual({ field: 'points', done: 3, total: 4, missing: 0, invalid: 0, percentage: 75 });
  expect(cli(root, 'progress-settings-set', '--field', 'team', '--hash', 'null').code).toBe(1);
  const set = cli(root, 'progress-settings-set', '--field', 'points', '--hash', 'null').json();
  expect(cli(root, 'feature-show', feature.id).json().weightedProgress.percentage).toBe(75);
  expect(cli(root, 'feature-show', feature.id, '--progress-field', 'hours').json().weightedProgress.percentage).toBe(25);
  expect(cli(root, 'progress-settings-set', '--clear', '--hash', 'null').code).toBe(2);
  expect(cli(root, 'progress-settings-set', '--clear', '--hash', set.hash).code).toBe(0);
  expect(cli(root, 'features').json().features[0].weightedProgress).toBeUndefined();
});

test('missing, negative and zero weights never produce a misleading percentage', () => {
  const { root, feature } = project();
  const a = store.create(root, { title: 'A', feature: feature.id, fields: { points: 0 } });
  const b = store.create(root, { title: 'B', feature: feature.id });
  const read = () => cli(root, 'feature-show', feature.id, '--progress-field', 'points').json().weightedProgress;
  expect(read()).toEqual({ field: 'points', done: 0, total: 0, missing: 1, invalid: 0, percentage: null });
  store.update(root, b.id, null, { fields: { points: -1 } });
  expect(read()).toEqual({ field: 'points', done: 0, total: 0, missing: 0, invalid: 1, percentage: null });
  store.update(root, b.id, null, { fields: { points: 0 } });
  expect(read().percentage).toBeNull();
  store.update(root, a.id, null, { fields: { points: 2 } });
  expect(read().percentage).toBe(0);
  expect(cli(root, 'features', '--progress-field', 'team').code).toBe(1);
  expect(cli(root, 'features', '--progress-field', 'absent').code).toBe(1);
});

test('stale or malformed defaults fail visibly while explicit selections remain usable', () => {
  const { root, feature } = project();
  cli(root, 'progress-settings-set', '--field', 'points', '--hash', 'null');
  store.removeField(root, 'points', true);
  expect(cli(root, 'features').code).toBe(1);
  expect(cli(root, 'feature-show', feature.id, '--progress-field', 'hours').code).toBe(0);
  writeFileSync(join(root, '.agentboard', 'progress-settings.json'), '{bad');
  expect(cli(root, 'features').code).toBe(1);
  expect(cli(root, 'features', '--progress-field', 'hours').code).toBe(0);
});


test('current-format progress reads do not need a writable lock without a default', () => {
  const { root, feature } = project();
  const lock = join(root, '.agentboard.lock');
  rmSync(lock, { force: true });
  mkdirSync(lock); // Opening the lock for writing now fails even for privileged test users.
  expect(cli(root, 'features').code).toBe(0);
  expect(cli(root, 'feature-show', feature.id).code).toBe(0);
  expect(cli(root, 'features', '--progress-field', 'points').code).toBe(0);
});

test('floating point rounding does not falsely report all work complete', () => {
  const { root, feature } = project();
  store.create(root, { title: 'Done', status: 'done', feature: feature.id, fields: { points: 9007199254740991 } });
  store.create(root, { title: 'Open', feature: feature.id, fields: { points: 0.1 } });
  expect(cli(root, 'feature-show', feature.id, '--progress-field', 'points').json().weightedProgress.percentage).toBeNull();
});
