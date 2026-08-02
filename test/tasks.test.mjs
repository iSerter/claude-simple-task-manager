// tasks.mjs — the queue engine.
//
// Every case here is either a bug that has happened or one that is a single
// careless edit away. The frontmatter round-trip cases in particular exist
// because sync *rewrites the user's document*: a parser bug is data loss, not a
// display glitch.

import { test, describe, before, after } from 'node:test';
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
  TASKS_CLI,
} from './helpers.mjs';

function fresh() {
  const dir = makeRepo();
  tasks(dir, 'init');
  return dir;
}

describe('init', () => {
  test('creates the directory, the archive and an index', () => {
    const dir = fresh();
    assert.ok(fs.existsSync(path.join(dir, 'tasks', 'archive')));
    assert.ok(fs.existsSync(path.join(dir, 'tasks', 'index.json')));
    rm(dir);
  });

  test('is idempotent', () => {
    const dir = fresh();
    const first = read(dir, 'tasks/index.json');
    tasks(dir, 'init');
    assert.equal(read(dir, 'tasks/index.json'), first);
    rm(dir);
  });
});

describe('frontmatter round-trip', () => {
  // The rule: sync may reformat a document, but it must never change what a
  // frontmatter value *means*.
  const cases = [
    ['plain title', 'Add auth middleware'],
    ['a colon', 'Add auth: the middleware'],
    ['a hash mid-value', 'Fix the #1 bug'],
    ['a trailing hashtag', 'Ship it #backend'],
    ['an ampersand', 'Parse & render'],
    ['unicode', 'Ürün akışını düzelt'],
    ['an em dash', 'Rewrite — properly'],
    ['quotes', 'The "obvious" fix'],
    ['a slash', 'Fix src/index.js'],
    ['brackets', 'Handle [] input'],
  ];

  for (const [name, title] of cases) {
    test(`preserves ${name}`, () => {
      const dir = fresh();
      write(dir, 'tasks/01-t.md', `---\ntitle: ${title}\nstatus: pending\n---\n\n# body\n`);
      tasks(dir, 'sync');
      const listed = json(tasks(dir, 'list', '--json')).tasks[0];
      assert.equal(listed.title, title, 'title survived the first sync');

      // And a second sync must not drift again.
      const after = read(dir, 'tasks/01-t.md');
      tasks(dir, 'sync');
      assert.equal(read(dir, 'tasks/01-t.md'), after, 'sync is a fixed point');
      rm(dir);
    });
  }

  // Autopilot refuses to fast-forward while tasks/ is dirty, so a sync that
  // only re-spells `'a — b'` as `"a — b"` was enough to stop a whole night.
  test('leaves a document that already means the right thing byte-identical', () => {
    const dir = fresh();
    const original =
      `---\n` +
      `id: 01-t\n` +
      `title: '01 — Stop 400ing the quiz, please'\n` +
      `status: pending\n` +
      `priority: P1\n` +
      `tags: [backend, 'api-v2']\n` +
      `dependsOn: []\n` +
      `created: 2026-01-02\n` +
      `---\n\n# body\n`;
    write(dir, 'tasks/01-t.md', original);
    tasks(dir, 'sync');
    assert.equal(read(dir, 'tasks/01-t.md'), original, 'sync rewrote nothing');
    const t = json(tasks(dir, 'list', '--json')).tasks[0];
    assert.equal(t.title, '01 — Stop 400ing the quiz, please');
    assert.deepEqual(t.tags, ['backend', 'api-v2']);
    rm(dir);
  });

  test('a status write keeps the other lines as the author spelled them', () => {
    const dir = fresh();
    write(
      dir,
      'tasks/01-t.md',
      `---\nid: 01-t\ntitle: 'A — B'\nstatus: pending\npriority: P1\ntags: []\ndependsOn: []\ncreated: 2026-01-02\n---\n\n# body\n`,
    );
    tasks(dir, 'sync');
    tasks(dir, 'set', '01', 'completed');
    const text = read(dir, 'tasks/01-t.md');
    assert.match(text, /^title: 'A — B'$/m, 'only the status line changed');
    assert.match(text, /^status: completed$/m);
    rm(dir);
  });

  test('strips a real comment but not a mid-value hash', () => {
    const dir = fresh();
    write(
      dir,
      'tasks/01-t.md',
      `---\ntitle: Fix the #1 bug\nstatus: pending  # was in_progress\npriority: P1\n---\n\n# body\n`,
    );
    tasks(dir, 'sync');
    const t = json(tasks(dir, 'list', '--json')).tasks[0];
    assert.equal(t.title, 'Fix the #1 bug');
    assert.equal(t.status, 'pending');
    assert.equal(t.priority, 'P1');
    rm(dir);
  });

  test('reads inline and block lists', () => {
    const dir = fresh();
    write(
      dir,
      'tasks/01-a.md',
      `---\ntitle: A\nstatus: pending\ntags: [backend, auth]\n---\n\n# a\n`,
    );
    write(
      dir,
      'tasks/02-b.md',
      `---\ntitle: B\nstatus: pending\ntags:\n  - backend\n  - auth\n---\n\n# b\n`,
    );
    tasks(dir, 'sync');
    const all = json(tasks(dir, 'list', '--json')).tasks;
    assert.deepEqual(all[0].tags, ['backend', 'auth']);
    assert.deepEqual(all[1].tags, ['backend', 'auth'], 'block lists parse like inline ones');
    rm(dir);
  });

  test('preserves unknown frontmatter keys', () => {
    const dir = fresh();
    write(
      dir,
      'tasks/01-a.md',
      `---\ntitle: A\nstatus: pending\nassignee: ilyas\nticket: ABC-1\n---\n\n# a\n`,
    );
    tasks(dir, 'sync');
    tasks(dir, 'set', '01', 'completed');
    const text = read(dir, 'tasks/01-a.md');
    assert.match(text, /assignee: ilyas/, 'a foreign key survives a status write');
    assert.match(text, /ticket: ABC-1/);
    rm(dir);
  });

  test('preserves the body verbatim across a status change', () => {
    const dir = fresh();
    const body = '# Title\n\n## Problem\n\nSomething with `{braces}` and a ```fence```.\n';
    write(dir, 'tasks/01-a.md', `---\ntitle: A\nstatus: pending\n---\n\n${body}`);
    tasks(dir, 'sync');
    tasks(dir, 'set', '01', 'in_progress');
    assert.ok(read(dir, 'tasks/01-a.md').endsWith(body), 'the body is untouched');
    rm(dir);
  });
});

describe('sync', () => {
  test('adopts a document with no frontmatter, titled from the first heading', () => {
    const dir = fresh();
    write(dir, 'tasks/03-adopt-me.md', '# Rotate the API keys\n\nSome prose.\n');
    const result = json(tasks(dir, 'sync', '--json'));
    assert.deepEqual(result.adopted, ['03-adopt-me']);
    const t = json(tasks(dir, 'list', '--json')).tasks[0];
    assert.equal(t.title, 'Rotate the API keys');
    assert.equal(t.status, 'pending');
    assert.equal(t.priority, 'P2');
    rm(dir);
  });

  test('falls back to the slug when there is no heading', () => {
    const dir = fresh();
    write(dir, 'tasks/03-rotate-keys.md', 'no heading here\n');
    tasks(dir, 'sync');
    assert.equal(json(tasks(dir, 'list', '--json')).tasks[0].title, 'Rotate keys');
    rm(dir);
  });

  test('reports misnamed files as ignored rather than skipping silently', () => {
    const dir = fresh();
    write(dir, 'tasks/notes.md', '# not a task\n');
    const result = json(tasks(dir, 'sync', '--json'));
    assert.deepEqual(result.ignored, ['notes.md']);
    rm(dir);
  });

  test('drops the index entry when a document is deleted', () => {
    const dir = fresh();
    tasks(dir, 'new', '--title', 'Gone soon');
    fs.rmSync(path.join(dir, 'tasks', '01-gone-soon.md'));
    const result = json(tasks(dir, 'sync', '--json'));
    assert.deepEqual(result.removed, ['01-gone-soon']);
    assert.equal(json(tasks(dir, 'list', '--json')).tasks.length, 0);
    rm(dir);
  });

  test('rebuilds an index deleted by hand — the stated invariant', () => {
    const dir = fresh();
    tasks(dir, 'new', '--title', 'One');
    tasks(dir, 'new', '--title', 'Two');
    tasks(dir, 'set', '02', 'completed');
    const before = json(tasks(dir, 'list', '--all', '--json'));

    fs.rmSync(path.join(dir, 'tasks', 'index.json'));
    tasks(dir, 'sync');
    const after = json(tasks(dir, 'list', '--all', '--json'));

    assert.deepEqual(
      after.tasks.map((t) => [t.id, t.status, t.priority]),
      before.tasks.map((t) => [t.id, t.status, t.priority]),
    );
    rm(dir);
  });

  test('a corrupt index is rebuilt, not fatal', () => {
    const dir = fresh();
    tasks(dir, 'new', '--title', 'One');
    write(dir, 'tasks/index.json', '{ this is not json');
    const result = tasks(dir, 'list', '--json');
    assert.equal(result.code, 0, 'the command still succeeds');
    assert.match(result.stderr, /unreadable/);
    assert.equal(json(result).tasks.length, 1);
    rm(dir);
  });

  test('reports the corruption once, not once per internal read', () => {
    const dir = fresh();
    tasks(dir, 'new', '--title', 'One');
    write(dir, 'tasks/index.json', '{ nope');
    const warnings = tasks(dir, 'list').stderr.match(/unreadable/g) || [];
    assert.equal(warnings.length, 1);
    rm(dir);
  });
});

describe('idempotence — a read-only command must not dirty the tree', () => {
  // This is the property that lets autopilot read tasks/ directly, and the one
  // whose absence made `merge --ff-only` fail for every unattended task.
  test('list, next and sync leave git clean', () => {
    const dir = fresh();
    tasks(dir, 'new', '--title', 'Something to do');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'tasks');

    tasks(dir, 'list');
    tasks(dir, 'next');
    tasks(dir, 'sync');
    tasks(dir, 'list', '--json');
    tasks(dir, 'validate');

    assert.equal(dirty(dir), '', 'no command rewrote anything');
    rm(dir);
  });

  test('index.json is byte-identical across repeated reads', () => {
    const dir = fresh();
    tasks(dir, 'new', '--title', 'Something');
    const a = read(dir, 'tasks/index.json');
    tasks(dir, 'list');
    tasks(dir, 'next');
    assert.equal(read(dir, 'tasks/index.json'), a);
    rm(dir);
  });

  test('but a real change does rewrite it', () => {
    const dir = fresh();
    tasks(dir, 'new', '--title', 'Something');
    const a = read(dir, 'tasks/index.json');
    tasks(dir, 'set', '01', 'in_progress');
    assert.notEqual(read(dir, 'tasks/index.json'), a);
    rm(dir);
  });

  test('no lock directory survives a command', () => {
    const dir = fresh();
    tasks(dir, 'new', '--title', 'Something');
    tasks(dir, 'next');
    tasks(dir, 'validate');
    assert.ok(!fs.existsSync(path.join(dir, 'tasks', '.lock')), 'the lock is released');
    rm(dir);
  });

  test('a stale lock is reclaimed rather than wedging the queue', () => {
    const dir = fresh();
    tasks(dir, 'new', '--title', 'Something');
    const lock = path.join(dir, 'tasks', '.lock');
    fs.mkdirSync(lock);
    const old = new Date(Date.now() - 120_000);
    fs.utimesSync(lock, old, old);
    const result = tasks(dir, 'list');
    assert.equal(result.code, 0);
    rm(dir);
  });
});

describe('next', () => {
  test('orders by priority, then by number', () => {
    const dir = fresh();
    tasks(dir, 'new', '--title', 'Low', '--priority', 'P3');
    tasks(dir, 'new', '--title', 'High', '--priority', 'P0');
    tasks(dir, 'new', '--title', 'Also high', '--priority', 'P0');
    assert.equal(json(tasks(dir, 'next', '--json')).task.id, '02-high');
    rm(dir);
  });

  test('in-progress work outranks a higher priority', () => {
    const dir = fresh();
    tasks(dir, 'new', '--title', 'Started', '--priority', 'P3');
    tasks(dir, 'new', '--title', 'Urgent', '--priority', 'P0');
    tasks(dir, 'set', '01', 'in_progress');
    assert.equal(json(tasks(dir, 'next', '--json')).task.id, '01-started');
    rm(dir);
  });

  test('will not hand out a task with an unfinished dependency', () => {
    const dir = fresh();
    tasks(dir, 'new', '--title', 'Base');
    tasks(dir, 'new', '--title', 'Dependent', '--depends-on', '01-base', '--priority', 'P0');
    assert.equal(json(tasks(dir, 'next', '--json')).task.id, '01-base');
    tasks(dir, 'set', '01', 'completed');
    assert.equal(json(tasks(dir, 'next', '--json')).task.id, '02-dependent');
    rm(dir);
  });

  test('cancelled counts as satisfied, so it never stalls the queue', () => {
    const dir = fresh();
    tasks(dir, 'new', '--title', 'Base');
    tasks(dir, 'new', '--title', 'Dependent', '--depends-on', '01-base');
    tasks(dir, 'set', '01', 'cancelled');
    assert.equal(json(tasks(dir, 'next', '--json')).task.id, '02-dependent');
    rm(dir);
  });

  test('blocked does not satisfy a dependency', () => {
    const dir = fresh();
    tasks(dir, 'new', '--title', 'Base');
    tasks(dir, 'new', '--title', 'Dependent', '--depends-on', '01-base');
    tasks(dir, 'set', '01', 'blocked');
    assert.equal(tasks(dir, 'next', '--json').code, 3);
    rm(dir);
  });

  test('exits 3 with a reason when nothing is eligible', () => {
    const dir = fresh();
    const result = tasks(dir, 'next', '--json');
    assert.equal(result.code, 3);
    assert.equal(json(result).task, null);
    assert.match(json(result).reason, /no open tasks/);
    rm(dir);
  });

  test('--skip makes a task ineligible', () => {
    const dir = fresh();
    tasks(dir, 'new', '--title', 'First', '--priority', 'P0');
    tasks(dir, 'new', '--title', 'Second', '--priority', 'P1');
    assert.equal(json(tasks(dir, 'next', '--json')).task.id, '01-first');
    assert.equal(json(tasks(dir, 'next', '--json', '--skip', '01-first')).task.id, '02-second');
    rm(dir);
  });

  test('--skip excludes from selection but does not falsify a dependency', () => {
    // A loop skips every task it has attempted, including the ones that landed.
    // If skip also marked those unsatisfied, a dependent task would be
    // unreachable for the rest of the session and a queue with any dependsOn
    // edge could never be drained in one run.
    const dir = fresh();
    tasks(dir, 'new', '--title', 'Base');
    tasks(dir, 'new', '--title', 'Dependent', '--depends-on', '01-base');
    tasks(dir, 'set', '01', 'completed');
    assert.equal(
      json(tasks(dir, 'next', '--json', '--skip', '01-base')).task.id,
      '02-dependent',
      'a completed dependency still counts as satisfied when skipped',
    );
    rm(dir);
  });

  test('a dependency that did not complete still gates its dependants', () => {
    const dir = fresh();
    tasks(dir, 'new', '--title', 'Base');
    tasks(dir, 'new', '--title', 'Dependent', '--depends-on', '01-base');
    // Attempted and left pending — the runner could not land it.
    assert.equal(tasks(dir, 'next', '--json', '--skip', '01-base').code, 3);
    rm(dir);
  });

  test('--skip writes nothing', () => {
    const dir = fresh();
    tasks(dir, 'new', '--title', 'First');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'tasks');
    tasks(dir, 'next', '--json', '--skip', '01-first');
    assert.equal(dirty(dir), '');
    assert.equal(json(tasks(dir, 'list', '--json')).tasks[0].status, 'pending');
    rm(dir);
  });
});

describe('new', () => {
  test('allocates the next number and slugifies the title', () => {
    const dir = fresh();
    tasks(dir, 'new', '--title', 'Add auth middleware');
    tasks(dir, 'new', '--title', 'Fix login redirect');
    assert.ok(fs.existsSync(path.join(dir, 'tasks', '01-add-auth-middleware.md')));
    assert.ok(fs.existsSync(path.join(dir, 'tasks', '02-fix-login-redirect.md')));
    rm(dir);
  });

  test('numbers past the highest existing document, including the archive', () => {
    const dir = fresh();
    write(dir, 'tasks/archive/07-old.md', taskDoc({ id: '07-old', status: 'completed' }));
    tasks(dir, 'sync');
    tasks(dir, 'new', '--title', 'New one');
    assert.ok(fs.existsSync(path.join(dir, 'tasks', '08-new-one.md')));
    rm(dir);
  });

  test('rejects a dependency that does not exist', () => {
    const dir = fresh();
    const result = tasks(dir, 'new', '--title', 'Dependent', '--depends-on', '99-nope');
    assert.equal(result.code, 1);
    assert.match(result.stderr, /unknown dependency/);
    assert.equal(fs.readdirSync(path.join(dir, 'tasks')).filter((f) => f.endsWith('.md')).length, 0);
    rm(dir);
  });

  test('suggests a near miss', () => {
    const dir = fresh();
    tasks(dir, 'new', '--title', 'Set up the database');
    const result = tasks(dir, 'new', '--title', 'Use it', '--depends-on', 'database');
    assert.match(result.stderr, /did you mean: 01-set-up-the-database/);
    rm(dir);
  });

  test('--force allows a forward reference', () => {
    const dir = fresh();
    const result = tasks(dir, 'new', '--title', 'Dependent', '--depends-on', '99-nope', '--force');
    assert.equal(result.code, 0);
    rm(dir);
  });

  test('rejects an unknown priority', () => {
    const dir = fresh();
    assert.equal(tasks(dir, 'new', '--title', 'X', '--priority', 'P9').code, 1);
    rm(dir);
  });

  test('requires a title', () => {
    const dir = fresh();
    assert.equal(tasks(dir, 'new').code, 1);
    rm(dir);
  });

  test('writes the template body with the title substituted', () => {
    const dir = fresh();
    tasks(dir, 'new', '--title', 'Add auth middleware');
    const text = read(dir, 'tasks/01-add-auth-middleware.md');
    assert.match(text, /^# Add auth middleware$/m);
    assert.match(text, /## Acceptance/);
    assert.doesNotMatch(text, /\{\{TITLE\}\}/);
    rm(dir);
  });
});

describe('set', () => {
  test('writes the status to the document and the index together', () => {
    const dir = fresh();
    tasks(dir, 'new', '--title', 'Thing');
    tasks(dir, 'set', '01', 'completed');
    assert.match(read(dir, 'tasks/01-thing.md'), /^status: completed$/m);
    assert.equal(json(tasks(dir, 'list', '--json')).tasks[0].status, 'completed');
    rm(dir);
  });

  test('resolves by number, by id and by partial slug', () => {
    const dir = fresh();
    tasks(dir, 'new', '--title', 'Add auth middleware');
    assert.equal(tasks(dir, 'set', '1', 'in_progress').code, 0);
    assert.equal(tasks(dir, 'set', '01-add-auth-middleware', 'blocked').code, 0);
    assert.equal(tasks(dir, 'set', 'auth', 'pending').code, 0);
    rm(dir);
  });

  test('refuses an ambiguous reference rather than guessing', () => {
    const dir = fresh();
    tasks(dir, 'new', '--title', 'Auth one');
    tasks(dir, 'new', '--title', 'Auth two');
    const result = tasks(dir, 'set', 'auth', 'completed');
    assert.equal(result.code, 1);
    assert.match(result.stderr, /ambiguous/);
    rm(dir);
  });

  test('rejects an unknown status', () => {
    const dir = fresh();
    tasks(dir, 'new', '--title', 'Thing');
    const result = tasks(dir, 'set', '01', 'donezo');
    assert.equal(result.code, 1);
    assert.match(result.stderr, /unknown status/);
    rm(dir);
  });

  test('records completedAt, and clears it when reopened', () => {
    const dir = fresh();
    tasks(dir, 'new', '--title', 'Thing');
    tasks(dir, 'set', '01', 'completed');
    assert.ok(json(tasks(dir, 'list', '--json')).tasks[0].completedAt);
    tasks(dir, 'set', '01', 'pending');
    assert.equal(json(tasks(dir, 'list', '--json')).tasks[0].completedAt, null);
    rm(dir);
  });
});

describe('clear', () => {
  test('--dry-run changes nothing', () => {
    const dir = fresh();
    tasks(dir, 'new', '--title', 'Done thing');
    tasks(dir, 'set', '01', 'completed');
    tasks(dir, 'clear', '--dry-run');
    assert.ok(fs.existsSync(path.join(dir, 'tasks', '01-done-thing.md')));
    rm(dir);
  });

  test('archives completed documents and keeps their index entries', () => {
    const dir = fresh();
    tasks(dir, 'new', '--title', 'Done thing');
    tasks(dir, 'new', '--title', 'Open thing');
    tasks(dir, 'set', '01', 'completed');
    tasks(dir, 'clear');
    assert.ok(fs.existsSync(path.join(dir, 'tasks', 'archive', '01-done-thing.md')));
    assert.ok(fs.existsSync(path.join(dir, 'tasks', '02-open-thing.md')));
    const all = json(tasks(dir, 'list', '--all', '--json')).tasks;
    assert.equal(all.length, 2, 'the archived entry survives in the index');
    assert.ok(all.find((t) => t.id === '01-done-thing').archived);
    rm(dir);
  });

  test('leaves cancelled alone unless asked', () => {
    const dir = fresh();
    tasks(dir, 'new', '--title', 'Cancelled thing');
    tasks(dir, 'set', '01', 'cancelled');
    tasks(dir, 'clear');
    assert.ok(fs.existsSync(path.join(dir, 'tasks', '01-cancelled-thing.md')));
    tasks(dir, 'clear', '--include-cancelled');
    assert.ok(fs.existsSync(path.join(dir, 'tasks', 'archive', '01-cancelled-thing.md')));
    rm(dir);
  });

  test('--delete drops the document and its index entry', () => {
    const dir = fresh();
    tasks(dir, 'new', '--title', 'Done thing');
    tasks(dir, 'set', '01', 'completed');
    tasks(dir, 'clear', '--delete');
    assert.ok(!fs.existsSync(path.join(dir, 'tasks', '01-done-thing.md')));
    assert.equal(json(tasks(dir, 'list', '--all', '--json')).tasks.length, 0);
    rm(dir);
  });

  test('says so when there is nothing to clear', () => {
    const dir = fresh();
    const result = tasks(dir, 'clear');
    assert.equal(result.code, 0);
    assert.match(result.stdout, /nothing to clear/);
    rm(dir);
  });
});

describe('validate', () => {
  test('passes a clean queue', () => {
    const dir = fresh();
    tasks(dir, 'new', '--title', 'Thing');
    const result = tasks(dir, 'validate');
    assert.equal(result.code, 0);
    assert.match(result.stdout, /no drift/);
    rm(dir);
  });

  test('catches duplicate numbers', () => {
    const dir = fresh();
    write(dir, 'tasks/01-a.md', taskDoc({ id: '01-a', title: 'A' }));
    write(dir, 'tasks/01-b.md', taskDoc({ id: '01-b', title: 'B' }));
    const result = tasks(dir, 'validate');
    assert.equal(result.code, 2);
    assert.match(result.stdout, /duplicate number 1/);
    rm(dir);
  });

  test('catches an unknown dependency', () => {
    const dir = fresh();
    write(dir, 'tasks/01-a.md', taskDoc({ id: '01-a', dependsOn: ['99-nope'] }));
    const result = tasks(dir, 'validate');
    assert.equal(result.code, 2);
    assert.match(result.stdout, /depends on unknown task/);
    rm(dir);
  });

  test('catches a dependency cycle', () => {
    const dir = fresh();
    write(dir, 'tasks/01-a.md', taskDoc({ id: '01-a', dependsOn: ['02-b'] }));
    write(dir, 'tasks/02-b.md', taskDoc({ id: '02-b', dependsOn: ['01-a'] }));
    const result = tasks(dir, 'validate');
    assert.equal(result.code, 2);
    assert.match(result.stdout, /dependency cycle/);
    rm(dir);
  });

  test('catches a self-dependency', () => {
    const dir = fresh();
    write(dir, 'tasks/01-a.md', taskDoc({ id: '01-a', dependsOn: ['01-a'] }));
    assert.equal(tasks(dir, 'validate').code, 2);
    rm(dir);
  });
});

describe('list', () => {
  test('--status filters, and accepts several', () => {
    const dir = fresh();
    tasks(dir, 'new', '--title', 'One');
    tasks(dir, 'new', '--title', 'Two');
    tasks(dir, 'new', '--title', 'Three');
    tasks(dir, 'set', '01', 'completed');
    tasks(dir, 'set', '02', 'blocked');
    assert.equal(json(tasks(dir, 'list', '--status', 'pending', '--json')).tasks.length, 1);
    assert.equal(
      json(tasks(dir, 'list', '--status', 'completed,blocked', '--json')).tasks.length,
      2,
    );
    rm(dir);
  });

  test('rejects an unknown status', () => {
    const dir = fresh();
    assert.equal(tasks(dir, 'list', '--status', 'nope').code, 1);
    rm(dir);
  });

  test('hides archived tasks unless --all', () => {
    const dir = fresh();
    tasks(dir, 'new', '--title', 'Done');
    tasks(dir, 'set', '01', 'completed');
    tasks(dir, 'clear');
    assert.equal(json(tasks(dir, 'list', '--json')).tasks.length, 0);
    assert.equal(json(tasks(dir, 'list', '--all', '--json')).tasks.length, 1);
    rm(dir);
  });
});

describe('--dir and SIMPLE_TASKS_DIR', () => {
  test('--dir points the queue somewhere else', () => {
    const dir = makeRepo();
    tasks(dir, 'init', '--dir', 'work');
    tasks(dir, 'new', '--title', 'Thing', '--dir', 'work');
    assert.ok(fs.existsSync(path.join(dir, 'work', '01-thing.md')));
    assert.ok(!fs.existsSync(path.join(dir, 'tasks')), 'the default directory is never created');
    assert.equal(json(tasks(dir, 'list', '--dir', 'work', '--json')).tasks.length, 1);
    rm(dir);
  });

  test('SIMPLE_TASKS_DIR does the same', () => {
    const dir = makeRepo();
    const env = { SIMPLE_TASKS_DIR: 'work' };
    run(process.execPath, [TASKS_CLI, 'init'], { cwd: dir, env });
    run(process.execPath, [TASKS_CLI, 'new', '--title', 'Thing'], { cwd: dir, env });
    assert.ok(fs.existsSync(path.join(dir, 'work', '01-thing.md')));
    const listed = run(process.execPath, [TASKS_CLI, 'list', '--json'], { cwd: dir, env });
    assert.equal(JSON.parse(listed.stdout).tasks.length, 1);
    rm(dir);
  });

  test('--dir wins over the environment', () => {
    const dir = makeRepo();
    const env = { SIMPLE_TASKS_DIR: 'work' };
    run(process.execPath, [TASKS_CLI, 'init', '--dir', 'other'], { cwd: dir, env });
    assert.ok(fs.existsSync(path.join(dir, 'other')));
    assert.ok(!fs.existsSync(path.join(dir, 'work')));
    rm(dir);
  });
});

// The plugin is installed once and used from many repos, and a session is not
// always started at the top of one. Resolving the queue against the cwd alone
// meant `new` in packages/api quietly wrote to a second queue nobody reads —
// while autopilot, which anchors on the repository root, kept working the first.
describe('running from a subdirectory', () => {
  function subdir(repo, ...parts) {
    const dir = path.join(repo, ...parts);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  test('writes to the queue at the repository root, not a second one', () => {
    const repo = fresh();
    const sub = subdir(repo, 'packages', 'api');

    tasks(sub, 'new', '--title', 'From a package');

    assert.ok(fs.existsSync(path.join(repo, 'tasks', '01-from-a-package.md')));
    assert.ok(!fs.existsSync(path.join(sub, 'tasks')), 'no second queue under the package');
    assert.equal(json(tasks(sub, 'list', '--json')).tasks.length, 1);
    assert.equal(json(tasks(sub, 'next', '--json')).task.id, '01-from-a-package');
    rm(repo);
  });

  test('a package with a queue of its own keeps using it', () => {
    const repo = fresh();
    const sub = subdir(repo, 'packages', 'api');
    tasks(sub, 'init');

    tasks(sub, 'new', '--title', 'Package work');

    assert.ok(fs.existsSync(path.join(sub, 'tasks', '01-package-work.md')));
    assert.equal(json(tasks(repo, 'list', '--json')).tasks.length, 0, 'the root queue is untouched');
    rm(repo);
  });

  test('an explicit --dir still creates the queue where you asked', () => {
    const repo = fresh();
    const sub = subdir(repo, 'packages', 'api');

    tasks(sub, 'init', '--dir', 'work');

    assert.ok(fs.existsSync(path.join(sub, 'work')));
    assert.ok(!fs.existsSync(path.join(repo, 'work')));
    rm(repo);
  });

  test('CLAUDE_PROJECT_DIR anchors it where there is no git repository', () => {
    const root = mktemp();
    run(process.execPath, [TASKS_CLI, 'init'], { cwd: root });
    const sub = path.join(root, 'nested');
    fs.mkdirSync(sub);

    const env = { CLAUDE_PROJECT_DIR: root };
    run(process.execPath, [TASKS_CLI, 'new', '--title', 'Anchored'], { cwd: sub, env });

    assert.ok(fs.existsSync(path.join(root, 'tasks', '01-anchored.md')));
    assert.ok(!fs.existsSync(path.join(sub, 'tasks')));
    rm(root);
  });
});

describe('cli surface', () => {
  test('help exits 0 and an unknown command exits 1', () => {
    const dir = fresh();
    assert.equal(tasks(dir, 'help').code, 0);
    assert.equal(tasks(dir, 'nonsense').code, 1);
    rm(dir);
  });

  test('every documented command runs against an empty queue', () => {
    const dir = fresh();
    for (const cmd of ['sync', 'list', 'validate', 'clear']) {
      assert.equal(tasks(dir, cmd).code, 0, `${cmd} exits 0`);
    }
    assert.equal(tasks(dir, 'next').code, 3, 'next exits 3');
    rm(dir);
  });
});
