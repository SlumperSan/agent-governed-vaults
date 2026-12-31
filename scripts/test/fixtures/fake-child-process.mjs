/**
 * `node --import` preload that stands in for `git`, `gh` and `cast` in a child process under test.
 * FAKE_CHILD_PROCESS is JSON: `{ "<cmd> <first arg>": { "status": 0, "stdout": "" } }`, plus an
 * optional `failFirst` for the promisified `execFile` calls. A `"<cmd> <first> <second>"` key wins
 * over the two-word one. `gh` and `cast` never reach a real
 * binary; an unlisted `git`, `where` or `which` command does.
 */
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';

const { failFirst = 0, ...rules } = JSON.parse(process.env.FAKE_CHILD_PROCESS ?? '{}');
const realSpawnSync = cp.spawnSync;

cp.spawnSync = (cmd, args, opts) => {
  const rule = rules[`${cmd} ${args[0]} ${args[1]}`] ?? rules[`${cmd} ${args[0]}`];
  if (!rule && ['git', 'where', 'which'].includes(cmd)) return realSpawnSync(cmd, args, opts);
  return { status: rule?.status ?? 1, stdout: rule?.stdout ?? '', stderr: 'fake failure' };
};

let calls = 0;
const fakeExecFile = () => { throw new Error('only the promisified execFile is faked'); };
fakeExecFile[promisify.custom] = async () => {
  if (calls++ < failFirst) throw Object.assign(new Error('fake failure'), { stderr: 'ETIMEDOUT' });
  return { stdout: '[]', stderr: '' };
};
cp.execFile = fakeExecFile;

syncBuiltinESMExports();
