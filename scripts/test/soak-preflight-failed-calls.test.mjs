// @ts-check
/**
 * The RPC concurrency preflight must not report failed calls as clean ones. Runs the real script
 * with `cast` faked, so nothing reaches a network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../soak/preflight-rpc-concurrency.mjs', import.meta.url));
const FAKE = new URL('./fixtures/fake-child-process.mjs', import.meta.url).href;

function preflight(failFirst) {
  return spawnSync(process.execPath, ['--import', FAKE, SCRIPT], {
    encoding: 'utf8',
    env: {
      ...process.env,
      CAST: 'cast',
      SOAK_RPC: 'http://rpc.invalid',
      SOAK_DEPLOYMENT: '',
      SOAK_RPC_CONCURRENCY_CHECK: '',
      FAKE_CHILD_PROCESS: JSON.stringify({ failFirst, 'cast block-number': { status: 0, stdout: '5000' } }),
    },
  });
}

test('three failed calls of five, the smallest majority, refuse the preflight', () => {
  const r = preflight(3);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /3 of 5 concurrent calls failed/);
});

test('two failed calls of five, a minority, still pass', () => {
  const r = preflight(2);
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('four failed calls of five refuse the preflight with exit 1', () => {
  const r = preflight(4);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /4 of 5 concurrent calls failed/);
});

test('one failed call of five still passes, and the success line says it failed', () => {
  const r = preflight(1);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /4 of 5 concurrent eth_getLogs calls returned cleanly \(1 failed/);
});
