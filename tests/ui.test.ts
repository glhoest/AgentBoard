// Browser tests for scripts/board.html. Run from the skill directory:  bun test tests/ui.test.ts
// Uses the real CLI/bridge (default: Bun implementation; AB_CLI overrides) and real Chrome (CDP). Skipped when Chrome is not found.
import {afterAll, beforeAll, describe, expect, setDefaultTimeout, test} from 'bun:test';
import {cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {Chrome, findChrome, type Page} from './cdp';

setDefaultTimeout(60000);

const HERE = import.meta.dir;
const TS_SCRIPT = resolve(HERE, '../scripts/agentboard.ts');
const BOARD = resolve(HERE, '../scripts/board.html');
const SHOTS = process.env.AB_SHOTS || '';   // optional directory for screenshots

// AB_CLI optionally overrides the command under test (space-separated, or a JSON array). Default: bun <abs>/scripts/agentboard.ts.
function cliCommand(): string[] {
  const env = process.env.AB_CLI?.trim();
  const cmd = env ? (env.startsWith('[') ? JSON.parse(env) : env.split(/\s+/)) : ['bun', TS_SCRIPT];
  // Resolve repo-relative script paths so the CLI works from any cwd.
  return cmd.map((t: string) => (existsSync(resolve(HERE, '..', t)) ? resolve(HERE, '..', t) : t));
}
const chromePath = findChrome(), CLI = cliCommand();
const ready = !!(chromePath && CLI);

type Json = any;
let root: string, tmpRoot: string, bridge: ReturnType<typeof Bun.spawn> | null = null, base = '', token = '';
let chrome: Chrome, page: Page;

function cli(...args: string[]): {code: number; out: string; err: string} {
  const r = Bun.spawnSync([...CLI!,'--root', root, '--json', ...args]);
  return {code: r.exitCode ?? -1, out: String(r.stdout).trim(), err: String(r.stderr).trim()};
}
function cliJson(...args: string[]): Json { const r = cli(...args); if (r.code !== 0) throw new Error(`cli ${args.join(' ')} failed: ${r.err}`); return JSON.parse(r.out); }
const items = (): Json[] => cliJson('list', '--all');
const byTitle = (t: string) => { const x = items().find(i => i.title === t); if (!x) throw new Error('no card titled ' + t); return x; };

async function startBridge() {
  bridge = Bun.spawn([...CLI!,'--root', root, 'serve', '--ui', BOARD], {stdout: 'pipe', stderr: 'pipe'});
  const reader = (bridge.stdout as ReadableStream<Uint8Array>).getReader();
  let buf = '';
  while (!/Open: \S+/.test(buf)) { const {value, done} = await reader.read(); if (done) throw new Error('bridge exited'); buf += new TextDecoder().decode(value); }
  reader.releaseLock();
  const m = buf.match(/Open: (http:\/\/127\.0\.0\.1:\d+)\/#token=(\S+)/)!;
  base = m[1]; token = m[2];
}
const url = () => `${base}/#token=${token}`;
const cardsJs = `[...document.querySelectorAll('.col')].map(c => ({col: c.dataset.col, titles: [...c.querySelectorAll('.card-title')].map(t => t.textContent)}))`;
const colOf = (title: string) => `(() => { const t = [...document.querySelectorAll('.card-title')].find(x => x.textContent === ${JSON.stringify(title)}); return t ? t.closest('.col').dataset.col : null; })()`;
const cardSel = (id: string) => `.card[data-id="${id}"]`;
const hasCard = (title: string) => `[...document.querySelectorAll('.card-title')].some(x => x.textContent === ${JSON.stringify(title)})`;
/** The selection state lives on the node's select button, not on the node container. */
const pressed = (node: string) => `${node} .graph-select`;
/** Native button activation needs the keypress (text) part of the key event, which Page.key() does not send. */
async function pressActivationKey(p: Page, key: 'Enter' | ' ') {
  const base = key === 'Enter' ? {key, code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r'} : {key, code: 'Space', windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32, text: ' '};
  await p.send('Input.dispatchKeyEvent', {type: 'keyDown', ...base});
  await p.send('Input.dispatchKeyEvent', {type: 'keyUp', ...base, text: undefined});
}
const shot = async (name: string) => { if (SHOTS) { mkdirSync(SHOTS, {recursive: true}); await page.screenshot(join(SHOTS, name + '.png')); } };
async function openCard(title: string) { await page.click(`.card-title[title=${JSON.stringify(title)}]`); await page.waitFor(`document.querySelector('#editor').open && document.querySelector('#ed-title').value === ${JSON.stringify(title)}`, 5000, 'editor open for ' + title); }

beforeAll(async () => {
  if (!ready) return;
  tmpRoot = mkdtempSync(join(tmpdir(), 'ab-ui-'));
  root = join(tmpRoot, 'project'); mkdirSync(root);
  const init = Bun.spawnSync([...CLI!,'init', root]); if (init.exitCode !== 0) throw new Error('init failed ' + init.stderr);
  cliJson('create', 'Seed card', '--priority', 'high', '--label', 'seed', '--criterion', 'First', '--criterion', 'Second');
  await startBridge();
  chrome = await Chrome.launch(chromePath!);
  page = await chrome.newPage();
  await page.resize(1400, 900);
});
afterAll(async () => {
  if (!ready) return;
  try { await chrome?.close(); } catch {}
  try { bridge?.kill(); await bridge?.exited; } catch {}
  for (let i = 0; i < 5; i++) { try { rmSync(tmpRoot, {recursive: true, force: true}); break; } catch { await Bun.sleep(200); } }
});

describe.skipIf(!ready)('board.html (bridge mode)', () => {
  test('dependency editor and graph show direction and status', async () => {
    const blocker = cliJson('create', 'Graph blocker');
    const dependent = cliJson('create', 'Graph dependent');
    const p = await chrome.newPage();
    try {
      await p.goto(url());
      await p.waitFor(hasCard('Graph dependent'));
      await p.click('#view-graph');
      expect(await p.eval(`document.querySelector('.graph-panel').innerText`)).toContain('No dependency links yet.');
      await p.click('#view-board');
      await p.click('.card-title[title="Graph dependent"]');
      await p.eval(`document.querySelector('.ed-body').scrollTop = 100; document.querySelector('#ed-dependency').value = ${JSON.stringify(blocker.id)}`);
      await p.eval(`[...document.querySelectorAll('#editor button')].find(x => x.textContent === 'Add dependency').click()`);
      expect(await p.eval(`document.activeElement.id`)).toBe('ed-dependency');
      expect(await p.eval(`document.querySelector('.ed-body').scrollTop > 0`)).toBe(true);
      await p.eval(`document.querySelector('[aria-label=\"Remove dependency ${blocker.id}\"]').click()`);
      expect(await p.eval(`document.activeElement.id`)).toBe('ed-dependency');
      expect(await p.eval(`document.querySelector('.ed-body').scrollTop > 0`)).toBe(true);
      await p.eval(`document.querySelector('#ed-dependency').value = ${JSON.stringify(blocker.id)}; [...document.querySelectorAll('#editor button')].find(x => x.textContent === 'Add dependency').click()`);
      await p.click('#ed-save');
      await p.waitFor(`!document.querySelector('#editor').open`);
      expect(cliJson('show', dependent.id).dependencies).toEqual([blocker.id]);
      expect(await p.eval(`document.querySelector(${JSON.stringify(cardSel(dependent.id))}).innerText`)).toContain('1 blocker / 1 dependency');
      expect(await p.eval(`document.querySelector(${JSON.stringify(cardSel(blocker.id))}).innerText`)).toContain('1 dependent');
      await p.click('#view-graph');
      await p.waitFor(`document.querySelector('.graph-panel')`);
      expect(await p.eval(`document.querySelector('.graph-panel').innerText`)).toContain('Graph blocker');
      expect(await p.eval(`document.querySelector('.graph-panel').innerText`)).toContain('Graph dependent');
      expect(await p.eval(`document.querySelector('.graph-panel').innerText`)).not.toContain('Seed card');
      expect(await p.eval(`(() => { const a = document.querySelector('.graph-node[data-id="${blocker.id}"]').getBoundingClientRect(); const b = document.querySelector('.graph-node[data-id="${dependent.id}"]').getBoundingClientRect(); return a.right < b.left; })()`)).toBe(true);
      expect(await p.eval(`document.querySelector('.graph-node[data-id="${dependent.id}"]').innerText`)).toMatch(/blocked/i);
      cliJson('edit', blocker.id, '--archive');
      await p.waitFor(`/archived/i.test(document.querySelector('.graph-node[data-id="${blocker.id}"]').innerText)`, 10000);
      expect(await p.eval(`document.querySelector('.graph-node[data-id="${dependent.id}"]').innerText`)).toMatch(/ready/i);
      cliJson('edit', blocker.id, '--unarchive');
      cliJson('move', blocker.id, 'done');
      await p.waitFor(`/done/i.test(document.querySelector('.graph-node[data-id="${blocker.id}"]').innerText)`, 10000);
      rmSync(join(root, '.agentboard', 'items', blocker.id + '.json'));
      await p.waitFor(`/missing card/i.test(document.querySelector('.graph-node[data-id="${blocker.id}"]').innerText)`, 10000);
      expect(await p.eval(`document.querySelector('.graph-node[data-id="${blocker.id}"]').innerText`)).toContain(blocker.id);
    } finally { await p.send('Page.close'); }
  });

  test('graph highlights only the selected prerequisite and dependent chains', async () => {
    const parent = cliJson('create', 'Chain prerequisite');
    const middle = cliJson('create', 'Chain selected');
    const child = cliJson('create', 'Chain dependent');
    const sibling = cliJson('create', 'Chain sibling');
    cliJson('dependency-add', middle.id, parent.id);
    cliJson('dependency-add', child.id, middle.id);
    cliJson('dependency-add', sibling.id, parent.id);
    const p = await chrome.newPage();
    const node = (id: string) => `.graph-node[data-id="${id}"]`;
    try {
      await p.goto(url());
      await p.waitFor(hasCard('Chain selected'));
      await p.click('#view-graph');
      await p.waitFor(`document.querySelector(${JSON.stringify(node(child.id))})`);
      await p.eval(`document.querySelector(${JSON.stringify(node(middle.id))}).click()`);
      for (const item of [parent, middle, child]) {
        expect(await p.eval(`document.querySelector(${JSON.stringify(node(item.id))}).classList.contains('dim')`)).toBe(false);
      }
      expect(await p.eval(`document.querySelector(${JSON.stringify(node(sibling.id))}).classList.contains('dim')`)).toBe(true);
      expect(await p.eval(`document.querySelector('.graph-edge[data-from="${parent.id}"][data-to="${middle.id}"]').classList.contains('active')`)).toBe(true);
      expect(await p.eval(`document.querySelector('.graph-edge[data-from="${parent.id}"][data-to="${sibling.id}"]').classList.contains('dim')`)).toBe(true);
      await p.focus('.graph-viewport');
      await p.key('Escape');
      expect(await p.eval(`document.querySelector(${JSON.stringify(node(sibling.id))}).classList.contains('dim')`)).toBe(false);
    } finally { await p.send('Page.close'); }
  });

  test('graph controls preview orientation, search and expanded view', async () => {
    const parent = cliJson('create', 'View controls prerequisite');
    const child = cliJson('create', 'View controls dependent');
    cliJson('dependency-add', child.id, parent.id);
    const p = await chrome.newPage();
    const node = (id: string) => `.graph-node[data-id="${id}"]`;
    try {
      await p.goto(url());
      await p.waitFor(hasCard('View controls dependent'));
      await p.click('#view-graph');
      await p.waitFor(`document.querySelector(${JSON.stringify(node(child.id))})`);
      await p.eval(`(() => { const input = document.querySelector('[aria-label="Orientation"]'); input.value = 'vertical'; input.dispatchEvent(new Event('change', {bubbles:true})); })()`);
      expect(await p.eval(`(() => { const a = document.querySelector(${JSON.stringify(node(parent.id))}).getBoundingClientRect(); const b = document.querySelector(${JSON.stringify(node(child.id))}).getBoundingClientRect(); return a.bottom < b.top; })()`)).toBe(true);
      const nodeCount = await p.eval(`document.querySelectorAll('.graph-node').length`);
      await p.set('[aria-label="Search graph"]', 'View controls');
      expect(await p.eval(`document.querySelectorAll('.graph-node.search-match').length`)).toBe(2);
      expect(await p.eval(`document.querySelectorAll('.graph-node').length`)).toBe(nodeCount);
      await p.eval(`document.querySelector(${JSON.stringify(node(child.id))}).click()`);
      await p.eval(`[...document.querySelectorAll('.graph-tools button')].find(b => b.textContent === 'Expand graph').click()`);
      expect(await p.eval(`document.querySelector('[role="dialog"][aria-label="Expanded dependency graph"]') !== null`)).toBe(true);
      expect(await p.eval(`document.querySelector(${JSON.stringify(pressed(node(child.id)))}).getAttribute('aria-pressed')`)).toBe('true');
      await p.focus('.graph-viewport');
      await p.key('Escape');
      expect(await p.eval(`document.querySelector('[role="dialog"][aria-label="Expanded dependency graph"]') !== null`)).toBe(true);
      expect(await p.eval(`document.querySelector(${JSON.stringify(pressed(node(child.id)))}).getAttribute('aria-pressed')`)).toBe('false');
      await p.focus('.graph-viewport');
      await p.key('Escape');
      expect(await p.eval(`document.querySelector('[role="dialog"][aria-label="Expanded dependency graph"]') === null`)).toBe(true);
    } finally { await p.send('Page.close'); }
  });

  test('graph settings-only updates propagate and preserve conflicting previews', async () => {
    const first = await chrome.newPage(), second = await chrome.newPage();
    const setSelect = async (p: Page, label: string, value: string) => {
      await p.eval(`(() => { const el = document.querySelector(${JSON.stringify(`[aria-label="${label}"]`)}); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('change', {bubbles:true})); })()`);
    };
    const save = async (p: Page) => p.eval(`[...document.querySelectorAll('.graph-panel button')].find(b => b.textContent === 'Save shared settings').click()`);
    try {
      for (const p of [first, second]) {
        await p.goto(url());
        await p.waitFor(hasCard('Seed card'));
        await p.click('#view-graph');
      }
      await setSelect(second, 'Orientation', 'vertical');
      expect(await second.eval(`[...document.querySelectorAll('.graph-panel button')].find(b => b.textContent === 'Save shared settings').getClientRects().length > 0`)).toBe(true);
      await save(second);
      await first.waitFor(`document.querySelector('[aria-label="Orientation"]').value === 'vertical'`, 12000);
      await setSelect(first, 'Layout', 'loose');
      await setSelect(second, 'Orientation', 'horizontal');
      await save(second);
      await first.waitFor(`document.querySelector('.graph-panel [role="alert"]')?.textContent.includes('Shared settings changed')`, 12000);
      expect(await first.eval(`document.querySelector('.graph-panel [role="alert"]').getClientRects().length > 0`)).toBe(true);
      expect(await first.eval(`document.querySelector('[aria-label="Layout"]').value`)).toBe('loose');
      expect(await first.eval(`document.querySelector('[aria-label="Orientation"]').value`)).toBe('vertical');
      await first.eval(`[...document.querySelectorAll('.graph-panel button')].find(b => b.textContent === 'Reload shared settings').click()`);
      expect(await first.eval(`document.querySelector('[aria-label="Orientation"]').value`)).toBe('horizontal');
      expect(await first.eval(`document.querySelector('[aria-label="Layout"]').value`)).toBe('compact');
    } finally { await first.send('Page.close'); await second.send('Page.close'); }
  });

  test('keyboard activation of graph Edit opens the editor without toggling selection', async () => {
    const prerequisite = cliJson('create', 'Keyboard graph prerequisite');
    const item = cliJson('create', 'Keyboard graph item');
    cliJson('dependency-add', item.id, prerequisite.id);
    const p = await chrome.newPage();
    const node = `.graph-node[data-id="${item.id}"]`;
    try {
      await p.goto(url()); await p.waitFor(hasCard('Keyboard graph item')); await p.click('#view-graph');
      await p.focus(`${node} .graph-select`); await pressActivationKey(p, 'Enter');
      expect(await p.eval(`document.querySelector(${JSON.stringify(pressed(node))}).getAttribute('aria-pressed')`)).toBe('true');
      await p.focus(`[data-fk="${item.id}:graph-edit"]`);
      expect(await p.eval(`document.activeElement.textContent`)).toBe('Edit');
      await pressActivationKey(p, 'Enter');
      await p.waitFor(`document.querySelector('#editor').open`);
      expect(await p.eval(`document.querySelector('#ed-title').value`)).toBe('Keyboard graph item');
      await p.click('#ed-cancel');
      await p.waitFor(`!document.querySelector('#editor').open`);
      expect(await p.eval(`document.querySelector(${JSON.stringify(pressed(node))}).getAttribute('aria-pressed')`)).toBe('true');
    } finally { await p.send('Page.close'); }
  });

  test('graph node selection, Edit and Collapse are separate non-nested controls', async () => {
    const done = cliJson('create', 'Accessible done prerequisite');
    const item = cliJson('create', 'Accessible dependent');
    cliJson('dependency-add', item.id, done.id);
    cliJson('move', done.id, 'done');
    const p = await chrome.newPage();
    const node = `.graph-node[data-id="${done.id}"]`;
    try {
      await p.goto(url()); await p.waitFor(hasCard('Accessible dependent')); await p.click('#view-graph');
      await p.waitFor(`document.querySelector(${JSON.stringify(node)})`);
      await p.focus(`${node} .graph-select`); await pressActivationKey(p, ' ');
      expect(await p.eval(`document.querySelector(${JSON.stringify(pressed(node))}).getAttribute('aria-pressed')`)).toBe('true');
      expect(await p.eval(`document.querySelector(${JSON.stringify(node)}).classList.contains('collapsed')`)).toBe(false);
      const structure = await p.eval<{nodeRole: string | null; nodeTabindex: string | null; nested: number; names: string[]; selectLabel: string}>(`(() => {
        const n = document.querySelector(${JSON.stringify(node)});
        const controls = [...n.querySelectorAll('button')];
        return {
          nodeRole: n.getAttribute('role'), nodeTabindex: n.getAttribute('tabindex'),
          nested: n.querySelectorAll('[role="button"] button, button button, button [tabindex]').length,
          names: controls.map(b => b.getAttribute('aria-label') || b.textContent),
          selectLabel: n.querySelector('.graph-select').getAttribute('aria-label'),
        };
      })()`);
      expect(structure.nodeRole).toBe('group');
      expect(structure.nodeTabindex).toBeNull();
      expect(structure.nested).toBe(0);
      expect(structure.names).toEqual([structure.selectLabel, 'Edit', 'Collapse']);
      expect(structure.selectLabel).toContain('Accessible done prerequisite');
      await p.focus(`[data-fk="graph-collapse:${done.id}"]`); await pressActivationKey(p, 'Enter');
      expect(await p.eval(`document.querySelector(${JSON.stringify(node)}).classList.contains('collapsed')`)).toBe(true);
      expect(await p.eval(`document.querySelector(${JSON.stringify(pressed(node))}).getAttribute('aria-pressed')`)).toBe('true');
    } finally { await p.send('Page.close'); }
  });

  test('saving from the expanded graph editor returns focus to the graph Edit button', async () => {
    const parent = cliJson('create', 'Save focus prerequisite');
    const child = cliJson('create', 'Save focus card');
    cliJson('dependency-add', child.id, parent.id);
    const p = await chrome.newPage();
    try {
      await p.goto(url()); await p.waitFor(hasCard('Save focus card')); await p.click('#view-graph');
      await p.click('[data-graph-expand]');
      await p.click(`[data-fk="${child.id}:graph-edit"]`);
      await p.waitFor(`document.querySelector('#editor').open`);
      await p.set('#ed-title', 'Save focus renamed');
      await p.click('#ed-save');
      await p.waitFor(`!document.querySelector('#editor').open`, 10000);
      await p.waitFor(`document.querySelector('.graph-node[data-id="${child.id}"]').textContent.includes('Save focus renamed')`, 12000);
      expect(await p.eval(`document.activeElement.dataset.fk`)).toBe(`${child.id}:graph-edit`);
      expect(await p.eval(`document.querySelector('[aria-label="Expanded dependency graph"]').contains(document.activeElement)`)).toBe(true);
    } finally { await p.send('Page.close'); }
  });

  test('graph hover highlight is cleared when the hovered card disappears while polling', async () => {
    const parent = cliJson('create', 'Hover gone prerequisite');
    const hovered = cliJson('create', 'Hover gone dependent');
    const other = cliJson('create', 'Hover stays dependent');
    const anchor = cliJson('create', 'Hover stays prerequisite');
    cliJson('dependency-add', hovered.id, parent.id);
    cliJson('dependency-add', other.id, anchor.id);
    const p = await chrome.newPage();
    try {
      await p.goto(url()); await p.waitFor(hasCard('Hover gone dependent')); await p.click('#view-graph');
      await p.send('Input.dispatchMouseEvent', {type:'mouseMoved', x:1, y:1});
      await p.focus(`.graph-node[data-id="${hovered.id}"] .graph-select`);
      // Focusing a card dims everything outside its chain, so the unrelated card proves the hover is active.
      expect(await p.eval(`document.querySelector('.graph-node[data-id="${other.id}"]').classList.contains('dim')`)).toBe(true);
      cliJson('dependency-remove', hovered.id, parent.id);
      await p.waitFor(`!document.querySelector('.graph-node[data-id="${hovered.id}"]')`, 12000);
      // A stale hover on the vanished card would dim every remaining card and edge.
      expect(await p.eval(`document.querySelectorAll('.graph-node.dim, .graph-edge.dim').length`)).toBe(0);
    } finally { await p.send('Page.close'); }
  });

  test('loose layout aligns primary prerequisites and keeps long-field cards apart', async () => {
    cliJson('field-add', 'graph-note', '--type', 'text', '--name', 'Graph note');
    const first = cliJson('create', 'Loose first prerequisite');
    const primary = cliJson('create', 'Loose primary prerequisite');
    const shared = cliJson('create', 'Loose shared card', '--field', `graph-note=${'long value '.repeat(70)}`);
    cliJson('dependency-add', shared.id, primary.id);
    cliJson('dependency-add', shared.id, first.id);
    const p = await chrome.newPage();
    const node = (id: string) => `.graph-node[data-id="${id}"]`;
    try {
      await p.goto(url()); await p.waitFor(hasCard('Loose shared card')); await p.click('#view-graph');
      await p.eval(`(() => { const el = document.querySelector('[aria-label="Layout"]'); el.value = 'loose'; el.dispatchEvent(new Event('change', {bubbles:true})); })()`);
      await p.eval(`document.querySelector('.graph-panel details').open = true`);
      await p.eval(`[...document.querySelectorAll('.graph-panel label')].find(l => l.textContent.includes('Graph note')).querySelector('input').click()`);
      expect(await p.eval(`document.querySelector(${JSON.stringify(node(shared.id))}).textContent.includes('long value')`)).toBe(true);
      const result = await p.eval<{aligned: boolean; overlap: boolean}>(`(() => {
        const a = document.querySelector(${JSON.stringify(node(primary.id))}).getBoundingClientRect();
        const b = document.querySelector(${JSON.stringify(node(shared.id))}).getBoundingClientRect();
        const all = [...document.querySelectorAll('.graph-node')].filter(n => n !== document.querySelector(${JSON.stringify(node(shared.id))}));
        return {aligned: Math.abs(a.top - b.top) < 1, overlap: all.some(n => { const r = n.getBoundingClientRect(); return b.left < r.right && b.right > r.left && b.top < r.bottom && b.bottom > r.top; })};
      })()`);
      expect(result.aligned).toBe(true);
      expect(result.overlap).toBe(false);
    } finally { await p.send('Page.close'); }
  });

  /** Geometry of every graph card and edge in the unscaled canvas, plus any card content that spills out of its card. */
  const graphGeometry = `(() => {
    const nodes = [...document.querySelectorAll('.graph-node')].map(n => {
      const r = n.getBoundingClientRect();
      const spill = [...n.children].filter(c => !c.classList.contains('graph-select')).flatMap(c => [c, ...c.querySelectorAll('button')])
        .filter(c => { const cr = c.getBoundingClientRect(); return cr.bottom > r.bottom + .5 || cr.right > r.right + .5 || cr.left < r.left - .5; }).length;
      return {id: n.dataset.id, x: n.offsetLeft, y: n.offsetTop, w: n.offsetWidth, h: n.offsetHeight, spill, collapsed: n.classList.contains('collapsed')};
    });
    const edges = [...document.querySelectorAll('.graph-edge')].map(e => ({from: e.dataset.from, to: e.dataset.to, nums: e.getAttribute('d').match(/-?\\d+(\\.\\d+)?/g).map(Number)}));
    return {nodes, edges};
  })()`;
  type GraphGeometry = {nodes: {id: string; x: number; y: number; w: number; h: number; spill: number; collapsed: boolean}[]; edges: {from: string; to: string; nums: number[]}[]};
  const setGraph = (p: Page, label: string, value: string) => p.eval(`(() => { const el = document.querySelector('[aria-label="${label}"]'); el.value = '${value}'; el.dispatchEvent(new Event('change', {bubbles:true})); })()`);

  test('default graph cards are compact and grow one line per displayed field', async () => {
    cliJson('field-add', 'compact-a', '--type', 'text', '--name', 'Compact A');
    cliJson('field-add', 'compact-b', '--type', 'text', '--name', 'Compact B');
    const root1 = cliJson('create', 'Compact prerequisite');
    const filled = cliJson('create', 'Compact filled', '--field', 'compact-a=first value', '--field', 'compact-b=second value');
    const empty = cliJson('create', 'Compact empty');
    const wrapped = cliJson('create', 'Compact title that is certainly long enough to wrap onto a second line of the card');
    for (const item of [filled, empty, wrapped]) cliJson('dependency-add', item.id, root1.id);
    const p = await chrome.newPage();
    const geometry = async () => (await p.eval<GraphGeometry>(graphGeometry)).nodes;
    const find = (nodes: GraphGeometry['nodes'], id: string) => nodes.find(n => n.id === id)!;
    try {
      await p.goto(url()); await p.waitFor(hasCard('Compact filled')); await p.click('#view-graph');
      await p.waitFor(`document.querySelector('.graph-node[data-id="${filled.id}"]')`);
      const before = await geometry();
      // Default card: well below the former fixed 140px and no empty band under the footer.
      expect(find(before, empty.id).h).toBeLessThan(100);
      expect(find(before, wrapped.id).h).toBeGreaterThan(find(before, empty.id).h);   // a wrapped title earns a second line
      expect(await p.eval(`(() => { const n = document.querySelector('.graph-node[data-id="${empty.id}"]'); return n.getBoundingClientRect().bottom - n.querySelector('.graph-foot').getBoundingClientRect().bottom; })()`)).toBeLessThanOrEqual(10);
      expect(await p.eval(`document.querySelector('.graph-node[data-id="${wrapped.id}"] strong').getBoundingClientRect().height`)).toBeLessThanOrEqual(38);
      await p.eval(`document.querySelector('.graph-panel details').open = true`);
      for (const name of ['Compact A', 'Compact B']) await p.eval(`[...document.querySelectorAll('.graph-panel label')].find(l => l.textContent.includes('${name}')).querySelector('input').click()`);
      const after = await geometry();
      const growth = find(after, filled.id).h - find(before, filled.id).h;
      expect(growth).toBeGreaterThanOrEqual(28);   // two displayed values
      expect(growth).toBeLessThanOrEqual(44);
      expect(find(after, empty.id).h).toBe(find(before, empty.id).h);   // no value, no extra line
      for (const n of after) expect(n.spill).toBe(0);
    } finally { await p.send('Page.close'); }
  });

  for (const orientation of ['horizontal', 'vertical']) for (const layout of ['compact', 'loose']) {
    test(`graph keeps long content, edge anchors and spacing correct (${orientation}, ${layout})`, async () => {
      cli('field-add', 'geo-note', '--type', 'text', '--name', 'Geo note');
      const stem = `Geo ${orientation} ${layout}`;
      const top = cliJson('create', `${stem} prerequisite`);
      const tall = cliJson('create', `${stem} ${'unbroken'.repeat(30)}`, '--field', `geo-note=${'long field value '.repeat(40)}`);
      const plain = cliJson('create', `${stem} plain`);
      const merge = cliJson('create', `${stem} join`, '--field', 'geo-note=short');
      const done = cliJson('create', `${stem} finished`);
      for (const item of [tall, plain]) cliJson('dependency-add', item.id, top.id);
      cliJson('dependency-add', merge.id, tall.id); cliJson('dependency-add', merge.id, plain.id);
      cliJson('dependency-add', plain.id, done.id);
      cliJson('move', done.id, 'done');
      const p = await chrome.newPage();
      try {
        await p.goto(url()); await p.waitFor(hasCard(`${stem} join`)); await p.click('#view-graph');
        await p.waitFor(`document.querySelector('.graph-node[data-id="${merge.id}"]')`);
        await setGraph(p, 'Orientation', orientation === 'vertical' ? 'vertical' : 'horizontal');
        await setGraph(p, 'Layout', layout);
        await p.eval(`document.querySelector('.graph-panel details').open = true`);
        await p.eval(`[...document.querySelectorAll('.graph-panel label')].find(l => l.textContent.includes('Geo note')).querySelector('input').click()`);
        const {nodes, edges} = await p.eval<GraphGeometry>(graphGeometry);
        const byId = new Map(nodes.map(n => [n.id, n]));
        expect(byId.get(done.id)!.collapsed).toBe(true);
        expect(byId.get(tall.id)!.h).toBeGreaterThan(byId.get(plain.id)!.h);   // long field grows the card
        for (const n of nodes) { expect(n.w).toBe(240); expect(n.spill).toBe(0); }
        for (const [i, a] of nodes.entries()) for (const b of nodes.slice(i + 1)) {
          expect(a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y).toBe(false);
        }
        const linked = edges.filter(e => [top, tall, plain, merge, done].some(x => x.id === e.to));
        expect(linked.length).toBeGreaterThanOrEqual(5);
        for (const e of edges) {
          const from = byId.get(e.from)!, to = byId.get(e.to)!;
          const expected = orientation === 'vertical'
            ? [from.x + from.w / 2, from.y + from.h, to.x + to.w / 2, to.y]
            : [from.x + from.w, from.y + from.h / 2, to.x, to.y + to.h / 2];
          const d = e.nums;
          expect(Math.abs(d[0] - expected[0])).toBeLessThan(.5); expect(Math.abs(d[1] - expected[1])).toBeLessThan(.5);
          expect(Math.abs(d.at(-2)! - expected[2])).toBeLessThan(.5); expect(Math.abs(d.at(-1)! - expected[3])).toBeLessThan(.5);
        }
        // The canvas is sized to its cards: nothing is cut off or floats in a large empty frame.
        const extent = await p.eval<{w: number; h: number; right: number; bottom: number}>(`(() => { const s = document.querySelector('.graph-space'); const n = [...document.querySelectorAll('.graph-node')]; return {w: s.offsetWidth, h: s.offsetHeight, right: Math.max(...n.map(x => x.offsetLeft + x.offsetWidth)), bottom: Math.max(...n.map(x => x.offsetTop + x.offsetHeight))}; })()`);
        expect(extent.w - extent.right).toBeLessThanOrEqual(21);
        expect(extent.h - extent.bottom).toBeLessThanOrEqual(21);
      } finally { await p.send('Page.close'); }
    });
  }

  test('graph retains scroll through live updates and restores focus after expansion', async () => {
    const chain = Array.from({length: 9}, (_, i) => cliJson('create', `Scroll graph ${i}`));
    for (let i = 1; i < chain.length; i++) cliJson('dependency-add', chain[i].id, chain[i - 1].id);
    const p = await chrome.newPage();
    try {
      await p.goto(url()); await p.waitFor(hasCard('Scroll graph 8')); await p.click('#view-graph');
      await p.waitFor(`document.querySelector('.graph-node[data-id="${chain[8].id}"]')`);
      await p.eval(`document.querySelector('.graph-viewport').scrollLeft = 500`);
      await p.waitFor(`document.querySelector('.graph-viewport').scrollLeft > 100`);
      cliJson('edit', chain[8].id, '--title', 'Scroll graph updated');
      await p.waitFor(`document.querySelector('.graph-node[data-id="${chain[8].id}"]').textContent.includes('Scroll graph updated')`, 12000);
      expect(await p.eval(`document.querySelector('.graph-viewport').scrollLeft`)).toBeGreaterThan(100);
      await p.click('[data-graph-expand]');
      await p.waitFor(`document.querySelector('[role="dialog"][aria-label="Expanded dependency graph"]')`);
      expect(await p.eval(`document.querySelector('[role="dialog"]').contains(document.activeElement)`)).toBe(true);
      await p.key('Escape');
      expect(await p.eval(`document.activeElement.matches('[data-graph-expand]')`)).toBe(true);
    } finally { await p.send('Page.close'); }
  });

  test('collapsed graph cards expose status and can be reopened while selected', async () => {
    const title = 'Collapsed title '.repeat(14);
    const done = cliJson('create', title);
    const dependent = cliJson('create', 'Collapsed card dependent');
    cliJson('dependency-add', dependent.id, done.id);
    cliJson('move', done.id, 'done');
    const p = await chrome.newPage();
    const node = `.graph-node[data-id="${done.id}"]`;
    try {
      await p.goto(url()); await p.waitFor(hasCard('Collapsed card dependent')); await p.click('#view-graph');
      await p.waitFor(`document.querySelector(${JSON.stringify(node)})`);
      expect(await p.eval(`(() => { const n = document.querySelector(${JSON.stringify(node)}), m = n.querySelector('.graph-meta'); return m.textContent.includes('Done') && m.getBoundingClientRect().bottom <= n.getBoundingClientRect().bottom; })()`)).toBe(true);
      await p.eval(`document.querySelector(${JSON.stringify(node)}).click()`);
      expect(await p.eval(`document.querySelector(${JSON.stringify(pressed(node))}).getAttribute('aria-pressed')`)).toBe('true');
      await p.eval(`[...document.querySelectorAll(${JSON.stringify(node + ' button')})].find(b => b.textContent === 'Collapse').click()`);
      expect(await p.eval(`document.querySelector(${JSON.stringify(node)}).classList.contains('collapsed')`)).toBe(true);
      await p.eval(`document.querySelector(${JSON.stringify(node)}).click()`);
      expect(await p.eval(`document.querySelector(${JSON.stringify(node)}).classList.contains('collapsed')`)).toBe(false);
      expect(await p.eval(`document.querySelector(${JSON.stringify(pressed(node))}).getAttribute('aria-pressed')`)).toBe('true');
    } finally { await p.send('Page.close'); }
  });

  test('loose layout places sibling branches in adjacent lanes', async () => {
    const roots = Array.from({length: 3}, (_, i) => cliJson('create', `Adjacent root ${i}`)).sort((a, b) => a.id.localeCompare(b.id));
    const siblings = [cliJson('create', 'Adjacent sibling A'), cliJson('create', 'Adjacent sibling B')];
    for (const sibling of siblings) cliJson('dependency-add', sibling.id, roots[0].id);
    for (let i = 1; i < roots.length; i++) {
      const item = cliJson('create', `Adjacent unrelated ${i}`);
      cliJson('dependency-add', item.id, roots[i].id);
    }
    const p = await chrome.newPage();
    try {
      await p.goto(url()); await p.waitFor(hasCard('Adjacent sibling A')); await p.click('#view-graph');
      await p.eval(`(() => { const el = document.querySelector('[aria-label="Layout"]'); el.value = 'loose'; el.dispatchEvent(new Event('change', {bubbles:true})); })()`);
      const gap = await p.eval<number>(`(() => { const a = document.querySelector('.graph-node[data-id="${siblings[0].id}"]').getBoundingClientRect(); const b = document.querySelector('.graph-node[data-id="${siblings[1].id}"]').getBoundingClientRect(); return Math.abs(a.top - b.top) - Math.max(a.height, b.height); })()`);
      expect(gap).toBeLessThanOrEqual(45);
    } finally { await p.send('Page.close'); }
  });

  test('dragging the graph canvas preserves a pinned selection', async () => {
    const parent = cliJson('create', 'Drag graph prerequisite');
    const child = cliJson('create', 'Drag graph selected');
    cliJson('dependency-add', child.id, parent.id);
    const p = await chrome.newPage();
    const node = `.graph-node[data-id="${child.id}"]`;
    try {
      await p.goto(url()); await p.waitFor(hasCard('Drag graph selected')); await p.click('#view-graph');
      await p.eval(`document.querySelector(${JSON.stringify(node)}).click()`);
      const point = await p.eval<{x: number; y: number}>(`(() => { const r = document.querySelector('.graph-viewport').getBoundingClientRect(); return {x:r.left+30,y:r.bottom-20}; })()`);
      expect(await p.eval(`!document.elementFromPoint(${point.x}, ${point.y})?.closest('.graph-node')`)).toBe(true);
      await p.send('Input.dispatchMouseEvent', {type:'mouseMoved', x:point.x, y:point.y});
      await p.send('Input.dispatchMouseEvent', {type:'mousePressed', x:point.x, y:point.y, button:'left', buttons:1, clickCount:1});
      await p.send('Input.dispatchMouseEvent', {type:'mouseMoved', x:point.x+65, y:point.y, button:'left', buttons:1});
      await p.send('Input.dispatchMouseEvent', {type:'mouseReleased', x:point.x+65, y:point.y, button:'left', clickCount:1});
      expect(await p.eval(`document.querySelector(${JSON.stringify(pressed(node))}).getAttribute('aria-pressed')`)).toBe('true');
    } finally { await p.send('Page.close'); }
  });

  test('expanded graph opens the card editor with the mouse and restores focus', async () => {
    const parent = cliJson('create', 'Expanded editor prerequisite');
    const child = cliJson('create', 'Expanded editor card');
    cliJson('dependency-add', child.id, parent.id);
    const p = await chrome.newPage();
    const node = `.graph-node[data-id="${child.id}"]`;
    try {
      await p.goto(url()); await p.waitFor(hasCard('Expanded editor card')); await p.click('#view-graph');
      await p.click('[data-graph-expand]');
      await p.click(`[data-fk="${child.id}:graph-edit"]`);
      await p.waitFor(`document.querySelector('#editor').open`);
      expect(await p.eval(`document.querySelector('#ed-title').value`)).toBe('Expanded editor card');
      expect(await p.eval(`document.querySelector('#editor').contains(document.activeElement)`)).toBe(true);
      await p.click('#ed-cancel');
      await p.waitFor(`!document.querySelector('#editor').open`);
      expect(await p.eval(`document.querySelector('[aria-label="Expanded dependency graph"]').contains(document.activeElement)`)).toBe(true);
    } finally { await p.send('Page.close'); }
  });

  test('expanded graph retains control focus after preview and live polling', async () => {
    const parent = cliJson('create', 'Focus graph prerequisite');
    const child = cliJson('create', 'Focus graph card');
    cliJson('dependency-add', child.id, parent.id);
    const p = await chrome.newPage();
    try {
      await p.goto(url()); await p.waitFor(hasCard('Focus graph card')); await p.click('#view-graph');
      await p.click('[data-graph-expand]');
      await p.focus('[aria-label="Orientation"]');
      await p.eval(`(() => { const el = document.activeElement; el.value = 'vertical'; el.dispatchEvent(new Event('change', {bubbles:true})); })()`);
      expect(await p.eval(`document.activeElement.getAttribute('aria-label')`)).toBe('Orientation');
      cliJson('edit', child.id, '--title', 'Focus graph updated');
      await p.waitFor(`document.querySelector('.graph-node[data-id="${child.id}"]').textContent.includes('Focus graph updated')`, 12000);
      expect(await p.eval(`document.activeElement.getAttribute('aria-label')`)).toBe('Orientation');
      expect(await p.eval(`document.querySelector('[aria-label="Expanded dependency graph"]').contains(document.activeElement)`)).toBe(true);
    } finally { await p.send('Page.close'); }
  });

  test('zooming out after fitting a large graph never increases its scale', async () => {
    const chain = Array.from({length: 26}, (_, i) => cliJson('create', `Fit bounds ${i}`));
    for (let i = 1; i < chain.length; i++) cliJson('dependency-add', chain[i].id, chain[i - 1].id);
    const p = await chrome.newPage();
    try {
      await p.goto(url()); await p.waitFor(hasCard('Fit bounds 25')); await p.click('#view-graph');
      const clickButton = (text: string) => p.eval(`[...document.querySelectorAll('.graph-tools button')].find(b => b.textContent === ${JSON.stringify(text)}).click()`);
      await clickButton('Fit to view');
      const fitted = await p.eval<number>(`new DOMMatrix(getComputedStyle(document.querySelector('.graph-space')).transform).a`);
      expect(fitted).toBeLessThan(.2);
      await clickButton('Zoom out');
      const after = await p.eval<number>(`new DOMMatrix(getComputedStyle(document.querySelector('.graph-space')).transform).a`);
      expect(after).toBeLessThanOrEqual(fitted);
    } finally {
      await p.send('Page.close');
      for (const item of chain) rmSync(join(root, '.agentboard', 'items', item.id + '.json'), {force:true});
    }
  });

  test('loose layout reserves primary lanes when earlier branches have many siblings', async () => {
    const roots = [cliJson('create', 'Lane root A'), cliJson('create', 'Lane root B')].sort((a, b) => a.id.localeCompare(b.id));
    const later = cliJson('create', 'Lane later dependent');
    cliJson('dependency-add', later.id, roots[1].id);
    const siblings = [];
    for (let i = 0; i < 20; i++) {
      const sibling = cliJson('create', `Lane earlier sibling ${i}`);
      siblings.push(sibling);
      cliJson('dependency-add', sibling.id, roots[0].id);
    }
    const p = await chrome.newPage();
    try {
      await p.goto(url()); await p.waitFor(hasCard('Lane later dependent')); await p.click('#view-graph');
      await p.eval(`(() => { const el = document.querySelector('[aria-label="Layout"]'); el.value = 'loose'; el.dispatchEvent(new Event('change', {bubbles:true})); })()`);
      expect(await p.eval(`(() => { const a = document.querySelector('.graph-node[data-id="${roots[1].id}"]').getBoundingClientRect(); const b = document.querySelector('.graph-node[data-id="${later.id}"]').getBoundingClientRect(); return Math.abs(a.top - b.top) < 1; })()`)).toBe(true);
    } finally {
      await p.send('Page.close');
      for (const item of [...roots, later, ...siblings]) rmSync(join(root, '.agentboard', 'items', item.id + '.json'), {force:true});
    }
  });

  test('first Next match navigates to the first search result', async () => {
    const chain = Array.from({length: 12}, (_, i) => cliJson('create', i === 4 || i === 8 ? `Find target ${i}` : `Find path ${i}`));
    for (let i = 1; i < chain.length; i++) cliJson('dependency-add', chain[i].id, chain[i - 1].id);
    const matches = [chain[4].id, chain[8].id].sort();
    const p = await chrome.newPage();
    try {
      await p.goto(url()); await p.waitFor(hasCard('Find target 8')); await p.click('#view-graph');
      await p.set('[aria-label="Search graph"]', 'Find target');
      await p.eval(`[...document.querySelectorAll('.graph-tools button')].find(b => b.textContent === 'Next match').click()`);
      const reachedFirst = await p.eval<boolean>(`(() => { const v = document.querySelector('.graph-viewport'); const n = document.querySelector('.graph-node[data-id="${matches[0]}"]'); const expected = Math.max(0, Math.min(v.scrollWidth - v.clientWidth, n.offsetLeft - v.clientWidth / 2)); return Math.abs(v.scrollLeft - expected) < 3; })()`);
      expect(reachedFirst).toBe(true);
    } finally { await p.send('Page.close'); }
  });

  test('capture representative dependency graph screenshots when requested', async () => {
    if (!SHOTS) return;
    const titles = ['Project discovery', 'Agree on requirements', 'Design the interface', 'Implement the service', 'Build the dashboard', 'Review and release'];
    const cards = titles.map(title => cliJson('create', title));
    for (const [child, parent] of [[1,0], [2,1], [3,1], [4,2], [4,3], [5,4]]) cliJson('dependency-add', cards[child].id, cards[parent].id);
    cliJson('move', cards[0].id, 'done');
    const p = await chrome.newPage();
    try {
      await p.resize(1400, 900); await p.goto(url()); await p.waitFor(hasCard('Review and release')); await p.click('#view-graph');
      await p.waitFor(`document.querySelector('.graph-node[data-id="${cards[4].id}"]')`);
      await p.eval(`document.querySelector('.graph-node[data-id="${cards[4].id}"]').click()`);
      mkdirSync(SHOTS, {recursive:true});
      await p.click('[data-graph-expand]');
      for (const layout of ['compact', 'loose']) for (const orientation of ['horizontal', 'vertical']) {
        await p.eval(`(() => { const el = document.querySelector('[aria-label="Layout"]'); el.value = ${JSON.stringify(layout)}; el.dispatchEvent(new Event('change', {bubbles:true})); })()`);
        await p.eval(`(() => { const el = document.querySelector('[aria-label="Orientation"]'); el.value = ${JSON.stringify(orientation)}; el.dispatchEvent(new Event('change', {bubbles:true})); })()`);
        await p.eval(`[...document.querySelectorAll('.graph-tools button')].find(b => b.textContent === 'Fit to view').click()`);
        await p.screenshot(join(SHOTS, `graph-${layout}-${orientation}.png`));
      }
    } finally { await p.send('Page.close'); }
  });

  test('evidence conflict refreshes issue and keeps draft for retry', async () => {
    const issue = cliJson('issue-create', 'Evidence conflict test');
    const p = await chrome.newPage();
    try {
      await p.goto(url());
      await p.waitFor(hasCard('Seed card'));
      await p.click('#view-issues');
      await p.waitFor(`document.body.innerText.includes('Evidence conflict test')`);
      await p.eval(`[...document.querySelectorAll('.card')].find(c => c.textContent.includes('Evidence conflict test')).querySelector('button').click()`);
      await p.set('dialog[open] textarea[name=evidence]', 'My retained evidence');
      cliJson('issue-evidence', issue.id, 'Concurrent evidence');
      await p.click('dialog[open] button[type=submit]');
      await p.waitFor(`document.querySelector('dialog[open] [role=alert]').textContent.includes('save again')`);
      expect(await p.eval(`document.querySelector('dialog[open] textarea[name=evidence]').value`)).toBe('My retained evidence');
      await p.click('dialog[open] button[type=submit]');
      await p.waitFor(`!document.querySelector('dialog[open]')`);
      expect(cliJson('issue-show', issue.id).evidence).toEqual(['Concurrent evidence', 'My retained evidence']);
    } finally { await p.send('Page.close'); }
  });
  test('issue sync failure reloads saved card and preserves unsent thread draft', async () => {
    const item = cliJson('create', 'Issue sync test');
    const p = await chrome.newPage();
    try {
      await p.send('Page.addScriptToEvaluateOnNewDocument', {source:`(() => { const original = fetch; window.fetch = async (...args) => { const response = await original(...args); if (String(args[0]).includes('api/items/${item.id}') && args[1]?.method === 'PATCH' && response.ok) return new Response(JSON.stringify({code:'issue_sync_failed',itemId:'${item.id}',error:'Card saved; reload and reapply its status after repair.'}), {status:500,headers:{'Content-Type':'application/json'}}); return response; }; })()`});
      await p.goto(url());
      await p.waitFor(hasCard('Issue sync test'));
      await p.click('.card-title[title="Issue sync test"]');
      await p.set('#ed-title', 'Saved despite sync failure');
      await p.set('#thread-body', 'Unsent thread draft');
      await p.click('#ed-save');
      await p.waitFor(`document.body.innerText.includes('Card saved; reload and reapply its status after repair.')`);
      await p.waitFor(hasCard('Saved despite sync failure'));
      await p.click('.card-title[title="Saved despite sync failure"]');
      expect(await p.eval(`document.querySelector('#thread-body').value`)).toBe('Unsent thread draft');
      expect(await p.eval(`document.querySelector('#ed-title').value`)).toBe('Saved despite sync failure');
      await p.click('#ed-cancel');
      await p.click('#cf-form button[value=ok]');
      await p.waitFor(`!document.querySelector('#editor').open`);
    } finally { await p.send('Page.close'); }
  });
  test('malformed issue is reported while the work board remains usable', async () => {
    const issuePage = await chrome.newPage();
    const issues = join(root, '.agentboard', 'issues');
    mkdirSync(issues, {recursive:true});
    const damaged = join(issues, 'IS-0123456789AB.json');
    writeFileSync(damaged, '{broken');
    try {
      await issuePage.goto(url());
      await issuePage.waitFor(hasCard('Seed card'));
      await issuePage.waitFor(`document.body.innerText.includes('Issue tracker could not be loaded')`);
      await issuePage.click('#view-issues');
      expect(await issuePage.eval(`document.body.innerText.includes('Issues unavailable')`)).toBe(true);
      expect(await issuePage.eval(`!document.body.innerText.includes('+ Submit issue')`)).toBe(true);
      await issuePage.click('#view-board');
      await issuePage.click('.card-title[title="Seed card"]');
      expect(await issuePage.eval(`document.querySelector('#editor').open`)).toBe(true);
    } finally { await issuePage.send('Page.close'); rmSync(damaged, {force:true}); }
  });
  test('without a token it shows launch instructions and makes no API calls', async () => {
    page.requests.length = 0;
    await page.goto(`${base}/`);
    await page.waitFor(`document.body.innerText.includes('Connect AgentBoard to a project')`);
    expect(await page.eval(`document.body.innerText.includes('agentboard.ts --root /path/to/project serve')`)).toBe(true);
    expect(page.requests.filter(r => r.url.includes('/api/')).length).toBe(0);
    await shot('01-launch');
  });

  test('with a token it renders configured columns and cards; token is only in the Authorization header', async () => {
    page.requests.length = 0;
    await page.goto(url());
    await page.waitFor(hasCard('Seed card'));
    const cols = await page.eval<string[]>(`[...document.querySelectorAll('.col')].map(c => c.dataset.col)`);
    expect(cols).toEqual(['backlog', 'needs-grilling', 'todo', 'in-progress', 'blocked', 'done']);
    const card = await page.eval<Json>(`(() => { const a = document.querySelector('.card'); return {id: a.querySelector('.id').textContent, prio: a.querySelector('.prio').textContent, labels: [...a.querySelectorAll('.label')].map(x => x.textContent), crit: a.querySelector('.crit').textContent.trim(), assignee: a.querySelector('.assignee').textContent}; })()`);
    expect(card.id).toMatch(/^AB-[0-9A-F]{12}$/);
    expect(card.prio).toBe('high'); expect(card.labels).toEqual(['seed']); expect(card.crit).toContain('0/2'); expect(card.assignee).toBe('Unassigned');
    const api = page.requests.filter(r => r.url.includes('/api/'));
    expect(api.length).toBeGreaterThan(0);
    for (const r of api) {
      expect(r.url.startsWith(base + '/api/')).toBe(true);                 // relative → same origin
      expect(r.headers.Authorization ?? r.headers.authorization).toBe('Bearer ' + token);
      expect(r.url).not.toContain(token);                                   // never in a URL
    }
    expect(page.requests.every(r => r.url.startsWith(base) || r.url.startsWith('about:') || r.url.startsWith('data:'))).toBe(true);
    expect(await page.eval(`document.documentElement.outerHTML.includes(${JSON.stringify(token)})`)).toBe(false);
    expect(await page.eval(`document.querySelector('#conn').dataset.state`)).toBe('ok');
    await shot('02-board-desktop');
  });

  test('view controls hide correctly and expose the active view', async () => {
    await page.goto(url());
    await page.waitFor(hasCard('Seed card'));
    expect(await page.eval(`getComputedStyle(document.querySelector('#new-feature')).display`)).toBe('none');
    expect(await page.eval(`getComputedStyle(document.querySelector('#toolbar')).display`)).not.toBe('none');
    await page.focus('#view-features');
    await page.key(' ');
    await page.waitFor(`document.querySelector('#view-features').getAttribute('aria-pressed') === 'true'`);
    expect(await page.eval(`getComputedStyle(document.querySelector('#toolbar')).display`)).toBe('none');
    expect(await page.eval(`getComputedStyle(document.querySelector('#new-feature')).display`)).not.toBe('none');
    expect(await page.eval(`getComputedStyle(document.querySelector('#view-features')).backgroundColor !== getComputedStyle(document.querySelector('#view-board')).backgroundColor`)).toBe(true);
    await page.key('/');
    expect(await page.eval(`document.activeElement.id`)).not.toBe('q');
    await page.offline(true);
    try {
      await page.eval(`window.dispatchEvent(new Event('focus'))`);
      await page.waitFor(`document.querySelector('#conn').dataset.state === 'error'`);
      expect(await page.eval(`getComputedStyle(document.querySelector('#toolbar')).display`)).toBe('none');
    } finally {
      await page.offline(false);
      await page.eval(`window.dispatchEvent(new Event('online'))`);
      await page.waitFor(`document.querySelector('#conn').dataset.state === 'ok'`);
    }
    await page.click('#view-board');
  });

  test('No feature includes dangling links and resets an unavailable selection', async () => {
    const feature = cliJson('feature-create', 'Filter feature');
    const card = cliJson('create', 'Dangling filter card', '--feature', feature.id);
    try {
      await page.goto(url());
      await page.waitFor(hasCard('Dangling filter card'));
      await page.eval(`document.querySelector('#f-feature').value = ${JSON.stringify(feature.id)}; document.querySelector('#f-feature').dispatchEvent(new Event('change', {bubbles:true}))`);
      cliJson('feature-edit', feature.id, '--archive');
      await page.waitFor(`document.querySelector('#f-feature').value === '' && document.querySelector('#toasts').textContent.includes('no longer available')`);
      await page.eval(`document.querySelector('#f-feature').value = 'none'; document.querySelector('#f-feature').dispatchEvent(new Event('change', {bubbles:true}))`);
      expect(await page.eval(hasCard('Dangling filter card'))).toBe(true);
      expect(await page.eval(`document.querySelector(${JSON.stringify(cardSel(card.id))}).textContent`)).toContain('Feature unavailable');
      expect(await page.eval(`document.querySelector(${JSON.stringify(cardSel(card.id) + ' .badge.bad')}).textContent`)).toBe('Feature unavailable');
      expect(await page.eval(`document.querySelector(${JSON.stringify(cardSel(card.id) + ' .badge.bad')}).getAttribute('aria-label')`)).toContain(feature.id);
      await page.resize(390, 900);
      expect(await page.eval(`document.documentElement.scrollWidth <= innerWidth`)).toBe(true);
      await page.click('#f-clear');
      expect(await page.eval(`document.querySelector('#f-feature').value`)).toBe('');
    } finally {
      await page.resize(1400, 900);
      rmSync(join(root, '.agentboard/items', card.id + '.json'), {force:true});
      rmSync(join(root, '.agentboard/features', feature.id + '.json'), {force:true});
    }
  });

  test('removed selected feature resets filter and shown counts', async () => {
    const feature = cliJson('feature-create', 'Removed filter');
    const card = cliJson('create', 'Removed filter card', '--feature', feature.id);
    try {
      await page.goto(base + '/?removed-filter#token=' + token);
      await page.waitFor(hasCard('Removed filter card'));
      const total = items().filter(i => !i.archived).length;
      expect(await page.eval(`document.querySelector('#summary').textContent`)).toContain(`${total} shown`);
      await page.eval(`document.querySelector('#f-feature').value = ${JSON.stringify(feature.id)}; document.querySelector('#f-feature').dispatchEvent(new Event('change', {bubbles:true}))`);
      expect(await page.eval(`document.querySelector('#summary').textContent`)).toContain('1 shown');
      rmSync(join(root, '.agentboard/features', feature.id + '.json'));
      await page.waitFor(`document.querySelector('#f-feature').value === '' && document.querySelector('#toasts').textContent.includes('no longer available')`);
      expect(await page.eval(`document.querySelector('#summary').textContent`)).toContain(`${total} shown`);
      await page.eval(`document.querySelector('#f-feature').value = 'none'; document.querySelector('#f-feature').dispatchEvent(new Event('change', {bubbles:true}))`);
      expect(await page.eval(hasCard('Removed filter card'))).toBe(true);
      const filtered = await page.eval<number>(`document.querySelectorAll('.card[data-id^="AB-"]').length`);
      expect(await page.eval(`document.querySelector('#summary').textContent`)).toContain(`${filtered} shown`);
      await page.click('#f-clear');
      expect(await page.eval(`document.querySelector('#summary').textContent`)).toContain(`${total} shown`);
    } finally {
      rmSync(join(root, '.agentboard/items', card.id + '.json'), {force:true});
      rmSync(join(root, '.agentboard/features', feature.id + '.json'), {force:true});
    }
  });

  test('native feature drops handle moves, deferred polling, conflicts and busy writes', async () => {
    const feature = cliJson('feature-create', 'Drag feature');
    let off = () => {};
    let dragData: any = null;
    const start = async () => {
      dragData = null;
      const src = await page.eval<{x:number; y:number}>(`(() => { const r = document.querySelector(${JSON.stringify(cardSel(feature.id) + ' .id')}).getBoundingClientRect(); return {x:r.x + 4, y:r.y + r.height / 2}; })()`);
      await page.send('Input.dispatchMouseEvent', {type:'mouseMoved', ...src});
      await page.send('Input.dispatchMouseEvent', {type:'mousePressed', ...src, button:'left', buttons:1, clickCount:1});
      for (let i = 1; i <= 10 && !dragData; i++) {
        await page.send('Input.dispatchMouseEvent', {type:'mouseMoved', x:src.x + i * 6, y:src.y + i * 4, button:'left', buttons:1});
        await Bun.sleep(30);
      }
      const end = Date.now() + 3000;
      while (!dragData && Date.now() < end) await Bun.sleep(30);
      expect(dragData).not.toBeNull();
    };
    const drop = async (column: string) => {
      const dst = await page.eval<{x:number; y:number}>(`(() => { const r = document.querySelector('.col[data-col="${column}"] .col-head').getBoundingClientRect(); return {x:r.x + 40, y:r.bottom + 20}; })()`);
      for (const type of ['dragEnter', 'dragOver', 'drop']) await page.send('Input.dispatchDragEvent', {type, ...dst, data:dragData});
      await page.send('Input.dispatchMouseEvent', {type:'mouseReleased', ...dst, button:'left', clickCount:1});
    };
    try {
      await page.send('Page.addScriptToEvaluateOnNewDocument', {source:`(() => { const original = fetch; window.fetch = async (...args) => { const response = await original(...args); if (String(args[0]).includes('api/board')) window.__lastBoard = await response.clone().json(); return response; }; })()`});
      await page.goto(base + '/?feature-drag#token=' + token);
      await page.waitFor(hasCard('Seed card'));
      await page.click('#view-features');
      await page.waitFor(`!!document.querySelector(${JSON.stringify(cardSel(feature.id))})`);
      await page.send('Input.setInterceptDrags', {enabled:true});
      off = chrome.on(m => { if (m.sessionId === page.sid && m.method === 'Input.dragIntercepted') dragData = m.params.data; });
      await start();
      await drop('active');
      await page.waitFor(`${colOf('Drag feature')} === 'active'`);
      expect(cliJson('feature-show', feature.id).revision).toBe(2);
      await start();
      cliJson('feature-edit', feature.id, '--title', 'Renamed during drag');
      await page.waitFor(`window.__lastBoard.features.some(f => f.id === ${JSON.stringify(feature.id)} && f.title === 'Renamed during drag')`);
      await drop('active');
      await page.waitFor(hasCard('Renamed during drag'), 3000);
      await page.eval(`document.querySelector(${JSON.stringify(cardSel(feature.id) + ' select')}).value = 'done'; document.querySelector(${JSON.stringify(cardSel(feature.id) + ' select')}).dispatchEvent(new Event('change', {bubbles:true}))`);
      await page.waitFor(`${colOf('Renamed during drag')} === 'done'`);
      expect(cliJson('feature-show', feature.id).revision).toBe(4);
      await start();
      cliJson('feature-edit', feature.id, '--description', 'Concurrent change');
      await drop('planned');
      await page.waitFor(`document.querySelector('#toasts').textContent.includes('changed')`);
      expect(cliJson('feature-show', feature.id).status).toBe('done');
      expect(cliJson('feature-show', feature.id).description).toBe('Concurrent change');
      await page.waitFor(`window.__lastBoard.features.some(f => f.id === ${JSON.stringify(feature.id)} && f.description === 'Concurrent change')`);
      await start();
      await page.send('Fetch.enable', {patterns:[{urlPattern:'*/api/features/*', requestStage:'Request'}]});
      await page.eval(`document.querySelector(${JSON.stringify(cardSel(feature.id) + ' select')}).value = 'active'; document.querySelector(${JSON.stringify(cardSel(feature.id) + ' select')}).dispatchEvent(new Event('change', {bubbles:true}))`);
      await page.waitFor(`document.querySelector('#board').getAttribute('aria-busy') === 'true'`);
      expect(await page.eval(`document.querySelector(${JSON.stringify(cardSel(feature.id))}).draggable`)).toBe(false);
      await drop('planned');
      await page.waitFor(`document.querySelector('#toasts').textContent.includes('save is in progress')`);
      expect(cliJson('feature-show', feature.id).status).toBe('done');
    } finally {
      await page.send('Fetch.disable');
      off();
      await page.send('Input.setInterceptDrags', {enabled:false});
      rmSync(join(root, '.agentboard/features', feature.id + '.json'), {force:true});
      await page.click('#view-board');
    }
  });

  test('feature select racing a poll preserves an external edit and recovers controls', async () => {
    const feature = cliJson('feature-create', 'Select race');
    let held = '';
    const off = chrome.on(m => { if (m.sessionId === page.sid && m.method === 'Fetch.requestPaused') held = m.params.requestId; });
    try {
      await page.goto(base + '/?feature-select-race#token=' + token);
      await page.waitFor(hasCard('Seed card'));
      await page.click('#view-features');
      await page.send('Fetch.enable', {patterns:[{urlPattern:'*/api/board', requestStage:'Response'}]});
      await page.eval(`window.dispatchEvent(new Event('focus'))`);
      const deadline = Date.now() + 5000;
      while (!held && Date.now() < deadline) await Bun.sleep(25);
      expect(held).not.toBe('');
      cliJson('feature-edit', feature.id, '--description', 'External wins');
      await page.eval(`document.querySelector(${JSON.stringify(cardSel(feature.id) + ' select')}).value = 'active'; document.querySelector(${JSON.stringify(cardSel(feature.id) + ' select')}).dispatchEvent(new Event('change', {bubbles:true}))`);
      await page.waitFor(`document.querySelector('#toasts').textContent.includes('changed')`);
      await page.send('Fetch.continueRequest', {requestId:held});
      held = '';
      await page.send('Fetch.disable');
      await page.waitFor(`document.querySelector(${JSON.stringify(cardSel(feature.id) + ' select')}) && !document.querySelector(${JSON.stringify(cardSel(feature.id) + ' select')}).disabled`);
      expect(cliJson('feature-show', feature.id).description).toBe('External wins');
      expect(cliJson('feature-show', feature.id).status).toBe('planned');
      await page.click(`${cardSel(feature.id)} .card-title`);
      expect(await page.eval(`document.querySelector('#feature-description').value`)).toBe('External wins');
      await page.eval(`document.querySelector('#feature-editor').close()`);
      await page.eval(`document.querySelector(${JSON.stringify(cardSel(feature.id) + ' select')}).value = 'active'; document.querySelector(${JSON.stringify(cardSel(feature.id) + ' select')}).dispatchEvent(new Event('change', {bubbles:true}))`);
      await page.waitFor(`${colOf('Select race')} === 'active'`);
      const result = cliJson('feature-show', feature.id);
      expect(result.revision).toBe(3);
      expect(result.description).toBe('External wins');
    } finally {
      if (held) await page.send('Fetch.continueRequest', {requestId:held});
      await page.send('Fetch.disable');
      off();
      rmSync(join(root, '.agentboard/features', feature.id + '.json'), {force:true});
    }
  });

  test('feature draft survives polls and board draft survives view changes', async () => {
    const feature = cliJson('feature-create', 'Polling feature');
    const card = cliJson('create', 'Polling feature card');
    try {
      await page.send('Page.addScriptToEvaluateOnNewDocument', {source:`(() => { const original = fetch; window.fetch = async (...args) => { const response = await original(...args); if (String(args[0]).includes('api/board')) window.__lastBoard = await response.clone().json(); return response; }; })()`});
      await page.goto(base + '/?poll-draft#token=' + token);
      await page.waitFor(hasCard('Polling feature card'));
      await openCard('Polling feature card');
      await page.set('#ed-title', 'Unsent card draft');
      await page.eval(`document.querySelector('#editor').close()`);
      await page.click('#view-features');
      await page.click(`${cardSel(feature.id)} .card-title`);
      await page.set('#feature-title', 'Feature draft title');
      await page.set('#feature-description', 'Feature draft description');
      await page.eval(`document.querySelector('#feature-description').setSelectionRange(4, 4)`);
      cliJson('edit', card.id, '--notes', 'External card change');
      cliJson('feature-edit', feature.id, '--description', 'External feature change');
      await page.waitFor(`window.__lastBoard && window.__lastBoard.features.some(f => f.id === ${JSON.stringify(feature.id)} && f.description === 'External feature change')`);
      expect(await page.eval(`document.querySelector('#feature-title').value`)).toBe('Feature draft title');
      expect(await page.eval(`document.querySelector('#feature-description').value`)).toBe('Feature draft description');
      expect(await page.eval(`document.activeElement.id`)).toBe('feature-description');
      expect(await page.eval(`document.querySelector('#feature-description').selectionStart`)).toBe(4);
      await page.eval(`document.querySelector('#feature-editor').close()`);
      expect(await page.eval(`document.querySelector('#view-features').getAttribute('aria-pressed')`)).toBe('true');
      await page.click('#view-board');
      await page.waitFor(`[...document.querySelectorAll('#drafts-strip button')].some(b => b.textContent.includes('Unsent card draft'))`);
      await page.eval(`[...document.querySelectorAll('#drafts-strip button')].find(b => b.textContent.includes('Unsent card draft')).click()`);
      expect(await page.eval(`document.querySelector('#ed-title').value`)).toBe('Unsent card draft');
      await page.click('#ed-cancel');
      await page.click('#cf-form button[value=ok]');
      await page.waitFor(`!document.querySelector('#editor').open`);
    } finally {
      await page.eval(`document.querySelectorAll('dialog[open]').forEach(d => d.close())`);
      rmSync(join(root, '.agentboard/items', card.id + '.json'), {force:true});
      rmSync(join(root, '.agentboard/features', feature.id + '.json'), {force:true});
    }
  });

  test('create card with feature and report feature field conflict', async () => {
    const first = cliJson('feature-create', 'Card feature one');
    const second = cliJson('feature-create', 'Card feature two');
    let cardId = '';
    try {
      await page.goto(base + '/?feature-conflict#token=' + token);
      await page.waitFor(hasCard('Seed card'));
      await page.click('#new-card');
      await page.type('#ed-title', 'Card with feature');
      await page.eval(`document.querySelector('#ed-feature').value = ${JSON.stringify(first.id)}; document.querySelector('#ed-feature').dispatchEvent(new Event('change', {bubbles:true}))`);
      await page.click('#ed-save');
      await page.waitFor(`!document.querySelector('#editor').open`);
      cardId = byTitle('Card with feature').id;
      expect(cliJson('show', cardId).feature).toBe(first.id);
      await openCard('Card with feature');
      await page.eval(`document.querySelector('#ed-feature').value = ${JSON.stringify(second.id)}; document.querySelector('#ed-feature').dispatchEvent(new Event('change', {bubbles:true}))`);
      cliJson('edit', cardId, '--clear-feature');
      await page.waitFor(`document.querySelector('#ed-form').textContent.includes('feature') && document.querySelector('#ed-form').textContent.includes('changed')`);
      expect(await page.eval(`document.querySelector('#ed-feature').value`)).toBe(second.id);
      expect(await page.eval(`document.querySelector('#ed-form').textContent`)).toContain('feature');
      await page.click('#ed-cancel');
      await page.click('#cf-form button[value=ok]');
      await page.waitFor(`!document.querySelector('#editor').open`);
    } finally {
      if (cardId) rmSync(join(root, '.agentboard/items', cardId + '.json'), {force:true});
      for (const feature of [first, second]) rmSync(join(root, '.agentboard/features', feature.id + '.json'), {force:true});
    }
  });

  test('feature progress follows CLI for empty, archived, mixed and live cards', async () => {
    const feature = cliJson('feature-create', 'Progress parity');
    const cards: Json[] = [];
    const assertProgress = async () => {
      const summary = cliJson('features', '--include-archived').features.find((f:Json) => f.id === feature.id);
      await page.waitFor(`document.querySelector(${JSON.stringify(cardSel(feature.id))})?.textContent.includes(${JSON.stringify('')} + ${summary.progress.done} + ' of ' + ${summary.progress.total} + ' cards done')`);
      const progress = await page.eval<Json>(`(() => { const p = document.querySelector(${JSON.stringify(cardSel(feature.id) + ' progress')}); return {max:p.max, value:p.value, label:p.getAttribute('aria-label'), duplicate:p.nextElementSibling.getAttribute('aria-hidden')}; })()`);
      expect(progress.max).toBe(Math.max(1, summary.progress.total));
      expect(progress.value).toBe(summary.progress.done);
      expect(progress.label).toBe(`${summary.progress.done} of ${summary.progress.total} cards done`);
      expect(progress.duplicate).toBe('true');
    };
    try {
      await page.send('Page.addScriptToEvaluateOnNewDocument', {source:`(() => { const original = fetch; window.fetch = async (...args) => { const response = await original(...args); if (String(args[0]).includes('api/board')) window.__lastBoard = await response.clone().json(); return response; }; })()`});
      await page.goto(base + '/?progress#token=' + token);
      await page.waitFor(hasCard('Seed card'));
      await page.click('#view-features');
      await assertProgress();
      cards.push(cliJson('create', 'Progress archived', '--feature', feature.id, '--status', 'done'));
      cliJson('edit', cards[0].id, '--archive');
      await page.waitFor(`window.__lastBoard?.items.some(i => i.id === ${JSON.stringify(cards[0].id)} && i.archived)`);
      await assertProgress();
      cards.push(cliJson('create', 'Progress todo', '--feature', feature.id));
      cards.push(cliJson('create', 'Progress done', '--feature', feature.id, '--status', 'done'));
      await assertProgress();
      cliJson('move', cards[1].id, 'done');
      await assertProgress();
      cliJson('feature-edit', feature.id, '--archive');
      await page.waitFor(`!document.querySelector(${JSON.stringify(cardSel(feature.id))})`);
      await page.click('#feature-archived');
      await assertProgress();
      await page.click('#feature-archived');
    } finally {
      for (const card of cards) rmSync(join(root, '.agentboard/items', card.id + '.json'), {force:true});
      rmSync(join(root, '.agentboard/features', feature.id + '.json'), {force:true});
      await page.click('#view-board');
    }
  });

  test('feature links and progress follow the CLI', async () => {
    const feature = cliJson('feature-create', 'Browser feature');
    const card = cliJson('create', 'Feature browser card', '--feature', feature.id, '--status', 'done');
    await page.goto(url());
    await page.waitFor(hasCard('Feature browser card'));
    expect(await page.eval(`document.querySelector(${JSON.stringify(cardSel(card.id))}).textContent.includes('Browser feature')`)).toBe(true);
    await page.click('#view-features');
    await page.waitFor(`document.querySelector(${JSON.stringify(cardSel(feature.id))})`);
    const summary = cliJson('features').features.find((f: Json) => f.id === feature.id);
    expect(await page.eval(`document.querySelector(${JSON.stringify(cardSel(feature.id))}).textContent`)).toContain(`${summary.progress.done} of ${summary.progress.total} cards done`);
    expect(cliJson('features').features.find((f: Json) => f.id === feature.id).status).toBe('done');
    await page.click('#view-board');
    await openCard('Feature browser card');
    await page.eval(`document.querySelector('#ed-feature').value = ''; document.querySelector('#ed-feature').dispatchEvent(new Event('change', {bubbles:true}))`);
    await page.click('#ed-save');
    await page.waitFor(`!document.querySelector('#editor').open`);
    expect(cliJson('show', card.id).feature).toBeNull();
    rmSync(join(root, '.agentboard/items', card.id + '.json'));
    rmSync(join(root, '.agentboard/features', feature.id + '.json'), {force:true});
  });

  test('bridge restores an archived feature and links a card to it', async () => {
    const feature = cliJson('feature-create', 'Restore link');
    const card = cliJson('create', 'Restore link card');
    try {
      await page.goto(base + '/?restore-feature#token=' + token);
      await page.waitFor(hasCard('Restore link card'));
      await page.click('#view-features');
      await page.click(`${cardSel(feature.id)} .card-title`);
      await page.eval(`[...document.querySelectorAll('#feature-form button')].find(b => b.textContent === 'Archive').click()`);
      await page.waitFor(`!document.querySelector('#feature-editor').open && !document.querySelector(${JSON.stringify(cardSel(feature.id))})`);
      expect(cliJson('feature-show', feature.id).archived).toBe(true);
      await page.click('#feature-archived');
      await page.click(`${cardSel(feature.id)} .card-title`);
      await page.eval(`[...document.querySelectorAll('#feature-form button')].find(b => b.textContent === 'Restore').click()`);
      await page.waitFor(`!document.querySelector('#feature-editor').open`);
      expect(cliJson('feature-show', feature.id).archived).toBe(false);
      await page.click('#feature-archived');
      await page.click('#view-board');
      await openCard('Restore link card');
      await page.eval(`document.querySelector('#ed-feature').value = ${JSON.stringify(feature.id)}; document.querySelector('#ed-feature').dispatchEvent(new Event('change', {bubbles:true}))`);
      await page.click('#ed-save');
      await page.waitFor(`!document.querySelector('#editor').open`);
      expect(cliJson('show', card.id).feature).toBe(feature.id);
    } finally {
      rmSync(join(root, '.agentboard/items', card.id + '.json'), {force:true});
      rmSync(join(root, '.agentboard/features', feature.id + '.json'), {force:true});
    }
  });

  test('feature editor creates, edits and archives without interpreting text', async () => {
    await page.goto(url());
    await page.waitFor(hasCard('Seed card'));
    await page.click('#view-features');
    await page.click('#new-feature');
    await page.type('#feature-title', '<img src=x onerror=alert(1)>');
    await page.type('#feature-description', '<script>bad()</script>');
    await page.click('#feature-form button[type=submit]');
    await page.waitFor(`!document.querySelector('#feature-editor').open`);
    const feature = cliJson('features').features.find((f: Json) => f.title === '<img src=x onerror=alert(1)>');
    expect(feature).toBeTruthy();
    expect(await page.eval(`document.querySelector(${JSON.stringify(cardSel(feature.id))}).querySelector('img')`)).toBeNull();
    await page.eval(`document.querySelector(${JSON.stringify(cardSel(feature.id))} + ' .card-title').click()`);
    await page.set('#feature-title', 'Edited browser feature');
    await page.click('#feature-form button[type=submit]');
    await page.waitFor(`!document.querySelector('#feature-editor').open`);
    expect(cliJson('feature-show', feature.id).title).toBe('Edited browser feature');
    await page.eval(`document.querySelector(${JSON.stringify(cardSel(feature.id))} + ' .card-title').click()`);
    await page.eval(`[...document.querySelectorAll('#feature-form button')].find(b => b.textContent === 'Archive').click()`);
    await page.waitFor(`!document.querySelector('#feature-editor').open`);
    expect(cliJson('feature-show', feature.id).archived).toBe(true);
    rmSync(join(root, '.agentboard/features', feature.id + '.json'), {force:true});
    await page.click('#view-board');
  });

  test('feature linking, progress, filters and unavailable links update the board', async () => {
    const feature = cliJson('feature-create', 'Link coverage');
    const card = cliJson('create', 'Link coverage card');
    try {
      await page.goto(url());
      await page.waitFor(hasCard('Link coverage card'));
      await openCard('Link coverage card');
      await page.eval(`document.querySelector('#ed-feature').value = ${JSON.stringify(feature.id)}; document.querySelector('#ed-feature').dispatchEvent(new Event('change', {bubbles:true}))`);
      expect(await page.eval(`document.querySelector('#ed-save').disabled`)).toBe(false);
      await page.click('#ed-save');
      await page.waitFor(`!document.querySelector('#editor').open`);
      expect(cliJson('show', card.id).feature).toBe(feature.id);
      expect(await page.eval(`document.querySelector(${JSON.stringify(cardSel(card.id))}).textContent`)).toContain('Link coverage');
      await page.click('#view-features');
      expect(await page.eval(`document.querySelector(${JSON.stringify(cardSel(feature.id))}).textContent`)).toContain('0 of 1 cards done');
      await shot('09-features-1400');
      await page.resize(390, 900);
      await shot('10-features-390');
      await page.resize(1400, 900);
      cliJson('move', card.id, 'done');
      await page.waitFor(`document.querySelector(${JSON.stringify(cardSel(feature.id))}).textContent.includes('1 of 1 cards done')`);
      expect(cliJson('features').features.find((f: Json) => f.id === feature.id).progress).toEqual({done:1, total:1});
      expect(cliJson('features').features.find((f: Json) => f.id === feature.id).status).toBe('done');
      await page.click('#view-board');
      await page.resize(390, 900);
      await shot('11-board-feature-chip-390');
      await page.resize(1400, 900);
      await page.eval(`document.querySelector('#f-feature').value = ${JSON.stringify(feature.id)}; document.querySelector('#f-feature').dispatchEvent(new Event('change', {bubbles:true}))`);
      expect(await page.eval(`document.querySelector('#summary').textContent`)).toContain('1 shown');
      await page.eval(`document.querySelector('#f-feature').value = 'none'; document.querySelector('#f-feature').dispatchEvent(new Event('change', {bubbles:true}))`);
      expect(await page.eval(hasCard('Link coverage card'))).toBe(false);
      await page.eval(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Clear filters').click()`);
      cliJson('feature-edit', feature.id, '--archive');
      await page.waitFor(`document.querySelector(${JSON.stringify(cardSel(card.id))}).textContent.includes('Feature unavailable')`);
      await page.resize(390, 900);
      await page.eval(`document.querySelector(${JSON.stringify(cardSel(card.id))}).scrollIntoView({block:'center'})`);
      await shot('11-board-feature-chip-390');
      await page.resize(1400, 900);
      await openCard('Link coverage card');
      expect(await page.eval(`document.querySelector('#ed-feature').selectedOptions[0].textContent`)).toContain('Unavailable feature');
      await page.eval(`document.querySelector('#ed-feature').value = ''; document.querySelector('#ed-feature').dispatchEvent(new Event('change', {bubbles:true}))`);
      await page.click('#ed-save');
      await page.waitFor(`!document.querySelector('#editor').open`);
      expect(cliJson('show', card.id).feature).toBeNull();
    } finally {
      rmSync(join(root, '.agentboard/items', card.id + '.json'), {force:true});
      rmSync(join(root, '.agentboard/features', feature.id + '.json'), {force:true});
    }
  });

  test('feature editor busy guard shows a toast and preserves its draft', async () => {
    const first = cliJson('feature-create', 'Busy write');
    const second = cliJson('feature-create', 'Busy editor');
    let held = '';
    const off = chrome.on(m => { if (m.sessionId === page.sid && m.method === 'Fetch.requestPaused') held = m.params.requestId; });
    try {
      await page.goto(base + '/?busy-feature#token=' + token);
      await page.waitFor(hasCard('Seed card'));
      await page.click('#view-features');
      await page.send('Fetch.enable', {patterns:[{urlPattern:'*/api/features/' + first.id, requestStage:'Request'}]});
      await page.eval(`document.querySelector(${JSON.stringify(cardSel(first.id) + ' select')}).value = 'active'; document.querySelector(${JSON.stringify(cardSel(first.id) + ' select')}).dispatchEvent(new Event('change', {bubbles:true}))`);
      const deadline = Date.now() + 5000;
      while (!held && Date.now() < deadline) await Bun.sleep(25);
      expect(held).not.toBe('');
      await page.click(`${cardSel(second.id)} .card-title`);
      await page.set('#feature-title', 'Busy draft');
      await page.eval(`document.querySelector('#feature-form').requestSubmit()`);
      await page.waitFor(`document.querySelector('#toasts').textContent.includes('save is in progress')`);
      expect(await page.eval(`getComputedStyle(document.querySelector('#feature-form [role=alert]')).display`)).toBe('none');
      expect(await page.eval(`document.querySelector('#feature-title').value`)).toBe('Busy draft');
      await page.eval(`document.querySelector('#feature-editor').close()`);
    } finally {
      if (held) await page.send('Fetch.continueRequest', {requestId:held});
      await page.send('Fetch.disable');
      off();
      await page.waitFor(`document.querySelector('#board').getAttribute('aria-busy') !== 'true'`);
      for (const f of [first, second]) rmSync(join(root, '.agentboard/features', f.id + '.json'), {force:true});
    }
  });

  test('feature editor reports ordinary write errors without a conflict banner', async () => {
    const feature = cliJson('feature-create', 'Permission feature');
    const p = await chrome.newPage();
    try {
      await p.send('Page.addScriptToEvaluateOnNewDocument', {source:`(() => { const original = fetch; window.fetch = (...args) => String(args[0]).includes('api/features/') && args[1]?.method === 'PATCH' ? Promise.resolve(new Response(JSON.stringify({error:{kind:'forbidden', message:'Permission denied'}}), {status:403, headers:{'Content-Type':'application/json'}})) : original(...args); })()`});
      await p.goto(url());
      await p.waitFor(`document.querySelector('#conn').dataset.state === 'ok'`);
      await p.click('#view-features');
      await p.click(`${cardSel(feature.id)} .card-title`);
      await p.set('#feature-title', 'Draft after denial');
      await p.click('#feature-form button[type=submit]');
      await p.waitFor(`document.querySelector('#feature-form [role=alert]').textContent.includes('Could not save feature')`);
      expect(await p.eval(`document.querySelector('#feature-form [role=alert]').textContent`)).not.toContain('Feature changed');
      expect(await p.eval(`document.querySelector('#feature-title').value`)).toBe('Draft after denial');
    } finally {
      await p.send('Page.close');
      rmSync(join(root, '.agentboard/features', feature.id + '.json'), {force:true});
    }
  });

  test('feature editor keeps a stale draft and offers a reload', async () => {
    const feature = cliJson('feature-create', 'Stale feature');
    try {
      await page.goto(url());
      await page.waitFor(hasCard('Seed card'));
      await page.click('#view-features');
      await page.click(`${cardSel(feature.id)} .card-title`);
      expect(await page.eval(`getComputedStyle(document.querySelector('#feature-form [role=alert]')).display`)).toBe('none');
      await shot('12-feature-editor');
      await page.set('#feature-title', 'Feature draft');
      await page.send('Fetch.enable', {patterns:[{urlPattern:'*/api/board', requestStage:'Request'}]});
      try {
        cliJson('feature-edit', feature.id, '--description', 'External');
        await page.click('#feature-form button[type=submit]');
      } finally {
        await page.send('Fetch.disable');
      }
      await page.waitFor(`document.querySelector('#feature-form [role=alert]').textContent.includes('draft is kept')`);
      expect(await page.eval(`document.querySelector('#feature-title').value`)).toBe('Feature draft');
      expect(await page.eval(`document.querySelector('#feature-form button[type=submit]').disabled`)).toBe(false);
      await page.eval(`[...document.querySelectorAll('#feature-form button')].find(b => b.textContent === 'Reload current feature').click()`);
      expect(await page.eval(`document.querySelector('#feature-description').value`)).toBe('External');
      await page.eval(`document.querySelector('#feature-editor').close()`);
    } finally {
      rmSync(join(root, '.agentboard/features', feature.id + '.json'), {force:true});
    }
  });

  test('feature columns create with their status and controls recover after moving', async () => {
    await page.goto(url());
    await page.click('#view-board');
    await page.waitFor(hasCard('Seed card'));
    await page.click('#view-features');
    await page.click('[aria-label="Add feature to Active"]');
    expect(await page.eval(`document.querySelector('#feature-status').value`)).toBe('active');
    await page.type('#feature-title', 'Column feature');
    await page.click('#feature-form button[type=submit]');
    await page.waitFor(`!document.querySelector('#feature-editor').open`);
    const feature = cliJson('features').features.find((f: Json) => f.title === 'Column feature');
    try {
      expect(feature.status).toBe('active');
      await page.eval(`document.querySelector(${JSON.stringify(cardSel(feature.id) + ' select')}).value = 'done'; document.querySelector(${JSON.stringify(cardSel(feature.id) + ' select')}).dispatchEvent(new Event('change', {bubbles:true}))`);
      await page.waitFor(`document.querySelector(${JSON.stringify(cardSel(feature.id))}).closest('.col').dataset.col === 'done' && !document.querySelector(${JSON.stringify(cardSel(feature.id) + ' select')}).disabled`);
      expect(cliJson('feature-show', feature.id).status).toBe('done');
      expect(await page.eval(`document.querySelector('#new-feature').disabled`)).toBe(false);
    } finally {
      rmSync(join(root, '.agentboard/features', feature.id + '.json'), {force:true});
      await page.click('#view-board');
    }
  });

  test('feature controls and dialogs have names, fit and restore focus at each width', async () => {
    const feature = cliJson('feature-create', 'Layout feature');
    const card = cliJson('create', 'Layout linked card', '--feature', feature.id);
    const assertControls = async (selector: string) => {
      const result = await page.eval<Json>(`[...document.querySelectorAll(${JSON.stringify(selector)})].filter(e => e.getClientRects().length).map(e => {
        const r = e.getBoundingClientRect();
        const name = e.getAttribute('aria-label') || [...(e.labels || [])].map(l => l.textContent.trim()).join(' ') || e.textContent.trim() || e.title;
        return {name, inside:r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight};
      })`);
      expect(result.length).toBeGreaterThan(0);
      expect(result.every((x:Json) => x.name && x.inside)).toBe(true);
    };
    try {
      await page.goto(base + '/?feature-matrix#token=' + token);
      await page.waitFor(hasCard('Layout linked card'));
      for (const width of [1400, 1200, 1024, 390]) {
        await page.resize(width, 900);
        await page.eval(`window.scrollTo(0, 0); document.querySelector('#board').scrollLeft = 0`);
        await assertControls('#view-board, #view-features, #f-feature');
        const chip = await page.eval<Json>(`(() => { const e = document.querySelector(${JSON.stringify(cardSel(card.id) + ' .label')}); const r = e.getBoundingClientRect(); const c = e.closest('.card').getBoundingClientRect(); return {text:e.textContent, inside:r.left >= c.left && r.right <= c.right}; })()`);
        expect(chip).toEqual({text:'Layout feature', inside:true});
        if (width === 390) expect(await page.eval(`document.documentElement.scrollWidth <= innerWidth`)).toBe(true);
        await page.click('#view-features');
        await assertControls('#view-board, #view-features, #new-feature, #feature-archived');
        if (width === 390) expect(await page.eval(`document.documentElement.scrollWidth <= innerWidth`)).toBe(true);
        await page.click('#new-feature');
        await assertControls('#feature-form input, #feature-form textarea, #feature-form select, #feature-form button');
        await page.eval(`[...document.querySelectorAll('#feature-form button')].find(b => b.textContent === 'Close').click()`);
        await page.waitFor(`document.activeElement.id === 'new-feature'`);
        await page.click(`${cardSel(feature.id)} .card-title`);
        await assertControls('#feature-form input, #feature-form textarea, #feature-form select, #feature-form button');
        expect(await page.eval(`getComputedStyle(document.querySelector('#feature-form ul')).listStyleType`)).toBe('none');
        expect(await page.eval(`document.querySelector('#feature-form ul').textContent`)).toContain('Layout linked card');
        await page.eval(`[...document.querySelectorAll('#feature-form button')].find(b => b.textContent === 'Close').click()`);
        await page.waitFor(`document.activeElement === document.querySelector(${JSON.stringify(cardSel(feature.id) + ' .card-title')})`);
        await page.click('#view-board');
      }
    } finally {
      await page.resize(1400, 900);
      rmSync(join(root, '.agentboard/items', card.id + '.json'), {force:true});
      rmSync(join(root, '.agentboard/features', feature.id + '.json'), {force:true});
    }
  });

  test('feature controls fit and restore focus across polls, moves and dialogs', async () => {
    const feature = cliJson('feature-create', 'Accessible feature');
    try {
      await page.send('Page.addScriptToEvaluateOnNewDocument', {source:`(() => { const original = fetch; window.fetch = async (...args) => { const response = await original(...args); if (String(args[0]).includes('api/board')) window.__lastBoard = await response.clone().json(); return response; }; })()`});
      await page.goto(base + '/?feature-layout#token=' + token);
      await page.waitFor(hasCard('Seed card'));
      await page.click('#view-features');
      for (const width of [1400, 1200, 1024, 390]) {
        await page.resize(width, 900);
        expect(await page.eval(`(() => { const card = document.querySelector(${JSON.stringify(cardSel(feature.id))}); const box = card.getBoundingClientRect(); return [...card.querySelectorAll('button,select,progress')].every(el => { const r = el.getBoundingClientRect(); return r.left >= box.left && r.right <= box.right && r.bottom <= box.bottom; }); })()`)).toBe(true);
        expect(await page.eval(`document.querySelector(${JSON.stringify(cardSel(feature.id) + ' select')}).getAttribute('aria-label')`)).toContain('Accessible feature');
        if (width === 390) expect(await page.eval(`document.documentElement.scrollWidth <= innerWidth`)).toBe(true);
      }
      await page.focus(`${cardSel(feature.id)} .card-title`);
      cliJson('feature-edit', feature.id, '--description', 'Poll change');
      await page.waitFor(`window.__lastBoard?.features.some(f => f.id === ${JSON.stringify(feature.id)} && f.description === 'Poll change')`);
      await page.waitFor(`document.querySelector(${JSON.stringify(cardSel(feature.id) + ' .card-title')}) === document.activeElement`);
      await page.click(`${cardSel(feature.id)} .card-title`);
      await page.eval(`[...document.querySelectorAll('#feature-form button')].find(b => b.textContent === 'Close').click()`);
      await page.waitFor(`document.activeElement === document.querySelector(${JSON.stringify(cardSel(feature.id) + ' .card-title')})`);
      await page.focus(`${cardSel(feature.id)} select`);
      await page.eval(`document.querySelector(${JSON.stringify(cardSel(feature.id) + ' select')}).value = 'active'; document.querySelector(${JSON.stringify(cardSel(feature.id) + ' select')}).dispatchEvent(new Event('change', {bubbles:true}))`);
      await page.waitFor(`${colOf('Accessible feature')} === 'active'`);
      await page.waitFor(`document.activeElement === document.querySelector(${JSON.stringify(cardSel(feature.id) + ' select')})`);
    } finally {
      await page.resize(1400, 900);
      rmSync(join(root, '.agentboard/features', feature.id + '.json'), {force:true});
      await page.click('#view-board');
    }
  });

  test('feature view renders 2000 features and linked cards within two seconds', async () => {
    const p = await chrome.newPage();
    try {
      await p.send('Page.addScriptToEvaluateOnNewDocument', {source:`(() => {
        const original = fetch;
        window.fetch = async (...args) => {
          const response = await original(...args);
          if (!String(args[0]).includes('api/board')) return response;
          const data = await response.json();
          const seed = data.items[0];
          data.items = []; data.features = [];
          for (let i = 0; i < 2000; i++) {
            const suffix = i.toString(16).toUpperCase().padStart(12, '0');
            const id = 'FT-' + suffix;
            data.features.push({version:'1.0.0', id, revision:1, title:'Feature ' + i, status:'planned', description:'', createdAt:seed.createdAt, updatedAt:seed.updatedAt, archived:false});
            data.items.push({...seed, id:'AB-' + suffix, feature:id});
          }
          return new Response(JSON.stringify(data), {status:response.status, headers:response.headers});
        };
      })()`});
      await p.goto(url());
      await p.waitFor(`document.querySelector('#conn').dataset.state === 'ok'`);
      const elapsed = await p.eval<number>(`(() => { const start = performance.now(); document.querySelector('#view-features').click(); return performance.now() - start; })()`);
      expect(await p.eval(`document.querySelectorAll('.card[data-id^="FT-"]').length`)).toBe(2000);
      expect(elapsed).toBeLessThan(2000);
    } finally { await p.send('Page.close'); }
  });

  test('malformed feature columns show a specific load error', async () => {
    const p = await chrome.newPage();
    try {
      await p.send('Page.addScriptToEvaluateOnNewDocument', {source:`(() => { const original = fetch; window.fetch = async (...args) => { const response = await original(...args); if (!String(args[0]).includes('api/board')) return response; const data = await response.json(); data.config.featureColumns = [null]; return new Response(JSON.stringify(data), {status:response.status, headers:response.headers}); }; })()`});
      await p.goto(url());
      await p.waitFor(`document.body.textContent.includes('Invalid feature columns')`);
      expect(await p.eval(`document.querySelector('#conn').dataset.state`)).toBe('error');
    } finally { await p.send('Page.close'); }
  });

  test('malformed features from the bridge produce a load error', async () => {
    const p = await chrome.newPage();
    await p.send('Page.addScriptToEvaluateOnNewDocument', {source: `(() => {
      const original = window.fetch;
      window.fetch = async (...args) => {
        const response = await original(...args);
        if (!String(args[0]).includes('api/board')) return response;
        const data = await response.json();
        data.features = [{id:'invalid'}];
        return new Response(JSON.stringify(data), {status:response.status, headers:response.headers});
      };
    })()`});
    await p.goto(url());
    await p.waitFor(`document.body.textContent.includes('Invalid feature structure or version')`);
    expect(await p.eval(`document.querySelector('#conn').dataset.state`)).toBe('error');
    await p.send('Page.close');
  });

  test('card actions fit at common viewport widths', async () => {
    await page.goto(url());
    await page.waitFor(hasCard('Seed card'));
    try {
      for (const width of [1400, 1200, 1024, 390]) {
        await page.resize(width, 900);
        expect(await page.eval(` [...document.querySelectorAll('.card')].every(card => {
          const box = card.getBoundingClientRect();
          return [...card.querySelectorAll('.move, .assignee, .card-actions button')].every(control => {
            const r = control.getBoundingClientRect();
            return r.left >= box.left - 1 && r.right <= box.right + 1;
          });
        })`)).toBe(true);
        if (width === 1400) expect(await page.eval(`document.querySelector('#board').scrollWidth <= document.querySelector('#board').clientWidth`)).toBe(true);
        if (width === 1024) {
          // HEAD also overflows: absolutely positioned screen-reader text escapes the scrolling board.
          expect(await page.eval(`(() => {
            const board = document.querySelector('#board');
            const before = document.documentElement.scrollWidth;
            board.style.position = 'relative';
            const after = document.documentElement.scrollWidth;
            board.style.position = '';
            return before > innerWidth && after <= innerWidth;
          })()`)).toBe(true);
        }
      }
    } finally {
      await page.resize(1400, 900);
    }
  });

  test('thread draft status reflects unsent content', async () => {
    await page.goto(url());
    await page.waitFor(hasCard('Seed card'));
    cliJson('create', 'Draft status probe');
    await page.waitFor(hasCard('Draft status probe'));
    await openCard('Draft status probe');
    const dirty = () => page.eval<boolean>(`(() => { const e = new Event('beforeunload', {cancelable:true}); window.dispatchEvent(e); return e.defaultPrevented; })()`);
    await page.set('#thread-author', 'Alice');
    await page.set('#thread-body', 'Posted message');
    await page.eval(`[...document.querySelectorAll('#thread-panel button')].find(b => b.textContent === 'Post comment').click()`);
    await page.waitFor(`document.querySelector('#thread-list').textContent.includes('Posted message') && !document.querySelector('#thread-body').value`);
    expect(await dirty()).toBe(false);
    expect(await page.eval(`document.querySelector('#ed-cancel').textContent`)).toBe('Cancel');
    await page.eval(`document.querySelector('#thread-list button').click()`);
    expect(await dirty()).toBe(false);
    await page.set('#thread-list textarea', 'Edited message');
    expect(await dirty()).toBe(true);
    expect(await page.eval(`document.querySelector('#ed-cancel').textContent`)).toBe('Discard draft');
    await page.set('#thread-list textarea', 'Posted message');
    await page.set('#thread-body', 'Unsent');
    expect(await dirty()).toBe(true);
    await page.click('#ed-cancel');
    await page.waitFor(`document.querySelector('#confirm').open`);
    await page.click('#cf-form button[value=ok]');
    await page.waitFor(`!document.querySelector('#editor').open`);
    await openCard('Draft status probe');
    expect(await page.eval(`document.querySelector('#thread-body').value`)).toBe('');
    expect(await page.eval(`document.querySelector('#thread-author').value`)).toBe('');
    expect(await dirty()).toBe(false);
    await page.click('#ed-close');
  });

  test('late thread response does not change another editor metadata', async () => {
    await page.goto(url());
    const first = cliJson('create', 'Late response first');
    const second = cliJson('create', 'Late response second');
    await page.waitFor(hasCard('Late response second'));
    await openCard('Late response first');
    await page.set('#thread-body', 'Delayed comment');
    let held = '';
    const off = chrome.on(message => {
      if (message.sessionId === page.sid && message.method === 'Fetch.requestPaused') held = message.params.requestId;
    });
    await page.send('Fetch.enable', {patterns: [{urlPattern: `*/api/items/${first.id}/thread`, requestStage: 'Response'}]});
    try {
      await page.eval(`[...document.querySelectorAll('#thread-panel button')].find(b => b.textContent === 'Post comment').click()`);
      const deadline = Date.now() + 8000;
      while (!held && Date.now() < deadline) await Bun.sleep(25);
      expect(held).not.toBe('');
      await page.click('#ed-close');
      await openCard('Late response second');
      const before = await page.eval(`document.querySelector('.meta-list').textContent`);
      await page.send('Fetch.continueRequest', {requestId: held});
      held = '';
      await page.waitFor(`!document.querySelector('#ed-save').disabled || document.querySelector('#ed-save').textContent !== 'Saving…'`);
      await page.waitFor(`document.querySelector('#ed-heading').textContent.includes(${JSON.stringify(second.id)})`);
      expect(await page.eval(`document.querySelector('.meta-list').textContent`)).toBe(before);
    } finally {
      if (held) await page.send('Fetch.continueRequest', {requestId: held});
      off();
      await page.send('Fetch.disable');
      if (await page.eval(`document.querySelector('#editor').open`)) await page.click('#ed-close');
    }
  });

  test('malformed bridge thread shows a load error', async () => {
    const snapshot = await (await fetch(base + '/api/board', {headers:{Authorization:'Bearer ' + token}})).json() as Json;
    snapshot.items[0].thread = [null];
    const body = Buffer.from(JSON.stringify(snapshot)).toString('base64');
    const off = chrome.on(message => {
      if (message.sessionId === page.sid && message.method === 'Fetch.requestPaused') {
        page.send('Fetch.fulfillRequest', {requestId:message.params.requestId, responseCode:200, responseHeaders:[{name:'Content-Type', value:'application/json'}], body}).catch(() => {});
      }
    });
    await page.send('Fetch.enable', {patterns:[{urlPattern:'*/api/board', requestStage:'Request'}]});
    try {
      await page.goto(base + '/?malformed=1#token=' + token);
      await page.waitFor(`document.body.innerText.includes('Cannot load the board')`);
      expect(await page.eval(`document.querySelectorAll('.card').length`)).toBe(0);
    } finally {
      await page.send('Fetch.disable');
      off();
      await page.goto(url());
      await page.waitFor(hasCard('Seed card'));
    }
  });

  test('thread posts, answers, edits and preserves a card draft', async () => {
    const card = cliJson('create', 'Thread test');
    await page.waitFor(hasCard('Thread test'));
    await openCard('Thread test');
    await page.set('#ed-title', 'Thread draft');
    await page.set('#thread-author', '<img src=x onerror=alert(1)>');
    await page.set('#thread-body', '<img src=x onerror=alert(2)>');
    await page.eval(`[...document.querySelectorAll('#thread-panel button')].find(b => b.textContent === 'Post question').click()`);
    await page.waitFor(`document.querySelector('#thread-list').textContent.includes('open')`);
    await page.waitFor(`!document.querySelector('#board').getAttribute('aria-busy').includes('true')`);
    expect(await page.eval(`[...document.querySelectorAll('.move,.card .assignee,.card-actions button')].every(el => !el.disabled)`)).toBe(true);
    expect(await page.eval(`document.querySelector('#ed-title').value`)).toBe('Thread draft');
    expect(await page.eval(`document.querySelector('#thread-list img')`)).toBeNull();
    let thread = cliJson('thread', card.id);
    expect(thread[0].body).toBe('<img src=x onerror=alert(2)>');
    expect(await page.eval(`document.querySelector(${JSON.stringify(cardSel(card.id))}).textContent.includes('❔ 1')`)).toBe(true);
    expect(await page.eval(`document.querySelector(${JSON.stringify(cardSel(card.id))}).querySelector('.badge').getAttribute('aria-label')`)).toBe('1 open question');
    await page.eval(`[...document.querySelectorAll('#thread-list button')].find(b => b.textContent === 'Answer').click()`);
    await page.set('#thread-list textarea', 'An answer');
    await page.eval(`[...document.querySelectorAll('#thread-list button')].find(b => b.textContent === 'Post answer').click()`);
    await page.waitFor(`document.querySelector('#thread-list').textContent.includes('answered')`);
    await page.waitFor(`document.querySelector('#board').getAttribute('aria-busy') === 'false'`);
    expect(await page.eval(`[...document.querySelectorAll('.move,.card .assignee,.card-actions button')].every(el => !el.disabled)`)).toBe(true);
    thread = cliJson('thread', card.id);
    expect(thread[1].replyTo).toBe(thread[0].id);
    expect(await page.eval(`document.querySelector(${JSON.stringify(cardSel(card.id))}).textContent.includes('❔')`)).toBe(false);
    await page.eval(`[...document.querySelectorAll('#thread-list button')].find(b => b.textContent === 'Edit').click()`);
    await page.set('#thread-list textarea', 'Edited question');
    await page.eval(`[...document.querySelectorAll('#thread-list button')].find(b => b.textContent === 'Save entry').click()`);
    await page.waitFor(`document.querySelector('#thread-list').textContent.includes('Edited question')`);
    await page.waitFor(`document.querySelector('#board').getAttribute('aria-busy') === 'false'`);
    expect(await page.eval(`[...document.querySelectorAll('.move,.card .assignee,.card-actions button')].every(el => !el.disabled)`)).toBe(true);
    expect(cliJson('thread', card.id)[0].body).toBe('Edited question');
    expect(await page.eval(`[...document.querySelectorAll('#thread-panel button')].some(b => /delete/i.test(b.textContent))`)).toBe(false);
    await page.set('#thread-author', '');
    await page.click('#ed-save');
    await page.waitFor(`!document.querySelector('#editor').open`);
    expect(byTitle('Thread draft').id).toBe(card.id);
    rmSync(join(root, '.agentboard/items', card.id + '.json'));
    await page.waitFor(`!(${hasCard('Thread draft')})`);
  });

  test('polling updates thread while retaining text, focus and caret', async () => {
    const card = cliJson('create', 'Live thread');
    await page.waitFor(hasCard('Live thread')); await openCard('Live thread');
    await page.set('#thread-body', 'typing here');
    await page.eval(`document.querySelector('#thread-body').setSelectionRange(3, 3)`);
    cliJson('edit', card.id, '--title', 'Live thread renamed');
    await page.waitFor(`document.querySelector('#ed-title').value === 'Live thread renamed'`, 8000);
    expect(await page.eval(`(() => { const t = document.querySelector('#thread-body'); return [t.value, document.activeElement === t, t.selectionStart, t.selectionEnd]; })()`)).toEqual(['typing here', true, 3, 3]);
    cliJson('ask', card.id, 'Live question');
    await page.waitFor(`document.querySelector('#thread-list').textContent.includes('Live question')`, 8000);
    expect(await page.eval(`(() => { const t = document.querySelector('#thread-body'); return [t.value, document.activeElement === t, t.selectionStart, t.selectionEnd]; })()`)).toEqual(['typing here', true, 3, 3]);
    await page.set('#thread-body', '');
    await page.click('#ed-close'); await page.waitFor(`!document.querySelector('#editor').open`);
  });

  test('open answer and author survive polling and another post', async () => {
    const card = cliJson('create', 'Open answer retention');
    cliJson('ask', card.id, 'First question');
    try {
      await page.waitFor(hasCard('Open answer retention'));
      await openCard('Open answer retention');
      await page.set('#thread-author', 'Alice');
      await page.eval(`[...document.querySelectorAll('#thread-list button')].find(b => b.textContent === 'Answer').click()`);
      await page.eval(`document.querySelector('#thread-list textarea').focus()`);
      cliJson('ask', card.id, 'Second question');
      await page.waitFor(`document.querySelector('#thread-list').textContent.includes('Second question')`, 8000);
      expect(await page.eval(`document.activeElement === document.querySelector('#thread-list textarea')`)).toBe(true);
      expect(await page.eval(`document.querySelector('#thread-author').value`)).toBe('Alice');
      expect(await page.eval(`document.querySelector('#thread-list textarea').value`)).toBe('');
      expect(await page.eval(`document.querySelector('#thread-body').getAttribute('aria-label')`)).toBeTruthy();
      expect(await page.eval(`document.querySelector('#thread-list textarea').getAttribute('aria-label')`)).toBeTruthy();
      expect(await page.eval(`document.querySelector(${JSON.stringify(cardSel(card.id))}).querySelector('.badge').getAttribute('aria-label')`)).toBe('2 open questions');
      await page.set('#thread-body', 'A separate comment');
      await page.eval(`document.querySelector('#thread-list textarea').focus()`);
      await page.eval(`[...document.querySelectorAll('#thread-panel button')].find(b => b.textContent === 'Post comment').click()`);
      await page.waitFor(`document.querySelector('#thread-list').textContent.includes('A separate comment')`);
      expect(await page.eval(`document.activeElement === document.querySelector('#thread-list textarea')`)).toBe(true);
      expect(await page.eval(`document.querySelector('#thread-author').value`)).toBe('Alice');
    } finally {
      if (await page.eval(`document.querySelector('#editor').open`)) {
        await page.click('#ed-cancel');
        if (await page.eval(`document.querySelector('#confirm').open`)) await page.click('#cf-form button[value=ok]');
        await page.waitFor(`!document.querySelector('#editor').open`);
      }
      rmSync(join(root, '.agentboard/items', card.id + '.json'), {force:true});
      await page.goto(url());
      await page.waitFor(hasCard('Seed card'));
    }
  });

  test('unsent thread text survives closing the editor', async () => {
    const card = cliJson('create', 'Thread draft retained');
    try {
      await page.waitFor(hasCard('Thread draft retained'));
      await openCard('Thread draft retained');
      await page.set('#thread-author', 'Alice');
      await page.set('#thread-body', 'Unsent message');
      await page.click('#ed-close');
      await page.waitFor(`document.querySelector('#drafts-strip').textContent.includes('Thread draft retained')`);
      await openCard('Thread draft retained');
      expect(await page.eval(`document.querySelector('#thread-author').value`)).toBe('Alice');
      expect(await page.eval(`document.querySelector('#thread-body').value`)).toBe('Unsent message');
    } finally {
      if (await page.eval(`document.querySelector('#editor').open`)) {
        await page.click('#ed-cancel');
        if (await page.eval(`document.querySelector('#confirm').open`)) await page.click('#cf-form button[value=ok]');
        await page.waitFor(`!document.querySelector('#editor').open`);
      }
      rmSync(join(root, '.agentboard/items', card.id + '.json'), {force:true});
      await page.goto(url());
      await page.waitFor(hasCard('Seed card'));
    }
  });

  test('thread posts rebase field drafts only over thread changes', async () => {
    for (const externalTitle of [false, true]) {
      const title = externalTitle ? 'External field' : 'External thread';
      const card = cliJson('create', title);
      try {
        await page.waitFor(hasCard(title));
        await openCard(title);
        await page.set('#ed-title', title + ' draft');
        if (externalTitle) cliJson('edit', card.id, '--title', title + ' changed');
        else cliJson('ask', card.id, 'External question');
        await page.waitFor(`document.querySelector('#conflict-banner')`, 8000);
        await page.set('#thread-body', 'Independent comment');
        await page.eval(`[...document.querySelectorAll('#thread-panel button')].find(b => b.textContent === 'Post comment').click()`);
        await page.waitFor(`document.querySelector('#thread-list').textContent.includes('Independent comment')`);
        expect(await page.eval(`document.querySelector('#ed-title').value`)).toBe(title + ' draft');
        if (externalTitle) {
          expect(await page.eval(`!!document.querySelector('#conflict-banner')`)).toBe(true);
          expect(cliJson('show', card.id).title).toBe(title + ' changed');
        } else {
          await page.waitFor(`!document.querySelector('#ed-save').disabled`);
          await page.click('#ed-save');
          await page.waitFor(`!document.querySelector('#editor').open`);
          expect(cliJson('show', card.id).title).toBe(title + ' draft');
        }
      } finally {
        if (await page.eval(`document.querySelector('#editor').open`)) {
          await page.click('#ed-cancel');
          if (await page.eval(`document.querySelector('#confirm').open`)) await page.click('#cf-form button[value=ok]');
          await page.waitFor(`!document.querySelector('#editor').open`);
        }
        rmSync(join(root, '.agentboard/items', card.id + '.json'), {force:true});
        await page.goto(url());
        await page.waitFor(hasCard('Seed card'));
      }
    }
  });

  test('stale thread post keeps text and succeeds on retry', async () => {
    const card = cliJson('create', 'Stale thread');
    await page.waitFor(hasCard('Stale thread')); await openCard('Stale thread');
    await page.set('#thread-body', 'Kept comment');
    await page.send('Fetch.enable', {patterns: [{urlPattern: '*/api/board', requestStage: 'Request'}]});
    try {
      cliJson('edit', card.id, '--description', 'External');
      await page.eval(`[...document.querySelectorAll('#thread-panel button')].find(b => b.textContent === 'Post comment').click()`);
      await page.waitFor(`document.querySelector('#thread-panel .err').textContent.includes('changed')`);
    } finally {
      await page.send('Fetch.disable');
    }
    await page.waitFor(`document.querySelector('#thread-panel .err').textContent.includes('kept')`);
    expect(await page.eval(`document.querySelector('#thread-body').value`)).toBe('Kept comment');
    await page.eval(`[...document.querySelectorAll('#thread-panel button')].find(b => b.textContent === 'Post comment').click()`);
    await page.waitFor(`document.querySelector('#thread-list').textContent.includes('Kept comment')`);
    expect(cliJson('thread', card.id).map((e: Json) => e.body)).toEqual(['Kept comment']);
    await page.click('#ed-close'); await page.waitFor(`!document.querySelector('#editor').open`);
  });

  test('archived card shows question error but allows a comment', async () => {
    const card = cliJson('create', 'Archived UI'); cliJson('edit', card.id, '--archive');
    try {
      await page.eval(`(() => { const s = document.querySelector('#f-archived'); s.value = 'show'; s.dispatchEvent(new Event('change', {bubbles:true})); })()`);
      await page.waitFor(hasCard('Archived UI')); await openCard('Archived UI');
      await page.set('#thread-body', 'Question');
      await page.eval(`[...document.querySelectorAll('#thread-panel button')].find(b => b.textContent === 'Post question').click()`);
      await page.waitFor(`document.querySelector('#thread-panel .err').textContent.includes('Unarchive')`);
      expect(cliJson('thread', card.id)).toEqual([]);
      await page.set('#thread-body', 'Allowed comment');
      await page.eval(`[...document.querySelectorAll('#thread-panel button')].find(b => b.textContent === 'Post comment').click()`);
      await page.waitFor(`document.querySelector('#thread-list').textContent.includes('Allowed comment')`);
      expect(cliJson('thread', card.id)).toHaveLength(1);
      await page.click('#ed-close'); await page.waitFor(`!document.querySelector('#editor').open`);
    } finally {
      await page.eval(`(() => { if (document.querySelector('#editor').open) document.querySelector('#editor').close(); const s = document.querySelector('#f-archived'); s.value = 'hide'; s.dispatchEvent(new Event('change', {bubbles:true})); })()`);
      rmSync(join(root, '.agentboard/items', card.id + '.json'), {force:true});
    }
  });

  test('archived cards reject questions through CLI and bridge', async () => {
    const card = cliJson('create', 'Archived question');
    cliJson('edit', card.id, '--archive');
    const result = cli('ask', card.id, 'Hidden question');
    expect(result.code).toBe(1);
    expect(result.err.toLowerCase()).toContain('unarchive');
    const snapshot = await (await fetch(base + '/api/board', {headers:{Authorization:'Bearer ' + token}})).json() as Json;
    const current = snapshot.items.find((x: Json) => x.id === card.id);
    const response = await fetch(base + '/api/items/' + card.id + '/thread', {method:'POST', headers:{Authorization:'Bearer ' + token, 'Content-Type':'application/json'}, body:JSON.stringify({revision:current.revision, hash:snapshot.hashes[card.id], entry:{kind:'question', body:'Hidden question'}})});
    expect(response.status).toBe(400);
    expect((await response.json() as Json).code).toBe('invalid');
    rmSync(join(root, '.agentboard/items', card.id + '.json'));
  });

  test('create a card in the UI (POST), then it appears in the CLI list', async () => {
    await page.click('#new-card');
    await page.waitFor(`document.querySelector('#editor').open`);
    expect(await page.eval(`document.activeElement.id`)).toBe('ed-title');   // focus moves into the dialog
    await page.type('#ed-title', 'Created in UI');
    await page.set('#ed-assignee', 'ui-user');
    await page.type('#ed-labels', 'alpha');  await page.key('Enter');
    await page.type('#ed-labels', 'beta,');
    await page.type('#ed-crit-new', 'Does the thing'); await page.key('Enter');
    await page.type('#ed-description', 'Line one\n<b>not bold</b>');
    await page.click('#ed-save');
    await page.waitFor(`!document.querySelector('#editor').open`);
    await page.waitFor(hasCard('Created in UI'));
    const x = byTitle('Created in UI');
    expect(x.assignee).toBe('ui-user'); expect(x.labels).toEqual(['alpha', 'beta']); expect(x.acceptanceCriteria).toEqual([{text: 'Does the thing', done: false}]);
    expect(x.status).toBe('backlog'); expect(x.priority).toBe('medium'); expect(x.description).toBe('Line one\n<b>not bold</b>');
    // focus returns to the new card
    expect(await page.eval(`document.activeElement.dataset.fk`)).toBe(x.id + ':title');
  });

  test('edit every writable field in the UI; unchanged fields are preserved', async () => {
    const before = byTitle('Created in UI');
    await openCard('Created in UI');
    await page.set('#ed-title', 'Edited in UI');
    await page.eval(`(() => { const s = document.querySelector('#ed-status'); s.value = 'in-progress'; s.dispatchEvent(new Event('change', {bubbles: true})); const p = document.querySelector('#ed-priority'); p.value = 'urgent'; p.dispatchEvent(new Event('change', {bubbles: true})); })()`);
    await page.set('#ed-assignee', 'agent-7');
    await page.click('#ed-label-list li:first-child button');            // remove "alpha"
    await page.click('#ed-crit-list .crit-row input[type=checkbox]');    // toggle done
    await page.set('#ed-notes', 'some notes');
    await page.click('#ed-save');
    await page.waitFor(`!document.querySelector('#editor').open`);
    await page.waitFor(`${colOf('Edited in UI')} === 'in-progress'`);
    const x = byTitle('Edited in UI');
    expect(x.revision).toBe(before.revision + 1);
    expect(x.priority).toBe('urgent'); expect(x.assignee).toBe('agent-7'); expect(x.labels).toEqual(['beta']);
    expect(x.acceptanceCriteria).toEqual([{text: 'Does the thing', done: true}]); expect(x.notes).toBe('some notes');
    expect(x.description).toBe(before.description);            // untouched field preserved
    expect(x.createdAt).toBe(before.createdAt);
  });

  test('custom fields: shown on cards, edited with validation, searched, and written for the CLI', async () => {
    cliJson('field-add', 'points', '--type', 'number', '--name', 'Story points');
    cliJson('field-add', 'team', '--type', 'text', '--name', 'Team');
    cliJson('field-add', 'ready', '--type', 'boolean', '--name', 'Ready');
    cliJson('field-add', 'constructor', '--type', 'number', '--name', 'Constructor');   // an ID that is also an Object.prototype name
    const card = cliJson('create', 'Has fields', '--field', 'points=5', '--field', 'team=<b>Core</b>');
    await page.waitFor(hasCard('Has fields'), 8000);
    // chips on the card, as text
    await page.waitFor(`document.querySelector('${cardSel(card.id)} .cfields')?.innerText.includes('Story points')`);
    expect(await page.eval(`document.querySelectorAll('${cardSel(card.id)} .cfields b').length`)).toBe(2);
    expect(await page.eval(`document.querySelectorAll('${cardSel(card.id)} .cfields b b').length`)).toBe(0);
    // search includes custom values
    await page.set('#q', 'story points: 5');
    await page.waitFor(`${hasCard('Has fields')} && !${hasCard('Seed card')}`);
    await page.set('#q', '');
    await page.waitFor(hasCard('Seed card'));
    await openCard('Has fields');
    expect(await page.eval(`document.querySelector('#ed-cf-points').value`)).toBe('5');
    expect(await page.eval(`document.querySelector('#ed-cf-team').value`)).toBe('<b>Core</b>');
    expect(await page.eval(`document.querySelector('#ed-cf-ready').value`)).toBe('');
    // invalid number is reported and nothing is saved
    await page.set('#ed-cf-points', 'abc');
    await page.click('#ed-save');
    await page.waitFor(`document.querySelector('#err-cf-points').textContent.includes('Enter a number')`);
    expect(await page.eval(`document.querySelector('#editor').open`)).toBe(true);
    expect(cliJson('show', card.id).revision).toBe(1);
    await page.set('#ed-cf-points', '8.5');
    await page.eval(`(() => { const r = document.querySelector('#ed-cf-ready'); r.value = 'true'; r.dispatchEvent(new Event('change', {bubbles: true})); })()`);
    await page.set('#ed-cf-team', '');
    await page.click('#ed-save');
    await page.waitFor(`!document.querySelector('#editor').open`);
    await page.waitFor(`document.querySelector('${cardSel(card.id)} .cfields')?.innerText.includes('8.5')`);
    const saved = cliJson('show', card.id);
    expect(saved.fields).toEqual({points: 8.5, ready: true});
    expect(saved.revision).toBe(2);
    // numeric CLI filters see the UI's write
    expect(cliJson('list', '--field-min', 'points=8').map((i: Json) => i.id)).toEqual([card.id]);
    // a new card created in the UI carries its values
    await page.click('#new-card');
    await page.waitFor(`document.querySelector('#editor').open`);
    await page.type('#ed-title', 'UI with fields');
    await page.set('#ed-cf-points', '3');
    await page.click('#ed-save');
    await page.waitFor(`!document.querySelector('#editor').open`);
    await page.waitFor(hasCard('UI with fields'));
    expect(byTitle('UI with fields').fields).toEqual({points: 3});
  });

  test('card text is never interpreted as HTML (XSS probes)', async () => {
    cliJson('create', '<img src=x onerror="window.__xss=1">', '--label', '<script>window.__xss=2</script>', '--description', '<svg onload="window.__xss=3">');
    await page.waitFor(hasCard('<img src=x onerror="window.__xss=1">'));
    await openCard('<img src=x onerror="window.__xss=1">');
    expect(await page.eval(`window.__xss`)).toBeUndefined();
    expect(await page.eval(`document.querySelectorAll('.card img, .card script, #editor img, #editor svg').length`)).toBe(0);
    expect(await page.eval(`document.querySelector('#ed-description').value`)).toBe('<svg onload="window.__xss=3">');
    await page.click('#ed-cancel');
    await page.waitFor(`!document.querySelector('#editor').open`);
  });

  test('CLI create, move and edit appear without a manual refresh', async () => {
    cliJson('create', 'From CLI', '--status', 'todo');
    await page.waitFor(`${colOf('From CLI')} === 'todo'`, 6000);
    const id = byTitle('From CLI').id;
    cliJson('move', id, 'blocked');
    await page.waitFor(`${colOf('From CLI')} === 'blocked'`, 6000);
    cliJson('edit', id, '--title', 'From CLI (edited)', '--priority', 'low');
    await page.waitFor(hasCard('From CLI (edited)'), 6000);
  });

  test('an external edit that does NOT bump the revision is detected via the hash', async () => {
    const x = byTitle('From CLI (edited)');
    const p = join(root, '.agentboard', 'items', x.id + '.json');
    const raw = JSON.parse(readFileSync(p, 'utf8'));
    raw.title = 'Hand edited, same revision';             // revision untouched
    writeFileSync(p, JSON.stringify(raw, null, 2) + '\n');
    expect(raw.revision).toBe(x.revision);
    await page.waitFor(hasCard('Hand edited, same revision'), 6000);
  });

  test('conflict while editing: banner, whole draft kept, save disabled, copy access, confirmed reload', async () => {
    const x = byTitle('Seed card');
    await openCard('Seed card');
    await page.set('#ed-title', 'My draft title');
    await page.set('#ed-notes', 'my draft notes that must survive');
    await page.type('#ed-labels', 'draft-label'); await page.key('Enter');
    cliJson('edit', x.id, '--notes', 'changed by the CLI meanwhile');
    await page.waitFor(`!!document.querySelector('#conflict-banner')`, 6000, 'conflict banner');
    expect(await page.eval(`document.querySelector('#conflict-banner').innerText`)).toContain('does not merge');
    expect(await page.eval(`document.querySelector('#ed-title').value`)).toBe('My draft title');
    expect(await page.eval(`document.querySelector('#ed-notes').value`)).toBe('my draft notes that must survive');
    expect(await page.eval(`document.querySelector('#ed-save').disabled`)).toBe(true);
    const draft = JSON.parse(await page.eval(`document.querySelector('#draft-text').value`));
    expect(draft.draft.title).toBe('My draft title'); expect(draft.draft.notes).toBe('my draft notes that must survive'); expect(draft.draft.labels).toContain('draft-label');
    await shot('03-conflict');
    // keep editing keeps everything and keeps saving disabled
    await page.click('#cf-keep');
    expect(await page.eval(`document.querySelector('#ed-title').value`)).toBe('My draft title');
    expect(await page.eval(`document.querySelector('#ed-save').disabled`)).toBe(true);
    // closing keeps the draft: reopening restores it
    await page.click('#ed-close');
    await page.waitFor(`!document.querySelector('#editor').open`);
    await page.waitFor(`document.querySelector('#drafts-strip').innerText.includes('conflict')`, 3000, 'draft chip with conflict marker');
    await page.click('#drafts-strip button');
    await page.waitFor(`document.querySelector('#editor').open && document.querySelector('#ed-title').value === 'My draft title'`);
    // reload requires explicit confirmation; cancelling keeps the draft
    await page.click('#cf-review'); await page.click('#cf-reload');
    await page.waitFor(`document.querySelector('#confirm').open`);
    await page.click('#cf-form button[value=cancel]');
    await page.waitFor(`!document.querySelector('#confirm').open`);
    expect(await page.eval(`document.querySelector('#ed-title').value`)).toBe('My draft title');
    expect(byTitle('Seed card').notes).toBe('changed by the CLI meanwhile');   // nothing was overwritten
    // confirming discards the draft and shows the current card
    await page.click('#cf-reload');
    await page.waitFor(`document.querySelector('#confirm').open`);
    await page.click('#cf-form button[value=ok]');
    await page.waitFor(`document.querySelector('#ed-title').value === 'Seed card' && document.querySelector('#ed-notes').value === 'changed by the CLI meanwhile'`);
    expect(await page.eval(`!!document.querySelector('#conflict-banner')`)).toBe(false);
    await page.click('#ed-close');
    await page.waitFor(`!document.querySelector('#editor').open`);
  });

  test('HTTP 409 on save (stale snapshot) keeps the draft and nothing is overwritten', async () => {
    const x = byTitle('Seed card');
    await openCard('Seed card');
    await page.set('#ed-title', 'Draft vs 409');
    // Stall GET /api/board so the page cannot notice the external change, then save: the server must answer 409.
    await page.send('Fetch.enable', {patterns: [{urlPattern: '*/api/board', requestStage: 'Request'}]});
    const held: string[] = [];
    const off = chrome.on(m => {
      if (m.sessionId !== page.sid || m.method !== 'Fetch.requestPaused') return;
      held.push(m.params.requestId);
    });
    await Bun.sleep(2500);                                    // let any in-flight poll finish / get held
    cliJson('edit', x.id, '--description', 'external change while snapshot is stale');
    const patches = () => page.requests.filter(r => r.method === 'PATCH').length;
    const before = patches();
    await page.click('#ed-save');
    await page.waitFor(`!!document.querySelector('#conflict-banner')`, 10000, '409 banner');
    expect(patches()).toBe(before + 1);                       // the PATCH really went out, with the stale hash
    expect(await page.eval(`document.querySelector('#conflict-banner').innerText`)).toContain('409');
    off();
    await page.send('Fetch.disable');
    expect(await page.eval(`document.querySelector('#ed-title').value`)).toBe('Draft vs 409');
    expect(byTitle('Seed card').title).toBe('Seed card');     // server file was not overwritten
    await page.click('#cf-reload'); await page.waitFor(`document.querySelector('#confirm').open`);
    await page.click('#cf-form button[value=ok]');
    await page.waitFor(`document.querySelector('#ed-title').value === 'Seed card'`);
    await page.click('#ed-close'); await page.waitFor(`!document.querySelector('#editor').open`);
  });

  test('archive hides a card, "Archived only" shows it, restore brings it back', async () => {
    const x = byTitle('From CLI (edited)'.replace('From CLI (edited)', 'Hand edited, same revision'));
    await page.click(`${cardSel(x.id)} button[aria-label^="Archive"]`);
    await page.waitFor(`!(${hasCard('Hand edited, same revision')})`);
    expect(items().find(i => i.id === x.id).archived).toBe(true);
    expect(await page.eval(`document.querySelector('#summary').innerText`)).toContain('(hidden)');
    await page.eval(`(() => { const s = document.querySelector('#f-archived'); s.value = 'only'; s.dispatchEvent(new Event('change', {bubbles: true})); })()`);
    await page.waitFor(hasCard('Hand edited, same revision'));
    expect(await page.eval(`document.querySelectorAll('.card-title').length`)).toBe(1);
    await page.click(`${cardSel(x.id)} button[aria-label^="Restore"]`);
    await page.waitFor(`!(${hasCard('Hand edited, same revision')})`);
    expect(items().find(i => i.id === x.id).archived).toBe(false);
    await page.eval(`(() => { const s = document.querySelector('#f-archived'); s.value = 'hide'; s.dispatchEvent(new Event('change', {bubbles: true})); })()`);
    await page.waitFor(hasCard('Hand edited, same revision'));
  });

  test('search and filters narrow the board and show counts / empty state', async () => {
    await page.type('#q', 'agent-7');
    await page.waitFor(`document.querySelectorAll('.card-title').length === 1 && ${hasCard('Edited in UI')}`);
    expect(await page.eval(`document.querySelector('#summary').innerText`)).toContain('1 shown');
    await page.set('#q', 'zzz-no-match');
    await page.waitFor(`document.body.innerText.includes('No cards match')`);
    await page.click('#f-clear');
    await page.waitFor(`document.querySelectorAll('.card-title').length >= 4`);
    expect(await page.eval(`document.querySelector('#q').value`)).toBe('');
  });

  test('status control, quick assignee dialog and keyboard shortcuts', async () => {
    const x = byTitle('Edited in UI');
    // <select> status control (works for keyboard + touch)
    await page.eval(`(() => { const s = document.querySelector('${cardSel(x.id)} select.move'); s.value = 'done'; s.dispatchEvent(new Event('change', {bubbles: true})); })()`);
    await page.waitFor(`${colOf('Edited in UI')} === 'done'`);
    expect(byTitle('Edited in UI').status).toBe('done');
    // Alt+ArrowLeft on the focused title moves one column left, focus is kept
    await page.focus(`${cardSel(x.id)} .card-title`);
    await page.key('ArrowLeft', {alt: true});
    await page.waitFor(`${colOf('Edited in UI')} === 'blocked'`);
    expect(byTitle('Edited in UI').status).toBe('blocked');
    expect(await page.eval(`document.activeElement.dataset.fk`)).toBe(x.id + ':title');
    // assignee dialog
    await page.click(`${cardSel(x.id)} .assignee`);
    await page.waitFor(`document.querySelector('#assign').open`);
    await page.set('#as-input', 'new-owner'); await page.key('Enter');
    await page.waitFor(`!document.querySelector('#assign').open`);
    await page.waitFor(`document.querySelector('${cardSel(x.id)} .assignee').textContent === '@new-owner'`);
    expect(byTitle('Edited in UI').assignee).toBe('new-owner');
    // "/" focuses search, "n" opens the new-card editor, Escape closes and keeps the typed draft
    await page.eval(`document.activeElement.blur()`);
    await page.key('/'); expect(await page.eval(`document.activeElement.id`)).toBe('q');
    await page.eval(`document.activeElement.blur()`);
    await page.key('n'); await page.waitFor(`document.querySelector('#editor').open`);
    await page.type('#ed-title', 'Escaped draft');
    await page.key('Escape'); await page.waitFor(`!document.querySelector('#editor').open`);
    await page.waitFor(`document.querySelector('#drafts-strip').innerText.includes('Escaped draft')`, 3000, 'draft chip');
    expect(items().some(i => i.title === 'Escaped draft')).toBe(false);          // not saved
    await page.click('#drafts-strip button');
    await page.waitFor(`document.querySelector('#editor').open && document.querySelector('#ed-title').value === 'Escaped draft'`);
    await page.click('#ed-cancel'); await page.waitFor(`document.querySelector('#confirm').open`);   // dirty → explicit confirmation
    await page.click('#cf-form button[value=ok]');
    await page.waitFor(`!document.querySelector('#editor').open`);
    await page.waitFor(`document.querySelector('#drafts-strip').innerText === ''`, 3000, 'draft chip removed');
  });

  test('native drag and drop moves a card using the latest revision', async () => {
    const x = byTitle('Seed card');
    await page.send('Input.setInterceptDrags', {enabled: true});
    let dragData: any = null;
    const off = chrome.on(m => { if (m.sessionId === page.sid && m.method === 'Input.dragIntercepted') dragData = m.params.data; });
    const src = await page.eval<{x: number; y: number}>(`(() => { const r = document.querySelector('${cardSel(x.id)} .id').getBoundingClientRect(); return {x: r.x + 4, y: r.y + r.height / 2}; })()`);
    const dst = await page.eval<{x: number; y: number}>(`(() => { const r = document.querySelector('.col[data-col="done"] .col-head').getBoundingClientRect(); return {x: r.x + 60, y: r.y + r.height + 20}; })()`);
    // an external edit right before dropping bumps the revision: the drop must still use the *latest* one
    await page.send('Input.dispatchMouseEvent', {type: 'mouseMoved', x: src.x, y: src.y});
    await page.send('Input.dispatchMouseEvent', {type: 'mousePressed', x: src.x, y: src.y, button: 'left', buttons: 1, clickCount: 1});
    for (let i = 1; i <= 8 && !dragData; i++) { await page.send('Input.dispatchMouseEvent', {type: 'mouseMoved', x: src.x + i * 6, y: src.y + i * 4, button: 'left', buttons: 1}); await Bun.sleep(40); }
    for (let i = 0; i < 40 && !dragData; i++) await Bun.sleep(50);
    expect(dragData).not.toBeNull();
    cliJson('edit', x.id, '--notes', 'bumped during drag');
    await Bun.sleep(2200);                                   // poll applies while the drag is "in flight" (render is deferred)
    for (const type of ['dragEnter', 'dragOver', 'drop']) await page.send('Input.dispatchDragEvent', {type, x: dst.x, y: dst.y, data: dragData});
    await page.send('Input.dispatchMouseEvent', {type: 'mouseReleased', x: dst.x, y: dst.y, button: 'left', clickCount: 1});
    off(); await page.send('Input.setInterceptDrags', {enabled: false});
    await page.waitFor(`${colOf('Seed card')} === 'done'`, 8000);
    const after = byTitle('Seed card');
    expect(after.status).toBe('done'); expect(after.notes).toBe('bumped during drag');   // concurrent edit preserved
  });

  test('six columns remain reachable and dragging works at 1024 pixels', async () => {
    const x = byTitle('Seed card');
    let off = () => {};
    try {
      for (const width of [1400, 1024]) {
        await page.resize(width, 900);
        expect(await page.eval(`document.querySelectorAll('.col .col-head').length`)).toBe(6);
        for (const id of ['backlog', 'needs-grilling', 'todo', 'in-progress', 'blocked', 'done']) {
          await page.eval(`document.querySelector('.col[data-col="${id}"]').scrollIntoView({block:'nearest', inline:'nearest'})`);
          expect(await page.eval(`(() => { const r = document.querySelector('.col[data-col="${id}"] .col-head').getBoundingClientRect(); return r.right > 0 && r.left < innerWidth; })()`)).toBe(true);
        }
      }
      await page.click('.col[data-col="backlog"] .col-toggle');
      await page.eval(`document.querySelector(${JSON.stringify(cardSel(x.id))}).scrollIntoView({block:'nearest', inline:'nearest'})`);
      await page.send('Input.setInterceptDrags', {enabled:true});
      let dragData: any = null;
      off = chrome.on(m => { if (m.sessionId === page.sid && m.method === 'Input.dragIntercepted') dragData = m.params.data; });
      const src = await page.eval<{x:number; y:number}>(`(() => { const r = document.querySelector(${JSON.stringify(cardSel(x.id) + ' .id')}).getBoundingClientRect(); return {x:r.x + 4, y:r.y + r.height / 2}; })()`);
      await page.send('Input.dispatchMouseEvent', {type:'mouseMoved', x:src.x, y:src.y});
      await page.send('Input.dispatchMouseEvent', {type:'mousePressed', x:src.x, y:src.y, button:'left', buttons:1, clickCount:1});
      for (let i = 1; i <= 8 && !dragData; i++) {
        await page.send('Input.dispatchMouseEvent', {type:'mouseMoved', x:src.x + i * 6, y:src.y + i * 4, button:'left', buttons:1});
        await Bun.sleep(40);
      }
      for (let i = 0; i < 40 && !dragData; i++) await Bun.sleep(50);
      expect(dragData).not.toBeNull();
      await page.eval(`document.querySelector('.col[data-col="backlog"]').scrollIntoView({block:'nearest', inline:'nearest'})`);
      const dst = await page.eval<{x:number; y:number}>(`(() => { const r = document.querySelector('.col[data-col="backlog"] .col-head').getBoundingClientRect(); return {x:r.x + r.width / 2, y:r.y + r.height / 2}; })()`);
      for (const type of ['dragEnter', 'dragOver', 'drop']) await page.send('Input.dispatchDragEvent', {type, x:dst.x, y:dst.y, data:dragData});
      await page.send('Input.dispatchMouseEvent', {type:'mouseReleased', x:dst.x, y:dst.y, button:'left', clickCount:1});
      await page.waitFor(`${colOf('Seed card')} === 'backlog'`, 8000);
    } finally {
      off();
      await page.send('Input.setInterceptDrags', {enabled:false});
      if (await page.eval(`document.querySelector('.col[data-col="backlog"] .col-toggle')?.getAttribute('aria-expanded') === 'false'`)) {
        await page.click('.col[data-col="backlog"] .col-toggle');
      }
      await page.resize(1400, 900);
    }
  });

  test('Backlog and Done collapse on desktop without losing counts or focus', async () => {
    for (const id of ['backlog', 'done']) {
      const col = `.col[data-col="${id}"]`;
      const toggle = `${col} .col-toggle`;
      const count = await page.eval<string>(`document.querySelector(${JSON.stringify(col + ' .count')}).textContent`);
      await page.click(toggle);
      expect(await page.eval(`document.querySelector(${JSON.stringify(toggle)}).getAttribute('aria-expanded')`)).toBe('false');
      expect(await page.eval(`document.activeElement === document.querySelector(${JSON.stringify(toggle)})`)).toBe(true);
      expect(await page.eval(`getComputedStyle(document.querySelector(${JSON.stringify(col + ' .col-body')})).display`)).toBe('none');
      expect(await page.eval(`document.querySelector(${JSON.stringify(col + ' .count')}).textContent`)).toBe(count);
      await page.click(toggle);
      expect(await page.eval(`document.querySelector(${JSON.stringify(toggle)}).getAttribute('aria-expanded')`)).toBe('true');
    }
  });

  test('collapsed columns survive filtering, polling and view changes but reset on reload', async () => {
    const toggle = '.col[data-col="backlog"] .col-toggle';
    await page.goto(base + '/?collapse-test#token=' + token);
    await page.waitFor(`document.querySelector('${toggle}')`);
    await page.focus(toggle);
    await page.key(' ');
    await page.waitFor(`document.querySelector('${toggle}').getAttribute('aria-expanded') === 'false'`);
    expect(await page.eval(`document.querySelector('${toggle}').getAttribute('aria-expanded')`)).toBe('false');
    await page.type('#q', 'no-such-card-xyz');
    await page.waitFor(`document.querySelector('.col[data-col="backlog"] .count').textContent.startsWith('0/')`);
    cliJson('create', 'Polling collapse check');
    await page.set('#q', 'Polling collapse check');
    await page.waitFor(hasCard('Polling collapse check'));
    expect(await page.eval(`document.querySelector('${toggle}').getAttribute('aria-expanded')`)).toBe('false');
    await page.click('#f-clear');
    await page.click('#view-features');
    await page.click('#view-board');
    expect(await page.eval(`document.querySelector('${toggle}').getAttribute('aria-expanded')`)).toBe('false');
    await page.goto(base + '/?collapse-reset#token=' + token);
    await page.waitFor(`document.querySelector('${toggle}')`);
    expect(await page.eval(`document.querySelector('${toggle}').getAttribute('aria-expanded')`)).toBe('true');
  });

  test('configurable board and feature columns: order, desktop collapsibility and soft WIP limits', async () => {
    const boardPath = join(root, '.agentboard/board.json');
    const origBoard = readFileSync(boardPath, 'utf8');
    const createdCards: string[] = [];
    const createdFeatures: string[] = [];
    try {
      const cfg = JSON.parse(origBoard);
      const custom = {
        ...cfg,
        columns: [
          { id: 'backlog', name: 'Backlog', collapsible: false, wipLimit: null },
          { id: 'needs-grilling', name: 'Needs grilling', collapsible: false, wipLimit: null },
          { id: 'todo', name: 'To do', collapsible: false, wipLimit: 2 },
          { id: 'in-progress', name: 'In progress', collapsible: true, wipLimit: 1 },
          { id: 'blocked', name: 'Blocked', collapsible: false, wipLimit: null },
          { id: 'done', name: 'Done', collapsible: true, wipLimit: null },
        ],
        featureColumns: [
          { id: 'planned', name: 'Planned', collapsible: true, wipLimit: null },
          { id: 'active', name: 'Active', collapsible: false, wipLimit: 1 },
          { id: 'done', name: 'Done', collapsible: true, wipLimit: null },
        ],
      };
      writeFileSync(boardPath, JSON.stringify(custom, null, 2) + '\n');
      const c1 = cliJson('create', 'WIP active 1', '--status', 'in-progress');
      const c2 = cliJson('create', 'WIP active 2', '--status', 'in-progress');
      const cArch = cliJson('create', 'WIP archived', '--status', 'in-progress');
      cliJson('edit', cArch.id, '--archive');
      const cTodo = cliJson('create', 'WIP mover', '--status', 'todo');
      createdCards.push(c1.id, c2.id, cArch.id, cTodo.id);
      const f1 = cliJson('feature-create', 'Feature WIP 1', '--status', 'active');
      const f2 = cliJson('feature-create', 'Feature WIP 2', '--status', 'planned');
      const fArch = cliJson('feature-create', 'Feature archived', '--status', 'active');
      cliJson('feature-edit', fArch.id, '--archive');
      createdFeatures.push(f1.id, f2.id, fArch.id);

      await page.goto(base + '/?config-cols#token=' + token);
      await page.waitFor(hasCard('WIP active 2'));
      // Desktop collapsibility follows board.json (backlog false, in-progress true, done true).
      expect(await page.eval(`getComputedStyle(document.querySelector('.col[data-col="backlog"] .col-toggle')).display`)).toBe('none');
      expect(await page.eval(`getComputedStyle(document.querySelector('.col[data-col="in-progress"] .col-toggle')).display`)).not.toBe('none');
      // Over-WIP count ignores archived cards (2 active / limit 1 -> over-wip).
      expect(await page.eval(`document.querySelector('.col[data-col="in-progress"]').classList.contains('over-wip')`)).toBe(true);
      expect(await page.eval(`document.querySelector('.col[data-col="in-progress"] .count').textContent`)).toContain('2/1');
      expect(await page.eval(`document.querySelector('.col[data-col="in-progress"] .wip-badge')?.textContent`)).toBe('Over WIP');
      // Filtering does not clear over-WIP status.
      await page.type('#q', 'no-matching-wip-xyz');
      await page.waitFor(`document.querySelector('.col[data-col="in-progress"] .count').textContent.includes('0 · 2/1')`);
      expect(await page.eval(`document.querySelector('.col[data-col="in-progress"]').classList.contains('over-wip')`)).toBe(true);
      await page.click('#f-clear');
      // Collapsing in-progress keeps over-wip styling and count visible.
      await page.click('.col[data-col="in-progress"] .col-toggle');
      expect(await page.eval(`document.querySelector('.col[data-col="in-progress"]').classList.contains('collapsed')`)).toBe(true);
      expect(await page.eval(`document.querySelector('.col[data-col="in-progress"]').classList.contains('over-wip')`)).toBe(true);
      await page.click('.col[data-col="in-progress"] .col-toggle');
      // Moving another card into in-progress succeeds and shows merged advisory warning toast.
      await page.eval(`(() => { const s = document.querySelector(${JSON.stringify(cardSel(cTodo.id) + ' select.move')}); s.value = 'in-progress'; s.dispatchEvent(new Event('change', {bubbles:true})); })()`);
      await page.waitFor(`document.querySelector('.col[data-col="in-progress"] .count').textContent.includes('3/1')`);
      await page.waitFor(`document.querySelector('.toast.warn')?.textContent.includes('over its WIP limit (3/1)')`);
      // Quick Restore of an archived card into an over-WIP column also emits a warning toast.
      await page.eval(`(() => { const s = document.querySelector('#f-archived'); s.value = 'show'; s.dispatchEvent(new Event('change', {bubbles:true})); })()`);
      await page.waitFor(hasCard('WIP archived'));
      await page.click(`${cardSel(cArch.id)} [data-fk="${cArch.id}:archive"]`);
      await page.waitFor(`document.querySelector('.col[data-col="in-progress"] .count').textContent.includes('4/1')`);
      await page.waitFor(`document.querySelector('.toast.warn')?.textContent.includes('over its WIP limit (4/1)')`);
      await page.eval(`(() => { const s = document.querySelector('#f-archived'); s.value = 'hide'; s.dispatchEvent(new Event('change', {bubbles:true})); })()`);
      // Moving a card via Alt+Right into a collapsed column restores focus to the collapsed column's toggle and announces it.
      const cKb = cliJson('create', 'Collapsed target move', '--status', 'todo');
      createdCards.push(cKb.id);
      await page.waitFor(hasCard('Collapsed target move'));
      await page.click('.col[data-col="in-progress"] .col-toggle');
      expect(await page.eval(`document.querySelector('.col[data-col="in-progress"]').classList.contains('collapsed')`)).toBe(true);
      await page.focus(`${cardSel(cKb.id)} .card-title`);
      await page.eval(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowRight', altKey:true, bubbles:true, cancelable:true}))`);
      await page.waitFor(`document.activeElement === document.querySelector('.col[data-col="in-progress"] .col-toggle')`);
      await page.waitFor(`document.querySelector('#live').textContent.includes('(column is collapsed)')`);
      await page.click('.col[data-col="in-progress"] .col-toggle');
      // Collapse board "done" and verify feature "done" starts expanded independently.
      await page.click('.col[data-col="done"] .col-toggle');
      expect(await page.eval(`document.querySelector('.col[data-col="done"]').classList.contains('collapsed')`)).toBe(true);

      // Mobile 390px: long column names keep select.move inside the card and tap targets >= 44px.
      const longCfg = {
        ...custom,
        columns: custom.columns.map((col: Json) => col.id === 'in-progress'
          ? { ...col, name: 'In progress with a very long configurable column name that should not overflow' } : col),
      };
      writeFileSync(boardPath, JSON.stringify(longCfg, null, 2) + '\n');
      await page.goto(base + '/?config-cols-mobile#token=' + token);
      await page.waitFor(`document.querySelector('.col[data-col="in-progress"] .name')?.textContent.includes('very long configurable')`);
      await page.resize(390, 844, true);
      await Bun.sleep(200);
      const mobileFit = await page.eval<Json>(`(() => {
        const card = document.querySelector(${JSON.stringify(cardSel(c1.id))});
        const sel = card.querySelector('select.move');
        const cr = card.getBoundingClientRect(), sr = sel.getBoundingClientRect();
        const toggle = document.querySelector('.col[data-col="in-progress"] .col-toggle').getBoundingClientRect();
        const addBtn = document.querySelector('.col[data-col="in-progress"] .col-head .btn').getBoundingClientRect();
        return {
          selectFits: sr.right <= cr.right + 1 && sr.left >= cr.left - 1,
          noOverflow: document.documentElement.scrollWidth <= innerWidth,
          toggleOk: toggle.width >= 44 && toggle.height >= 44,
          addBtnOk: addBtn.width >= 44 && addBtn.height >= 44,
        };
      })()`);
      expect(mobileFit).toEqual({ selectFits: true, noOverflow: true, toggleOk: true, addBtnOk: true });
      await page.resize(1400, 900);
      await page.goto(base + '/?config-cols-feat#token=' + token);
      await page.waitFor(hasCard('WIP active 2'));
      await page.click('.col[data-col="done"] .col-toggle');

      // Features view: configurable collapsibility and soft WIP limits (archived excluded).
      await page.click('#view-features');
      await page.waitFor(`document.querySelector('.col[data-col="planned"].collapsible')`);
      expect(await page.eval(`document.querySelector('.col[data-col="done"]').classList.contains('collapsed')`)).toBe(false);
      expect(await page.eval(`getComputedStyle(document.querySelector('.col[data-col="active"] .col-toggle')).display`)).toBe('none');
      expect(await page.eval(`getComputedStyle(document.querySelector('.col[data-col="planned"] .col-toggle')).display`)).not.toBe('none');
      expect(await page.eval(`document.querySelector('.col[data-col="active"] .count').textContent`)).toContain('1/1');
      expect(await page.eval(`document.querySelector('.col[data-col="active"]').classList.contains('over-wip')`)).toBe(false);
      // Collapse planned feature column.
      await page.click('.col[data-col="planned"] .col-toggle');
      expect(await page.eval(`document.querySelector('.col[data-col="planned"]').classList.contains('collapsed')`)).toBe(true);
      await page.click('.col[data-col="planned"] .col-toggle');
      // Move f2 into active to exceed feature WIP limit 1 -> succeeds with over-wip styling + toast.
      await page.eval(`(() => { const s = document.querySelector(${JSON.stringify(cardSel(f2.id) + ' select')}); s.value = 'active'; s.dispatchEvent(new Event('change', {bubbles:true})); })()`);
      await page.waitFor(`document.querySelector('.col[data-col="active"]').classList.contains('over-wip')`);
      expect(await page.eval(`document.querySelector('.col[data-col="active"] .count').textContent`)).toContain('2/1');
      await page.waitFor(`document.querySelector('.toast.warn')?.textContent.includes('over its WIP limit (2/1)')`);
      // Move f2 via feature editor into collapsed "planned" column -> restores focus to toggle and announces it.
      await page.click('.col[data-col="planned"] .col-toggle');
      expect(await page.eval(`document.querySelector('.col[data-col="planned"]').classList.contains('collapsed')`)).toBe(true);
      await page.click(`${cardSel(f2.id)} .card-title`);
      await page.waitFor(`document.querySelector('#feature-editor').open`);
      await page.eval(`(() => { const s = document.querySelector('#feature-status'); s.value = 'planned'; s.dispatchEvent(new Event('change', {bubbles:true})); })()`);
      await page.click('#feature-form button[type="submit"]');
      await page.waitFor(`!document.querySelector('#feature-editor').open`);
      await page.waitFor(`document.activeElement === document.querySelector('.col[data-col="planned"] .col-toggle')`);
      await page.waitFor(`document.querySelector('#live').textContent.includes('(column is collapsed)')`);
      await page.click('.col[data-col="planned"] .col-toggle');
    } finally {
      for (const id of createdCards) rmSync(join(root, '.agentboard/items', id + '.json'), {force:true});
      for (const id of createdFeatures) rmSync(join(root, '.agentboard/features', id + '.json'), {force:true});
      writeFileSync(boardPath, origBoard);
      await page.click('#view-board');
      await page.goto(base + '/?after-config-cols#token=' + token);
      await page.waitFor(`document.querySelector('#conn').dataset.state === 'ok'`);
    }
  });

  test('narrow layout: no horizontal overflow, controls reachable; desktop layout screenshot', async () => {
    await shot('04-desktop-final');
    await page.resize(390, 800, true);
    await Bun.sleep(300);
    const overflow = await page.eval<number>(`document.documentElement.scrollWidth - document.documentElement.clientWidth`);
    expect(overflow).toBeLessThanOrEqual(0);
    expect(await page.eval(`getComputedStyle(document.querySelector('.col')).width === document.querySelector('#board').clientWidth - 24 + 'px' || document.querySelector('.col').getBoundingClientRect().width > 300`)).toBe(true);
    const minTarget = await page.eval<number>(`Math.min(...[...document.querySelectorAll('.card button, .card select')].map(e => e.getBoundingClientRect().height))`);
    expect(minTarget).toBeGreaterThanOrEqual(26);
    await shot('05-narrow');
    // collapse toggle
    await page.click('.col .col-toggle');
    await page.waitFor(`document.querySelector('.col').classList.contains('collapsed')`);
    await page.click('.col .col-toggle');
    // editor is full-screen on narrow screens and does not overflow
    await page.click('.card-title');
    await page.waitFor(`document.querySelector('#editor').open`);
    expect(await page.eval(`document.querySelector('#editor').getBoundingClientRect().width`)).toBeLessThanOrEqual(390);
    expect(await page.eval(`document.querySelector('#editor .ed-body').scrollWidth <= document.querySelector('#editor .ed-body').clientWidth`)).toBe(true);
    await shot('06-narrow-editor');
    await page.key('Escape'); await page.waitFor(`!document.querySelector('#editor').open`);
    await page.resize(1400, 900);
  });

  test('long content does not break the layout', async () => {
    const long = 'W'.repeat(280) + ' ' + 'x'.repeat(10);
    cliJson('create', long, '--label', 'L'.repeat(80), '--assignee', 'A'.repeat(120));
    await page.waitFor(hasCard(long));
    const w = await page.eval<Json>(`(() => { const c = [...document.querySelectorAll('.card')].find(a => a.querySelector('.card-title').textContent.startsWith('WWWW')); const col = c.closest('.col'); return {card: c.getBoundingClientRect().width, col: col.getBoundingClientRect().width, over: c.scrollWidth > c.clientWidth + 1}; })()`);
    expect(w.card).toBeLessThanOrEqual(w.col); expect(w.over).toBe(false);
    await shot('07-long-content');
  });

  test('reconnect: offline shows status + keeps drafts, and recovers automatically', async () => {
    await openCard('Seed card');
    await page.set('#ed-notes', 'draft while offline');
    try {
      await page.offline(true);
      await page.waitFor(`document.querySelector('#conn').dataset.state === 'error'`, 12000, 'offline state');
      expect(await page.eval(`document.querySelector('#conn-text').innerText`)).toContain('retry in');
      expect(await page.eval(`document.querySelector('#notices').innerText`)).toContain('Connection problem');
      // saving offline never loses the draft
      await page.click('#ed-save');
      await page.waitFor(`document.querySelector('#ed-alerts').innerText.includes('Your draft is kept')`, 12000);
      expect(await page.eval(`document.querySelector('#ed-notes').value`)).toBe('draft while offline');
      await shot('08-offline');
    } finally { await page.offline(false); }
    await page.waitFor(`document.querySelector('#conn').dataset.state === 'ok'`, 25000, 'automatic recovery');
    expect(await page.eval(`document.querySelector('#ed-notes').value`)).toBe('draft while offline');
    await page.click('#ed-save');                       // after recovery the same draft saves normally
    await page.waitFor(`!document.querySelector('#editor').open`, 10000);
    expect(byTitle('Seed card').notes).toBe('draft while offline');
  });

  test('stopped bridge → unreachable message; new-process token → access-denied message', async () => {
    bridge!.kill(); await bridge!.exited;
    await page.waitFor(`document.querySelector('#conn').dataset.state === 'error'`, 15000);
    expect(await page.eval(`document.querySelector('#notices').innerText`)).toContain('Cannot reach the bridge');
    expect(await page.eval(`document.querySelectorAll('.card').length`)).toBeGreaterThan(0);   // last data still visible
    const port = new URL(base).port;
    bridge = Bun.spawn([...CLI!,'--root', root, 'serve', '--ui', BOARD, '--port', port], {stdout: 'pipe', stderr: 'pipe'});
    const oldToken = token;
    const reader = (bridge.stdout as ReadableStream<Uint8Array>).getReader(); let buf = '';
    while (!/token=\S+/.test(buf)) { const {value, done} = await reader.read(); if (done) throw new Error('bridge exited'); buf += new TextDecoder().decode(value); }
    reader.releaseLock();
    token = buf.match(/token=(\S+)/)![1];
    expect(token).not.toBe(oldToken);
    await page.waitFor(`document.querySelector('#notices').innerText.includes('Access denied')`, 25000, 'access denied');
    await page.goto(url());                               // opening the new URL works
    await page.waitFor(`document.querySelector('#conn').dataset.state === 'ok'`);
  });
});

// ---- Direct (File System Access API) mode: real FileSystemDirectoryHandle from OPFS, only the picker is stubbed ----
describe.skipIf(!ready)('board.html (direct file mode)', () => {
  let fixture: Record<string, string>;
  const picker = (files: Record<string, string>) => `(() => {
    const files = ${JSON.stringify(files)};
    window.showDirectoryPicker = async () => {
      const top = await navigator.storage.getDirectory();
      try { await top.removeEntry('proj', {recursive: true}); } catch {}
      const proj = await top.getDirectoryHandle('proj', {create: true});
      const ab = await proj.getDirectoryHandle('.agentboard', {create: true});
      const items = await ab.getDirectoryHandle('items', {create: true});
      for (const [name, text] of Object.entries(files)) {
        const dir = name.startsWith('features/') ? await ab.getDirectoryHandle('features', {create:true}) : name.startsWith('issues/') ? await ab.getDirectoryHandle('issues', {create:true}) : name === 'board.json' ? ab : items;
        const filename = name.startsWith('features/') ? name.slice('features/'.length) : name.startsWith('issues/') ? name.slice('issues/'.length) : name;
        const w = await (await dir.getFileHandle(filename, {create: true})).createWritable(); await w.write(text); await w.close();
      }
      return proj;
    };
  })()`;
  beforeAll(() => {
    if (!ready) return;
    const proj = join(tmpRoot, 'direct'); mkdirSync(proj);
    Bun.spawnSync([...CLI!,'init', proj]);
    Bun.spawnSync([...CLI!,'--root', proj, 'create', 'Direct seed', '--label', 'd1', '--criterion', 'c1']);
    fixture = {'board.json': readFileSync(join(proj, '.agentboard/board.json'), 'utf8')};
    for (const f of readdirSync(join(proj, '.agentboard/items'))) fixture[f] = readFileSync(join(proj, '.agentboard/items', f), 'utf8');
  });

  test('direct mode rejects a dependency cycle', async () => {
    const seedName = Object.keys(fixture).find(n => n.startsWith('AB-'))!;
    const seed = JSON.parse(fixture[seedName]);
    const other = {...seed, id:'AB-AAAAAAAAAAAA', title:'Direct dependent', dependencies:[seed.id]};
    const p = await chrome.newPage();
    try {
      await p.send('Page.addScriptToEvaluateOnNewDocument', {source:picker({...fixture, [other.id + '.json']:JSON.stringify(other)})});
      await p.goto(base + '/'); await p.eval(`document.querySelector('.direct-box').open = true`); await p.click('#pick-folder');
      await p.waitFor(hasCard('Direct seed'));
      await p.click('.card-title[title="Direct seed"]');
      await p.eval(`document.querySelector('#ed-dependency').value = 'AB-AAAAAAAAAAAA'`);
      await p.eval(`[...document.querySelectorAll('#editor button')].find(x => x.textContent === 'Add dependency').click()`);
      await p.click('#ed-save');
      await p.waitFor(`document.querySelector('#editor').innerText.includes('cycle')`);
      expect(await p.eval(`document.querySelector('#editor').open`)).toBe(true);
    } finally { await p.send('Page.close'); }
  });

  test('direct dependency removal works with a reachable existing cycle', async () => {
    const seedName = Object.keys(fixture).find(n => n.startsWith('AB-'))!;
    const seed = JSON.parse(fixture[seedName]);
    const b = {...seed, id:'AB-BBBBBBBBBBBB', title:'Cycle B', dependencies:['AB-CCCCCCCCCCCC']};
    const c = {...seed, id:'AB-CCCCCCCCCCCC', title:'Cycle C', dependencies:[b.id]};
    const d = {...seed, id:'AB-DDDDDDDDDDDD', title:'Remove me', dependencies:[]};
    seed.dependencies = [b.id, d.id];
    const files = {...fixture, [seedName]:JSON.stringify(seed), [b.id + '.json']:JSON.stringify(b), [c.id + '.json']:JSON.stringify(c), [d.id + '.json']:JSON.stringify(d)};
    const p = await chrome.newPage();
    try {
      await p.send('Page.addScriptToEvaluateOnNewDocument', {source:picker(files)});
      await p.goto(base + '/'); await p.eval(`document.querySelector('.direct-box').open = true`); await p.click('#pick-folder');
      await p.waitFor(hasCard('Direct seed'));
      await p.click('.card-title[title="Direct seed"]');
      await p.eval(`document.querySelector('[aria-label="Remove dependency AB-DDDDDDDDDDDD"]').click()`);
      await p.click('#ed-save');
      await p.waitFor(`!document.querySelector('#editor').open`);
      const saved = await p.eval(`(async () => { const top = await navigator.storage.getDirectory(); const ab = await (await top.getDirectoryHandle('proj')).getDirectoryHandle('.agentboard'); const items = await ab.getDirectoryHandle('items'); return JSON.parse(await (await (await items.getFileHandle(${JSON.stringify(seedName)})).getFile()).text()); })()`);
      expect(saved.dependencies).toEqual([b.id]);
    } finally { await p.send('Page.close'); }
  });

  test('direct mode ignores temporary item and feature files', async () => {
    const p = await chrome.newPage();
    try {
      await p.send('Page.addScriptToEvaluateOnNewDocument', {source:picker({...fixture, '.tmp-AB-000000000000.json':'broken', 'features/.tmp-FT-000000000000.json':'broken'})});
      await p.goto(base + '/');
      await p.eval(`document.querySelector('.direct-box').open = true`);
      await p.click('#pick-folder');
      await p.waitFor(`document.querySelector('#conn').dataset.state === 'ok'`);
      expect(await p.eval(`document.body.textContent.includes('Direct seed')`)).toBe(true);
    } finally { await p.send('Page.close'); }
  });

  test('direct mode refuses status changes when issue data exists', async () => {
    const p = await chrome.newPage();
    try {
      await p.send('Page.addScriptToEvaluateOnNewDocument', {source:picker({...fixture, 'issues/IS-0123456789AB.json':'{}'})});
      await p.goto(base + '/');
      await p.eval(`document.querySelector('.direct-box').open = true`);
      await p.click('#pick-folder');
      await p.waitFor(`document.querySelector('#conn').dataset.state === 'ok'`);
      await p.click('.card-title[title="Direct seed"]');
      await p.eval(`document.querySelector('#ed-status').value = 'done'; document.querySelector('#ed-status').dispatchEvent(new Event('change', {bubbles:true}))`);
      await p.click('#ed-save');
      await p.waitFor(`document.body.innerText.includes('Use the local bridge to change work status')`);
      expect(await p.eval(`document.querySelector('#editor').open`)).toBe(true);
      expect(await p.eval(`document.querySelector('.card-title[title="Direct seed"]').closest('.col').dataset.col`)).toBe('backlog');
    } finally { await p.send('Page.close'); }
  });

  test('direct mode refuses restoring work when issue data exists', async () => {
    const p = await chrome.newPage();
    const filename = Object.keys(fixture).find(name => name.startsWith('AB-'))!;
    const item = JSON.parse(fixture[filename]);
    item.archived = true;
    item.status = 'done';
    try {
      await p.send('Page.addScriptToEvaluateOnNewDocument', {
        source: picker({...fixture, [filename]: JSON.stringify(item), 'issues/IS-0123456789AB.json': '{}'}),
      });
      await p.goto(base + '/');
      await p.eval(`document.querySelector('.direct-box').open = true`);
      await p.click('#pick-folder');
      await p.waitFor(`document.querySelector('#conn').dataset.state === 'ok'`);
      await p.eval(`(() => { const s = document.querySelector('#f-archived'); s.value = 'only'; s.dispatchEvent(new Event('change', {bubbles:true})); })()`);
      await p.click(`${cardSel(item.id)} button[aria-label^="Restore"]`);
      await p.waitFor(`document.body.innerText.includes('Use the local bridge to change work status')`);
      expect(await p.eval(`!!document.querySelector(${JSON.stringify(cardSel(item.id))})`)).toBe(true);
    } finally { await p.send('Page.close'); }
  });

  test('direct feature lifecycle and card linking writes valid files', async () => {
    const p = await chrome.newPage();
    try {
      await p.send('Page.addScriptToEvaluateOnNewDocument', {source:picker(fixture)});
      await p.goto(base + '/');
      await p.eval(`document.querySelector('.direct-box').open = true`);
      await p.click('#pick-folder');
      await p.waitFor(`document.querySelector('#conn').dataset.state === 'ok'`);
      await p.click('#view-features');
      await p.click('#new-feature');
      await p.type('#feature-title', 'Direct lifecycle');
      await p.type('#feature-description', 'Description');
      await p.click('#feature-form button[type=submit]');
      await p.waitFor(`!document.querySelector('#feature-editor').open`);
      const id: string = await p.eval(`document.querySelector('.card[data-id^="FT-"]').dataset.id`);
      await p.click(`${cardSel(id)} .card-title`);
      await p.set('#feature-title', 'Direct edited');
      await p.set('#feature-description', 'Edited description');
      await p.click('#feature-form button[type=submit]');
      await p.waitFor(`!document.querySelector('#feature-editor').open`);
      await p.eval(`document.querySelector(${JSON.stringify(cardSel(id) + ' select')}).value = 'active'; document.querySelector(${JSON.stringify(cardSel(id) + ' select')}).dispatchEvent(new Event('change', {bubbles:true}))`);
      await p.waitFor(`document.querySelector(${JSON.stringify(cardSel(id))}).closest('.col').dataset.col === 'active'`);
      await p.click('#view-board');
      await p.click('.card-title[title="Direct seed"]');
      await p.eval(`document.querySelector('#ed-feature').value = ${JSON.stringify(id)}; document.querySelector('#ed-feature').dispatchEvent(new Event('change', {bubbles:true}))`);
      await p.click('#ed-save');
      await p.waitFor(`!document.querySelector('#editor').open`);
      expect(await p.eval(`document.querySelector('.card').textContent.includes('Direct edited')`)).toBe(true);
      await p.click('#view-features');
      await p.click(`${cardSel(id)} .card-title`);
      await p.eval(`[...document.querySelectorAll('#feature-form button')].find(b => b.textContent === 'Archive').click()`);
      await p.waitFor(`!document.querySelector('#feature-editor').open`);
      await p.click('#feature-archived');
      await p.click(`${cardSel(id)} .card-title`);
      await p.eval(`[...document.querySelectorAll('#feature-form button')].find(b => b.textContent === 'Restore').click()`);
      await p.waitFor(`!document.querySelector('#feature-editor').open`);
      await p.click('#view-board');
      await p.click('.card-title[title="Direct seed"]');
      await p.eval(`document.querySelector('#ed-feature').value = ''; document.querySelector('#ed-feature').dispatchEvent(new Event('change', {bubbles:true}))`);
      await p.click('#ed-save');
      await p.waitFor(`!document.querySelector('#editor').open`);
      const files: Record<string,string> = await p.eval(`(async () => { const ab = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('proj')).getDirectoryHandle('.agentboard'); const out = {'board.json':await (await (await ab.getFileHandle('board.json')).getFile()).text()}; for (const d of ['items','features']) { const dir = await ab.getDirectoryHandle(d); for await (const [name, handle] of dir.entries()) out[d + '/' + name] = await (await handle.getFile()).text(); } return out; })()`);
      const check = join(tmpRoot, 'direct-lifecycle-check');
      mkdirSync(join(check, '.agentboard/items'), {recursive:true});
      mkdirSync(join(check, '.agentboard/features'), {recursive:true});
      for (const [name, bytes] of Object.entries(files)) writeFileSync(join(check, '.agentboard', name), bytes);
      const result = Bun.spawnSync([...CLI!, '--root', check, '--json', 'feature-show', id]);
      expect(result.exitCode).toBe(0);
      const feature = JSON.parse(String(result.stdout));
      expect(feature.title).toBe('Direct edited');
      expect(feature.description).toBe('Edited description');
      expect(feature.status).toBe('planned');
      expect(feature.archived).toBe(false);
      expect(Bun.spawnSync([...CLI!, '--root', check, 'list', '--all']).exitCode).toBe(0);
    } finally { await p.send('Page.close'); }
  });

  test('direct card transitions update feature and custom-column progress', async () => {
    const feature = {version:'1.0.0', id:'FT-0123456789AB', revision:1, title:'Direct status', status:'planned', description:'', createdAt:'2026-01-01T00:00:00.000Z', updatedAt:'2026-01-01T00:00:00.000Z', archived:false};
    const config = JSON.parse(fixture['board.json']);
    config.columns = [{id:'backlog',name:'Backlog'}, {id:'todo',name:'Todo'}, {id:'ready',name:'Ready'}, {id:'in-progress',name:'In progress'}, {id:'shipped',name:'Shipped'}];
    const p = await chrome.newPage();
    try {
      await p.send('Page.addScriptToEvaluateOnNewDocument', {source:picker({...fixture, 'board.json':JSON.stringify(config), ['features/' + feature.id + '.json']:JSON.stringify(feature)})});
      await p.goto(base + '/');
      await p.eval(`document.querySelector('.direct-box').open = true`);
      await p.click('#pick-folder');
      await p.waitFor(`document.querySelector('#conn').dataset.state === 'ok'`);
      await p.click('.card-title[title="Direct seed"]');
      await p.eval(`document.querySelector('#ed-feature').value = 'FT-0123456789AB'; document.querySelector('#ed-feature').dispatchEvent(new Event('change', {bubbles:true})); document.querySelector('#ed-status').value = 'ready'; document.querySelector('#ed-status').dispatchEvent(new Event('change', {bubbles:true}));`);
      await p.click('#ed-save');
      await p.waitFor(`!document.querySelector('#editor').open`);
      await p.click('#view-features');
      await p.waitFor(`document.querySelector(${JSON.stringify(cardSel(feature.id))})?.closest('.col').dataset.col === 'planned'`);
      await p.click('#view-board');
      await p.click('.card-title[title="Direct seed"]');
      await p.eval(`document.querySelector('#ed-status').value = 'in-progress'; document.querySelector('#ed-status').dispatchEvent(new Event('change', {bubbles:true}));`);
      await p.click('#ed-save');
      await p.waitFor(`!document.querySelector('#editor').open`);
      await p.click('#view-features');
      await p.waitFor(`document.querySelector(${JSON.stringify(cardSel(feature.id))})?.closest('.col').dataset.col === 'active'`);
      await p.click('#view-board');
      await p.click('.card-title[title="Direct seed"]');
      await p.eval(`document.querySelector('#ed-status').value = 'shipped'; document.querySelector('#ed-status').dispatchEvent(new Event('change', {bubbles:true}));`);
      await p.click('#ed-save');
      await p.waitFor(`!document.querySelector('#editor').open`);
      await p.click('#view-features');
      await p.waitFor(`document.querySelector(${JSON.stringify(cardSel(feature.id))})?.closest('.col').dataset.col === 'done' && document.querySelector(${JSON.stringify(cardSel(feature.id))})?.textContent.includes('1 of 1 cards done')`);
    } finally { await p.send('Page.close'); }
  });

  test('direct archived status edit preserves manually moved feature', async () => {
    const feature = {version:'1.0.0', id:'FT-0123456789AB', revision:1, title:'Manual feature', status:'active', description:'', createdAt:'2026-01-01T00:00:00.000Z', updatedAt:'2026-01-01T00:00:00.000Z', archived:false};
    const cardName = Object.keys(fixture).find(name => name.startsWith('AB-'))!;
    const live = {...JSON.parse(fixture[cardName]), feature:feature.id};
    const archived = {...live, id:'AB-FFFFFFFFFFFF', title:'Archived direct', archived:true};
    const p = await chrome.newPage();
    try {
      await p.send('Page.addScriptToEvaluateOnNewDocument', {source:picker({...fixture, [cardName]:JSON.stringify(live), [archived.id + '.json']:JSON.stringify(archived), ['features/' + feature.id + '.json']:JSON.stringify(feature)})});
      await p.goto(base + '/');
      await p.eval(`document.querySelector('.direct-box').open = true`);
      await p.click('#pick-folder');
      await p.waitFor(`document.querySelector('#conn').dataset.state === 'ok'`);
      await p.eval(`document.querySelector('#f-archived').value = 'only'; document.querySelector('#f-archived').dispatchEvent(new Event('change', {bubbles:true}));`);
      await p.click('.card-title[title="Archived direct"]');
      await p.eval(`document.querySelector('#ed-status').value = 'done'; document.querySelector('#ed-status').dispatchEvent(new Event('change', {bubbles:true}));`);
      await p.click('#ed-save');
      await p.waitFor(`!document.querySelector('#editor').open`);
      const saved = await p.eval<Json>(`(async () => { const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('proj'); const dir = await (await root.getDirectoryHandle('.agentboard')).getDirectoryHandle('features'); return JSON.parse(await (await (await dir.getFileHandle('FT-0123456789AB.json')).getFile()).text()); })()`);
      expect(saved.status).toBe('active');
      expect(saved.revision).toBe(1);
    } finally { await p.send('Page.close'); }
  });

  test('direct feature sync failure preserves unsent thread draft after card edit', async () => {
    const feature = {version:'1.0.0', id:'FT-0123456789AB', revision:1, title:'Fault feature', status:'planned', description:'', createdAt:'2026-01-01T00:00:00.000Z', updatedAt:'2026-01-01T00:00:00.000Z', archived:false};
    const cardName = Object.keys(fixture).find(name => name.startsWith('AB-'))!;
    const card = {...JSON.parse(fixture[cardName]), feature:feature.id};
    card.thread = [{id:'TH-0123456789AB', kind:'question', author:null, body:'Question', replyTo:null, createdAt:feature.createdAt, updatedAt:feature.updatedAt}];
    const p = await chrome.newPage();
    try {
      await p.send('Page.addScriptToEvaluateOnNewDocument', {source:picker({...fixture, [cardName]:JSON.stringify(card), ['features/' + feature.id + '.json']:JSON.stringify(feature)})});
      await p.goto(base + '/');
      await p.eval(`document.querySelector('.direct-box').open = true`);
      await p.click('#pick-folder');
      await p.waitFor(`document.querySelector('#conn').dataset.state === 'ok'`);
      await p.eval(`(() => { const original = FileSystemFileHandle.prototype.createWritable; FileSystemFileHandle.prototype.createWritable = function(...args) { if (this.name === 'FT-0123456789AB.json') throw new Error('injected failure'); return original.apply(this, args); }; })()`);
      await p.click('.card-title[title="Direct seed"]');
      await p.set('#thread-author', 'Draft author');
      await p.set('#thread-body', 'Unsent comment');
      await p.eval(`[...document.querySelectorAll('#thread-list button')].find(b => b.textContent === 'Answer').click()`);
      await p.set('#thread-list textarea', 'Unsent answer');
      await p.eval(`document.querySelector('#ed-status').value = 'done'; document.querySelector('#ed-status').dispatchEvent(new Event('change', {bubbles:true}));`);
      await p.click('#ed-save');
      await p.waitFor(`!document.querySelector('#editor').open && document.querySelector('#toasts').textContent.includes('was saved')`);
      await p.waitFor(`document.querySelector('.card-title[title="Direct seed"]')?.closest('.col').dataset.col === 'done'`);
      await p.click('.card-title[title="Direct seed"]');
      expect(await p.eval(`document.querySelector('#thread-author').value`)).toBe('Draft author');
      expect(await p.eval(`document.querySelector('#thread-body').value`)).toBe('Unsent comment');
      expect(await p.eval(`document.querySelector('#thread-list textarea').value`)).toBe('Unsent answer');
      expect(await p.eval(`document.querySelector('#ed-status').value`)).toBe('done');
      expect(await p.eval(`document.querySelector('#ed-save').disabled`)).toBe(true);
      await p.eval(`[...document.querySelectorAll('#thread-panel button')].find(b => b.textContent === 'Post comment').click()`);
      await p.waitFor(`document.querySelector('#thread-list').textContent.includes('Unsent comment')`);
    } finally { await p.send('Page.close'); }
  });

  test('direct feature write failure identifies saved create and prevents duplicate submission', async () => {
    const feature = {version:'1.0.0', id:'FT-0123456789AB', revision:1, title:'Fault feature', status:'planned', description:'', createdAt:'2026-01-01T00:00:00.000Z', updatedAt:'2026-01-01T00:00:00.000Z', archived:false};
    const p = await chrome.newPage();
    try {
      await p.send('Page.addScriptToEvaluateOnNewDocument', {source:picker({...fixture, ['features/' + feature.id + '.json']:JSON.stringify(feature)})});
      await p.goto(base + '/');
      await p.eval(`document.querySelector('.direct-box').open = true`);
      await p.click('#pick-folder');
      await p.waitFor(`document.querySelector('#conn').dataset.state === 'ok'`);
      await p.eval(`(() => { const original = FileSystemFileHandle.prototype.createWritable; FileSystemFileHandle.prototype.createWritable = function(...args) { if (this.name === 'FT-0123456789AB.json') throw new Error('injected failure'); return original.apply(this, args); }; })()`);
      await p.click('#new-card');
      await p.set('#ed-title', 'Saved despite failure');
      await p.eval(`document.querySelector('#ed-feature').value = 'FT-0123456789AB'; document.querySelector('#ed-feature').dispatchEvent(new Event('change', {bubbles:true})); document.querySelector('#ed-status').value = 'done'; document.querySelector('#ed-status').dispatchEvent(new Event('change', {bubbles:true}));`);
      await p.click('#ed-save');
      await p.waitFor(`!document.querySelector('#editor').open && document.querySelector('#toasts').textContent.includes('Do not repeat create')`);
      const message = await p.eval<string>(`document.querySelector('#toasts').textContent`);
      expect(message).toMatch(/Card AB-[A-F0-9]{12} was saved/);
      expect(message).toContain('FT-0123456789AB');
      expect(message).toContain('For an archived card, status retries do not recalculate');
      const cards = await p.eval<Json>(`(async () => { const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('proj'); const dir = await (await root.getDirectoryHandle('.agentboard')).getDirectoryHandle('items'); const found = []; for await (const [name, handle] of dir.entries()) { const item = JSON.parse(await (await handle.getFile()).text()); if (item.title === 'Saved despite failure') found.push(item.id); } return found; })()`);
      expect(cards).toHaveLength(1);
      expect(message).toContain(cards[0]);
      await p.click('#new-card');
      expect(await p.eval(`document.querySelector('#ed-title').value`)).toBe('');
    } finally { await p.send('Page.close'); }
  });

  test('direct preflight failure leaves the edited card unchanged', async () => {
    const feature = {version:'1.0.0', id:'FT-0123456789AB', revision:1, title:'Direct failure', status:'planned', description:'', createdAt:'2026-01-01T00:00:00.000Z', updatedAt:'2026-01-01T00:00:00.000Z', archived:false};
    const p = await chrome.newPage();
    try {
      await p.send('Page.addScriptToEvaluateOnNewDocument', {source:picker({...fixture, ['features/' + feature.id + '.json']:JSON.stringify(feature)})});
      await p.goto(base + '/');
      await p.eval(`document.querySelector('.direct-box').open = true`);
      await p.click('#pick-folder');
      await p.waitFor(`document.querySelector('#conn').dataset.state === 'ok'`);
      await p.click('.card-title[title="Direct seed"]');
      await p.eval(`document.querySelector('#ed-feature').value = 'FT-0123456789AB'; document.querySelector('#ed-feature').dispatchEvent(new Event('change', {bubbles:true}));`);
      await p.eval(`(async () => { const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('proj'); const ab = await root.getDirectoryHandle('.agentboard'); const dir = await ab.getDirectoryHandle('items'); const w = await (await dir.getFileHandle('AB-FFFFFFFFFFFF.json', {create:true})).createWritable(); await w.write('{'); await w.close(); })()`);
      await p.click('#ed-save');
      await p.waitFor(`document.querySelector('#ed-form').textContent.includes('not valid UTF-8 JSON')`);
      const card = await p.eval<Json>(`(async () => { const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('proj'); const dir = await (await root.getDirectoryHandle('.agentboard')).getDirectoryHandle('items'); for await (const [name, handle] of dir.entries()) if (name !== 'AB-FFFFFFFFFFFF.json') return JSON.parse(await (await handle.getFile()).text()); })()`);
      expect(card.feature).toBeNull();
      expect(card.revision).toBe(1);
    } finally { await p.send('Page.close'); }
  });

  test('direct card writes reject unknown and archived feature links', async () => {
    const id = 'FT-0123456789AB';
    const feature = {version:'1.0.0', id, revision:1, title:'Archived direct feature', status:'planned', description:'', createdAt:'2026-01-01T00:00:00.000Z', updatedAt:'2026-01-01T00:00:00.000Z', archived:true};
    const p = await chrome.newPage();
    try {
      await p.send('Page.addScriptToEvaluateOnNewDocument', {source:picker({...fixture, ['features/' + id + '.json']:JSON.stringify(feature, null, 2) + '\n'})});
      await p.goto(base + '/');
      await p.eval(`document.querySelector('.direct-box').open = true`);
      await p.click('#pick-folder');
      await p.waitFor(`document.querySelector('#conn').dataset.state === 'ok'`);
      for (const [link, message] of [['FT-FFFFFFFFFFFF', 'Unknown feature'], [id, 'Feature is archived']]) {
        await p.click('.card-title[title="Direct seed"]');
        await p.eval(`(() => { const s = document.querySelector('#ed-feature'); const o = document.createElement('option'); o.value = ${JSON.stringify(link)}; o.textContent = 'Injected'; s.append(o); s.value = o.value; s.dispatchEvent(new Event('change', {bubbles:true})); })()`);
        await p.click('#ed-save');
        await p.waitFor(`document.querySelector('#ed-form').textContent.includes(${JSON.stringify(message)})`);
        await p.click('#ed-cancel');
        await p.click('#cf-form button[value=ok]');
        await p.waitFor(`!document.querySelector('#editor').open`);
      }
    } finally { await p.send('Page.close'); }
  });

  test('direct mode rejects hostile feature files without rewriting', async () => {
    const feature = {version:'1.0.0', id:'FT-0123456789AB', revision:1, title:'Hostile', status:'planned', description:'', createdAt:'2026-01-01T00:00:00.000Z', updatedAt:'2026-01-01T00:00:00.000Z', archived:false};
    const cases = [
      {name:'FT-0123456789AB.json', value:{...feature, status:'missing'}, error:'Invalid feature status'},
      {name:'FT-0123456789AB.json', value:{...feature, title:3}, error:'Invalid feature text'},
      {name:'FT-0123456789AB.json', value:{...feature, version:'0.9.0'}, error:'Invalid feature structure or version'},
      {name:'FT-0123456789AB.json', value:JSON.parse(JSON.stringify(feature).replace(/}$/, ',"__proto__":{}}')), error:'Invalid feature structure or version'},
      {name:'FT-000000000000.json', value:feature, error:'filename'},
    ];
    for (const testCase of cases) {
      const p = await chrome.newPage();
      const bytes = JSON.stringify(testCase.value, null, 2) + '\n';
      try {
        await p.send('Page.addScriptToEvaluateOnNewDocument', {source:picker({...fixture, ['features/' + testCase.name]:bytes})});
        await p.goto(base + '/');
        await p.eval(`document.querySelector('.direct-box').open = true`);
        await p.click('#pick-folder');
        await p.waitFor(`document.querySelector('#conn').dataset.state === 'error'`);
        expect(await p.eval(`document.body.textContent.toLowerCase()`)).toContain(testCase.error.toLowerCase());
        const written = await p.eval(`(async () => { const ab = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('proj')).getDirectoryHandle('.agentboard'); return (await (await (await ab.getDirectoryHandle('features')).getFileHandle(${JSON.stringify(testCase.name)})).getFile()).text(); })()`);
        expect(written).toBe(bytes);
      } finally { await p.send('Page.close'); }
    }
  });

  test('direct mode rejects duplicate feature IDs without rewriting either file', async () => {
    const feature = {version:'1.0.0', id:'FT-0123456789AB', revision:1, title:'Duplicate', status:'planned', description:'', createdAt:'2026-01-01T00:00:00.000Z', updatedAt:'2026-01-01T00:00:00.000Z', archived:false};
    const bytes = JSON.stringify(feature, null, 2) + '\n';
    const names = ['FT-0123456789AB.json', 'FT-AAAAAAAAAAAA.json'];
    const p = await chrome.newPage();
    try {
      await p.send('Page.addScriptToEvaluateOnNewDocument', {source:picker({...fixture, ['features/' + names[0]]:bytes, ['features/' + names[1]]:bytes})});
      await p.goto(base + '/');
      await p.eval(`document.querySelector('.direct-box').open = true`);
      await p.click('#pick-folder');
      await p.waitFor(`document.querySelector('#conn').dataset.state === 'error'`);
      expect(await p.eval(`document.body.textContent.toLowerCase()`)).toContain('filename');
      for (const name of names) {
        expect(await p.eval(`(async () => { const ab = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('proj')).getDirectoryHandle('.agentboard'); return (await (await (await ab.getDirectoryHandle('features')).getFileHandle(${JSON.stringify(name)})).getFile()).text(); })()`)).toBe(bytes);
      }
    } finally { await p.send('Page.close'); }
  });

  test('direct feature edit matches the real CLI file bytes', async () => {
    const source = join(tmpRoot, 'bytes-source');
    mkdirSync(source);
    expect(Bun.spawnSync([...CLI!, 'init', source]).exitCode).toBe(0);
    const created = Bun.spawnSync([...CLI!, '--root', source, '--json', 'feature-create', 'Byte feature']);
    expect(created.exitCode).toBe(0);
    const feature = JSON.parse(String(created.stdout));
    const files: Record<string,string> = {'board.json':readFileSync(join(source, '.agentboard/board.json'), 'utf8')};
    files['features/' + feature.id + '.json'] = readFileSync(join(source, '.agentboard/features', feature.id + '.json'), 'utf8');
    const cliCopy = join(tmpRoot, 'bytes-cli-copy');
    cpSync(source, cliCopy, {recursive:true});
    const edited = Bun.spawnSync([...CLI!, '--root', cliCopy, '--json', 'feature-edit', feature.id, '--title', 'Byte edited', '--description', 'Byte description']);
    expect(edited.exitCode).toBe(0);
    const expected = readFileSync(join(cliCopy, '.agentboard/features', feature.id + '.json'), 'utf8');
    const timestamp = JSON.parse(expected).updatedAt;
    const p = await chrome.newPage();
    try {
      await p.send('Page.addScriptToEvaluateOnNewDocument', {source:picker(files)});
      await p.goto(base + '/');
      await p.eval(`document.querySelector('.direct-box').open = true`);
      await p.click('#pick-folder');
      await p.waitFor(`document.querySelector('#conn').dataset.state === 'ok'`);
      await p.click('#view-features');
      await p.click(`${cardSel(feature.id)} .card-title`);
      await p.set('#feature-title', 'Byte edited');
      await p.set('#feature-description', 'Byte description');
      await p.eval(`(() => { const NativeDate = Date; window.Date = class extends NativeDate { constructor(...args) { super(...(args.length ? args : [${JSON.stringify(timestamp)}])); } static now() { return NativeDate.parse(${JSON.stringify(timestamp)}); } }; })()`);
      await p.click('#feature-form button[type=submit]');
      await p.waitFor(`!document.querySelector('#feature-editor').open`);
      const actual = await p.eval<string>(`(async () => { const ab = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('proj')).getDirectoryHandle('.agentboard'); return (await (await (await ab.getDirectoryHandle('features')).getFileHandle(${JSON.stringify(feature.id + '.json')})).getFile()).text(); })()`);
      expect(actual).toBe(expected);
    } finally { await p.send('Page.close'); }
  });

  test('direct feature creation writes canonical bytes accepted by the CLI', async () => {
    const p = await chrome.newPage();
    await p.send('Page.addScriptToEvaluateOnNewDocument', {source:picker(fixture)});
    await p.goto(base + '/');
    await p.eval(`document.querySelector('.direct-box').open = true`);
    await p.click('#pick-folder');
    await p.waitFor(`document.querySelector('#conn').dataset.state === 'ok'`);
    await p.click('#view-features');
    await p.click('#new-feature');
    await p.type('#feature-title', 'Direct feature');
    await p.click('#feature-form button[type=submit]');
    await p.waitFor(`!document.querySelector('#feature-editor').open`);
    const bytes: string = await p.eval(`(async () => {
      const ab = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('proj')).getDirectoryHandle('.agentboard');
      const dir = await ab.getDirectoryHandle('features');
      for await (const [, handle] of dir.entries()) return (await handle.getFile()).text();
    })()`);
    const feature = JSON.parse(bytes);
    expect(bytes).toBe(JSON.stringify(feature, null, 2) + '\n');
    const check = join(tmpRoot, 'direct-feature-check');
    mkdirSync(join(check, '.agentboard/features'), {recursive:true});
    mkdirSync(join(check, '.agentboard/items'), {recursive:true});
    writeFileSync(join(check, '.agentboard/board.json'), fixture['board.json']);
    writeFileSync(join(check, '.agentboard/features', feature.id + '.json'), bytes);
    expect(Bun.spawnSync([...CLI!, '--root', check, 'feature-show', feature.id]).exitCode).toBe(0);
  });

  test('invalid and newer direct feature files are rejected without rewriting', async () => {
    const feature = {
      version:'1.0.0', id:'FT-0123456789AB', revision:1, title:'Invalid feature', status:'planned',
      description:'', createdAt:'2026-01-01T00:00:00.000Z', updatedAt:'2026-01-01T00:00:00.000Z', archived:false,
    };
    for (const value of [{...feature, revision:0}, {...feature, version:'99.0.0'}]) {
      const name = 'features/' + feature.id + '.json';
      const bytes = JSON.stringify(value, null, 2) + '\n';
      const p = await chrome.newPage();
      await p.send('Page.addScriptToEvaluateOnNewDocument', {source:picker({...fixture, [name]:bytes})});
      await p.goto(base + '/');
      await p.eval(`document.querySelector('.direct-box').open = true`);
      await p.click('#pick-folder');
      await p.waitFor(`document.querySelector('#conn').dataset.state === 'error' && document.body.textContent.includes(${JSON.stringify(value.revision === 0 ? 'Invalid feature ID or revision' : 'newer AgentBoard')})`);
      const actual = await p.eval(`(async () => {
        const ab = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('proj')).getDirectoryHandle('.agentboard');
        const dir = await ab.getDirectoryHandle('features');
        return (await (await dir.getFileHandle(${JSON.stringify(feature.id + '.json')})).getFile()).text();
      })()`);
      expect(actual).toBe(bytes);
    }
  });

  test('upgrades legacy files to the same bytes as the CLI', async () => {
    const source = join(HERE, 'ts/fixtures/v1-board');
    const files: Record<string, string> = {'board.json': readFileSync(join(source, 'board.json'), 'utf8')};
    for (const name of readdirSync(join(source, 'items'))) files[name] = readFileSync(join(source, 'items', name), 'utf8');
    const expected = join(tmpRoot, 'legacy-expected');
    mkdirSync(join(expected, '.agentboard/items'), {recursive:true});
    for (const [name, value] of Object.entries(files)) writeFileSync(name === 'board.json' ? join(expected, '.agentboard/board.json') : join(expected, '.agentboard/items', name), value);
    expect(Bun.spawnSync([...CLI!, '--root', expected, 'list', '--all']).exitCode).toBe(0);
    const p = await chrome.newPage();
    await p.send('Page.addScriptToEvaluateOnNewDocument', {source:picker(files)});
    await p.goto(base + '/');
    await p.eval(`document.querySelector('.direct-box').open = true`);
    await p.click('#pick-folder');
    await p.waitFor(`document.querySelector('#conn').dataset.state === 'ok'`);
    const written: Record<string, string> = await p.eval(`(async () => { const ab = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('proj')).getDirectoryHandle('.agentboard'); const items = await ab.getDirectoryHandle('items'); const out = {'board.json':await (await (await ab.getFileHandle('board.json')).getFile()).text()}; for await (const [n,h] of items.entries()) out[n] = await (await h.getFile()).text(); return out; })()`);
    for (const [name, value] of Object.entries(written)) expect(value).toBe(readFileSync(name === 'board.json' ? join(expected, '.agentboard/board.json') : join(expected, '.agentboard/items', name), 'utf8'));
  });

  test('custom fields: a 1.1.0 board upgrades to the CLI bytes and UI edits write values the CLI accepts', async () => {
    const proj = join(tmpRoot, 'direct-fields'); mkdirSync(proj);
    Bun.spawnSync([...CLI!, 'init', proj]);
    const run = (...args: string[]) => { const r = Bun.spawnSync([...CLI!, '--root', proj, '--json', ...args]); if (r.exitCode !== 0) throw new Error(String(r.stderr)); return JSON.parse(String(r.stdout)); };
    run('field-add', 'points', '--type', 'number');
    const card = run('create', 'Old card');
    // Rewrite the files the way version 1.1.0 wrote them (no fields), keeping the field definition out.
    const boardPath = join(proj, '.agentboard/board.json'), cardPath = join(proj, '.agentboard/items', card.id + '.json');
    const rawBoard = JSON.parse(readFileSync(boardPath, 'utf8'));
    const { fields: _bf, ...boardRest } = rawBoard;
    boardRest.columns = boardRest.columns.map(({ id, name }: Json) => ({ id, name }));
    boardRest.featureColumns = boardRest.featureColumns.map(({ id, name }: Json) => ({ id, name }));
    writeFileSync(boardPath, JSON.stringify({ ...boardRest, version: '1.1.0' }, null, 2) + '\n');
    const { fields: _cf, dependencies: _cd, ...cardRest } = JSON.parse(readFileSync(cardPath, 'utf8'));
    writeFileSync(cardPath, JSON.stringify({ ...cardRest, version: '1.1.0' }, null, 2) + '\n');
    const files: Record<string, string> = { 'board.json': readFileSync(boardPath, 'utf8'), [card.id + '.json']: readFileSync(cardPath, 'utf8') };
    // The CLI's upgrade of the same bytes is the reference.
    const reference = join(tmpRoot, 'direct-fields-ref'); cpSync(proj, reference, { recursive: true });
    expect(Bun.spawnSync([...CLI!, '--root', reference, 'list', '--all']).exitCode).toBe(0);
    const p = await chrome.newPage();
    await p.send('Page.addScriptToEvaluateOnNewDocument', { source: picker(files) });
    await p.goto(base + '/'); await p.eval(`document.querySelector('.direct-box').open = true`); await p.click('#pick-folder');
    await p.waitFor(`document.querySelector('#conn').dataset.state === 'ok'`);
    const read = `(async () => { const ab = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('proj')).getDirectoryHandle('.agentboard'); const items = await ab.getDirectoryHandle('items'); const out = {'board.json': await (await (await ab.getFileHandle('board.json')).getFile()).text()}; for await (const [n, h] of items.entries()) out[n] = await (await h.getFile()).text(); return out; })()`;
    const upgraded: Record<string, string> = await p.eval(read);
    expect(JSON.parse(upgraded['board.json'])).toMatchObject({ version: '1.3.0', fields: [] });
    expect(upgraded['board.json']).toBe(readFileSync(join(reference, '.agentboard/board.json'), 'utf8'));
    expect(upgraded[card.id + '.json']).toContain('"fields": {}');
    expect(upgraded[card.id + '.json']).toBe(readFileSync(join(reference, '.agentboard/items', card.id + '.json'), 'utf8'));
  });

  test('configurable columns: direct mode accepts hand-edited 1.3.0 omitted defaults without rewriting board.json and upgrades non-canonical 1.2.0 to exact CLI bytes', async () => {
    const handBoard = JSON.stringify({
      version: '1.3.0',
      name: 'hand',
      columns: [
        { id: 'backlog', name: 'Backlog' },
        { id: 'doing', name: 'Doing', collapsible: true, wipLimit: 1 },
      ],
      featureColumns: [{ id: 'planned', name: 'Planned' }, { id: 'done', name: 'Done', collapsible: true }],
      fields: [],
    }, null, 2) + '\n';
    const cardName = Object.keys(fixture).find(n => n !== 'board.json')!;
    const card = { ...JSON.parse(fixture[cardName]), status: 'doing' };
    const p = await chrome.newPage();
    await p.send('Page.addScriptToEvaluateOnNewDocument', { source: picker({ 'board.json': handBoard, [cardName]: JSON.stringify(card, null, 2) + '\n' }) });
    await p.goto(base + '/'); await p.eval(`document.querySelector('.direct-box').open = true`); await p.click('#pick-folder');
    await p.waitFor(`document.querySelector('.col[data-col="doing"] .count')?.textContent.includes('1/1')`, 10000);
    expect(await p.eval(`getComputedStyle(document.querySelector('.col[data-col="backlog"] .col-toggle')).display`)).toBe('none');
    expect(await p.eval(`getComputedStyle(document.querySelector('.col[data-col="doing"] .col-toggle')).display`)).not.toBe('none');
    const diskBoard = await p.eval(`(async () => { const ab = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('proj')).getDirectoryHandle('.agentboard'); return (await (await ab.getFileHandle('board.json')).getFile()).text(); })()`);
    expect(diskBoard).toBe(handBoard);

    // Non-canonical key order (fields before name) in 1.2.0 upgrades to byte-identical CLI output.
    const reordered120 = JSON.stringify({
      fields: [],
      featureColumns: [{ id: 'planned', name: 'Planned' }, { id: 'done', name: 'Done' }],
      columns: [{ id: 'backlog', name: 'Backlog' }, { id: 'doing', name: 'Doing' }, { id: 'done', name: 'Done' }],
      name: 'reordered',
      version: '1.2.0',
    }, null, 2) + '\n';
    const refDir = join(tmpRoot, 'direct-reordered-120-ref');
    mkdirSync(join(refDir, '.agentboard/items'), { recursive: true });
    writeFileSync(join(refDir, '.agentboard/board.json'), reordered120);
    writeFileSync(join(refDir, '.agentboard/items', cardName), JSON.stringify(card, null, 2) + '\n');
    expect(Bun.spawnSync([...CLI!, '--root', refDir, 'list', '--all']).exitCode).toBe(0);
    const p2 = await chrome.newPage();
    await p2.send('Page.addScriptToEvaluateOnNewDocument', { source: picker({ 'board.json': reordered120, [cardName]: JSON.stringify(card, null, 2) + '\n' }) });
    await p2.goto(base + '/'); await p2.eval(`document.querySelector('.direct-box').open = true`); await p2.click('#pick-folder');
    await p2.waitFor(`document.querySelector('#conn').dataset.state === 'ok'`, 10000);
    const upgradedBoard = await p2.eval(`(async () => { const ab = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('proj')).getDirectoryHandle('.agentboard'); return (await (await ab.getFileHandle('board.json')).getFile()).text(); })()`);
    expect(upgradedBoard).toBe(readFileSync(join(refDir, '.agentboard/board.json'), 'utf8'));
  });

  test('custom fields: direct mode edits values and writes bytes the CLI accepts', async () => {
    const proj = join(tmpRoot, 'direct-fields-edit'); mkdirSync(proj);
    Bun.spawnSync([...CLI!, 'init', proj]);
    const run = (...args: string[]) => { const r = Bun.spawnSync([...CLI!, '--root', proj, '--json', ...args]); if (r.exitCode !== 0) throw new Error(String(r.stderr)); return JSON.parse(String(r.stdout)); };
    run('field-add', 'points', '--type', 'number');
    run('field-add', 'ready', '--type', 'boolean');
    run('create', 'Estimate me', '--field', 'points=2');
    const files: Record<string, string> = { 'board.json': readFileSync(join(proj, '.agentboard/board.json'), 'utf8') };
    for (const f of readdirSync(join(proj, '.agentboard/items'))) files[f] = readFileSync(join(proj, '.agentboard/items', f), 'utf8');
    const p = await chrome.newPage();
    await p.send('Page.addScriptToEvaluateOnNewDocument', { source: picker(files) });
    await p.goto(base + '/'); await p.eval(`document.querySelector('.direct-box').open = true`); await p.click('#pick-folder');
    await p.waitFor(`document.querySelector('.cfields')?.innerText.includes('2')`, 10000, 'direct load with fields');
    await p.click('.card-title[title="Estimate me"]'); await p.waitFor(`document.querySelector('#editor').open`);
    await p.set('#ed-cf-points', '13');
    await p.eval(`(() => { const r = document.querySelector('#ed-cf-ready'); r.value = 'false'; r.dispatchEvent(new Event('change', {bubbles: true})); })()`);
    await p.click('#ed-save'); await p.waitFor(`!document.querySelector('#editor').open`);
    await p.waitFor(`document.querySelector('.cfields')?.innerText.includes('13')`);
    const read = `(async () => { const ab = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('proj')).getDirectoryHandle('.agentboard'); const items = await ab.getDirectoryHandle('items'); const out = {'board.json': await (await (await ab.getFileHandle('board.json')).getFile()).text()}; for await (const [n, h] of items.entries()) out[n] = await (await h.getFile()).text(); return out; })()`;
    const written: Record<string, string> = await p.eval(read);
    const check = join(tmpRoot, 'direct-fields-check'); mkdirSync(join(check, '.agentboard/items'), { recursive: true });
    for (const [n, t] of Object.entries(written)) writeFileSync(n === 'board.json' ? join(check, '.agentboard/board.json') : join(check, '.agentboard/items', n), t);
    const listed = JSON.parse(String(Bun.spawnSync([...CLI!, '--root', check, '--json', 'list', '--field', 'points=13']).stdout));
    expect(listed.map((i: Json) => i.title)).toEqual(['Estimate me']);
    expect(listed[0]).toMatchObject({ revision: 2, fields: { points: 13, ready: false } });
    expect(Object.keys(listed[0].fields)).toEqual(['points', 'ready']);   // definition order, like the CLI writes
  });

  test('newer card is reported and never rewritten', async () => {
    const name = Object.keys(fixture).find(n => n !== 'board.json')!;
    const invalid = JSON.stringify({...JSON.parse(fixture[name]), version:'99.0.0'}, null, 2) + '\n';
    const p = await chrome.newPage();
    await p.send('Page.addScriptToEvaluateOnNewDocument', {source:picker({...fixture, [name]:invalid})});
    await p.goto(base + '/'); await p.eval(`document.querySelector('.direct-box').open = true`); await p.click('#pick-folder');
    await p.waitFor(`document.body.innerText.includes('newer AgentBoard')`);
    const bytes = await p.eval(`(async () => { const top = await navigator.storage.getDirectory(); const proj = await top.getDirectoryHandle('proj'); const ab = await proj.getDirectoryHandle('.agentboard'); const items = await ab.getDirectoryHandle('items'); return (await (await items.getFileHandle(${JSON.stringify(name)})).getFile()).text(); })()`);
    expect(bytes).toBe(invalid);
  });

  test('unsupported browsers get a bridge-fallback explanation', async () => {
    const p = await chrome.newPage();
    await p.send('Page.addScriptToEvaluateOnNewDocument', {source: `Object.defineProperty(window, 'showDirectoryPicker', {value: undefined, configurable: true});`});
    await p.goto(`${base}/`);
    await p.waitFor(`document.body.innerText.includes('Not supported in this browser')`);
    expect(await p.eval(`document.body.innerText.includes('local bridge')`)).toBe(true);
  });

  test('pick folder → board loads, warning is visible, edits write valid files the CLI validator accepts', async () => {
    const p = await chrome.newPage();
    await p.send('Page.addScriptToEvaluateOnNewDocument', {source: picker(fixture)});
    await p.goto(`${base}/`);                              // bridge page without a token → direct option
    await p.eval(`document.querySelector('.direct-box').open = true`);
    await p.click('#pick-folder');
    await p.waitFor(`[...document.querySelectorAll('.card-title')].some(x => x.textContent === 'Direct seed')`, 10000, 'direct load');
    expect(await p.eval(`document.querySelector('#notices').innerText`)).toContain('concurrent updates can be lost');
    expect(await p.eval(`document.querySelector('#mode-badge').innerText`)).toContain('Direct file mode');
    // create + edit through the UI
    await p.click('#new-card'); await p.waitFor(`document.querySelector('#editor').open`);
    await p.type('#ed-title', 'Direct created'); await p.type('#ed-labels', 'x'); await p.key('Enter');
    await p.click('#ed-save'); await p.waitFor(`!document.querySelector('#editor').open`);
    await p.waitFor(`[...document.querySelectorAll('.card-title')].some(x => x.textContent === 'Direct created')`, 8000);
    await p.click(`.card-title[title="Direct seed"]`); await p.waitFor(`document.querySelector('#editor').open`);
    await p.set('#thread-body', 'Direct question');
    await p.eval(`[...document.querySelectorAll('#thread-panel button')].find(b => b.textContent === 'Post question').click()`);
    await p.waitFor(`document.querySelector('#thread-list').textContent.includes('Direct question')`);
    await p.eval(`[...document.querySelectorAll('#thread-list button')].find(b => b.textContent === 'Answer').click()`);
    await p.set('#thread-list textarea', 'Direct answer');
    await p.eval(`[...document.querySelectorAll('#thread-list button')].find(b => b.textContent === 'Post answer').click()`);
    await p.waitFor(`document.querySelector('#thread-list').textContent.includes('answered')`);
    await p.eval(`[...document.querySelectorAll('#thread-list button')].find(b => b.textContent === 'Edit').click()`);
    await p.set('#thread-list textarea', 'Edited direct question');
    await p.eval(`[...document.querySelectorAll('#thread-list button')].find(b => b.textContent === 'Save entry').click()`);
    await p.waitFor(`document.querySelector('#thread-list').textContent.includes('Edited direct question')`);
    await p.set('#ed-notes', 'direct note'); await p.click('#ed-save'); await p.waitFor(`!document.querySelector('#editor').open`);
    await p.waitFor(`true`);
    // read the files the browser wrote and validate them with the real CLI validator
    const written: Record<string, string> = await p.eval(`(async () => { const top = await navigator.storage.getDirectory(); const ab = await (await top.getDirectoryHandle('proj')).getDirectoryHandle('.agentboard'); const out = {}; const items = await ab.getDirectoryHandle('items'); out['board.json'] = await (await (await ab.getFileHandle('board.json')).getFile()).text(); for await (const [n, h] of items.entries()) out[n] = await (await h.getFile()).text(); return out; })()`);
    const check = join(tmpRoot, 'direct-check'); mkdirSync(join(check, '.agentboard/items'), {recursive: true});
    for (const [n, t] of Object.entries(written)) writeFileSync(n === 'board.json' ? join(check, '.agentboard/board.json') : join(check, '.agentboard/items', n), t);
    const r = Bun.spawnSync([...CLI!,'--root', check, '--json', 'list', '--all']);
    expect(r.exitCode).toBe(0);
    const list = JSON.parse(String(r.stdout));
    expect(list.map((i: Json) => i.title).sort()).toEqual(['Direct created', 'Direct seed']);
    const seed = list.find((i: Json) => i.title === 'Direct seed');
    expect(seed.notes).toBe('direct note'); expect(seed.revision).toBe(5); expect(seed.thread).toHaveLength(2); expect(seed.thread[0].body).toBe('Edited direct question'); expect(seed.thread[1].replyTo).toBe(seed.thread[0].id); expect(seed.labels).toEqual(['d1']);
  });
});

describe.skipIf(!ready)('board.html (opened as a local file)', () => {
  test('loads from file:// and shows the launch screen (direct mode picker itself needs a human)', async () => {
    const p = await chrome.newPage();
    const errors: string[] = [];
    chrome.on(m => { if (m.sessionId === p.sid && m.method === 'Runtime.exceptionThrown') errors.push(JSON.stringify(m.params.exceptionDetails)); });
    await p.goto(pathToFileURL(BOARD).href);
    await p.waitFor(`document.body.innerText.includes('opened as a local file')`);
    expect(errors).toEqual([]);
    const info = await p.eval<Json>(`({secure: window.isSecureContext, picker: typeof window.showDirectoryPicker, opfs: !!(navigator.storage && navigator.storage.getDirectory)})`);
    // Record what this Chrome reports so the result is visible in the test output.
    console.log('file:// context:', JSON.stringify(info));
  });
});
