// @ts-check
/**
 * A `git` or `gh` read that failed must not be printed as "Clean", "none" or "building". Runs the
 * real `scripts/status.mjs` with both faked, so nothing reaches a network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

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
