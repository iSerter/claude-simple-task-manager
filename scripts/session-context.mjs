#!/usr/bin/env node
// SessionStart hook — one line of queue state, or nothing at all.
//
// The problem it solves: a queue is invisible until someone asks for it. Across
// a dozen repos that means tasks written in one session are forgotten by the
// next, which defeats the point of writing them down.
//
// The constraint that keeps it from becoming the bloat this plugin exists to
// avoid: it is silent unless there is genuinely something open, and it never
// prints more than one line. Most repos do not use this plugin at all, and they
// must pay nothing for it.
//
// It also never writes. `tasks.mjs list` only rewrites index.json when the
// derived queue changed, so a session starting in a repo cannot dirty it.
//
// Zero dependencies, Node >= 18.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TASKS_CLI = path.join(HERE, 'tasks.mjs');
const CONFIG_NAME = '.autopilot.json';

// Any failure here is silence, never noise: a broken hook must not be the
// reason a session in an unrelated repo starts with an error on screen.
function quit() {
  process.exit(0);
}

function main() {
  const cwd = process.cwd();
  const dir = process.env.SIMPLE_TASKS_DIR || 'tasks';
  if (!fs.existsSync(path.join(cwd, dir))) quit();

  // Opt out per project.
  try {
    const configPath = path.join(cwd, CONFIG_NAME);
    if (fs.existsSync(configPath)) {
      const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (config && config.sessionContext === false) quit();
    }
  } catch {
    /* a malformed config is autopilot's problem to report, not this hook's */
  }

  const result = spawnSync(process.execPath, [TASKS_CLI, 'list', '--json', '--dir', dir], {
    cwd,
    encoding: 'utf8',
    timeout: 10_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0) quit();

  let payload;
  try {
    payload = JSON.parse(result.stdout);
  } catch {
    quit();
  }

  const tasks = (payload.tasks || []).filter((task) => !task.archived);
  const counts = { pending: 0, in_progress: 0, blocked: 0 };
  for (const task of tasks) {
    if (task.status in counts) counts[task.status] += 1;
  }

  const open = counts.pending + counts.in_progress + counts.blocked;
  if (open === 0) quit();

  const parts = [];
  if (counts.in_progress) parts.push(`${counts.in_progress} in progress`);
  if (counts.pending) parts.push(`${counts.pending} pending`);
  if (counts.blocked) parts.push(`${counts.blocked} blocked`);

  // `next` is the same question the queue answers everywhere else, asked
  // through the same code path so the hook can never disagree with it.
  const picked = spawnSync(process.execPath, [TASKS_CLI, 'next', '--json', '--dir', dir], {
    cwd,
    encoding: 'utf8',
    timeout: 10_000,
  });
  let next = null;
  if (picked.status === 0) {
    try {
      next = JSON.parse(picked.stdout).task;
    } catch {
      /* fall through to the counts alone */
    }
  }

  const line =
    `simple-task-manager: ${parts.join(', ')} in ${dir}/` +
    (next ? ` · next: ${next.id} (${next.priority})` : '') +
    (next ? '' : ' · nothing eligible');

  process.stdout.write(
    `${JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext: line,
      },
    })}\n`,
  );
}

try {
  main();
} catch {
  quit();
}
