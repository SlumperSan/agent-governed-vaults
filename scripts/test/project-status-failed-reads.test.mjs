// @ts-check
/**
 * A `git` or `gh` read that failed must not be printed as "Clean", "none" or "building". Runs the
 * real `scripts/status.mjs` with both faked, so nothing reaches a network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { gateCaveats } from '../lib/project-status.mjs';

const SCRIPT = fileURLToPath(new URL('../status.mjs', import.meta.url));
const FAKE = new URL('./fixtures/fake-child-process.mjs', import.meta.url).href;

const ok = (stdout) => ({ status: 0, stdout });
const failed = { status: 1, stdout: '' };
const HEALTHY = {
  'git status': ok(''),
  'git branch': ok('  origin/fix/example'),
  'gh pr': ok('[]'),
  'gh issue': ok('[]'),
};

function board(overrides, ...flags) {
  const r = spawnSync(process.execPath, ['--import', FAKE, SCRIPT, '--md', '--no-ci', ...flags], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GATE_STATE_PATH: 'no-such-gate-state.json',
      AGV_VAULT_ROOT: 'no-such-vault',
      FAKE_CHILD_PROCESS: JSON.stringify({ ...HEALTHY, ...overrides }),
    },
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

test('control: successful empty reads print Clean, none and building', () => {
  const out = board({});
  assert.match(out, /^Clean\.$/m);
  assert.match(out, /Open PRs: none/);
  assert.match(out, /Open issues: none/);
  assert.match(out, /\| `fix\/example` \| building \|/);
});

test('a failed git status is unknown, not Clean', () => {
  const out = board({ 'git status': failed });
  assert.doesNotMatch(out, /^Clean\.$/m);
  assert.match(out, /Working copy unknown: `git status` failed/);
});

test('a failed PR list is unknown, not none, and its branches are not called building', () => {
  const out = board({ 'gh pr': failed });
  assert.match(out, /Open PRs: unknown/);
  assert.match(out, /Open issues: none/);
  assert.match(out, /\| `fix\/example` \| unknown \|/);
});

test('a failed issue list is unknown, not none', () => {
  const out = board({ 'gh issue': failed });
  assert.match(out, /Open PRs: none/);
  assert.match(out, /Open issues: unknown/);
});

test('both gh reads failing is reported in markdown, not omitted', () => {
  const out = board({ 'gh pr': failed, 'gh issue': failed });
  assert.match(out, /## GitHub\s+unavailable/);
});

test('--no-gh does not claim a branch has no PR', () => {
  assert.match(board({}, '--no-gh'), /\| `fix\/example` \| unknown \|/);
});

test('the terminal board says unknown too', () => {
  const r = spawnSync(process.execPath, ['--import', FAKE, SCRIPT, '--no-ci'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      AGV_VAULT_ROOT: 'no-such-vault',
      FAKE_CHILD_PROCESS: JSON.stringify({ ...HEALTHY, 'git status': failed, 'gh pr': failed }),
    },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /working copy unknown: git status failed/);
  assert.match(r.stdout, /unknown open PR\(s\): unknown/);
  assert.match(r.stdout, /0 open issue\(s\): none/);
});

test('github.up, which the dashboard reads, is false when either list failed', () => {
  const lib = new URL('../lib/project-status.mjs', import.meta.url).href;
  const code = `const { collect } = await import(${JSON.stringify(lib)});`
    + 'process.stdout.write(String(collect({ ci: false, vault: "no-such-vault" }).github.up));';
  const up = (overrides) => spawnSync(process.execPath, ['--import', FAKE, '--input-type=module', '-e', code], {
    encoding: 'utf8',
    env: { ...process.env, FAKE_CHILD_PROCESS: JSON.stringify({ ...HEALTHY, ...overrides }) },
  }).stdout;
  assert.equal(up({}), 'true');
  assert.equal(up({ 'gh pr': failed }), 'false');
  assert.equal(up({ 'gh issue': failed }), 'false');
});

for (const [name, stdout] of [['an object', '{"message":"x"}'], ['null', 'null']]) {
  test(`a successful gh read that returns ${name} is unknown, not none`, () => {
    const out = board({ 'gh pr': ok(stdout), 'gh issue': ok('[]') });
    assert.match(out, /Open PRs: unknown/);
    const other = board({ 'gh pr': ok('[]'), 'gh issue': ok(stdout) });
    assert.match(other, /Open issues: unknown/);
  });
}

test('a failed git branch is unknown on both boards', () => {
  assert.match(board({ 'git branch': failed }), /## Sprints in flight\s+Unknown: `git branch` failed/);
  const r = spawnSync(process.execPath, ['--import', FAKE, SCRIPT, '--no-ci'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      AGV_VAULT_ROOT: 'no-such-vault',
      FAKE_CHILD_PROCESS: JSON.stringify({ ...HEALTHY, 'git branch': failed }),
    },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /SPRINTS\s+unknown: git branch failed/);
});

/** Run the shipped dashboard page script against stub elements and render one status object. */
function dashboard(overrides) {
  const source = readFileSync(new URL('../dashboard.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('const PAGE = `') + 'const PAGE = '.length;
  const page = vm.runInNewContext(source.slice(start, source.indexOf('</body></html>`;', start) + '</body></html>`'.length));
  const script = page.match(/<script>([\s\S]*?)<\/script>/)[1];
  const lib = new URL('../lib/project-status.mjs', import.meta.url).href;
  const code = `const { collect } = await import(${JSON.stringify(lib)});`
    + 'process.stdout.write(JSON.stringify(collect({ ci: false, vault: "no-such-vault" })));';
  const r = spawnSync(process.execPath, ['--import', FAKE, '--input-type=module', '-e', code], {
    encoding: 'utf8',
    env: { ...process.env, FAKE_CHILD_PROCESS: JSON.stringify({ ...HEALTHY, ...overrides }) },
  });
  assert.equal(r.status, 0, r.stderr);
  const elements = {};
  const element = () => ({ innerHTML: '', textContent: '', dataset: {}, addEventListener() {} });
  const context = vm.createContext({
    document: {
      body: { dataset: { view: 'sign' } },
      getElementById: (id) => (elements[id] ??= element()),
      querySelectorAll: () => [],
      addEventListener() {},
    },
    window: { addEventListener() {} },
    location: { hash: '' },
    localStorage: { getItem: () => null, setItem() {} },
    fetch: () => new Promise(() => {}),
    setInterval() {},
    setTimeout() {},
  });
  vm.runInContext(script, context);
  context.status = { ...JSON.parse(r.stdout), board: null };
  vm.runInContext('render(status)', context);
  return elements.main.innerHTML + elements.repo.innerHTML;
}

test('control: the dashboard says clean and merged after successful empty reads', () => {
  const html = dashboard({ 'git branch': ok('') });
  assert.match(html, /Everything is merged\./);
  assert.match(html, /<span class="go">clean<\/span>/);
});

test('the dashboard does not say everything is merged when git branch failed', () => {
  const html = dashboard({ 'git branch': failed });
  assert.doesNotMatch(html, /Everything is merged/);
  assert.match(html, /unknown: git branch failed/);
});

test('the dashboard does not say clean when git status failed', () => {
  const html = dashboard({ 'git status': failed });
  assert.doesNotMatch(html, />clean</);
  assert.match(html, /unknown: git status failed/);
  assert.match(html, /working copy unknown/);
});

test('a gate run whose git status failed does not certify a clean tree', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gate-failed-read-'));
  try {
    const statePath = path.join(dir, 'state.json');
    // The `where`/`which` rules satisfy the forge preflight; the syntax step never runs forge.
    const r = spawnSync(
      process.execPath,
      ['--import', FAKE, fileURLToPath(new URL('../gate.mjs', import.meta.url)), '--only', 'syntax'],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          GATE_STATE_PATH: statePath,
          FAKE_CHILD_PROCESS: JSON.stringify({
            'git status': failed,
            'where forge': ok('forge'),
            'which forge': ok('forge'),
          }),
        },
      },
    );
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    assert.equal(state.treeDirty, null, r.stdout + r.stderr);
    assert.deepEqual(gateCaveats({ ...state, mode: {}, executed: 1 }, state.commit).caveats, [
      'could not check for a dirty tree: git status failed',
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
