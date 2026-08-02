// Shared scaffolding for the test suites.
//
// Every test runs against a real temporary git repository and the real scripts,
// invoked as subprocesses. Nothing here stubs the filesystem or git: the bugs
// this suite exists to catch — non-atomic writes, index churn, worktree
// lifecycle, fast-forward refusals — only appear against the real thing.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.join(HERE, '..');
export const TASKS_CLI = path.join(ROOT, 'scripts', 'tasks.mjs');
export const AUTOPILOT_CLI = path.join(ROOT, 'scripts', 'autopilot.mjs');

export function mktemp(prefix = 'stm-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function rm(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

export function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    encoding: 'utf8',
    env: { ...process.env, ...(options.env || {}) },
    maxBuffer: 32 * 1024 * 1024,
  });
  return {
    code: result.status === null ? 1 : result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
  };
}

export function tasks(cwd, ...args) {
  return run(process.execPath, [TASKS_CLI, ...args], { cwd });
}

export function autopilot(cwd, ...args) {
  return run(process.execPath, [AUTOPILOT_CLI, ...args], { cwd });
}

export function json(result) {
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new Error(`expected JSON on stdout, got:\n${result.stdout}\n${result.stderr}`);
  }
}

export function git(cwd, ...args) {
  return run('git', args, { cwd });
}

// A git repo with an initial commit, deterministic identity, and a default
// branch name that does not depend on the developer's git config.
export function makeRepo() {
  const dir = mktemp();
  git(dir, 'init', '-q', '-b', 'main', '.');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(dir, 'README.md'), '# fixture\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'initial');
  return dir;
}

export function dirty(cwd) {
  return git(cwd, 'status', '--porcelain').stdout.trim();
}

export function read(cwd, rel) {
  return fs.readFileSync(path.join(cwd, rel), 'utf8');
}

export function write(cwd, rel, text) {
  const full = path.join(cwd, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
  return full;
}

// A complete, non-placeholder task document. Tests that care about one section
// override it; tests that just need a task the runner will accept use it as is.
export function taskDoc({
  id = '01-example',
  title = 'Example',
  status = 'pending',
  priority = 'P2',
  dependsOn = [],
  acceptance = 'true',
  body = 'Make the change.',
} = {}) {
  return `---
id: ${id}
title: ${title}
status: ${status}
priority: ${priority}
tags: []
dependsOn: [${dependsOn.join(', ')}]
created: 2026-01-01
---

# ${title}

## Problem

${body}

## Outcome

The change is made.

## Steps

1. Make the change.

## Acceptance

\`\`\`sh
${acceptance}
\`\`\`

## Notes

Nothing yet.
`;
}

// ---------------------------------------------------------------- claude stub
//
// The runner shells out to `claude`. Rather than mock the spawn — which would
// stop testing the part most likely to break — the tests put a fake `claude` on
// PATH that emits the same JSON envelope the real CLI does. Everything after
// the spawn is then the real code path: sentinel parsing, independent
// verification, commit, fast-forward, cleanup.
//
// `script` is shell run inside the worktree before the envelope is printed, so
// a stub can edit files exactly as a real run would.
export function makeClaudeStub(binDir, { result, script = '', costUsd = 0.01, turns = 3, exitCode = 0, isError = false, denials = [] } = {}) {
  fs.mkdirSync(binDir, { recursive: true });
  const payload = {
    type: 'result',
    is_error: isError,
    result: result === undefined ? 'AUTOPILOT_RESULT: completed — did the thing' : result,
    total_cost_usd: costUsd,
    num_turns: turns,
    permission_denials: denials,
  };
  const file = path.join(binDir, 'claude');
  fs.writeFileSync(
    file,
    `#!/bin/sh
# Fake Claude Code CLI. --version must succeed: the runner preflights with it.
for arg in "$@"; do
  if [ "$arg" = "--version" ]; then echo "0.0.0-test"; exit 0; fi
done
${script}
cat <<'STM_PAYLOAD_EOF'
${JSON.stringify(payload)}
STM_PAYLOAD_EOF
exit ${exitCode}
`,
  );
  fs.chmodSync(file, 0o755);
  return file;
}

// A deliberately minimal PATH: the stub, plus the system directories and
// wherever git actually lives. Inheriting the developer's PATH would put the
// *real* claude behind the stub, so a test that removes the stub to check the
// "claude is missing" path would silently find the real binary and pass for
// the wrong reason.
const SYSTEM_PATH = (() => {
  const found = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  const dirs = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  if (found) dirs.unshift(path.dirname(found));
  return [...new Set(dirs)].join(':');
})();

export function stubEnv(binDir, home) {
  return { PATH: `${binDir}:${SYSTEM_PATH}`, HOME: home || binDir };
}
