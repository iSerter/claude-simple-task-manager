// The SessionStart hook.
//
// This runs at the start of every session in every repo the plugin is
// installed into, most of which do not use it. The tests that matter most are
// therefore the ones asserting silence.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { makeRepo, mktemp, rm, run, tasks, git, write, read, ROOT } from './helpers.mjs';

const HOOK = path.join(ROOT, 'scripts', 'session-context.mjs');

function hook(cwd, env = {}) {
  return run(process.execPath, [HOOK], { cwd, env });
}

function context(result) {
  if (!result.stdout.trim()) return null;
  return JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
}

describe('silence', () => {
  test('says nothing in a repo with no tasks directory', () => {
    const dir = makeRepo();
    const result = hook(dir);
    assert.equal(result.code, 0);
    assert.equal(result.stdout.trim(), '', 'a repo that does not use the plugin pays nothing');
    rm(dir);
  });

  test('says nothing in a directory that is not a repo at all', () => {
    const dir = mktemp();
    assert.equal(hook(dir).stdout.trim(), '');
    rm(dir);
  });

  test('says nothing when the queue is empty', () => {
    const dir = makeRepo();
    tasks(dir, 'init');
    assert.equal(hook(dir).stdout.trim(), '');
    rm(dir);
  });

  test('says nothing when every task is finished', () => {
    const dir = makeRepo();
    tasks(dir, 'init');
    tasks(dir, 'new', '--title', 'Done');
    tasks(dir, 'set', '01', 'completed');
    tasks(dir, 'clear');
    assert.equal(hook(dir).stdout.trim(), '');
    rm(dir);
  });

  test('honours sessionContext: false', () => {
    const dir = makeRepo();
    tasks(dir, 'init');
    tasks(dir, 'new', '--title', 'Something');
    write(dir, '.autopilot.json', JSON.stringify({ sessionContext: false }));
    assert.equal(hook(dir).stdout.trim(), '');
    rm(dir);
  });

  test('a corrupt index does not produce noise or an error', () => {
    const dir = makeRepo();
    tasks(dir, 'init');
    tasks(dir, 'new', '--title', 'Something');
    write(dir, 'tasks/index.json', 'not json');
    const result = hook(dir);
    assert.equal(result.code, 0);
    assert.doesNotMatch(result.stdout, /warning/);
    rm(dir);
  });
});

describe('output', () => {
  test('reports counts and the next task on one line', () => {
    const dir = makeRepo();
    tasks(dir, 'init');
    tasks(dir, 'new', '--title', 'First', '--priority', 'P1');
    tasks(dir, 'new', '--title', 'Second');
    const line = context(hook(dir));
    assert.match(line, /2 pending/);
    assert.match(line, /next: 01-first \(P1\)/);
    assert.equal(line.split('\n').length, 1, 'exactly one line');
    rm(dir);
  });

  test('distinguishes in progress and blocked', () => {
    const dir = makeRepo();
    tasks(dir, 'init');
    tasks(dir, 'new', '--title', 'One');
    tasks(dir, 'new', '--title', 'Two');
    tasks(dir, 'new', '--title', 'Three');
    tasks(dir, 'set', '01', 'in_progress');
    tasks(dir, 'set', '02', 'blocked');
    const line = context(hook(dir));
    assert.match(line, /1 in progress/);
    assert.match(line, /1 pending/);
    assert.match(line, /1 blocked/);
    rm(dir);
  });

  test('says so when work exists but nothing is eligible', () => {
    const dir = makeRepo();
    tasks(dir, 'init');
    tasks(dir, 'new', '--title', 'Stuck');
    tasks(dir, 'set', '01', 'blocked');
    const line = context(hook(dir));
    assert.match(line, /1 blocked/);
    assert.match(line, /nothing eligible/);
    rm(dir);
  });

  test('ignores archived tasks', () => {
    const dir = makeRepo();
    tasks(dir, 'init');
    tasks(dir, 'new', '--title', 'Open');
    tasks(dir, 'new', '--title', 'Done');
    tasks(dir, 'set', '02', 'completed');
    tasks(dir, 'clear');
    const line = context(hook(dir));
    assert.match(line, /1 pending/);
    rm(dir);
  });

  test('follows SIMPLE_TASKS_DIR', () => {
    const dir = makeRepo();
    const env = { SIMPLE_TASKS_DIR: 'work' };
    run(process.execPath, [path.join(ROOT, 'scripts', 'tasks.mjs'), 'init'], { cwd: dir, env });
    run(process.execPath, [path.join(ROOT, 'scripts', 'tasks.mjs'), 'new', '--title', 'X'], {
      cwd: dir,
      env,
    });
    assert.match(context(hook(dir, env)), /in work\//);
    rm(dir);
  });
});

// A session started one level down is still a session in that project. The
// queue and the opt-out both live at the root, so looking only at the cwd made
// the hook go silent in the repos most likely to be using it.
describe('a session started in a subdirectory', () => {
  function subdir(repo) {
    const dir = path.join(repo, 'packages', 'api');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  test('reports the queue at the root, named relative to where the session is', () => {
    const dir = makeRepo();
    tasks(dir, 'init');
    tasks(dir, 'new', '--title', 'Something');
    const line = context(hook(subdir(dir)));
    assert.match(line, /1 pending/);
    assert.match(line, /in \.\.\/\.\.\/tasks\//);
    rm(dir);
  });

  test('honours sessionContext: false written at the root', () => {
    const dir = makeRepo();
    tasks(dir, 'init');
    tasks(dir, 'new', '--title', 'Something');
    write(dir, '.autopilot.json', JSON.stringify({ sessionContext: false }));
    assert.equal(hook(subdir(dir)).stdout.trim(), '');
    rm(dir);
  });
});

describe('side effects', () => {
  test('writes nothing — a session start cannot dirty the repo', () => {
    const dir = makeRepo();
    tasks(dir, 'init');
    tasks(dir, 'new', '--title', 'Something');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'tasks');

    const before = read(dir, 'tasks/index.json');
    hook(dir);
    hook(dir);

    assert.equal(git(dir, 'status', '--porcelain').stdout.trim(), '');
    assert.equal(read(dir, 'tasks/index.json'), before);
    rm(dir);
  });

  test('emits valid SessionStart hook JSON', () => {
    const dir = makeRepo();
    tasks(dir, 'init');
    tasks(dir, 'new', '--title', 'Something');
    const payload = JSON.parse(hook(dir).stdout);
    assert.equal(payload.hookSpecificOutput.hookEventName, 'SessionStart');
    assert.equal(typeof payload.hookSpecificOutput.additionalContext, 'string');
    rm(dir);
  });
});
