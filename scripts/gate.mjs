#!/usr/bin/env node
// @ts-check
/**
 * Local pre-merge gate: run everything `.github/workflows/ci.yml` gates on, in one command,
 * on this machine.
 *
 *     npm run gate            # full mirror of CI, fail-fast
 *     npm run gate -- --quick # skip the gas snapshot (the expensive duplicate test run)
 *     npm run gate -- --all   # run every step even after one fails (full damage report)
 *     npm run gate -- --only fmt,backend
 *     npm run gate -- --list
 *
 * WHY THIS EXISTS. A CI round trip costs 6-7 minutes, and GitHub Actions minutes ran out on
 * 2026-08-29 (~72h outage), which made "push and see" impossible. But the gate is not a stopgap:
 * even with CI healthy, finding a `forge fmt` violation locally in 3 seconds beats finding it
 * remotely in 7 minutes.
 *
 * THE CONTRACT: this file must mirror ci.yml, not a summary of it. A gate that checks a SUBSET of
 * CI is worse than no gate, because it green-lights a PR that CI then fails -- the exact round trip
 * it was built to remove. When you edit ci.yml, edit this file in the same commit.
 *
 * Deliberate divergences from CI, all of them noted at runtime by `--list`:
 *   - `npm ci` is NOT run. It would delete and reinstall node_modules on every gate run (minutes,
 *     every time) to catch a class of failure that only appears when package-lock.json changes.
 *     Run `npm ci` by hand when you touch the lockfile; that is the one case where a green gate
 *     can still meet a red CI.
 *   - Slither is blocking here exactly as it is in CI (the report is graded against
 *     contracts/slither-baseline.json by contracts/scripts/slither_baseline_check.py), but it is
 *     SKIPPED with a notice when it is not installed. A gate that turns red because an optional
 *     Python tool is missing teaches people to ignore red, which costs more than the check is worth.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONTRACTS = path.join(REPO, 'contracts');
const WIN = process.platform === 'win32';

// The entrypoints CI syntax-checks. No count here: the previous wording said "six" while listing
// seven, and a replacement that said "seven as of <date>" was self-refuting - it wrote the count
// in the same sentence telling you not to. Read the array.
// They have no unit tests -- they are exercised by hand
// against a live chain -- so parsing them is the only thing standing between a typo and a
// 6-hour smoke run or a production boot that dies on load.
const ENTRYPOINTS = [
  'scripts/smoke-test.mjs',
  'scripts/verify-chainlink-oracle.mjs',
  'apps/api/src/serve.mjs',
  'packages/indexer/src/index-runner.mjs',
  'packages/canary/src/canary-runner.mjs',
  'packages/oplog/src/ops-check.mjs',
  'packages/activity-leaderboard/src/cli.mjs',
  // Added 2026-09-10. It sizes a real mainnet trade by hand against a live chain and nothing
  // executes it in CI, which is precisely the category this list exists for. An earlier commit on
  // this branch added the file without adding it here, and `npm run gate` passed over it without
  // parsing a single line -- this list errors on listed-but-missing and is silent about
  // missing-from-list, so a green gate was not evidence about the file at all. Said "it was landed
  // once without being added here" until 2026-09-13; the file has never been on protocol/main, and
  // after a squash merge that sentence would have read as history about main that never happened.
  'scripts/build-rebalance-order.mjs',
  // Added 2026-09-23, same reasoning as build-rebalance-order.mjs immediately above: this is run BY
  // HAND against a live chain (the owner, importing its output at app.safe.global) once Arc 5042 is
  // deployed, and nothing in CI executes the file directly — scripts/test/safe-tx-builder-fork.test.mjs
  // and scripts/test/safe-tx-builder-refusals.test.mjs only ever SPAWN it as a child process with a
  // controlled env, which parses it incidentally on whichever code path each test happens to reach,
  // never the whole file up front the way `node --check` does.
  'scripts/build-safe-tx-builder.mjs',
  // Added 2026-09-18, after a parse error took the board server down TWICE in one day. Its whole
  // page is one template literal, so a single stray backtick inside a comment in that literal
  // terminates the string and the file stops parsing — a class of defect no test here can reach,
  // because nothing imports this module and the board is started by hand. `node --check` catches
  // it in 0.3s. Note what the comment above says about this list: it errors on
  // listed-but-missing and is SILENT about missing-from-list, which is why the file went two
  // breakages without being covered.
  'scripts/dashboard.mjs',
];

/**
 * The same idea for shell. `node --check` cannot parse a `.sh`, so these had NOTHING parsing them:
 * a syntax error in one reached whoever next ran it against a live chain. Checked with `bash -n`
 * in runSyntaxStep, and mirrored by the syntax-check step in ci.yml.
 */
const SHELL_ENTRYPOINTS = ['scripts/verify-x402-run.sh'];

/**
 * @typedef {object} Step
 * @property {string} id            short name for --only
 * @property {string} title         what shows in the log
 * @property {string} cmd
 * @property {string[]} args
 * @property {string} [cwd]
 * @property {number} [expectExit]  a step whose CONTRACT is a non-zero exit code
 * @property {boolean} [advisory]   failure warns, never fails the gate (mirrors continue-on-error)
 * @property {boolean} [quickSkip]  dropped by --quick
 * @property {string} [why]         printed by --list
 */

// Outside the repo (a report in the tree is read as prose by the claims guards) and per-process.
const SLITHER_REPORT = path.join(os.tmpdir(), `gate-slither-report-${process.pid}.json`);

/** @type {Step[]} */
const STEPS = [
  {
    id: 'fmt',
    title: 'forge fmt --check',
    cmd: 'forge',
    args: ['fmt', '--check'],
    cwd: CONTRACTS,
    why: 'Seconds to run and the single most common CI failure. Always first.',
  },
  {
    id: 'syntax',
    title: 'node --check (entrypoints)',
    // `node --check` takes exactly one file, so this step fans out over ENTRYPOINTS in
    // runSyntaxStep() rather than being a single spawn. cmd/args are unused for it.
    cmd: process.execPath,
    args: [],
    why: 'Untested-by-design operational scripts. A parse error here reaches a live chain.',
  },
  {
    id: 'build',
    title: 'forge build',
    cmd: 'forge',
    args: ['build'],
    cwd: CONTRACTS,
    // ORDERING IS LOad-BEARING: abis.test.mjs cross-checks the indexer's embedded event fragments
    // against compiled artifacts, and SKIPS ITSELF when contracts/out is absent. Build before
    // `backend` or the ABI drift guard goes quiet and the backend suite reports a false green.
    why: 'Must precede `backend`: abis.test.mjs silently skips without contracts/out.',
  },
  {
    id: 'opscheck',
    title: 'ops-check exits 1 on absent heartbeats',
    cmd: process.execPath,
    args: [path.join(REPO, 'packages/oplog/src/ops-check.mjs'), '--dir=./no-such-dir'],
    expectExit: 1,
    // ops-check is a cron job and a compose healthcheck, so its exit CODE is the whole contract.
    // It must FAIL (1) on missing heartbeats -- not crash (2), which would look like an outage,
    // and not pass (0), which would silently disarm the alerting.
    why: 'Its exit code IS the contract: must be 1, not 0 (disarmed alerting) and not 2 (crash).',
  },
  {
    id: 'site-build',
    title: 'npm run build --workspace apps/site',
    cmd: WIN ? 'npm.cmd' : 'npm',
    args: ['run', 'build', '--workspace', 'apps/site'],
    cwd: REPO,
    // Same ordering argument as `site-build` below, for the same two consumers: this app's own
    // suite reads the prerendered dist/, and the repository-wide claims guards run by `backend`
    // walk dist/ as a public surface. Built before either, or both check a page that is not there.
    why: 'apps/site is prerendered; its dist/ is what its suite and the claims guards both read.',
  },
  {
    id: 'site-test',
    title: 'npm test --workspace apps/site',
    cmd: WIN ? 'npm.cmd' : 'npm',
    args: ['test', '--workspace', 'apps/site'],
    cwd: REPO,
    why: 'apps/site/test/site.test.mjs: prerender non-vacuity, copy reached the page, no deployment claim.',
  },
  {
    id: 'app-test',
    title: 'npm run test:app',
    cmd: WIN ? 'npm.cmd' : 'npm',
    args: ['run', 'test:app'],
    cwd: REPO,
    // IT IS ITS OWN STEP RATHER THAN A GLOB IN `test:backend`, AND THE REASON IS A MEASURED RACE,
    // not a preference. `apps/app/test/claims.test.mjs` runs `apps/app/build.mjs` at module load,
    // which is `rm -rf dist` followed by `cp -r src dist`. The repository-wide walks in
    // `backend` -- claims-lede-truth, config-doc-truth, claims-token-absence -- enumerate files
    // first and read them after, and deliberately do not skip `dist`. Put this file in the same
    // `node --test` batch and the build deletes a path an unrelated guard has already listed but
    // not yet opened: an ENOENT thrown inside whatever test happened to be running. Measured at
    // 1 failure in 25 batched runs, which is exactly the rate that gets dismissed as flakiness.
    // `scripts/test/claims-token-absence.test.mjs` carries the same finding at its APP group and
    // dropped its own build for it.
    //
    // ORDERED BEFORE `backend` so the walks that follow read a dist that matches src. Behind it,
    // they would read whatever a previous run left.
    why: 'Runs on its own: it builds apps/app/dist, which would race the repository walks in `backend`.',
  },
  {
    id: 'backend',
    title: 'npm run test:backend',
    cmd: WIN ? 'npm.cmd' : 'npm',
    args: ['run', 'test:backend'],
    cwd: REPO,
    why: 'Backend + frontend logic suite. Needs `build`, `site-build` and `app-test` first (see above).',
  },
  {
    id: 'vault-addresses',
    title: 'vault-addresses-lint (apps/vaults-ui vs contracts/config/deployments)',
    cmd: process.execPath,
    args: [path.join(REPO, 'scripts/vault-addresses-lint.mjs')],
    cwd: REPO,
    // BLOCKING, unlike vault-lint (a local machine path absent from CI) and deployment-currency
    // (advisory because both recorded deployments are KNOWINGLY behind mainline -- a fact no PR can
    // fix). Every input here -- apps/vaults-ui/.env* and contracts/config/deployments/*.json -- is
    // checked into this repository, so there is no environment where this is expected to be red for
    // a reason other than a real config error. VITE_VAULT_ADDRESSES is hand-edited on deploy day
    // with zero prior cross-check against what is actually deployed; a typo, a stale address, or an
    // address from the wrong chain would silently ship. Card A2.
    why: 'Does VITE_VAULT_ADDRESSES name a real deployed vault, on the chain VITE_CHAIN_ID declares? Card A2.',
  },
  {
    id: 'deployment-currency',
    title: 'verify-deployment-currency (advisory)',
    cmd: process.execPath,
    args: [path.join(REPO, 'scripts/verify-deployment-currency.mjs')],
    cwd: REPO,
    // ADVISORY ON PURPOSE, and narrowly so. Both recorded deployments are BEHIND the mainline
    // today -- a BUSL-1.1 -> MIT relicense touched all 19 `contracts/src` files -- so a blocking
    // step would red every contributor's gate over a fact no pull request can fix. The remedy is a
    // redeploy, an owner action under docs/SWARM.md section 10. The script's own exit 1 is
    // unchanged, so this becomes blocking by deleting the `advisory` line once the records are
    // refreshed. The part of #261 that DOES block is scripts/test/deployment-currency.test.mjs,
    // which `backend` already runs.
    advisory: true,
    why: 'Is each deployment record still current with contracts/src? Advisory: both records are knowingly behind.',
  },
  {
    id: 'vault-lint',
    title: 'vault-lint (advisory)',
    cmd: process.execPath,
    args: [path.join(REPO, 'scripts/vault-lint.mjs')],
    cwd: REPO,
    // ADVISORY for one week from 2026-09-19, then blocking (card 189). The
    // vault is a local machine path outside this repo and outside CI's reach -- the script itself
    // exits 0 with a notice when the vault is simply absent from this environment, which is why
    // this step is safe to run unconditionally rather than gated on a path check here.
    advisory: true,
    why: 'Do Tasks/ cards carry a shell fragment, a value outside a closed set, or a truncated body? Card 135\'s post-mortem.',
  },
  {
    id: 'test',
    title: 'forge test',
    cmd: 'forge',
    args: ['test'],
    cwd: CONTRACTS,
    // Unseeded on purpose, matching CI: every run draws a fresh fuzz/invariant corpus so the suite
    // keeps hunting for new counterexamples instead of replaying one fixture. The consequence is
    // that a fuzz failure here can be a GENUINE new counterexample rather than a broken gate --
    // read the output before assuming the gate is at fault.
    why: 'Fuzz corpus is unseeded (as in CI), so a red run may be a real new counterexample.',
  },
  {
    id: 'snapshot',
    title: 'forge snapshot --check (gas, no regressions)',
    cmd: 'forge',
    args: ['snapshot', '--check', '--nmt', 'testFuzz|c4EndToEnd|testFork'],
    cwd: CONTRACTS,
    quickSkip: true,
    // The --nmt filter is not optional and not arbitrary; ci.yml carries the full reasoning.
    // Short version: fuzz gas is a mean over a non-reproducible corpus, and the two c4EndToEnd
    // tests probe storage via stdStorage whose trial SSTORE/SLOAD gas differs by a few units
    // between Windows and Linux. Gating either measures noise.
    // `testFork` is excluded for the same reason: the fork tests run against Base mainnet at the
    // LATEST block, so their gas is a function of live chain state and is not reproducible -- and
    // with no RPC configured they skip and emit no entry at all. Either way they must never land
    // in .gas-snapshot.
    // Regenerate deliberately with: cd contracts && forge snapshot --nmt "testFuzz|testFork"
    why: 'Re-runs the suite, so it roughly doubles gate time -- this is what --quick drops.',
  },
  {
    id: 'sizes',
    title: 'forge build --sizes (EIP-170)',
    cmd: 'forge',
    args: ['build', '--sizes'],
    cwd: CONTRACTS,
    // Stays last, as in CI. This gate used to be RED on purpose (issue #10, VaultFactory over the
    // EIP-170 cap) -- a real undeployability defect kept visible rather than suppressed. Never add
    // `code_size_limit` to foundry.toml and never drop --sizes to make it green: that turns
    // undeployability back into a passing check.
    why: 'Undeployability is a real defect. Never silence it with foundry.toml code_size_limit.',
  },
  {
    id: 'slither',
    title: 'slither + baseline check',
    cmd: 'slither',
    // The report is written to SLITHER_REPORT and graded by runSlitherStep, exactly as the two
    // slither steps in ci.yml do. `--fail-none` is required: Slither's own default exits nonzero
    // on ANY finding, which would fail on every already-accepted finding before the baseline check
    // ran.
    args: ['.', '--filter-paths', '^lib/|^test/|^script/', '--fail-none', '--json', SLITHER_REPORT],
    cwd: CONTRACTS,
    // Anchored filter paths, matching ci.yml. The old unanchored "lib|test|script" also matched
    // src/lib/, silently excluding SafeTransferLib, BoundedCall and Checkpoints -- ~150 LoC of
    // Medium-risk primitives carrying the H-1 and H-2 fixes -- from every Slither run this project
    // ever did. Keep the anchors.
    why: 'Blocking in CI too: fails on a finding the baseline does not cover, or on a report with none. Skipped with a notice when slither is not installed.',
  },
];

// node --check accepts exactly one file, so the syntax step is a fan-out rather than one spawn.
const SYNTAX_STEP = 'syntax';

// ---------------------------------------------------------------------------- args

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const QUICK = has('--quick');
const RUN_ALL = has('--all') || has('--no-fail-fast');
const ONLY = (() => {
  const i = argv.findIndex((a) => a === '--only' || a.startsWith('--only='));
  if (i === -1) return null;
  const raw = argv[i].includes('=') ? argv[i].split('=')[1] : argv[i + 1];
  return raw ? new Set(raw.split(',').map((s) => s.trim()).filter(Boolean)) : null;
})();

if (has('--help') || has('-h') || has('--list')) {
  console.log('\nLocal pre-merge gate -- mirrors .github/workflows/ci.yml.\n');
  for (const s of STEPS) {
    const tags = [s.advisory && 'advisory', s.quickSkip && 'dropped by --quick', s.expectExit !== undefined && `expects exit ${s.expectExit}`]
      .filter(Boolean)
      .join(', ');
    console.log(`  ${s.id.padEnd(10)} ${s.title}${tags ? `  [${tags}]` : ''}`);
    if (s.why) console.log(`  ${''.padEnd(10)}   ${s.why}`);
  }
  console.log('\nDeliberate divergences from CI:');
  console.log('  - `npm ci` is not run here. Run it by hand when package-lock.json changes;');
  console.log('    that is the one case where a green gate can still meet a red CI.');
  console.log('  - Slither is blocking (as in CI) but skipped when not installed.\n');
  console.log('Flags: --quick  --all/--no-fail-fast  --only a,b  --list\n');
  process.exit(0);
}

// ---------------------------------------------------------------------------- runners

const C = process.stdout.isTTY
  ? { g: '\x1b[32m', r: '\x1b[31m', y: '\x1b[33m', d: '\x1b[2m', b: '\x1b[1m', x: '\x1b[0m' }
  : { g: '', r: '', y: '', d: '', b: '', x: '' };

const secs = (ms) => `${(ms / 1000).toFixed(1)}s`;

/**
 * SHELL POLICY -- read before changing any spawn in this file.
 *
 * Running through cmd.exe (`shell: true`) corrupts arguments in two ways this gate hit for real:
 *   1. An absolute path containing a space is split. `process.execPath` is
 *      "C:\Program Files\nodejs\node.exe", which cmd.exe runs as the command `C:\Program`.
 *   2. Shell metacharacters inside a quoted argument are still interpreted. The gas gate's
 *      `--nmt "testFuzz|c4EndToEnd"` became a PIPE into a command named `c4EndToEnd`.
 * Both failed loudly here, but the dangerous version is silent: a mangled `--nmt` that happens to
 * still exit 0 would mean the gate is checking something other than what it claims.
 *
 * So: resolve bare names to a real path ONCE via `where`/`which`, then spawn with `shell: false`.
 * The single exception is a Windows `.cmd`/`.bat` wrapper (npm): Node refuses to spawn those
 * without a shell (CVE-2024-27980), so those go through cmd.exe -- and we assert their arguments
 * are metacharacter-free rather than trusting quoting.
 */
const UNSAFE_IN_CMD = /[&|<>^()"%!]/;
/** @type {Map<string, string|null>} */
const binCache = new Map();

/** Resolve a bare command name to an absolute path, or null when it is not installed. */
function resolveBin(name) {
  if (path.isAbsolute(name)) return name;
  if (binCache.has(name)) return binCache.get(name) ?? null;
  const r = spawnSync(WIN ? 'where' : 'which', [name], { encoding: 'utf8' });
  const lines = (r.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  // `where npm` lists both the extensionless shell script and npm.cmd; only the latter is
  // runnable here, so prefer a real executable extension over the first line.
  const pick = lines.find((l) => /\.(exe|cmd|bat)$/i.test(l)) ?? lines[0] ?? null;
  binCache.set(name, pick);
  return pick;
}

/** Spawn a command, streaming output through, and resolve its exit code (127 when not found). */
function run(cmd, args, cwd) {
  return new Promise((resolve) => {
    const bin = resolveBin(cmd);
    if (!bin) return resolve(127);
    const needsShell = WIN && /\.(cmd|bat)$/i.test(bin);
    if (needsShell) {
      const bad = args.filter((a) => UNSAFE_IN_CMD.test(a));
      if (bad.length) {
        // Refuse rather than run a silently different command than the one printed.
        console.error(
          `${C.r}refusing to run ${cmd} through cmd.exe with shell-unsafe args:${C.x} ${bad.join(' ')}\n` +
            `  A .cmd wrapper cannot be spawned without a shell, and cmd.exe would reinterpret these.\n` +
            `  Invoke the underlying executable directly in scripts/gate.mjs instead.`,
        );
        return resolve(1);
      }
    }
    // With shell:true, Node concatenates rather than escaping, so the binary path has to carry its
    // own quotes -- npm.cmd lives at "C:\Program Files\nodejs\npm.cmd" and cmd.exe would otherwise
    // split it at the space and try to run `C:\Program`. Args are metacharacter-free by the check
    // above, so plain concatenation of the rest is safe.
    const p = spawn(needsShell ? `"${bin}"` : bin, args, { cwd, stdio: 'inherit', shell: needsShell });
    p.on('error', (e) => resolve(/** @type {any} */ (e).code === 'ENOENT' ? 127 : 1));
    p.on('close', (code) => resolve(code ?? 1));
  });
}

/** Is a binary reachable? Used for preflight and for the slither skip. */
function present(bin) {
  return resolveBin(bin) !== null;
}

/**
 * The two slither steps of ci.yml, in one gate step: run Slither to a fresh JSON report, then grade
 * it with the baseline check. `rm` first because Slither refuses to overwrite an existing --json
 * file (it silently keeps the old one and exits 0), which would grade a stale tree.
 */
async function runSlitherStep(s) {
  rmSync(SLITHER_REPORT, { force: true });
  const code = await run(s.cmd, s.args, s.cwd);
  if (code !== 0) return code;
  const py = WIN ? 'python' : 'python3';
  return run(py, ['scripts/slither_baseline_check.py', SLITHER_REPORT, 'slither-baseline.json'], s.cwd);
}

async function runSyntaxStep() {
  for (const f of ENTRYPOINTS) {
    const abs = path.join(REPO, f);
    if (!existsSync(abs)) {
      // A renamed or deleted entrypoint means this gate has silently stopped covering it.
      console.error(`${C.r}missing entrypoint: ${f}${C.x} -- update ENTRYPOINTS in scripts/gate.mjs`);
      return 1;
    }
    const code = await run(process.execPath, ['--check', abs], REPO);
    if (code !== 0) return code;
  }
  // The SHELL entrypoints, which `node --check` cannot see. `scripts/verify-x402-run.sh` reads a
  // live chain through `cast` and nothing in this repo parsed it, so a syntax error in it shipped
  // silently -- the same category ENTRYPOINTS exists for, one interpreter over.
  //
  // Run here, serially, rather than from inside the backend suite: `bash -n` spawned from a
  // `node --test` worker intermittently fails on Windows under that suite's parallelism, and a
  // gate that reds at random teaches people to ignore red. SKIPPED with a notice when bash is
  // absent, exactly as slither is -- on CI's ubuntu runner it always runs.
  for (const f of SHELL_ENTRYPOINTS) {
    const abs = path.join(REPO, f);
    if (!existsSync(abs)) {
      console.error(`${C.r}missing shell entrypoint: ${f}${C.x} -- update SHELL_ENTRYPOINTS in scripts/gate.mjs`);
      return 1;
    }
    const probe = spawnSync('bash', ['--version'], { stdio: 'ignore' });
    if (probe.error) {
      console.log(`${C.y}SKIP${C.x} bash -n ${f} ${C.d}-- bash not installed${C.x}`);
      continue;
    }
    const code = await run('bash', ['-n', abs], REPO);
    if (code !== 0) return code;
  }
  return 0;
}

/**
 * The states that mean a check ACTUALLY RAN. `skip` did not run, and `notrun` is the tail this
 * script fills in after a fail-fast break, so neither is evidence about anything.
 */
const EXECUTED = Object.freeze(['pass', 'fail', 'warn']);

/**
 * The verdict, DERIVED IN ONE PLACE, because the three things that publish it must not be able to
 * disagree: the console line, the exit code, and `passed` in `.gate-state.json`. Before this, the
 * console read a local `failed` flag while `writeGateState` recomputed the verdict for itself, so
 * fixing one of them would have left the terminal saying GATE PASSED while the board said otherwise.
 *
 * 'inconclusive' IS THE CASE #309's FLOOR DOES NOT REACH. That floor guards the step LIST; this
 * guards the OUTCOMES, and a `skip` is not a `fail`. The one runtime skip today is slither when it
 * is absent from PATH, so `--only slither` on a machine without slither selected one step, cleared
 * the floor, skipped it, and reported a pass over zero executed checks -- `{"passed":true}` into the
 * file `scripts/lib/project-status.mjs` reads and `npm run cc` presents as live state to whoever
 * reads it first. A pass now requires at least one step that RAN, not one that was selected.
 *
 * A failing run is still a failure and never inconclusive: `fail` is tested first, and it is itself
 * an executed step.
 *
 * @param {{state: string}[]} results
 * @returns {'pass' | 'fail' | 'inconclusive'}
 */
function verdictFor(results) {
  if (results.some((r) => r.state === 'fail')) return 'fail';
  if (!results.some((r) => EXECUTED.includes(r.state))) return 'inconclusive';
  return 'pass';
}

/**
 * Where the run is recorded. `.gate-state.json` at the repo root by default, which is the file
 * `npm run cc` reads; untracked (see .gitignore), because it describes THIS machine's last run
 * rather than a property of the branch.
 *
 * `GATE_STATE_PATH` OVERRIDES IT, AND THE REASON IS A RACE THAT WAS REAL. The path is repo-global,
 * so two gates running at once on one checkout overwrite each other's record — and a test that
 * spawns a gate and then reads the file gets whichever run finished last. That happened: a gate
 * spawned by one test file was read by another as if it were its own, producing
 * `caveats did not say the run checked nothing: ["was --only fmt"]` on an unrelated head, twice,
 * intermittently. Any caller that runs gates concurrently should point each at its own file; tests
 * that assert on a run's record MUST, or they are asserting on whatever else the machine is doing.
 */
const STATE_PATH = process.env.GATE_STATE_PATH
  ? path.resolve(process.env.GATE_STATE_PATH)
  : path.join(REPO, '.gate-state.json');

// ENFORCED HERE, BY THE WRITER, BECAUSE A STATIC WALK FOR SPAWNERS CANNOT BE MADE TO WORK.
//
// The first attempt at making the isolation construction was a guard that walked the repo for files
// spawning this script and required each to set GATE_STATE_PATH. A review found its floor could never
// fire -- the input set contained this file and the guard's own source, whose regex literal matched
// the pattern it searched for -- and that four spawn shapes evaded it entirely: `npm run gate`,
// spawning gate-logged.mjs instead, a path assembled from a variable, and a `.js` file. It was also
// per-file, so a second unisolated spawn inside a compliant file was invisible.
//
// So the check lives where it cannot be walked around: in the process that writes the record. Node's
// test runner sets NODE_TEST_CONTEXT in the test process and children inherit it, so any gate whose
// ancestry is a test -- through npm, through the wrapper, however the path was assembled, whatever the
// caller's file extension -- arrives here with that variable set. If it did not also isolate its
// record, it would write the file `npm run cc` reads and could read another run as its own. Refuse.
//
// Exit 2 is this script's code for "the gate could not run" rather than for a defect, which is what
// this is: a harness mistake, not a failing check.
if (process.env.NODE_TEST_CONTEXT && !process.env.GATE_STATE_PATH) {
  console.error(
    `\n${C.r}refusing to run under a test without GATE_STATE_PATH.${C.x}\n` +
      `This gate would write ${path.relative(REPO, STATE_PATH) || '.gate-state.json'}, which is the record\n` +
      `\`npm run cc\` reads and which every other gate on this checkout also writes -- so a test that\n` +
      `spawns a gate and then reads that file can get another run's record. Point this child at its own\n` +
      `file:\n\n  env: { ...process.env, GATE_STATE_PATH: <a temp path> }\n`,
  );
  process.exit(2);
}

/**
 * Persist the run for `npm run cc`.
 */
function writeGateState(results, totalMs) {
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8' });
  const dirty = spawnSync('git', ['status', '--porcelain'], { cwd: REPO, encoding: 'utf8' });
  const state = {
    at: new Date().toISOString(),
    commit: (head.stdout || '').trim() || null,
    // A gate run against a dirty tree does not certify the commit; the board must not imply it did.
    // Null when the read failed: that is not a clean tree.
    treeDirty: dirty.status === 0 ? Boolean((dirty.stdout || '').trim()) : null,
    totalMs,
    mode: { quick: QUICK, runAll: RUN_ALL, only: ONLY ? [...ONLY] : null },
    passed: verdictFor(results) === 'pass',
    // How many steps RAN. The board needs this to tell a run that checked nothing apart from a run
    // that checked everything, which `passed: false` alone cannot say.
    executed: results.filter((r) => EXECUTED.includes(r.state)).length,
    steps: results.map((r) => ({ id: r.s.id, state: r.state, ms: r.ms })),
  };
  try {
    writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + '\n');
  } catch {
    // Never let bookkeeping fail the gate -- the verdict on the console is the real product.
  }
}

// ---------------------------------------------------------------------------- main

async function main() {
  const t0 = Date.now();

  // PREFLIGHT. A gate that passes because its tools are missing is worse than no gate at all.
  if (!present('forge')) {
    console.error(
      `\n${C.r}forge is not on PATH.${C.x} Every contract step would be skipped and the gate would ` +
        `report a meaningless pass.\nInstall Foundry v1.7.1 (the version CI pins) and re-run.\n`,
    );
    process.exit(2);
  }
  const hasSlither = present('slither');

  let steps = STEPS.filter((s) => (ONLY ? ONLY.has(s.id) : true)).filter((s) => !(QUICK && s.quickSkip));
  if (ONLY) {
    const unknown = [...ONLY].filter((id) => !STEPS.some((s) => s.id === id));
    if (unknown.length) {
      console.error(`${C.r}unknown step(s): ${unknown.join(', ')}${C.x}  (see --list)`);
      process.exit(2);
    }
  }

  // The same principle as the forge preflight above -- "every contract step would be skipped and
  // the gate would report a meaningless pass" -- applied to the case it missed. That guard protects
  // against a missing TOOL; this one protects against an empty STEP LIST, which the two filters on
  // the line above can produce from entirely valid input: every `--only` id is known, yet all of
  // them are `quickSkip`, so `--quick --only snapshot` selected nothing.
  //
  // It mattered because `passed` is computed as `!results.some(r => r.state === 'fail')`, which is
  // TRUE over an empty array. The run printed GATE PASSED, exited 0, and wrote
  // `{"passed":true,"steps":[]}` to `.gate-state.json` -- the file `scripts/lib/project-status.mjs`
  // reads and `npm run cc` surfaces as live state. A gate that checked nothing published a pass.
  if (steps.length === 0) {
    console.error(
      `
${C.r}no steps selected.${C.x} ${ONLY ? 'Every --only id was dropped by --quick. ' : ''}` +
        `Refusing to report a pass over zero steps.
${C.d}(see --list)${C.x}
`,
    );
    process.exit(2);
  }

  const mode = [QUICK && 'quick', RUN_ALL && 'run-all', ONLY && `only=${[...ONLY].join(',')}`].filter(Boolean).join(' ');
  console.log(`\n${C.b}pre-merge gate${C.x} ${C.d}(mirrors ci.yml)${C.x}${mode ? ` ${C.d}[${mode}]${C.x}` : ''}`);
  console.log(`${C.d}${steps.length} steps${QUICK ? ' -- gas snapshot dropped by --quick' : ''}${C.x}\n`);

  const results = [];

  for (const [i, s] of steps.entries()) {
    const label = `[${i + 1}/${steps.length}] ${s.title}`;

    if (s.id === 'slither' && !hasSlither) {
      console.log(`${C.y}SKIP${C.x} ${label} ${C.d}-- slither not installed (CI always runs it)${C.x}\n`);
      results.push({ s, state: 'skip', ms: 0 });
      continue;
    }

    console.log(`${C.b}${label}${C.x}`);
    const st = Date.now();
    const code = s.id === SYNTAX_STEP ? await runSyntaxStep() : s.id === 'slither' ? await runSlitherStep(s) : await run(s.cmd, s.args, s.cwd ?? REPO);
    const ms = Date.now() - st;

    const expected = s.expectExit ?? 0;
    let ok = code === expected;
    let note = '';
    if (!ok && s.expectExit !== undefined) note = ` (expected exit ${expected}, got ${code})`;
    if (code === 127) note = ` (command not found: ${s.cmd})`;

    if (ok) {
      console.log(`${C.g}PASS${C.x} ${s.title} ${C.d}${secs(ms)}${C.x}\n`);
      results.push({ s, state: 'pass', ms });
    } else if (s.advisory) {
      console.log(`${C.y}WARN${C.x} ${s.title}${note} ${C.d}${secs(ms)} -- advisory, does not fail the gate${C.x}\n`);
      results.push({ s, state: 'warn', ms });
    } else {
      console.log(`${C.r}FAIL${C.x} ${s.title}${note} ${C.d}${secs(ms)}${C.x}\n`);
      results.push({ s, state: 'fail', ms, code });
      if (!RUN_ALL) {
        results.push(...steps.slice(i + 1).map((rest) => ({ s: rest, state: 'notrun', ms: 0 })));
        break;
      }
    }
  }

  // Record the run so `npm run cc` can report gate health WITHOUT re-running it -- and, more
  // importantly, can report the COMMIT the gate last passed on. A green gate from three commits
  // ago is not evidence about the working tree, and the status board has to be able to say so.
  writeGateState(results, Date.now() - t0);

  // ------------------------------------------------------------------ summary
  console.log(`${C.b}${'-'.repeat(64)}${C.x}`);
  for (const r of results) {
    const tag =
      { pass: `${C.g}pass${C.x}`, fail: `${C.r}FAIL${C.x}`, warn: `${C.y}warn${C.x}`, skip: `${C.d}skip${C.x}`, notrun: `${C.d}not run${C.x}` }[
        r.state
      ] ?? r.state;
    console.log(`  ${tag.padEnd(16)} ${r.s.id.padEnd(10)} ${r.ms ? C.d + secs(r.ms) + C.x : ''}`);
  }
  const total = secs(Date.now() - t0);
  console.log(`${C.b}${'-'.repeat(64)}${C.x}`);

  // The SAME expression the state file was written from, so the console, the exit code and the
  // board cannot tell three different stories about one run.
  const verdict = verdictFor(results);

  if (verdict === 'fail') {
    const first = results.find((r) => r.state === 'fail');
    console.log(`\n${C.r}${C.b}GATE FAILED${C.x} on ${C.b}${first?.s.id}${C.x} ${C.d}(${total})${C.x}`);
    console.log(`${C.d}Re-run just that step: npm run gate -- --only ${first?.s.id}${C.x}`);
    // A red nobody captured cannot be attributed OR dismissed. On 2026-09-19 a backend failure was
    // followed by six clean runs with no record of the failing test, which left the red
    // untrustworthy in both directions. gate:log tees this whole stream to a file.
    console.log(`${C.d}Capture the full output next time: npm run gate:log${ONLY ? ` -- --only ${[...ONLY].join(',')}` : ''}${C.x}`);
    console.log(`${C.d}  (it writes outside the repo and prints the path; a log in the tree is read as prose by the claims guards)${C.x}`);
    if (first?.s.id === 'test' || first?.s.id === 'snapshot') {
      // Do not let a genuine finding get filed as "the gate is flaky".
      console.log(
        `${C.d}Note: the fuzz corpus is unseeded, so this may be a REAL new counterexample rather than\n` +
          `      a broken gate. Read the failing case before dismissing it.${C.x}`,
      );
    }
    console.log('');
    process.exit(1);
  }

  if (verdict === 'inconclusive') {
    // NOT a pass and NOT a failure: nothing was checked, so there is no verdict to publish. Exit 2
    // is the code this script already uses for "the gate could not run" -- the missing-forge
    // preflight and #309's zero-step floor both use it -- so `exit 1` keeps meaning a real defect.
    const skipped = results.filter((r) => r.state === 'skip').map((r) => r.s.id);
    console.log(
      `\n${C.y}${C.b}GATE INCONCLUSIVE${C.x} ${C.d}(${total})${C.x}\n` +
        `${C.r}Zero steps executed${C.x}: every selected step was skipped (${skipped.join(', ') || 'none selected'}).\n` +
        `${C.d}This is not a pass. Install the missing tool, or widen --only to a step that runs.${C.x}\n`,
    );
    process.exit(2);
  }

  const warned = results.filter((r) => r.state === 'warn').length;
  console.log(`\n${C.g}${C.b}GATE PASSED${C.x} ${C.d}(${total})${C.x}${warned ? ` ${C.y}${warned} advisory warning(s)${C.x}` : ''}`);
  if (QUICK) console.log(`${C.y}--quick: the gas snapshot did NOT run. Run the full gate before merging.${C.x}`);
  console.log(`${C.d}Reminder: package-lock.json changes are not covered -- run \`npm ci\` by hand if you touched it.${C.x}\n`);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
