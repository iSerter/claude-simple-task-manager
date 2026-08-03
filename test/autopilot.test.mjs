// autopilot.mjs — the runner, end to end.
//
// Every test here drives the real script against a real git repository, with a
// fake `claude` first on PATH. Everything after the spawn is the production
// path: sentinel parsing, independent Acceptance verification, the status
// write, the commit, the fast-forward, and the worktree cleanup.
//
// These are the expensive failures — the ones that only show up at 03:00 with
// nobody watching — so they are worth the seconds they cost.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  makeRepo,
  mktemp,
  rm,
  run,
  tasks,
  json,
  git,
  dirty,
  read,
  write,
  taskDoc,
  makeClaudeStub,
  stubEnv,
  AUTOPILOT_CLI,
} from './helpers.mjs';
import { projectSlug } from '../scripts/autopilot.mjs';

// A repo with a queue, a committed task, and a stub claude on PATH.
function scenario({ doc = taskDoc(), stub = {}, config = null } = {}) {
  const repo = makeRepo();
  const bin = mktemp('stm-bin-');
  const home = mktemp('stm-home-');
  tasks(repo, 'init');
  write(repo, `tasks/${doc.match(/^id: (.+)$/m)[1]}.md`, doc);
  tasks(repo, 'sync');
  if (config) write(repo, '.autopilot.json', JSON.stringify(config, null, 2));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'add the task');
  makeClaudeStub(bin, stub);
  return {
    repo,
    bin,
    home,
    env: stubEnv(bin, home),
    ap: (...args) => run(process.execPath, [AUTOPILOT_CLI, ...args], { cwd: repo, env: stubEnv(bin, home) }),
    cleanup: () => {
      rm(repo);
      rm(bin);
      rm(home);
    },
  };
}

const EXIT = { ok: 0, error: 1, preflight: 2, blocked: 3, locked: 4, budget: 5 };

function status(repo, id) {
  return json(tasks(repo, 'list', '--all', '--json')).tasks.find((t) => t.id === id)?.status;
}

function log(repo) {
  return git(repo, 'log', '--oneline').stdout;
}

describe('run — the happy path', () => {
  test('implements, verifies, commits and fast-forwards', () => {
    const s = scenario({
      doc: taskDoc({ acceptance: 'test -f implemented.txt' }),
      stub: { script: 'echo done > implemented.txt' },
    });
    const result = s.ap('run');

    assert.equal(result.code, EXIT.ok, result.stderr);
    assert.equal(status(s.repo, '01-example'), 'completed');
    assert.ok(fs.existsSync(path.join(s.repo, 'implemented.txt')), 'the work landed on the branch');
    assert.match(log(s.repo), /chore\(task-1\): example/, 'one commit naming the task');
    s.cleanup();
  });

  test('the implementation and the status change are one commit', () => {
    const s = scenario({
      doc: taskDoc({ acceptance: 'true' }),
      stub: { script: 'echo done > implemented.txt' },
    });
    s.ap('run');
    const files = git(s.repo, 'show', '--name-only', '--format=', 'HEAD').stdout;
    assert.match(files, /implemented\.txt/);
    assert.match(files, /tasks\/01-example\.md/);
    s.cleanup();
  });

  test('removes the worktree and its branch', () => {
    const s = scenario({ stub: { script: 'echo x > f.txt' } });
    s.ap('run');
    assert.ok(!fs.existsSync(path.join(s.repo, '.autopilot', 'wt', '01-example')));
    assert.doesNotMatch(git(s.repo, 'branch', '--list', 'autopilot/*').stdout, /autopilot/);
    s.cleanup();
  });

  test('records the run and writes a digest', () => {
    const s = scenario({ stub: { script: 'echo x > f.txt' } });
    s.ap('run');
    const runs = fs.readdirSync(path.join(s.repo, '.autopilot', 'runs'));
    assert.equal(runs.length, 1);
    const record = JSON.parse(read(s.repo, `.autopilot/runs/${runs[0]}`));
    assert.equal(record.status, 'completed');
    assert.equal(record.verification.mode, 'verified');
    assert.match(read(s.repo, '.autopilot/DIGEST.md'), /01-example/);
    s.cleanup();
  });

  test('the checkout may be dirty while it runs', () => {
    const s = scenario({ stub: { script: 'echo x > f.txt' } });
    write(s.repo, 'unrelated-edit.txt', 'a file the user is mid-edit on\n');
    assert.equal(s.ap('run').code, EXIT.ok);
    assert.equal(status(s.repo, '01-example'), 'completed');
    assert.equal(read(s.repo, 'unrelated-edit.txt'), 'a file the user is mid-edit on\n');
    s.cleanup();
  });
});

describe('run — verification is independent of the model', () => {
  // The property the whole design rests on: the runner does not take the
  // model's word for it.
  test('a failing Acceptance command blocks a task the model called completed', () => {
    const s = scenario({
      doc: taskDoc({ acceptance: 'exit 1' }),
      stub: { result: 'AUTOPILOT_RESULT: completed — all good, tests pass', script: 'echo x > f.txt' },
    });
    const result = s.ap('run');

    assert.equal(result.code, EXIT.blocked);
    assert.equal(status(s.repo, '01-example'), 'blocked');
    assert.ok(!fs.existsSync(path.join(s.repo, 'f.txt')), 'the failed attempt was thrown away');
    assert.match(read(s.repo, 'tasks/01-example.md'), /Acceptance/, 'the blocker is in Notes');
    s.cleanup();
  });

  test('the blocker names the command and its exit code', () => {
    const s = scenario({
      doc: taskDoc({ acceptance: 'exit 7' }),
      stub: { result: 'AUTOPILOT_RESULT: completed — done' },
    });
    s.ap('run');
    const text = read(s.repo, 'tasks/01-example.md');
    assert.match(text, /exit 7|exited 7/);
    s.cleanup();
  });

  test('no sentinel means blocked, never completed', () => {
    const s = scenario({
      doc: taskDoc({ acceptance: 'true' }),
      stub: { result: 'I have finished the task. Everything works.' },
    });
    assert.equal(s.ap('run').code, EXIT.blocked);
    assert.equal(status(s.repo, '01-example'), 'blocked');
    s.cleanup();
  });

  test('a task with no Acceptance command lands as model-only', () => {
    const doc = `---\nid: 01-example\ntitle: Example\nstatus: pending\npriority: P2\ntags: []\ndependsOn: []\ncreated: 2026-01-01\n---\n\n# Example\n\n## Problem\n\nA real problem, described at length.\n\n## Steps\n\n1. Do the thing.\n\n## Notes\n\nNo acceptance section at all.\n`;
    const s = scenario({ doc, stub: { script: 'echo x > f.txt' } });
    assert.equal(s.ap('run').code, EXIT.ok);
    assert.equal(status(s.repo, '01-example'), 'completed');
    const runs = fs.readdirSync(path.join(s.repo, '.autopilot', 'runs'));
    const record = JSON.parse(read(s.repo, `.autopilot/runs/${runs[0]}`));
    assert.equal(record.verification.mode, 'model-only');
    s.cleanup();
  });

  test('a placeholder Acceptance command is model-only, not run as a shell command', () => {
    const s = scenario({
      doc: taskDoc({ acceptance: '{the exact command to run}' }),
      stub: { script: 'echo x > f.txt' },
    });
    s.ap('run');
    const runs = fs.readdirSync(path.join(s.repo, '.autopilot', 'runs'));
    const record = JSON.parse(read(s.repo, `.autopilot/runs/${runs[0]}`));
    assert.equal(record.verification.mode, 'model-only');
    s.cleanup();
  });

  test('a permission denial blocks the task even with a completed sentinel', () => {
    const s = scenario({
      doc: taskDoc({ acceptance: 'true' }),
      stub: {
        result: 'AUTOPILOT_RESULT: completed — done',
        denials: [{ tool_name: 'Bash', tool_input: { command: 'git push' } }],
      },
    });
    assert.equal(s.ap('run').code, EXIT.blocked);
    assert.equal(status(s.repo, '01-example'), 'blocked');
    assert.match(read(s.repo, 'tasks/01-example.md'), /guardrail/);
    s.cleanup();
  });
});

describe('run — the task document is checked before anything is spawned', () => {
  test('a template-only document is blocked without calling claude', () => {
    const template = read(process.cwd(), 'skills/simple-tasks-management/templates/task.md')
      .replace(/^id: .*$/m, 'id: 01-example')
      .replace(/^title: .*$/m, 'title: Example')
      .replace(/\{\{TITLE\}\}/g, 'Example');
    const s = scenario({ doc: template });
    // Break the stub: if it is invoked at all, the run must fail loudly.
    fs.writeFileSync(path.join(s.bin, 'claude'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 0.0.0-test; exit 0; fi\nexit 99\n');
    fs.chmodSync(path.join(s.bin, 'claude'), 0o755);

    const result = s.ap('run');
    assert.equal(result.code, EXIT.blocked);
    assert.equal(status(s.repo, '01-example'), 'blocked');
    const runs = fs.readdirSync(path.join(s.repo, '.autopilot', 'runs'));
    const record = JSON.parse(read(s.repo, `.autopilot/runs/${runs[0]}`));
    assert.equal(record.skippedSpawn, true, 'no model was spawned');
    assert.equal(record.costUsd, 0, 'and nothing was spent');
    s.cleanup();
  });
});

describe('run — claude failing to run is a runner error, not a blocked task', () => {
  // The 01:00 expired-token path. Reading this as `blocked` would mark every
  // remaining task blocked overnight and commit the lie.
  test('no output, no cost, non-zero exit leaves the task pending', () => {
    const s = scenario({
      stub: { result: '', costUsd: 0, turns: 0, exitCode: 1 },
    });
    const result = s.ap('run');
    assert.equal(result.code, EXIT.error);
    assert.equal(status(s.repo, '01-example'), 'pending', 'the task can be retried');
    const runs = fs.readdirSync(path.join(s.repo, '.autopilot', 'runs'));
    const record = JSON.parse(read(s.repo, `.autopilot/runs/${runs[0]}`));
    assert.equal(record.claudeFailed, true);
    s.cleanup();
  });

  test('preflight fails when claude is not on PATH at all', () => {
    const s = scenario({});
    fs.rmSync(path.join(s.bin, 'claude'));
    const result = s.ap('run');
    assert.equal(result.code, EXIT.preflight);
    assert.match(result.stderr, /not on PATH/);
    s.cleanup();
  });
});

describe('run — landing', () => {
  test('work that cannot fast-forward is left on its branch, not merged', () => {
    const s = scenario({
      doc: taskDoc({ acceptance: 'true' }),
      stub: { script: 'echo x > f.txt' },
    });
    // Move the branch under the run by making the stub commit to the checkout's
    // branch tip while it works.
    const stubScript = `echo x > f.txt\ncd "${s.repo}" && echo diverged > diverged.txt && git add -A && git -c user.email=t@e -c user.name=T commit -qm diverge`;
    makeClaudeStub(s.bin, { script: stubScript });

    const result = s.ap('run');
    const branches = git(s.repo, 'branch', '--list', 'autopilot/*').stdout;
    assert.match(branches, /autopilot\/01-example/, 'the finished work is preserved on a branch');
    assert.ok(!fs.existsSync(path.join(s.repo, 'f.txt')), 'and not merged into the checkout');
    assert.equal(result.code, EXIT.ok);
    s.cleanup();
  });

  test('status reports an unmerged branch', () => {
    const s = scenario({ stub: { script: 'echo x > f.txt' } });
    git(s.repo, 'branch', 'autopilot/99-leftover');
    const out = s.ap('status').stdout;
    assert.match(out, /unmerged.*autopilot\/99-leftover/s);
    s.cleanup();
  });
});

describe('run — nothing to do', () => {
  test('an empty queue exits 0 and writes nothing', () => {
    const repo = makeRepo();
    const bin = mktemp('stm-bin-');
    tasks(repo, 'init');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'tasks');
    makeClaudeStub(bin, {});
    const result = run(process.execPath, [AUTOPILOT_CLI, 'run'], { cwd: repo, env: stubEnv(bin) });
    assert.equal(result.code, EXIT.ok);
    assert.ok(!fs.existsSync(path.join(repo, '.autopilot')), 'no state directory at all');
    assert.equal(git(repo, 'status', '--porcelain').stdout.trim(), '');
    rm(repo);
    rm(bin);
  });

  test('no tasks directory exits 0 silently', () => {
    const repo = makeRepo();
    const bin = mktemp('stm-bin-');
    makeClaudeStub(bin, {});
    const result = run(process.execPath, [AUTOPILOT_CLI, 'run'], { cwd: repo, env: stubEnv(bin) });
    assert.equal(result.code, EXIT.ok);
    rm(repo);
    rm(bin);
  });

  test('a queue whose only task is blocked exits 0 without spawning', () => {
    const s = scenario({ doc: taskDoc({ status: 'blocked' }) });
    assert.equal(s.ap('run').code, EXIT.ok);
    s.cleanup();
  });
});

describe('run — budget and locking', () => {
  test('the daily budget stops it before spawning', () => {
    const s = scenario({ config: { dailyBudgetUsd: 1 } });
    fs.mkdirSync(path.join(s.repo, '.autopilot'), { recursive: true });
    const day = new Date().toISOString().slice(0, 10);
    write(s.repo, '.autopilot/ledger.json', JSON.stringify({ [day]: { runs: 3, costUsd: 5 } }));
    const result = s.ap('run');
    assert.equal(result.code, EXIT.budget);
    assert.equal(status(s.repo, '01-example'), 'pending');
    s.cleanup();
  });

  test('a live lock makes a second run exit 4', () => {
    const s = scenario({});
    fs.mkdirSync(path.join(s.repo, '.autopilot'), { recursive: true });
    write(s.repo, '.autopilot/lock', JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    assert.equal(s.ap('run').code, EXIT.locked);
    s.cleanup();
  });

  test('a stale lock from a dead pid is reclaimed', () => {
    const s = scenario({ stub: { script: 'echo x > f.txt' } });
    fs.mkdirSync(path.join(s.repo, '.autopilot'), { recursive: true });
    // pid 2^22 is above the maximum on Linux and macOS, so it is never alive.
    write(s.repo, '.autopilot/lock', JSON.stringify({ pid: 4194303, startedAt: new Date().toISOString() }));
    assert.equal(s.ap('run').code, EXIT.ok);
    s.cleanup();
  });

  test('--dry-run resolves the plan and spawns nothing', () => {
    const s = scenario({ doc: taskDoc({ acceptance: 'npm test' }) });
    const result = s.ap('run', '--dry-run');
    assert.equal(result.code, EXIT.ok);
    const plan = JSON.parse(result.stdout);
    assert.equal(plan.task, '01-example');
    assert.equal(plan.acceptance, 'npm test');
    assert.equal(status(s.repo, '01-example'), 'pending');
    s.cleanup();
  });
});

describe('pick', () => {
  test('reports the next task and its acceptance without changing anything', () => {
    const s = scenario({ doc: taskDoc({ acceptance: 'npm test' }) });
    const payload = JSON.parse(s.ap('pick', '--json').stdout);
    assert.equal(payload.task.id, '01-example');
    assert.equal(payload.acceptance, 'npm test');
    assert.deepEqual(payload.placeholders, []);
    assert.equal(git(s.repo, 'status', '--porcelain').stdout.trim(), '', 'the tree stays clean');
    s.cleanup();
  });

  test('exits 3 on an empty queue', () => {
    const repo = makeRepo();
    const bin = mktemp('stm-bin-');
    tasks(repo, 'init');
    makeClaudeStub(bin, {});
    const result = run(process.execPath, [AUTOPILOT_CLI, 'pick', '--json'], { cwd: repo, env: stubEnv(bin) });
    assert.equal(result.code, 3);
    rm(repo);
    rm(bin);
  });
});

describe('finish — the interactive path', () => {
  test('verifies work already in the checkout and records completed', () => {
    const s = scenario({ doc: taskDoc({ acceptance: 'test -f done.txt' }) });
    write(s.repo, 'done.txt', 'x');
    const result = s.ap('finish', '01-example');
    assert.equal(result.code, EXIT.ok);
    assert.equal(status(s.repo, '01-example'), 'completed');
    s.cleanup();
  });

  test('blocks and records the blocker when acceptance fails', () => {
    const s = scenario({ doc: taskDoc({ acceptance: 'test -f never.txt' }) });
    const result = s.ap('finish', '01-example');
    assert.equal(result.code, EXIT.blocked);
    assert.equal(status(s.repo, '01-example'), 'blocked');
    assert.match(read(s.repo, 'tasks/01-example.md'), /Acceptance failed/);
    s.cleanup();
  });

  test('does not commit without --commit', () => {
    const s = scenario({ doc: taskDoc({ acceptance: 'true' }) });
    const before = log(s.repo);
    s.ap('finish', '01-example');
    assert.equal(log(s.repo), before);
    s.cleanup();
  });

  test('--commit makes one commit', () => {
    const s = scenario({ doc: taskDoc({ acceptance: 'true' }) });
    write(s.repo, 'work.txt', 'x');
    s.ap('finish', '01-example', '--commit');
    assert.match(log(s.repo), /chore\(task-1\): example/);
    s.cleanup();
  });
});

describe('loop', () => {
  test('keeps going past a blocked task and drains the queue', () => {
    const repo = makeRepo();
    const bin = mktemp('stm-bin-');
    const home = mktemp('stm-home-');
    tasks(repo, 'init');
    write(repo, 'tasks/01-good.md', taskDoc({ id: '01-good', title: 'Good', acceptance: 'true' }));
    write(repo, 'tasks/02-bad.md', taskDoc({ id: '02-bad', title: 'Bad', acceptance: 'exit 1' }));
    write(repo, 'tasks/03-also-good.md', taskDoc({ id: '03-also-good', title: 'Also good', acceptance: 'true' }));
    tasks(repo, 'sync');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'tasks');
    makeClaudeStub(bin, { script: 'echo x >> work.txt' });

    const result = run(process.execPath, [AUTOPILOT_CLI, 'loop', '--no-caffeinate'], {
      cwd: repo,
      env: stubEnv(bin, home),
    });

    assert.equal(result.code, EXIT.ok, `${result.stdout}\n${result.stderr}`);
    assert.equal(status(repo, '01-good'), 'completed');
    assert.equal(status(repo, '02-bad'), 'blocked');
    assert.equal(status(repo, '03-also-good'), 'completed', 'a blocked task did not end the session');
    assert.match(result.stdout, /queue drained/);
    rm(repo);
    rm(bin);
    rm(home);
  });

  test('terminates when every task blocks — it never retries within a session', () => {
    const repo = makeRepo();
    const bin = mktemp('stm-bin-');
    const home = mktemp('stm-home-');
    tasks(repo, 'init');
    for (let i = 1; i <= 2; i++) {
      const id = `0${i}-task-${i}`;
      write(repo, `tasks/${id}.md`, taskDoc({ id, title: `Task ${i}`, acceptance: 'exit 1' }));
    }
    tasks(repo, 'sync');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'tasks');
    makeClaudeStub(bin, { script: 'echo x > work.txt' });

    const result = run(process.execPath, [AUTOPILOT_CLI, 'loop', '--no-caffeinate', '--max-failures', '5'], {
      cwd: repo,
      env: stubEnv(bin, home),
    });
    assert.equal(result.code, EXIT.ok);
    assert.match(result.stdout, /blocked\s+2/);
    rm(repo);
    rm(bin);
    rm(home);
  });

  test('--max-failures stops the session', () => {
    const repo = makeRepo();
    const bin = mktemp('stm-bin-');
    const home = mktemp('stm-home-');
    tasks(repo, 'init');
    for (let i = 1; i <= 4; i++) {
      const id = `0${i}-task-${i}`;
      write(repo, `tasks/${id}.md`, taskDoc({ id, title: `Task ${i}`, acceptance: 'exit 1' }));
    }
    tasks(repo, 'sync');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'tasks');
    makeClaudeStub(bin, { script: 'echo x > work.txt' });

    const result = run(process.execPath, [AUTOPILOT_CLI, 'loop', '--no-caffeinate', '--max-failures', '2'], {
      cwd: repo,
      env: stubEnv(bin, home),
    });
    assert.equal(result.code, EXIT.blocked);
    assert.match(result.stdout, /too-many-failures/);
    assert.equal(status(repo, '04-task-4'), 'pending', 'the untried task is left alone');
    rm(repo);
    rm(bin);
    rm(home);
  });

  test('--max-tasks stops after n', () => {
    const repo = makeRepo();
    const bin = mktemp('stm-bin-');
    const home = mktemp('stm-home-');
    tasks(repo, 'init');
    for (let i = 1; i <= 3; i++) {
      const id = `0${i}-task-${i}`;
      write(repo, `tasks/${id}.md`, taskDoc({ id, title: `Task ${i}`, acceptance: 'true' }));
    }
    tasks(repo, 'sync');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'tasks');
    makeClaudeStub(bin, { script: 'echo x >> work.txt' });

    const result = run(process.execPath, [AUTOPILOT_CLI, 'loop', '--no-caffeinate', '--max-tasks', '2'], {
      cwd: repo,
      env: stubEnv(bin, home),
    });
    assert.equal(result.code, EXIT.ok);
    assert.match(result.stdout, /max-tasks/);
    assert.equal(status(repo, '03-task-3'), 'pending');
    rm(repo);
    rm(bin);
    rm(home);
  });

  test('respects dependency order across the session', () => {
    const repo = makeRepo();
    const bin = mktemp('stm-bin-');
    const home = mktemp('stm-home-');
    tasks(repo, 'init');
    write(repo, 'tasks/01-base.md', taskDoc({ id: '01-base', title: 'Base', acceptance: 'true' }));
    write(
      repo,
      'tasks/02-dependent.md',
      taskDoc({ id: '02-dependent', title: 'Dependent', dependsOn: ['01-base'], acceptance: 'true' }),
    );
    tasks(repo, 'sync');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'tasks');
    makeClaudeStub(bin, { script: 'echo x >> work.txt' });

    run(process.execPath, [AUTOPILOT_CLI, 'loop', '--no-caffeinate'], { cwd: repo, env: stubEnv(bin, home) });
    const commits = git(repo, 'log', '--format=%s', '--reverse').stdout;
    assert.ok(
      commits.indexOf('task-1') < commits.indexOf('task-2'),
      'the dependency landed first',
    );
    rm(repo);
    rm(bin);
    rm(home);
  });

  test('a standing autopilot branch is skipped rather than retried', () => {
    const s = scenario({ stub: { script: 'echo x > f.txt' } });
    git(s.repo, 'branch', 'autopilot/01-example');
    const result = run(process.execPath, [AUTOPILOT_CLI, 'loop', '--no-caffeinate'], {
      cwd: s.repo,
      env: s.env,
    });
    assert.equal(result.code, EXIT.ok);
    assert.match(result.stderr + result.stdout, /skipping 1 task/);
    assert.equal(status(s.repo, '01-example'), 'pending', 'it was never attempted');
    s.cleanup();
  });

  test('refuses --in-place', () => {
    const s = scenario({});
    const result = s.ap('loop', '--in-place', '--no-caffeinate');
    assert.equal(result.code, EXIT.preflight);
    s.cleanup();
  });

  test('refuses --id', () => {
    const s = scenario({});
    assert.notEqual(s.ap('loop', '--id', '01-example', '--no-caffeinate').code, EXIT.ok);
    s.cleanup();
  });

  test('--dry-run prints the plan and spawns nothing', () => {
    const s = scenario({});
    const result = s.ap('loop', '--dry-run', '--no-caffeinate');
    assert.equal(result.code, EXIT.ok);
    const plan = JSON.parse(result.stdout);
    assert.equal(plan.eligible, 1);
    assert.equal(status(s.repo, '01-example'), 'pending');
    s.cleanup();
  });

  test('writes a session record', () => {
    const s = scenario({ stub: { script: 'echo x > f.txt' } });
    run(process.execPath, [AUTOPILOT_CLI, 'loop', '--no-caffeinate'], { cwd: s.repo, env: s.env });
    const sessions = fs.readdirSync(path.join(s.repo, '.autopilot', 'sessions'));
    assert.equal(sessions.length, 1);
    const record = JSON.parse(read(s.repo, `.autopilot/sessions/${sessions[0]}`));
    assert.deepEqual(record.completed, ['01-example']);
    s.cleanup();
  });
});

describe('config', () => {
  test('setup failure leaves the task pending — a broken environment is not the task\'s fault', () => {
    const s = scenario({ config: { setup: 'exit 3' }, stub: { script: 'echo x > f.txt' } });
    const result = s.ap('run');
    assert.equal(result.code, EXIT.error);
    assert.equal(status(s.repo, '01-example'), 'pending', 'so the next fire can retry it');
    s.cleanup();
  });

  test('link symlinks a path into the worktree', () => {
    const s = scenario({
      config: { link: ['vendor'] },
      doc: taskDoc({ acceptance: 'test -e vendor/marker' }),
      stub: { script: 'echo x > f.txt' },
    });
    fs.mkdirSync(path.join(s.repo, 'vendor'));
    fs.writeFileSync(path.join(s.repo, 'vendor', 'marker'), 'x');
    assert.equal(s.ap('run').code, EXIT.ok);
    s.cleanup();
  });

  // Falling back to defaults on a typo means the wrong model and no `setup`,
  // which is exactly the shape of a night where every task blocks for reasons
  // unrelated to the tasks.
  test('a malformed .autopilot.json is reported, not ignored', () => {
    const s = scenario({});
    write(s.repo, '.autopilot.json', '{ "model": "sonnet",, }');
    const result = s.ap('status');
    assert.equal(result.code, EXIT.preflight);
    assert.match(result.stderr, /not valid JSON/);
    s.cleanup();
  });

  test('a JSON array is rejected', () => {
    const s = scenario({});
    write(s.repo, '.autopilot.json', '[]');
    const result = s.ap('status');
    assert.equal(result.code, EXIT.preflight);
    assert.match(result.stderr, /must be a JSON object/);
    s.cleanup();
  });

  test('an unknown key is rejected rather than silently ignored', () => {
    const s = scenario({});
    write(s.repo, '.autopilot.json', JSON.stringify({ maxBudgetUSD: 5 }));
    const result = s.ap('status');
    assert.equal(result.code, EXIT.preflight);
    assert.match(result.stderr, /unknown key/);
    s.cleanup();
  });
});

describe('doctor and status', () => {
  test('doctor passes on a healthy repo', () => {
    const s = scenario({});
    const result = s.ap('doctor', '--json');
    assert.equal(result.code, EXIT.ok, result.stdout);
    const checks = JSON.parse(result.stdout).checks;
    assert.ok(checks.every((c) => c.ok !== false), JSON.stringify(checks, null, 2));
    s.cleanup();
  });

  test('doctor fails when claude is missing', () => {
    const s = scenario({});
    fs.rmSync(path.join(s.bin, 'claude'));
    assert.equal(s.ap('doctor').code, EXIT.preflight);
    s.cleanup();
  });

  test('status reports the queue without writing anything', () => {
    const s = scenario({});
    const payload = JSON.parse(s.ap('status', '--json').stdout);
    assert.equal(payload.queue.pending, 1);
    assert.equal(payload.running, null);
    assert.equal(git(s.repo, 'status', '--porcelain').stdout.trim(), '');
    s.cleanup();
  });

  test('outside a git repository it fails preflight rather than guessing', () => {
    const dir = mktemp();
    const bin = mktemp('stm-bin-');
    makeClaudeStub(bin, {});
    const result = run(process.execPath, [AUTOPILOT_CLI, 'status'], { cwd: dir, env: stubEnv(bin) });
    assert.equal(result.code, EXIT.preflight);
    rm(dir);
    rm(bin);
  });
});

// tasks.mjs resolves --dir against the cwd; the runner resolved it against the
// repository root with path.join, so an absolute path became repoRoot + the
// whole path and the two halves worked on different directories. Everything
// downstream — git add, the worktree copy of the document — assumes the queue
// is inside the repo, so anything else is a preflight failure.
describe('the tasks directory', () => {
  test('an absolute --dir inside the repository is accepted', () => {
    const s = scenario({});
    const result = s.ap('status', '--json', '--dir', path.join(s.repo, 'tasks'));
    assert.equal(result.code, EXIT.ok, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.tasksDir, 'tasks');
    assert.equal(payload.queue.pending, 1);
    s.cleanup();
  });

  test('a directory outside the repository fails preflight', () => {
    const s = scenario({});
    const outside = mktemp();
    const result = s.ap('status', '--dir', outside);
    assert.equal(result.code, EXIT.preflight);
    assert.match(result.stderr, /must be inside the repository/);
    rm(outside);
    s.cleanup();
  });

  test('so does a ../ escape', () => {
    const s = scenario({});
    const result = s.ap('status', '--dir', '../elsewhere');
    assert.equal(result.code, EXIT.preflight);
    assert.match(result.stderr, /must be inside the repository/);
    s.cleanup();
  });

  test('a nested directory inside the repository still works', () => {
    const s = scenario({});
    fs.mkdirSync(path.join(s.repo, 'ops'), { recursive: true });
    fs.renameSync(path.join(s.repo, 'tasks'), path.join(s.repo, 'ops', 'queue'));
    const payload = JSON.parse(s.ap('status', '--json', '--dir', 'ops/queue').stdout);
    assert.equal(payload.tasksDir, 'ops/queue');
    assert.equal(payload.queue.pending, 1);
    s.cleanup();
  });
});

// One plugin install serves every repo on the machine, and the scheduler label
// is a primary key. Built from the basename alone, ~/work/api and ~/side/api
// claimed the same one: installing the second booted the first out.
describe('scheduling identity', () => {
  test('two projects sharing a basename get different labels', () => {
    assert.notEqual(projectSlug('/home/dev/work/api'), projectSlug('/home/dev/side/api'));
  });

  test('the label still starts with the readable basename', () => {
    assert.match(projectSlug('/home/dev/work/api'), /^api-[0-9a-f]{8}$/);
  });

  test('the same path is always the same label', () => {
    assert.equal(projectSlug('/home/dev/work/api'), projectSlug('/home/dev/work/api'));
  });

  // A plist naming a plugin checkout that no longer exists fires every 90
  // minutes into a log nobody reads.
  function installAgent(s, label, body) {
    const agents = path.join(s.home, 'Library', 'LaunchAgents');
    fs.mkdirSync(agents, { recursive: true });
    const file = path.join(agents, `${label}.plist`);
    fs.writeFileSync(file, body);
    return file;
  }

  const GONE = '<plist><string>/gone/simple-task-manager/scripts/autopilot.mjs</string></plist>\n';

  test('doctor flags a schedule left behind by another plugin checkout', () => {
    const s = scenario({});
    installAgent(s, `com.simple-task-manager.autopilot.${projectSlug(fs.realpathSync(s.repo))}`, GONE);

    const result = s.ap('doctor', '--json');
    const drift = JSON.parse(result.stdout).checks.find((c) => c.name === 'launchd schedule');
    assert.ok(drift, 'doctor looks for an installed schedule');
    assert.equal(drift.ok, false);
    assert.match(drift.detail, /re-run install-launchd/);
    assert.equal(result.code, EXIT.preflight);
    s.cleanup();
  });

  test('a pre-digest schedule is claimed only when it names this project', () => {
    const s = scenario({});
    const repo = fs.realpathSync(s.repo);
    const legacy = `com.simple-task-manager.autopilot.${path.basename(repo)}`;

    // Same old-style label, but it belongs to another checkout that happens to
    // share the basename. Touching it would uninstall the neighbour's schedule.
    installAgent(s, legacy, `${GONE}<string>WorkingDirectory /elsewhere/${path.basename(repo)}</string>\n`);
    assert.equal(s.ap('doctor', '--json').code, EXIT.ok);

    installAgent(s, legacy, `${GONE}<string>WorkingDirectory ${repo}</string>\n`);
    const claimed = JSON.parse(s.ap('doctor', '--json').stdout).checks.find(
      (c) => c.name === 'launchd schedule',
    );
    assert.ok(claimed);
    assert.equal(claimed.ok, false);
    s.cleanup();
  });
});

describe('audit-hook', () => {
  const hook = (input, logFile) =>
    run('/bin/sh', ['-c', `printf '%s' '${input}' | ${process.execPath} ${AUTOPILOT_CLI} audit-hook${logFile ? ` --log ${logFile}` : ''}`]);

  test('blocks a hard-denied command', () => {
    const result = hook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git push origin main' } }));
    assert.equal(result.code, 2);
    assert.match(result.stderr, /policy blocks/);
  });

  test('allows an ordinary command', () => {
    const result = hook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'npm test' } }));
    assert.equal(result.code, 0);
  });

  test('blocks sudo, git worktree and rm -rf /', () => {
    for (const command of ['sudo rm x', 'git worktree add /tmp/x', 'rm -rf /']) {
      const result = hook(JSON.stringify({ tool_name: 'Bash', tool_input: { command } }));
      assert.equal(result.code, 2, command);
    }
  });

  test('writes the audit log', () => {
    const dir = mktemp();
    const logFile = path.join(dir, 'audit.log');
    hook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'npm test' } }), logFile);
    assert.match(fs.readFileSync(logFile, 'utf8'), /npm test/);
    rm(dir);
  });

  test('never fails the run on malformed input', () => {
    assert.equal(hook('not json').code, 0);
  });
});

// A commit-msg hook that enforces what @commitlint/config-conventional does —
// the four rules that rejected every commit of an overnight Udeha session and
// took three finished implementations down with them. Hooks live in the common
// .git directory, so a linked worktree runs this one too.
function installCommitlintHook(repo) {
  const hook = path.join(repo, '.git', 'hooks', 'commit-msg');
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(
    hook,
    `#!/bin/sh
header=$(head -1 "$1")
echo "$header" | grep -Eq '^(build|chore|ci|docs|feat|fix|perf|refactor|revert|style|test)(\\([a-z0-9._-]+\\))?!?: .+' || {
  echo "type may not be empty [type-empty]"; echo "subject may not be empty [subject-empty]"; exit 1; }
[ "\${#header}" -le 100 ] || { echo "header must not be longer than 100 characters [header-max-length]"; exit 1; }
awk 'length > 100 { found = 1 } END { exit found }' "$1" || {
  echo "body's lines must not be longer than 100 characters [body-max-line-length]"; exit 1; }
exit 0
`,
  );
  fs.chmodSync(hook, 0o755);
}

describe('commits survive a repo that lints them', () => {
  test('a conventional-commit hook accepts what the runner writes', () => {
    const s = scenario({
      doc: taskDoc({
        title: "67 — Retry the results email instead of stranding the lead in 'pending' before the cron gives up",
        acceptance: 'test -f implemented.txt',
      }),
      stub: {
        script: 'echo done > implemented.txt',
        result:
          'AUTOPILOT_RESULT: completed — added `NurtureCron.retryResults()` plus `EmailService.sendResultsForLead()` and a `results_failed` state, with new tests covering every branch of the retry path',
      },
    });
    installCommitlintHook(s.repo);

    const result = s.ap('run');

    assert.equal(result.code, EXIT.ok, result.stderr);
    assert.equal(status(s.repo, '01-example'), 'completed');
    const subject = git(s.repo, 'log', '-1', '--format=%s').stdout.trim();
    assert.match(subject, /^chore\(task-1\): retry the results email/);
    assert.ok(subject.length <= 100, `${subject.length} chars`);
    const body = git(s.repo, 'log', '-1', '--format=%B').stdout;
    assert.ok(body.split('\n').every((l) => l.length <= 100), 'every body line within 100');
    s.cleanup();
  });

  // The regression that cost three nights of work: the commit failed, and the
  // runner responded by deleting the worktree and the branch.
  test('a rejected commit keeps the work instead of deleting it', () => {
    const s = scenario({ stub: { script: 'echo work > implemented.txt' } });
    const hook = path.join(s.repo, '.git', 'hooks', 'commit-msg');
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, '#!/bin/sh\necho "husky - commit-msg script failed" >&2\nexit 1\n');
    fs.chmodSync(hook, 0o755);

    const result = s.ap('run');

    assert.equal(result.code, EXIT.error, 'a rejected commit is a runner error');
    const worktree = path.join(s.repo, '.autopilot', 'wt', '01-example');
    assert.ok(fs.existsSync(path.join(worktree, 'implemented.txt')), 'the work is still there');
    assert.match(
      git(s.repo, 'branch', '--list', 'autopilot/01-example').stdout,
      /autopilot\/01-example/,
      'the branch is still there',
    );
    const record = JSON.parse(
      fs.readFileSync(
        path.join(s.repo, '.autopilot', 'runs', fs.readdirSync(path.join(s.repo, '.autopilot', 'runs'))[0]),
        'utf8',
      ),
    );
    assert.equal(record.commitFailed, true);
    assert.match(record.reason, /commit rejected/);
    assert.match(record.reason, /husky/, 'the hook output is the diagnosis');
    // And the next run must not quietly bulldoze it.
    assert.match(s.ap('run').stderr, /still holds uncommitted work/);
    s.cleanup();
  });

  test('loop stops on a rejected commit rather than losing every task in turn', () => {
    const s = scenario({ stub: { script: 'echo work > implemented.txt' } });
    write(s.repo, 'tasks/02-second.md', taskDoc({ id: '02-second', title: 'Second' }));
    tasks(s.repo, 'sync');
    git(s.repo, 'add', '-A');
    git(s.repo, 'commit', '-qm', 'a second task');
    const hook = path.join(s.repo, '.git', 'hooks', 'commit-msg');
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n');
    fs.chmodSync(hook, 0o755);

    const result = s.ap('loop', '--no-caffeinate');

    assert.equal(result.code, EXIT.error);
    assert.match(result.stdout, /stopped: commit rejected/);
    assert.match(result.stdout, /kept/, 'the summary says where the work is');
    assert.equal(status(s.repo, '02-second'), 'pending', 'the second task was never attempted');
    s.cleanup();
  });
});

// A stub that reports a spent usage window on its first `n` invocations and
// works afterwards. The counter lives in a file because each invocation is a
// fresh process.
function makeRateLimitedStub(binDir, { limitedRuns = 1, message = "You've hit your session limit" } = {}) {
  fs.mkdirSync(binDir, { recursive: true });
  const counter = path.join(binDir, 'calls');
  const limited = JSON.stringify({
    type: 'result',
    is_error: true,
    result: message,
    total_cost_usd: 0,
    num_turns: 0,
    permission_denials: [],
  });
  const ok = JSON.stringify({
    type: 'result',
    is_error: false,
    result: 'AUTOPILOT_RESULT: completed — did the thing',
    total_cost_usd: 0.01,
    num_turns: 3,
    permission_denials: [],
  });
  const file = path.join(binDir, 'claude');
  fs.writeFileSync(
    file,
    `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "--version" ]; then echo "0.0.0-test"; exit 0; fi
done
n=$(cat '${counter}' 2>/dev/null || echo 0)
n=$((n + 1))
echo "$n" > '${counter}'
if [ "$n" -le ${limitedRuns} ]; then
  cat <<'STM_LIMITED_EOF'
${limited}
STM_LIMITED_EOF
  exit 1
fi
echo implemented > implemented.txt
cat <<'STM_OK_EOF'
${ok}
STM_OK_EOF
exit 0
`,
  );
  fs.chmodSync(file, 0o755);
  return counter;
}

describe('loop waits out a usage limit instead of failing the task', () => {
  test('the window reopens and the same task is taken again', () => {
    const s = scenario();
    const counter = makeRateLimitedStub(s.bin, { limitedRuns: 1 });

    const result = s.ap('loop', '--no-caffeinate', '--rate-limit-poll', '1', '--max-wait-hours', '1');

    assert.equal(result.code, EXIT.ok, result.stderr);
    assert.equal(Number(fs.readFileSync(counter, 'utf8').trim()), 2, 'claude was called twice');
    assert.equal(status(s.repo, '01-example'), 'completed', 'the task landed on the retry');
    assert.match(result.stderr, /session limit reached — waiting/);
    assert.match(result.stdout, /waited/);
    s.cleanup();
  });

  // Waiting must not be mistaken for an attempt: the task stays pending, no
  // note is appended, and nothing is committed on its behalf.
  test('a wait leaves the task untouched and does not count as a failure', () => {
    const s = scenario();
    makeRateLimitedStub(s.bin, { limitedRuns: 99 });
    const before = log(s.repo);

    const result = s.ap(
      'loop', '--no-caffeinate', '--rate-limit-poll', '1', '--max-wait-hours', '0.0006',
    );

    assert.equal(result.code, EXIT.budget, 'exhausted waiting is a budget-shaped stop');
    assert.match(result.stdout, /stopped: rate-limit/);
    assert.equal(status(s.repo, '01-example'), 'pending', 'still eligible for the next session');
    assert.equal(log(s.repo), before, 'nothing was committed');
    assert.doesNotMatch(read(s.repo, 'tasks/01-example.md'), /autopilot 20/, 'no blocker note');
    assert.equal(dirty(s.repo), '', 'the checkout is clean');
    s.cleanup();
  });

  test('--max-wait-hours 0 opts out of waiting entirely', () => {
    const s = scenario();
    makeRateLimitedStub(s.bin, { limitedRuns: 99 });

    const result = s.ap('loop', '--no-caffeinate', '--max-wait-hours', '0');

    assert.equal(result.code, EXIT.budget);
    assert.match(result.stdout, /stopped: rate-limit/);
    assert.equal(status(s.repo, '01-example'), 'pending');
    s.cleanup();
  });
});
