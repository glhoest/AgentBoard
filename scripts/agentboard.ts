#!/usr/bin/env bun
import * as issues from './lib/issues';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from './lib/args';
import { withLock } from './lib/lock';
import { startBridge } from './lib/serve';
import { setup } from './lib/setup';
import { updateNotice } from './lib/update-check';
import { noUpdatePath } from './lib/distribution';
import * as store from './lib/store';
import { buildFieldChange, buildFieldFilter, hasValue } from './lib/fields';
import { BoardError, Conflict, type Changes, type Entry, type Item, type FeatureChanges } from './lib/types';
import { NEEDS_GRILLING } from './lib/versions';
import { readGraphSettings, saveGraphSettings } from './lib/graph-settings';
import { validateBoardConfig, wipWarnings } from './lib/validate';

export function formatJson(value: unknown, indent?: number): string {
  if (indent !== undefined) return JSON.stringify(value, null, indent);
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(item => formatJson(item)).join(', ')}]`;
  return `{${Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}: ${formatJson(item)}`).join(', ')}}`;
}

/** Where the CLI writes and which environment it reads; tests pass their own. */
export type Io = {
  out(text: string): void;
  err(text: string): void;
  env: Record<string, string | undefined>;
};

const consoleIo: Io = {
  out: text => console.log(text),
  err: text => console.error(text),
  env: process.env,
};

/** One open question with the card it belongs to (output of `questions`). */
export type OpenQuestion = { item: string; title: string; status: string; question: Entry };

export function openQuestions(items: Item[]): OpenQuestion[] {
  const found: OpenQuestion[] = [];
  for (const item of items) {
    if (item.archived) continue;
    for (const question of store.openQuestions(item)) {
      found.push({ item: item.id, title: item.title, status: item.status, question });
    }
  }
  return found;
}

const NOTICE_IDS = 10;

/**
 * The stderr line shown after a command while questions are open, or null. Reads the board without
 * the lock and without writing (older files are upgraded in memory only); any failure means no notice.
 */
export function questionNotice(start: string, stopAtRepository = false): string | null {
  let items: Item[];
  try {
    items = store.snapshot(store.locate(start, stopAtRepository), { persist: false }).items;
  } catch {
    return null;
  }
  const open = openQuestions(items);
  if (!open.length) return null;
  const ids = [...new Set(open.map(entry => entry.item))];
  const shown = ids.slice(0, NOTICE_IDS).join(', ') + (ids.length > NOTICE_IDS ? ` (+${ids.length - NOTICE_IDS} more)` : '');
  const count = open.length === 1 ? '1 open question' : `${open.length} open questions`;
  return `${count} on ${shown} — run "questions"`;
}

type GrillCard = {
  id: string; title: string; status: string; priority: string; assignee: string | null;
  description: string; acceptanceCriteria: Item['acceptanceCriteria']; openQuestions: Entry[];
};

function grillCards(root: string, id: string | null): GrillCard[] {
  let cards: Item[];
  if (id !== null) {
    cards = [store.get(root, id)];
  } else {
    const snap = store.snapshot(root);
    if (!snap.config.columns.some(column => column.id === NEEDS_GRILLING.id)) {
      throw new BoardError(`This board has no "${NEEDS_GRILLING.id}" column; add it to .agentboard/board.json or pass a card ID`);
    }
    cards = snap.items.filter(item => !item.archived && item.status === NEEDS_GRILLING.id);
  }
  return cards.map(item => ({
    id: item.id, title: item.title, status: item.status, priority: item.priority, assignee: item.assignee,
    description: item.description, acceptanceCriteria: item.acceptanceCriteria, openQuestions: store.openQuestions(item),
  }));
}

function indent(text: string, prefix: string): string {
  return text.split('\n').map(line => (line ? prefix + line : line)).join('\n');
}

/** Plain-text grilling brief, meant to be pasted into a grilling session. */
export function grillBrief(cards: GrillCard[], single: boolean): string {
  if (!cards.length) return 'No cards in Needs grilling.';
  const lines: string[] = [];
  lines.push(single ? 'Grilling brief' : `Grilling brief: ${cards.length} card${cards.length === 1 ? '' : 's'} in Needs grilling`);
  for (const card of cards) {
    lines.push('', `## ${card.id}: ${card.title}`);
    lines.push(`Status: ${card.status} | Priority: ${card.priority} | Assignee: ${card.assignee ?? 'none'}`);
    lines.push('', 'Description:', card.description.trim() ? indent(card.description, '  ') : '  (none)');
    lines.push('', 'Acceptance criteria:');
    if (!card.acceptanceCriteria.length) lines.push('  (none)');
    for (const criterion of card.acceptanceCriteria) lines.push(`  - [${criterion.done ? 'x' : ' '}] ${criterion.text}`);
    lines.push('', `Open questions (${card.openQuestions.length}):`);
    if (!card.openQuestions.length) lines.push('  (none)');
    for (const question of card.openQuestions) {
      lines.push(`  - ${question.id}${question.author ? ` (${question.author})` : ''}:`);
      lines.push(indent(question.body, '      '));
    }
  }
  lines.push('', 'Answer each question with: answer CARD_ID QUESTION_ID "answer"');
  lines.push('When a card has no open questions left: move CARD_ID todo');
  return lines.join('\n');
}

function authorFrom(option: string | null, io: Io): string | null {
  if (option !== null) return option;
  const env = io.env.AGENTBOARD_AUTHOR;
  return env ? env : null;
}

export function main(argv: string[], io: Io = consoleIo): number {
  const parsed = parseArgs(argv);
  if (parsed.kind === 'help') {
    io.out(parsed.text);
    return 0;
  }
  if (parsed.kind === 'error') {
    io.err(parsed.text);
    return 2;
  }

  const args = parsed.args;
  let code = 0;
  let warnings: string[] = [];
  try {
    let result: unknown;
    let text: string | null = null;
    if (args.cmd === 'init') {
      result = store.init(args.path);
    } else if (args.cmd === 'setup') {
      result = setup(args.path, dirname(dirname(import.meta.path)));
    } else {
      const root = store.locate(args.root ?? process.cwd(), args.root === null);
      switch (args.cmd) {
        case 'issues':
          result = issues.listIssues(root).map(issue => issues.issueSummary(root, issue));
          break;
        case 'issue-show':
          result = issues.issueSummary(root, issues.getIssue(root, args.id));
          break;
        case 'issue-create':
          result = issues.createIssue(root, {
            title: args.title,
            observed: args.observed ?? undefined,
            expected: args.expected ?? undefined,
            reproduction: args.reproduction ?? undefined,
          });
          break;
        case 'issue-evidence':
          result = issues.addEvidence(root, args.id, args.revision, args.body);
          break;
        case 'issue-promote': {
          const promoted = issues.promoteIssue(root, args.id, args.revision, args.workItem);
          result = promoted;
          if (!args.quiet && !args.workItem && promoted.workItem) {
            try {
              const card = store.get(root, promoted.workItem, undefined, { persist: false });
              warnings = wipWarnings(root, { cardColumn: card.archived ? null : card.status });
            } catch { /* advisory warning only */ }
          }
          break;
        }
        case 'issue-edit': {
          const changes: issues.IssueChanges = {};
          const fields = ['title', 'status', 'observed', 'expected', 'reproduction',
            'workItem', 'closureReason', 'duplicateOf'] as const;
          for (const key of fields) {
            if (args[key] !== null) (changes as any)[key] = args[key];
          }
          if (args.criteriaJson !== null) changes.criteria = JSON.parse(args.criteriaJson);
          if (args.clearWorkItem) changes.workItem = null;
          if (args.clearDuplicateOf) changes.duplicateOf = null;
          result = issues.updateIssue(root, args.id, args.revision, changes);
          break;
        }
        case 'list': {
          const snap = withLock(root, () => store.snapshot(root));
          const fieldMatch = buildFieldFilter(snap.config.fields, {
            equals: args.field, min: args.fieldMin, max: args.fieldMax, contains: args.fieldContains,
            has: args.hasField, missing: args.noField,
          });
          result = snap.items.filter(item =>
            (args.all || !item.archived) &&
            (!args.status || item.status === args.status) &&
            (!args.assignee || item.assignee === args.assignee) &&
            (!args.feature || item.feature === args.feature) &&
            fieldMatch(item));
          break;
        }
        case 'fields': {
          const snap = store.snapshot(root);
          result = snap.config.fields.map(field => ({
            ...field,
            cards: snap.items.filter(item => hasValue(item.fields, field.id)).length,
          }));
          break;
        }
        case 'graph-settings':
          result = withLock(root, () => readGraphSettings(root));
          break;
        case 'graph-settings-set':
          if (args.hash === null) throw new BoardError('Pass --hash with the current hash, or null for an absent file');
          result = saveGraphSettings(root, JSON.parse(args.settings), args.hash === 'null' ? null : args.hash);
          break;
        case 'field-add':
          if (args.type === null) throw new BoardError('Pass --type text, number or boolean');
          result = store.addField(root, { id: args.id, type: args.type, name: args.name });
          break;
        case 'field-edit':
          if (args.name === null) throw new BoardError('Nothing to change: pass --name');
          result = store.editField(root, args.id, { name: args.name });
          break;
        case 'field-remove':
          result = store.removeField(root, args.id, args.yes);
          break;
        case 'dependency-add':
        case 'dependency-remove':
          result = store.changeDependency(root, args.id, args.dependency, args.revision, args.cmd === 'dependency-add');
          break;
        case 'dependencies':
        case 'ready': {
          const snap = withLock(root, () => store.snapshot(root));
          result = args.cmd === 'dependencies'
            ? store.dependencySummary(snap, args.id)
            : store.readyCards(snap);
          break;
        }
        case 'show':
          result = store.get(root, args.id);
          break;
        case 'create': {
          const values: Changes = { title: args.title };
          if (args.feature !== null) values.feature = args.feature;
          if (args.status !== null) values.status = args.status;
          if (args.priority !== null) values.priority = args.priority;
          if (args.assignee !== null) values.assignee = args.assignee;
          if (args.description !== null) values.description = args.description;
          if (args.label !== null) values.labels = args.label;
          if (args.criterion?.length) values.acceptanceCriteria = args.criterion.map(text => ({ text, done: false }));
          const change = buildFieldChange(store.config(root).fields, args.field, null);
          if (change) values.fields = change.set;
          const created = store.create(root, values);
          result = created;
          if (!args.quiet) {
            warnings = wipWarnings(root, {
              cardColumn: created.archived ? null : created.status,
              featureIds: created.feature ? [created.feature] : [],
            });
          }
          break;
        }
        case 'edit': {
          if ((args.archive && args.unarchive) || (args.assignee !== null && args.unassign)) {
            throw new BoardError('Conflicting options');
          }
          const changes: Changes = {};
          if (args.feature !== null) changes.feature = args.feature;
          if (args.clearFeature) changes.feature = null;
          if (args.title !== null) changes.title = args.title;
          if (args.status !== null) changes.status = args.status;
          if (args.priority !== null) changes.priority = args.priority;
          if (args.assignee !== null) changes.assignee = args.assignee;
          if (args.description !== null) changes.description = args.description;
          if (args.notes !== null) changes.notes = args.notes;
          if (args.unassign) changes.assignee = null;
          if (args.archive || args.unarchive) changes.archived = args.archive;
          if (args.labelsJson !== null) changes.labels = JSON.parse(args.labelsJson);
          if (args.criteriaJson !== null) changes.acceptanceCriteria = JSON.parse(args.criteriaJson);
          const fieldChange = buildFieldChange(store.config(root).fields, args.field, args.clearField);
          const trackWip = !args.quiet && (args.status !== null || args.unarchive || args.archive || args.feature !== null || args.clearFeature);
          let beforeFeature: string | null = null;
          if (trackWip) {
            try { beforeFeature = store.get(root, args.id, undefined, { persist: false }).feature; } catch { /* ignore */ }
          }
          const updated = store.update(root, args.id, args.revision, changes, { fieldChange });
          result = updated;
          if (trackWip) {
            const featureIds = [beforeFeature, updated.feature].filter((id): id is string => !!id);
            warnings = wipWarnings(root, {
              cardColumn: !updated.archived && (args.status !== null || args.unarchive) ? updated.status : null,
              featureIds,
            });
          }
          break;
        }
        case 'feature-create': {
          const values: FeatureChanges = { title: args.title };
          if (args.status !== null) values.status = args.status;
          if (args.description !== null) values.description = args.description;
          const created = store.createFeature(root, values);
          result = created;
          if (!args.quiet) warnings = wipWarnings(root, { featureColumn: created.archived ? null : created.status });
          break;
        }
        case 'feature-edit': {
          if (args.archive && args.unarchive) throw new BoardError('Conflicting options');
          const changes: FeatureChanges = {};
          if (args.title !== null) changes.title = args.title;
          if (args.status !== null) changes.status = args.status;
          if (args.description !== null) changes.description = args.description;
          if (args.archive || args.unarchive) changes.archived = args.archive;
          const updated = store.updateFeature(root, args.id, args.revision, changes);
          result = updated;
          if (!args.quiet && (args.status !== null || args.unarchive)) {
            warnings = wipWarnings(root, { featureColumn: updated.archived ? null : updated.status });
          }
          break;
        }
        case 'feature-move': {
          const moved = store.updateFeature(root, args.id, args.revision, { status: args.status });
          result = moved;
          if (!args.quiet) warnings = wipWarnings(root, { featureColumn: moved.archived ? null : moved.status });
          break;
        }
        case 'feature-show': {
          const snap = store.snapshot(root);
          const feature = store.getFeature(root, args.id, snap.config);
          const summary = store.featureSummary(feature, snap.items, snap.config.columns);
          result = { ...feature, progress: summary.progress, counts: summary.counts,
            cards: snap.items.filter(item => item.feature === feature.id).map(({ id, title, status, archived }) => ({ id, title, status, archived })) };
          break;
        }
        case 'features': {
          const snap = store.snapshot(root);
          const available = new Set(snap.features.filter(feature => !feature.archived).map(feature => feature.id));
          result = {
            features: snap.features.filter(feature => args.includeArchived || !feature.archived)
              .map(feature => store.featureSummary(feature, snap.items, snap.config.columns)),
            dangling: snap.items.filter(item => !item.archived && item.feature !== null && !available.has(item.feature))
              .map(item => item.id),
          };
          break;
        }
        case 'move': {
          const moved = store.update(root, args.id, args.revision, { status: args.status });
          result = moved;
          if (!args.quiet) {
            warnings = wipWarnings(root, {
              cardColumn: moved.archived ? null : moved.status,
              featureIds: moved.feature ? [moved.feature] : [],
            });
          }
          break;
        }
        case 'claim':
          result = store.update(root, args.id, args.revision, { assignee: args.assignee }, { claim: true });
          break;
        case 'ask':
          result = store.addEntry(root, args.id, args.revision, { kind: 'question', body: args.body, author: authorFrom(args.author, io) });
          break;
        case 'answer':
          result = store.addEntry(root, args.id, args.revision,
            { kind: 'answer', body: args.body, author: authorFrom(args.author, io), replyTo: args.question });
          break;
        case 'comment':
          result = store.addEntry(root, args.id, args.revision,
            { kind: 'comment', body: args.body, author: authorFrom(args.author, io), replyTo: args.replyTo });
          break;
        case 'edit-entry': {
          const changes: { body?: string; author?: string } = {};
          if (args.body !== null) changes.body = args.body;
          if (args.author !== null) changes.author = args.author;
          if (!Object.keys(changes).length) throw new BoardError('Nothing to change: pass --body and/or --author');
          result = store.editEntry(root, args.id, args.entry, args.revision, changes);
          break;
        }
        case 'thread':
          result = store.get(root, args.id).thread;
          break;
        case 'questions':
          result = openQuestions(store.snapshot(root).items);
          break;
        case 'grill': {
          const cards = grillCards(root, args.id);
          if (args.json) result = cards;
          else text = grillBrief(cards, args.id !== null);
          break;
        }
        case 'validate': {
          const report = withLock(root, () => validateBoardConfig(root, { file: args.file }));
          result = report;
          if (!report.valid || (args.strict && report.warnings.length > 0)) code = 1;
          break;
        }
        case 'serve':
          startBridge(root, args.port, args.ui ?? join(dirname(import.meta.path), 'board.html'));
          return 0;
      }
    }
    io.out(text ?? formatJson(result, args.json ? undefined : 2));
    for (const warning of warnings) io.err(warning);
  } catch (error) {
    io.err(`Error: ${error instanceof Error ? error.message : String(error)}`);
    code = error instanceof Conflict ? 2 : 1;
  }
  // The notice goes to stderr only, after the command, and never changes the exit code.
  if (!args.quiet && args.cmd !== 'setup' && args.cmd !== 'serve') {
    const notice = questionNotice(args.cmd === 'init' ? args.path : args.root ?? process.cwd(), args.cmd !== 'init' && args.root === null);
    if (notice) io.err(notice);
  }
  return code;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const parsed = parseArgs(argv);
  const skill = dirname(dirname(import.meta.path));
  const noUpdate = existsSync(join(skill, noUpdatePath));
  if (noUpdate && parsed.kind === 'help') console.log('AgentBoard no-update build: self-update and automatic checks are unavailable.');
  if (parsed.kind === 'ok' && parsed.args.cmd === 'experiment') {
    if (noUpdate) { console.error('This AgentBoard build does not support updates.'); process.exit(1); }
    try {
      const { experiment } = await import('./lib/experiment');
      const result = await experiment(parsed.args.pr, parsed.args.target, parsed.args.acceptHead, parsed.args.noUpdate);
      console.log(JSON.stringify(result, null, parsed.args.json ? undefined : 2));
      process.exit(0);
    } catch (error) {
      console.error(`Experiment failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
  }
  if (parsed.kind === 'ok' && parsed.args.cmd === 'update') {
    if (noUpdate) { console.error('This AgentBoard build does not support updates.'); process.exit(1); }
    if (!skill.endsWith(join('.agents', 'skills', 'agentboard'))) { console.error('Update requires an installed AgentBoard copy.'); process.exit(1); }
    try {
      const { updateInstallation } = await import('./lib/update');
      const result = await updateInstallation(skill, fetch, parsed.args.force, Date.now(), parsed.args.version);
      console.log(parsed.args.json ? JSON.stringify(result) : result.changed ? `Updated AgentBoard to ${result.version}.` : `AgentBoard is already at ${result.version} or newer.`);
      process.exit(0);
    } catch (error) { console.error(`Update failed: ${error instanceof Error ? error.message : String(error)}`); process.exit(1); }
  }
  if (parsed.kind === 'ok' && !noUpdate && !parsed.args.quiet && skill.endsWith(join('.agents', 'skills', 'agentboard'))) {
    const notice = await updateNotice(skill);
    if (notice) console.error(notice);
  }
  const code = main(argv);
  if (code !== 0 || parsed.kind !== 'ok' || parsed.args.cmd !== 'serve') process.exit(code);
}
