#!/usr/bin/env node
// simple-task-manager — autopilot runner.
//
// Takes one task off the queue, implements it with a headless Claude Code run
// inside a disposable git worktree, verifies it against the task's own
// Acceptance command, and fast-forwards the result onto the target branch.
//
// The model never sets task status and never commits: this script does both,
// from the sentinel it printed and from an Acceptance run of our own.
//
// Zero dependencies, Node >= 18.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TASKS_CLI = path.join(HERE, 'tasks.mjs');
const PROMPT_PATH = path.join(HERE, '..', 'prompts', 'implement-task.md');
const STATE_DIRNAME = '.autopilot';
const CONFIG_NAME = '.autopilot.json';
const SENTINEL = 'AUTOPILOT_RESULT';

// Exit codes are the scheduler's only channel, so they are part of the contract.
const EXIT = { ok: 0, error: 1, preflight: 2, blocked: 3, locked: 4, budget: 5 };

const BOOLEAN_FLAGS = new Set([
  'json',
  'quiet',
  'verbose',
  'help',
  'dry-run',
  'in-place',
  'keep-worktree',
  'commit',
  'no-verify',
  'probe',
  'uninstall',
  'all',
  'no-caffeinate',
]);

const DEFAULTS = {
  // Opus by default: this runs unattended, so a task it gets right on the first
  // pass is worth more than the per-token difference. Sonnet is the fallback for
  // when Opus is unavailable. Override per project, or with --model.
  model: 'opus',
  fallbackModel: 'sonnet',
  // 0 means uncapped, and uncapped is the default: a dollar cap cuts the model
  // off mid-edit, which costs the whole run rather than saving the difference.
  // A truncated task prints no sentinel, so it lands as `blocked: the run
  // produced no output` with its work thrown away. `timeoutSeconds` is the
  // per-task bound that survives; the plan's rate-limit wait is the other.
  maxBudgetUsd: 0,
  dailyBudgetUsd: 0,
  timeoutSeconds: 1800,
  acceptanceTimeoutSeconds: 600,
  setupTimeoutSeconds: 900,
  maxTasks: 1,
  // loop only. `maxTasks` above is deliberately not reused: 1 is the right
  // default for a single fire and the wrong one for an overnight session.
  maxFailures: 3,
  sessionBudgetUsd: 0,
  // loop only. Claude's 5-hour session limit is a pause, not a stop: the loop
  // waits it out and picks the same task up again. `rateLimitPollSeconds` is
  // the fallback interval for when the limit message carries no reset time.
  rateLimitPollSeconds: 900,
  maxWaitHours: 6,
  caffeinate: true,
  // Every commit the runner writes is shaped as a conventional commit, because
  // a repo with commitlint in a commit-msg hook rejects anything else and an
  // unattended run has nobody to reword it. `chore` is the safe default: valid
  // everywhere, and it does not trip a release-please style release.
  commitType: 'chore',
  commitMaxLineChars: 100,
  // Not autopilot's, but this is the project's one config file: false silences
  // the SessionStart hook for this repo.
  sessionContext: true,
  branch: null,
  tasksDir: null,
  setup: null,
  link: [],
  settingSources: 'project',
  // Registration-level allowlist. A tool that is not registered cannot be
  // called, whatever the permission mode — this is what keeps an unattended
  // run off the network and out of subagents.
  tools: ['Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'NotebookEdit', 'TodoWrite'],
  // Deny rules are enforced even under --dangerously-skip-permissions
  // (verified; `doctor --probe` re-checks it). The runner owns commits and
  // landing, so the model is not allowed to do either.
  disallowedTools: [
    'Bash(git push:*)',
    'Bash(git commit:*)',
    'Bash(git reset:*)',
    'Bash(git worktree:*)',
    'Bash(git branch:*)',
    'Bash(rm -rf:*)',
    'Bash(sudo:*)',
  ],
};

const HELP = `simple-task-manager — autopilot

usage: node autopilot.mjs <command> [options]

commands:
  run                      take the next task, implement it, verify it, land it
  loop                     keep going until the queue is drained (leave it overnight)
  pick [--json]            show what would run next (read-only, changes nothing)
  finish <id> [--commit]   verify + set status for work already done here
  status                   lock, in-flight worktrees, queue, today's spend
  report [--all]           recent runs: outcome, turns, cost, verification
  digest                   rewrite and print ${STATE_DIRNAME}/DIGEST.md
  doctor [--probe]         preflight checks (--probe also re-verifies guardrails)
  install-launchd          schedule it on macOS (--interval 5400, --uninstall)
  install-systemd          schedule it on Linux (--interval 5400, --uninstall)
  audit-hook               PreToolUse hook entry point (used internally)

run options:
  --id <id>                a specific task instead of the queue's next
  --dir <tasks>            task directory (default: tasks)
  --max-tasks <n>          tasks per invocation (default 1)
  --model <alias>          override the configured model
  --branch <name>          land onto this branch instead of the checked-out one
  --max-budget-usd <n>     per-task spend cap (0 = uncapped, the default)
  --daily-budget-usd <n>   per-day spend cap, checked before spawning anything (0 = uncapped)
  --timeout <seconds>      per-task wall clock
  --in-place               work in the checkout instead of a worktree (needs a clean tree)
  --keep-worktree          leave the worktree behind for inspection
  --no-verify              skip the independent Acceptance run (not recommended)
  --dry-run                resolve and print the plan; spawn nothing

loop options: every run option above, plus
  --max-tasks <n>          stop after n tasks (default: as many as there are)
  --max-failures <n>       stop after n tasks in a row come back not-completed (default 3)
  --until <HH:MM>          stop at the next occurrence of this local time
  --max-hours <n>          stop after this many hours
  --session-budget-usd <n> stop once this session has spent this much
  --rate-limit-poll <n>    seconds to wait before retrying when the limit message
                           carries no reset time (default 900)
  --max-wait-hours <n>     give up after waiting this long in total (default 6)
  --no-caffeinate          do not hold a power assertion (macOS)

Budgets are uncapped by default. A dollar cap cuts the model off mid-edit, and a
truncated run prints no result line, so it lands as blocked with its work discarded.

Hitting Claude's 5-hour session limit is not a failure: loop waits for the window to
reset and picks the same task up again, up to --max-wait-hours in total.

exit codes: ${EXIT.ok} done or nothing to do · ${EXIT.error} runner error · ${EXIT.preflight} preflight failed
            ${EXIT.blocked} task blocked · ${EXIT.locked} already running · ${EXIT.budget} budget or wait exhausted

loop reports ${EXIT.ok} for every bound it was given (queue drained, deadline, --max-tasks,
session budget), ${EXIT.blocked} when --max-failures stopped it, ${EXIT.budget} when a budget
you set ran out or --max-wait-hours elapsed waiting on the rate limit, and ${EXIT.error} when a
commit was rejected or a task came back still eligible (see "no progress").
`;

// ---------------------------------------------------------------- utilities

let QUIET = false;
let VERBOSE = false;

function note(message) {
  if (!QUIET) process.stderr.write(`${message}\n`);
}

function debug(message) {
  if (VERBOSE && !QUIET) process.stderr.write(`  ${message}\n`);
}

function die(message, code = EXIT.error) {
  process.stderr.write(`error: ${message}\n`);
  process.exit(code);
}

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    if (eq !== -1) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const key = arg.slice(2);
    if (BOOLEAN_FLAGS.has(key)) {
      flags[key] = true;
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) die(`--${key} needs a value`);
    flags[key] = next;
    i++;
  }
  return { positional, flags };
}

function num(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

// Reasons end up in a commit body, a summary line and a digest table, so a
// multi-line one is a problem in all three. Hook output is the usual source:
// lint-staged alone contributes a dozen progress lines to a rejected commit.
export function oneLine(text, max = 300) {
  const collapsed = String(text || '')
    .replace(/\s+/g, ' ')
    .trim();
  return collapsed.length > max ? `${collapsed.slice(0, max - 1).trimEnd()}…` : collapsed;
}

function now() {
  return new Date().toISOString();
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

function stamp() {
  return now().replace(/[:.]/g, '-');
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    input: options.input,
    timeout: options.timeout,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: options.env || process.env,
  });
  const timedOut = Boolean(result.error && String(result.error.code) === 'ETIMEDOUT');
  return {
    code: result.status === null ? (timedOut ? 124 : 1) : result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    timedOut,
    spawnError: result.error && !timedOut ? result.error : null,
  };
}

function sh(command, options = {}) {
  return run('/bin/sh', ['-c', command], options);
}

function git(args, cwd, options = {}) {
  return run('git', args, { cwd, ...options });
}

function gitLine(args, cwd) {
  const result = git(args, cwd);
  return result.code === 0 ? result.stdout.trim() : null;
}

function node(args, options = {}) {
  return run(process.execPath, args, options);
}

// The CLI prints one JSON object, but a stray warning line ahead of it should
// not sink the whole run.
export function parseJsonLoose(text) {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start === -1 || end <= start) return null;
    try {
      return JSON.parse(trimmed.slice(start, end + 1));
    } catch {
      return null;
    }
  }
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function readJson(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

// Written through a sibling temp file and a rename: a loop is killed mid-write
// often enough (Ctrl-C, a sleeping laptop, `launchctl bootout`) that a
// truncated ledger or run record is a real outcome, not a theoretical one.
function writeJson(file, value) {
  ensureDir(path.dirname(file));
  const text = `${JSON.stringify(value, null, 2)}\n`;
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* the original error is the one worth reporting */
    }
    throw err;
  }
}

// ----------------------------------------------------------------- context

// A typo in the config must not be survivable by falling back to defaults.
// Silently ignoring a malformed file means the wrong model, the wrong budget,
// and no `setup` — which is exactly the shape of a night where every task
// blocks for reasons that have nothing to do with the tasks.
function loadConfig(repoRoot) {
  const file = path.join(repoRoot, CONFIG_NAME);
  if (!fs.existsSync(file)) return { ...DEFAULTS, configPath: null };

  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    die(`${CONFIG_NAME} is not valid JSON (${err.message})`, EXIT.preflight);
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    die(`${CONFIG_NAME} must be a JSON object`, EXIT.preflight);
  }

  const unknown = Object.keys(raw).filter((key) => !(key in DEFAULTS));
  if (unknown.length) {
    die(
      `${CONFIG_NAME} has unknown key(s): ${unknown.join(', ')}\n` +
        `  known keys: ${Object.keys(DEFAULTS).join(', ')}`,
      EXIT.preflight,
    );
  }

  return { ...DEFAULTS, ...raw, configPath: file };
}

// The tasks directory is a path *inside* the repository: it is committed, it is
// passed to `git add`, and it is handed to tasks.mjs as a `--dir` resolved
// against a workspace that is not always the checkout.
//
// An absolute or `../` value used to be joined onto the repo root regardless
// (`path.join(repoRoot, '/abs/tasks')`), so the runner reported "no tasks/
// directory" for a queue that plainly exists while tasks.mjs, resolving the same
// flag against the cwd, used the real one. Refusing it at preflight is the only
// honest answer: everything downstream assumes repo-relative.
function resolveTasksRel(repoRoot, requested) {
  const real = (target) => {
    try {
      return fs.realpathSync(target);
    } catch {
      return target;
    }
  };
  const absolute = path.resolve(repoRoot, requested);
  let relative = path.relative(repoRoot, absolute);
  // /tmp is a symlink on macOS, so an absolute path the user typed can look
  // like an escape when it is the same directory by another name.
  if (relative.startsWith('..')) relative = path.relative(real(repoRoot), real(absolute));
  if (!relative || relative.startsWith('..')) {
    die(
      `the tasks directory must be inside the repository — "${requested}" resolves outside ${repoRoot}`,
      EXIT.preflight,
    );
  }
  return relative;
}

function context(flags) {
  const cwd = process.cwd();
  const repoRoot = gitLine(['rev-parse', '--show-toplevel'], cwd);
  if (!repoRoot) die('not inside a git repository', EXIT.preflight);

  const config = loadConfig(repoRoot);
  const tasksRel = resolveTasksRel(
    repoRoot,
    flags.dir || config.tasksDir || process.env.SIMPLE_TASKS_DIR || 'tasks',
  );
  const stateDir = path.join(repoRoot, STATE_DIRNAME);

  return {
    repoRoot,
    config,
    tasksRel,
    tasksDir: path.join(repoRoot, tasksRel),
    stateDir,
    runsDir: path.join(stateDir, 'runs'),
    lockFile: path.join(stateDir, 'lock'),
    ledgerFile: path.join(stateDir, 'ledger.json'),
    digestFile: path.join(stateDir, 'DIGEST.md'),
    logFile: path.join(stateDir, 'autopilot.log'),
    auditFile: path.join(stateDir, 'audit.log'),
    settingsFile: path.join(stateDir, 'settings.json'),
  };
}

function appendLog(ctx, message) {
  ensureDir(ctx.stateDir);
  fs.appendFileSync(ctx.logFile, `${now()} ${message}\n`);
}

// A worktree lives under .autopilot/, so the directory must not show up as
// untracked in the user's checkout. Prefer their .gitignore if it already
// covers it; otherwise use .git/info/exclude, which is not part of the repo.
function ensureIgnored(ctx) {
  if (git(['check-ignore', '-q', STATE_DIRNAME], ctx.repoRoot).code === 0) return;
  const commonDir = gitLine(['rev-parse', '--git-common-dir'], ctx.repoRoot);
  if (!commonDir) return;
  const base = path.isAbsolute(commonDir) ? commonDir : path.join(ctx.repoRoot, commonDir);
  const exclude = path.join(base, 'info', 'exclude');
  ensureDir(path.dirname(exclude));
  const current = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '';
  if (current.split(/\r?\n/).some((line) => line.trim() === `/${STATE_DIRNAME}/`)) return;
  fs.writeFileSync(exclude, `${current.replace(/\s*$/, '\n')}/${STATE_DIRNAME}/\n`);
  debug(`added /${STATE_DIRNAME}/ to .git/info/exclude`);
}

// -------------------------------------------------------------------- lock

let HELD_LOCK = null;
let ACTIVE_WORKTREE = null;
// Set by `loop`. A night that ends on Ctrl-C should still tell you what it got
// through, so the summary is printed from the exit handler rather than the
// bottom of the loop.
let SESSION = null;

process.on('exit', () => {
  if (SESSION && !SESSION.summarized) {
    SESSION.stop = SESSION.stop || { reason: 'interrupted', detail: 'stopped before the queue drained' };
    try {
      printSessionSummary(SESSION);
    } catch {
      /* never mask the real exit */
    }
  }
  if (HELD_LOCK) {
    try {
      fs.rmSync(HELD_LOCK);
    } catch {
      /* best effort */
    }
  }
  if (ACTIVE_WORKTREE) {
    try {
      git(['worktree', 'remove', '--force', ACTIVE_WORKTREE.path], ACTIVE_WORKTREE.repoRoot);
    } catch {
      /* best effort */
    }
  }
});
// 128 + signum is the POSIX convention, and it sits outside the 0-5 space the
// exit-code contract already uses — so an interrupted session is no longer
// indistinguishable from a crash. Exiting immediately is safe: the claim was
// written inside the worktree, and the exit handler removes it.
const SIGNUM = { SIGINT: 2, SIGTERM: 15, SIGHUP: 1 };
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => process.exit(128 + SIGNUM[signal]));
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function acquireLock(ctx, meta = {}) {
  ensureDir(ctx.stateDir);
  const existing = readJson(ctx.lockFile, null);
  if (existing && existing.pid && alive(existing.pid)) return existing;
  if (existing) debug(`reclaiming stale lock from pid ${existing.pid}`);
  writeJson(ctx.lockFile, { pid: process.pid, startedAt: now(), ...meta });
  HELD_LOCK = ctx.lockFile;
  return null;
}

// The lock doubles as the progress file: a loop runs for hours, and `status`
// in another terminal is the only way to see how far it has got.
function updateLock(ctx, patch) {
  if (!HELD_LOCK) return;
  const current = readJson(ctx.lockFile, null);
  if (!current || current.pid !== process.pid) return;
  writeJson(ctx.lockFile, { ...current, ...patch, updatedAt: now() });
}

function releaseLock() {
  if (!HELD_LOCK) return;
  try {
    fs.rmSync(HELD_LOCK);
  } catch {
    /* best effort */
  }
  HELD_LOCK = null;
}

// ------------------------------------------------------------------ ledger

function ledgerFor(ctx, day = today()) {
  const ledger = readJson(ctx.ledgerFile, {});
  return ledger[day] || { runs: 0, costUsd: 0 };
}

function recordSpend(ctx, costUsd) {
  const ledger = readJson(ctx.ledgerFile, {});
  const day = today();
  const entry = ledger[day] || { runs: 0, costUsd: 0 };
  entry.runs += 1;
  entry.costUsd = Number((entry.costUsd + (costUsd || 0)).toFixed(6));
  ledger[day] = entry;
  writeJson(ctx.ledgerFile, ledger);
  return entry;
}

// ---------------------------------------------------- reading the task queue

// tasks.mjs only rewrites index.json when the derived queue actually changed,
// so asking it a question leaves the checkout clean. That is what lets the
// runner read the real tasks/ directly — an earlier version copied the whole
// tree to a temp dir before every question, purely to avoid the timestamp
// churn that made `merge --ff-only` fail for every task.
function tasksCli(args, cwd, options = {}) {
  return node([TASKS_CLI, ...args], { cwd, ...options });
}

function pickTask(ctx, id, skip = []) {
  if (!fs.existsSync(ctx.tasksDir)) {
    return { task: null, drained: true, reason: `${ctx.tasksRel}/ does not exist` };
  }

  if (id) {
    const result = tasksCli(['list', '--all', '--json', '--dir', ctx.tasksRel], ctx.repoRoot);
    if (result.code !== 0) return { task: null, reason: result.stderr.trim() || 'list failed' };
    const tasks = parseJsonLoose(result.stdout)?.tasks || [];
    const match =
      tasks.find((t) => t.id === id) ||
      tasks.find((t) => String(t.number) === String(id)) ||
      tasks.find((t) => t.id.includes(id));
    if (!match) return { task: null, reason: `no task matches "${id}"` };
    return { task: match };
  }

  // `next --skip` asks the queue a hypothetical without writing anything: the
  // skipped ids are ineligible *and* count as unsatisfied dependencies, since a
  // task we could not finish must not release the work waiting on it.
  const args = ['next', '--json', '--dir', ctx.tasksRel];
  if (skip.length) args.push('--skip', skip.join(','));
  const result = tasksCli(args, ctx.repoRoot);

  // `drained` separates "there is no work" from "the queue could not be read".
  // A loop must exit 0 for the first and 1 for the second.
  if (result.code === 3) {
    return {
      task: null,
      drained: true,
      reason: parseJsonLoose(result.stdout)?.reason || 'nothing eligible',
    };
  }
  if (result.code !== 0) {
    return { task: null, drained: false, reason: result.stderr.trim() || 'next failed' };
  }
  return { task: parseJsonLoose(result.stdout)?.task || null };
}

function queueCounts(ctx) {
  if (!fs.existsSync(ctx.tasksDir)) return null;
  const result = tasksCli(['list', '--all', '--json', '--dir', ctx.tasksRel], ctx.repoRoot);
  if (result.code !== 0) return null;
  return parseJsonLoose(result.stdout)?.counts || null;
}

// ------------------------------------------------------- the task document

// Template placeholders look like `{describe the thing}`. Catching them here
// means an unwritten task never costs a Claude spawn.
//
// Code is stripped first, and `${VAR}` is excluded, because a written task is
// full of braces that mean something. Over-matching here would strand real
// work in `blocked` forever, which is worse than one wasted spawn.
export function templatePlaceholders(text) {
  const prose = text.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
  const matches = prose.match(/(?<!\$)\{[A-Za-z][^}\n]{12,}\}/g) || [];
  return [...new Set(matches)].slice(0, 3);
}

// The template ships `{the exact command to run, e.g. npm test -- ...}` as the
// whole Acceptance block. A real command may well contain braces of its own —
// shell expansion, an arrow function — so only a command that is *entirely* one
// brace span counts as unwritten.
export function isPlaceholderCommand(command) {
  return /^\{[^{}]*\}$/.test(command.trim());
}

export function sectionOf(text, heading) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => new RegExp(`^#{1,6}\\s*${heading}\\b`, 'i').test(line.trim()));
  if (start === -1) return null;
  const level = lines[start].match(/^#+/)[0].length;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const match = lines[i].match(/^(#{1,6})\s/);
    if (match && match[1].length <= level) {
      end = i;
      break;
    }
  }
  return { start, end, lines: lines.slice(start + 1, end) };
}

const SHELL_LANGS = new Set(['sh', 'bash', 'shell', 'zsh', 'console', '']);

export function extractAcceptance(text) {
  const section = sectionOf(text, 'Acceptance');
  if (!section) return null;
  const lines = section.lines;
  for (let i = 0; i < lines.length; i++) {
    const open = lines[i].match(/^\s*```+\s*([A-Za-z0-9_+-]*)\s*$/);
    if (!open) continue;
    let close = -1;
    for (let j = i + 1; j < lines.length; j++) {
      if (/^\s*```+\s*$/.test(lines[j])) {
        close = j;
        break;
      }
    }
    if (close === -1) return null;
    if (SHELL_LANGS.has(open[1].toLowerCase())) {
      const body = lines.slice(i + 1, close).join('\n').trim();
      if (body) return body;
    }
    i = close;
  }
  return null;
}

export function appendNote(file, text) {
  const original = fs.readFileSync(file, 'utf8');
  const entry = `- **autopilot ${now().slice(0, 16).replace('T', ' ')}** — ${text}\n`;
  const section = sectionOf(original, 'Notes');
  let updated;
  if (!section) {
    updated = `${original.replace(/\s*$/, '\n')}\n## Notes\n\n${entry}`;
  } else {
    const lines = original.split(/\r?\n/);
    const head = lines.slice(0, section.end).join('\n').replace(/\s*$/, '\n');
    const tail = lines.slice(section.end).join('\n');
    updated = `${head}\n${entry}${tail ? `\n${tail}` : ''}`;
  }
  const out = updated.endsWith('\n') ? updated : `${updated}\n`;
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, out);
  fs.renameSync(tmp, file);
}

// -------------------------------------------------------------- the prompt

const UNATTENDED_HEADER = `You are running unattended inside a disposable git worktree. No user is
available: never ask a question, never wait for approval, never stop to confirm. Anything you would
have asked, decide yourself and write down in the task's Notes section.`;

function buildPrompt(task, taskRelPath, extra = {}) {
  if (!fs.existsSync(PROMPT_PATH)) die(`shared prompt missing at ${PROMPT_PATH}`);
  const procedure = fs
    .readFileSync(PROMPT_PATH, 'utf8')
    .replace(/^---\n[\s\S]*?\n---\n/, '')
    .replace(/\{\{taskPath\}\}/g, taskRelPath)
    .replace(/\{\{taskId\}\}/g, task.id)
    .replace(/\{\{taskTitle\}\}/g, task.title)
    .trim();

  return [
    extra.header || UNATTENDED_HEADER,
    '',
    procedure,
    '',
    `When you are finished, end your reply with exactly one line, and nothing after it:`,
    '',
    `${SENTINEL}: completed — <one sentence on what landed>`,
    `${SENTINEL}: blocked — <one sentence on what stopped you>`,
    '',
    'Use `completed` only if you ran the Acceptance command and it passed.',
  ].join('\n');
}

export function parseSentinel(text) {
  if (!text) return { status: 'blocked', reason: 'the run produced no output' };
  const matches = [...String(text).matchAll(new RegExp(`${SENTINEL}\\s*:\\s*(completed|blocked)\\b[\\s—:-]*(.*)`, 'gi'))];
  const last = matches[matches.length - 1];
  if (!last) return { status: 'blocked', reason: 'no result line in the run output' };
  return { status: last[1].toLowerCase(), reason: (last[2] || '').trim() || 'no reason given' };
}

// ------------------------------------------------------- invoking the model

// A PreToolUse hook fires even under --dangerously-skip-permissions, so this
// overlay is both the audit trail and the last line of defence.
function writeSettingsOverlay(ctx) {
  ensureDir(ctx.stateDir);
  const overlay = {
    hooks: {
      PreToolUse: [
        {
          matcher: 'Bash',
          hooks: [
            {
              type: 'command',
              command: `${process.execPath} ${path.join(HERE, 'autopilot.mjs')} audit-hook --log ${ctx.auditFile}`,
            },
          ],
        },
      ],
    },
  };
  writeJson(ctx.settingsFile, overlay);
  return ctx.settingsFile;
}

function claudeArgs(ctx, flags, prompt) {
  const config = ctx.config;
  const model = flags.model || config.model;
  const args = [
    '-p',
    prompt,
    '--dangerously-skip-permissions',
    '--output-format',
    'json',
    '--no-session-persistence',
    '--model',
    model,
    '--setting-sources',
    config.settingSources,
    '--settings',
    ctx.settingsFile,
    '--tools',
    config.tools.join(','),
  ];
  // Omitted rather than passed as 0: `--max-budget-usd 0` is a zero budget, not
  // an absent one.
  const budget = num(flags['max-budget-usd'], config.maxBudgetUsd);
  if (budget > 0) args.push('--max-budget-usd', String(budget));
  if (config.fallbackModel && config.fallbackModel !== model) {
    args.push('--fallback-model', config.fallbackModel);
  }
  if (config.disallowedTools.length) args.push('--disallowed-tools', ...config.disallowedTools);
  return args;
}

// ------------------------------------------------------------- rate limits

// Claude's 5-hour session window is a pause, not a failure, and the difference
// matters: treated as a failure it marks a perfectly good task `blocked` and
// commits that as the truth. There is no machine-readable field for it in the
// headless payload, so this reads the message the CLI writes.
//
// Only unambiguous phrasings are matched. A task about rate limiting will say
// "rate limit" in its own summary, and waiting five hours on that would be a
// worse bug than the one this fixes — the caller adds the other half of the
// guard by consulting this only for a run that did not succeed.
const RATE_LIMIT_PATTERNS = [
  // The CLI's own wording: `BPt` maps five_hour to "session limit", seven_day
  // to "weekly limit", and there are Opus/Sonnet/usage-credit variants.
  /you'?ve hit your [^.\n]{0,40}\blimit\b/i,
  /\busage limit reached\b/i,
  /\bclaude (?:ai )?usage limit\b/i,
  /"?type"?\s*:\s*"?rate_limit_error"?/i,
  /\b(?:5-hour|five[- ]hour|session|weekly) limit reached\b/i,
];

const RATE_LIMIT_LABELS = [
  [/\bsession limit\b|\b5-hour\b|\bfive[- ]hour\b/i, 'session limit'],
  [/\bweekly limit\b|\bseven[- ]day\b/i, 'weekly limit'],
  [/\bopus limit\b/i, 'Opus limit'],
  [/\bsonnet limit\b/i, 'Sonnet limit'],
  [/\busage credit limit\b/i, 'usage credit limit'],
];

// The next occurrence of a local wall-clock time — 3pm at 4pm means tomorrow.
export function nextClockTime(hours, minutes, from = new Date()) {
  const at = new Date(from.getTime());
  at.setHours(hours, minutes, 0, 0);
  if (at.getTime() <= from.getTime()) at.setDate(at.getDate() + 1);
  return at.getTime();
}

// Seconds since the epoch, or null when the message does not say. Null is a
// normal answer, not a parse failure: the caller falls back to polling.
export function parseResetAt(text, now = Date.now()) {
  const s = String(text);

  // `Claude AI usage limit reached|1780000000`, and the unified reset header.
  const epoch = s.match(/(?:\||reset[a-z_]*["'\s:=-]{0,12})(\d{10,13})\b/i);
  if (epoch) {
    const value = Number(epoch[1]);
    const seconds = value > 1e12 ? Math.round(value / 1000) : value;
    // A timestamp in the past is a stale echo, not a window to wait for.
    if (seconds * 1000 > now) return seconds;
  }

  const duration = s.match(/resets?\s+in\s+(\d+)\s*(m|min|mins|minutes?|h|hr|hrs|hours?)\b/i);
  if (duration) {
    const scale = /^h/i.test(duration[2]) ? 3600 : 60;
    return Math.round(now / 1000) + Number(duration[1]) * scale;
  }

  const clock = s.match(/resets?(?:\s+at)?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
  if (clock) {
    let hours = Number(clock[1]);
    const minutes = Number(clock[2] || 0);
    const meridiem = (clock[3] || '').toLowerCase();
    if (meridiem === 'pm' && hours < 12) hours += 12;
    if (meridiem === 'am' && hours === 12) hours = 0;
    if (hours <= 23 && minutes <= 59) return Math.round(nextClockTime(hours, minutes, new Date(now)) / 1000);
  }

  return null;
}

export function parseRateLimit(text, now = Date.now()) {
  if (!text) return null;
  const s = String(text);
  if (!RATE_LIMIT_PATTERNS.some((pattern) => pattern.test(s))) return null;
  const label = RATE_LIMIT_LABELS.find(([pattern]) => pattern.test(s));
  return { limited: true, label: label ? label[1] : 'usage limit', resetsAt: parseResetAt(s, now) };
}

function invokeClaude(ctx, flags, prompt, cwd) {
  writeSettingsOverlay(ctx);
  const timeout = num(flags.timeout, ctx.config.timeoutSeconds) * 1000;
  const started = Date.now();
  const result = run('claude', claudeArgs(ctx, flags, prompt), { cwd, timeout });
  const payload = parseJsonLoose(result.stdout);
  const text = payload?.result || '';
  return {
    ok: result.code === 0 && payload && payload.is_error !== true,
    timedOut: result.timedOut,
    spawnError: result.spawnError,
    durationMs: Date.now() - started,
    costUsd: payload?.total_cost_usd || 0,
    turns: payload?.num_turns || 0,
    denials: payload?.permission_denials || [],
    text,
    raw: payload,
    stderr: result.stderr.slice(-4000),
    rateLimit: parseRateLimit(`${text}\n${result.stderr}`),
  };
}

// ------------------------------------------------------------- verification

function verifyAcceptance(ctx, flags, workspace, taskRelPath) {
  if (flags['no-verify']) return { mode: 'skipped', ok: true };
  const text = fs.readFileSync(path.join(workspace, taskRelPath), 'utf8');
  const command = extractAcceptance(text);
  if (!command) return { mode: 'model-only', ok: true, reason: 'no runnable Acceptance block' };
  if (isPlaceholderCommand(command)) {
    return { mode: 'model-only', ok: true, reason: 'the Acceptance command is still a placeholder' };
  }

  const timeout = num(ctx.config.acceptanceTimeoutSeconds, 600) * 1000;
  const result = sh(command, { cwd: workspace, timeout });
  return {
    mode: 'verified',
    ok: result.code === 0,
    command,
    code: result.code,
    timedOut: result.timedOut,
    output: `${result.stdout}${result.stderr}`.trim().slice(-4000),
  };
}

// --------------------------------------------------------------- workspaces

function currentBranch(cwd) {
  const branch = gitLine(['rev-parse', '--abbrev-ref', 'HEAD'], cwd);
  return branch === 'HEAD' ? null : branch;
}

function isDirty(cwd) {
  const result = git(['status', '--porcelain'], cwd);
  return result.code !== 0 || result.stdout.trim().length > 0;
}

function linkPaths(ctx, workspace) {
  for (const entry of ctx.config.link || []) {
    const from = path.join(ctx.repoRoot, entry);
    const to = path.join(workspace, entry);
    if (!fs.existsSync(from)) {
      debug(`link: ${entry} not present in the checkout, skipping`);
      continue;
    }
    if (fs.existsSync(to)) {
      debug(`link: ${entry} already in the worktree, skipping`);
      continue;
    }
    ensureDir(path.dirname(to));
    fs.symlinkSync(from, to);
    debug(`link: ${entry}`);
  }
}

function runSetup(ctx, workspace) {
  const command = ctx.config.setup;
  if (!command) return { ok: true, skipped: true };
  note(`  setup: ${command}`);
  const result = sh(command, {
    cwd: workspace,
    timeout: num(ctx.config.setupTimeoutSeconds, 900) * 1000,
  });
  return {
    ok: result.code === 0,
    code: result.code,
    output: `${result.stdout}${result.stderr}`.trim().slice(-4000),
  };
}

function createWorktree(ctx, task, baseSha, targetBranch) {
  const branch = `autopilot/${task.id}`;
  const dir = path.join(ctx.stateDir, 'wt', task.id);

  // A previous crash can leave both behind; neither is precious — unless the
  // worktree still holds uncommitted work, which is what a commit rejected by
  // a repo hook leaves standing. `--force` here would delete the very thing
  // that failure was careful to keep.
  if (fs.existsSync(dir)) {
    if (isDirty(dir)) {
      return {
        ok: false,
        reason:
          `${path.relative(ctx.repoRoot, dir)} still holds uncommitted work from an earlier run — ` +
          `commit or discard it, then remove the worktree (\`git worktree remove ${path.relative(ctx.repoRoot, dir)}\`)`,
      };
    }
    git(['worktree', 'remove', '--force', dir], ctx.repoRoot);
  }
  git(['worktree', 'prune'], ctx.repoRoot);
  if (gitLine(['rev-parse', '--verify', '--quiet', branch], ctx.repoRoot)) {
    // Unless it is carrying work. A task that finished but could not
    // fast-forward is sitting on this branch while the checkout still calls it
    // pending — so it gets picked again, and a blind `branch -D` here would
    // throw away a verified implementation.
    const unmerged = targetBranch
      ? gitLine(['rev-list', '--count', `${targetBranch}..${branch}`], ctx.repoRoot)
      : null;
    if (unmerged && unmerged !== '0') {
      return {
        ok: false,
        reason: `${branch} is still unmerged (${unmerged} commit(s)) — review and \`git merge ${branch}\`, or delete it`,
      };
    }
    git(['branch', '-D', branch], ctx.repoRoot);
  }

  const result = git(['worktree', 'add', '--quiet', dir, '-b', branch, baseSha], ctx.repoRoot);
  if (result.code !== 0) {
    return { ok: false, reason: result.stderr.trim() || 'git worktree add failed' };
  }
  ACTIVE_WORKTREE = { path: dir, repoRoot: ctx.repoRoot };
  return { ok: true, dir, branch };
}

function removeWorktree(ctx, dir) {
  const result = git(['worktree', 'remove', '--force', dir], ctx.repoRoot);
  ACTIVE_WORKTREE = null;
  if (result.code !== 0) {
    git(['worktree', 'prune'], ctx.repoRoot);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------- landing work

// Commits are shaped as conventional commits because a repo that runs
// commitlint from a commit-msg hook rejects anything else, and an unattended
// run has nobody to reword it. The old `<id>: <title>` header failed four rules
// at once (no type, no subject, over-long header, over-long body), and a
// rejected commit used to take the whole implementation with it.
//
// A repo without commitlint gets a tidier message for free, so this is not
// opt-in: the shape is always conventional and only the type is configurable.

// `67 — Retry the results email…` -> `retry the results email…`. The number is
// already the scope, and a capitalised first word trips `subject-case`.
export function conventionalSubject(title) {
  let subject = String(title || '')
    .replace(/^\s*\d+\s*[—–\-:.]\s*/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\.+$/, '');
  const first = subject.split(' ')[0] || '';
  // Leave `NurtureCron` or `API` alone — lowercasing an identifier makes the
  // subject wrong, and neither reads as sentence-case to commitlint anyway.
  if (!/[A-Z_.]/.test(first.slice(1)) && !/^[A-Z]+$/.test(first)) {
    subject = subject.charAt(0).toLowerCase() + subject.slice(1);
  }
  return subject;
}

export function commitHeader(type, scope, subject, max = 100) {
  const prefix = scope ? `${type}(${scope}): ` : `${type}: `;
  const room = max - prefix.length;
  if (room < 1) return `${prefix}${subject}`.slice(0, max);
  if (subject.length <= room) return `${prefix}${subject}`;
  const cut = subject.slice(0, room);
  const space = cut.lastIndexOf(' ');
  // Only break at a word if that leaves most of the room used; otherwise a
  // long first word would shrink the subject to nothing.
  return `${prefix}${(space > room * 0.6 ? cut.slice(0, space) : cut).trimEnd()}`;
}

// commitlint caps body lines too. A token longer than the width (a URL, a long
// backticked identifier) goes on its own line rather than being broken: an
// unreadable body is worse than one over-long line.
export function wrapBody(text, width = 100) {
  const out = [];
  for (const line of String(text).split('\n')) {
    if (line.length <= width) {
      out.push(line);
      continue;
    }
    let current = '';
    for (const word of line.split(' ')) {
      if (!current) current = word;
      else if (`${current} ${word}`.length <= width) current += ` ${word}`;
      else {
        out.push(current);
        current = word;
      }
    }
    if (current) out.push(current);
  }
  return out.join('\n');
}

export function buildCommitMessage(task, message, model, options = {}) {
  const type = options.type || 'chore';
  const width = options.width || 100;
  const scope = task.number ? `task-${task.number}` : String(task.id || '').slice(0, 20);
  const header = commitHeader(type, scope, conventionalSubject(task.title), width);
  const attribution = model
    ? `Implemented by simple-task-manager autopilot (${model}).`
    : 'Recorded by simple-task-manager.';
  return [
    header,
    '',
    wrapBody(String(message).trim(), width),
    '',
    `Task: ${task.id}`,
    '',
    attribution,
    '',
    'Co-Authored-By: Claude <noreply@anthropic.com>',
  ].join('\n');
}

function commitWorkspace(ctx, workspace, task, paths, message, model) {
  const add = paths === 'all' ? ['add', '-A'] : ['add', '--', ...paths];
  if (git(add, workspace).code !== 0) return { ok: false, reason: 'git add failed' };
  if (!git(['diff', '--cached', '--quiet'], workspace).code) {
    return { ok: false, reason: 'nothing to commit', empty: true };
  }
  const body = buildCommitMessage(task, message, model, {
    type: ctx.config.commitType,
    width: num(ctx.config.commitMaxLineChars, 100),
  });
  const result = git(['commit', '--quiet', '-m', body], workspace);
  if (result.code !== 0) {
    // A commit-msg or pre-commit hook writes its complaint to either stream,
    // and the complaint is the whole diagnosis.
    return { ok: false, reason: oneLine(`${result.stdout}\n${result.stderr}`) || 'git commit failed' };
  }
  return { ok: true, sha: gitLine(['rev-parse', 'HEAD'], workspace) };
}

// Finished work that could not fast-forward is left on autopilot/<id>. The
// branch is the durable record that the task was done, so the loop reads it
// back rather than persisting a skip list of its own: merge or delete the
// branch and the task returns to the queue by itself.
function standingBranches(ctx) {
  return (git(['branch', '--list', 'autopilot/*'], ctx.repoRoot).stdout || '')
    .split('\n')
    .map((line) => line.replace(/^[*+ ]+/, '').trim())
    .filter(Boolean);
}

function standingTaskIds(ctx) {
  return standingBranches(ctx).map((branch) => branch.replace(/^autopilot\//, ''));
}

// Fast-forward or nothing. Unattended conflict resolution produces exactly the
// mess you do not want to come home to, so a diverged branch is left standing.
function land(ctx, targetBranch, branch) {
  const checkedOut = currentBranch(ctx.repoRoot);
  if (checkedOut !== targetBranch) {
    return { landed: 'branch-only', reason: `the checkout is on ${checkedOut || 'a detached HEAD'}, not ${targetBranch}` };
  }
  const result = git(['merge', '--ff-only', branch], ctx.repoRoot);
  if (result.code !== 0) {
    const detail = result.stderr
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 4)
      .join(' ');
    return { landed: 'branch-only', reason: detail || 'fast-forward refused' };
  }
  git(['branch', '-d', branch], ctx.repoRoot);
  return { landed: 'fast-forward' };
}

// ------------------------------------------------------------- one task run

function runOne(ctx, task, flags) {
  const record = {
    id: task.id,
    title: task.title,
    priority: task.priority,
    startedAt: now(),
    status: 'error',
    landed: null,
    reason: null,
    verification: null,
    claude: null,
    costUsd: 0,
    inPlace: Boolean(flags['in-place']),
  };

  const targetBranch = flags.branch || ctx.config.branch || currentBranch(ctx.repoRoot);
  if (!targetBranch) {
    record.reason = 'the checkout is on a detached HEAD; pass --branch';
    return record;
  }
  const baseSha = gitLine(['rev-parse', targetBranch], ctx.repoRoot);
  if (!baseSha) {
    record.reason = `cannot resolve branch ${targetBranch}`;
    return record;
  }
  record.branch = targetBranch;
  record.baseSha = baseSha;

  const taskRelPath = path.join(ctx.tasksRel, `${task.id}.md`);

  // An unwritten task should never cost a spawn.
  const sourceText = fs.readFileSync(path.join(ctx.repoRoot, taskRelPath), 'utf8');
  const placeholders = templatePlaceholders(sourceText);
  if (placeholders.length) {
    record.status = 'blocked';
    record.reason = `the document is still a template — ${placeholders[0]}`;
    record.skippedSpawn = true;
  }

  // ---- workspace
  let workspace = ctx.repoRoot;
  let worktree = null;
  if (!record.skippedSpawn && !flags['in-place']) {
    const created = createWorktree(ctx, task, baseSha, targetBranch);
    if (!created.ok) {
      record.reason = created.reason;
      return record;
    }
    worktree = created;
    workspace = created.dir;
    record.worktree = created.dir;
    record.worktreeBranch = created.branch;

    // The worktree is cut from the branch tip, so a task written but not yet
    // committed would not exist inside it. Carry it in — it is the input to
    // the work, and it belongs in the same commit as the implementation.
    const worktreeDoc = path.join(workspace, taskRelPath);
    if (!fs.existsSync(worktreeDoc) || fs.readFileSync(worktreeDoc, 'utf8') !== sourceText) {
      ensureDir(path.dirname(worktreeDoc));
      fs.writeFileSync(worktreeDoc, sourceText);
      record.importedTaskDoc = true;
      debug(`carried the uncommitted task document into the worktree`);
    }

    linkPaths(ctx, workspace);
    const setup = runSetup(ctx, workspace);
    if (!setup.ok) {
      // A broken environment is the runner's fault, not the task's: leave the
      // task pending so the next fire can retry it.
      removeWorktree(ctx, workspace);
      git(['branch', '-D', created.branch], ctx.repoRoot);
      record.reason = `setup failed (exit ${setup.code}): ${setup.output.split('\n').pop()}`;
      record.setup = setup;
      return record;
    }
  } else if (!record.skippedSpawn && flags['in-place'] && isDirty(ctx.repoRoot)) {
    record.reason = '--in-place needs a clean working tree so it can roll back';
    return record;
  }

  const restore = () => {
    if (worktree) {
      if (flags['keep-worktree']) {
        ACTIVE_WORKTREE = null;
        return;
      }
      removeWorktree(ctx, workspace);
      git(['branch', '-D', worktree.branch], ctx.repoRoot);
    } else if (flags['in-place']) {
      git(['reset', '--hard', baseSha], ctx.repoRoot);
      git(['clean', '-fd'], ctx.repoRoot);
    }
  };

  try {
    if (!record.skippedSpawn) {
      // ---- claim, inside the workspace so the status change rides along
      const claim = tasksCli(['set', task.id, 'in_progress', '--dir', ctx.tasksRel, '--json'], workspace);
      if (claim.code !== 0) {
        record.reason = claim.stderr.trim() || 'could not set the task in_progress';
        restore();
        return record;
      }

      // ---- implement
      note(`  running claude (${flags.model || ctx.config.model}) in ${path.relative(ctx.repoRoot, workspace) || '.'}`);
      const invocation = invokeClaude(ctx, flags, buildPrompt(task, taskRelPath), workspace);
      record.claude = {
        turns: invocation.turns,
        costUsd: invocation.costUsd,
        durationMs: invocation.durationMs,
        denials: invocation.denials.map((d) => d.tool_input?.command || d.tool_name),
        timedOut: invocation.timedOut,
      };
      record.costUsd = invocation.costUsd;
      record.resultText = String(invocation.text || '').slice(-4000);

      if (invocation.spawnError) {
        record.reason = `could not run claude: ${invocation.spawnError.message}`;
        restore();
        return record;
      }

      // A spent 5-hour window is a pause, not a verdict on the task. Checked
      // before the "did not run" test below, which has the same signature
      // (no cost, no output, non-zero exit) and would file it as a runner
      // error. Nothing is written: no status, no note, no commit, and the
      // worktree goes away — so the checkout still calls the task `pending`
      // and the retry after the reset starts from a clean base.
      if (!invocation.ok && invocation.rateLimit) {
        record.status = 'rate-limited';
        record.rateLimit = invocation.rateLimit;
        record.reason = invocation.rateLimit.resetsAt
          ? `${invocation.rateLimit.label} reached — resets ${clockOf(new Date(invocation.rateLimit.resetsAt * 1000))}`
          : `${invocation.rateLimit.label} reached — no reset time given`;
        restore();
        return record;
      }

      // A run that produced no output, no cost and a failure exit did not do
      // any work — an expired token, a bad model alias, a rate limit. That is a
      // runner error, not a blocked task. Without this the sentinel parser reads
      // the empty output as `blocked`, and an auth failure at 01:00 would mark
      // every remaining task blocked and commit the lie.
      if (!invocation.ok && !invocation.costUsd && !String(invocation.text || '').trim() && !invocation.timedOut) {
        const detail = invocation.stderr.split('\n').map((line) => line.trim()).filter(Boolean).pop();
        record.reason = `claude did not run: ${detail || 'no output and a non-zero exit'}`;
        record.claudeFailed = true;
        restore();
        return record;
      }

      const sentinel = invocation.timedOut
        ? { status: 'blocked', reason: `timed out after ${num(flags.timeout, ctx.config.timeoutSeconds)}s` }
        : parseSentinel(invocation.text);
      record.sentinel = sentinel;

      // ---- verify, independently
      const verification = verifyAcceptance(ctx, flags, workspace, taskRelPath);
      record.verification = verification;

      const denied = invocation.denials.length > 0;
      const passed = sentinel.status === 'completed' && verification.ok && !denied && !invocation.timedOut;
      record.status = passed ? 'completed' : 'blocked';
      record.reason = passed
        ? sentinel.reason
        : denied
          ? `a guardrail blocked ${record.claude.denials[0]}`
          : verification.ok
            ? sentinel.reason
            : `the Acceptance command failed (exit ${verification.code})`;
    }

    // A worktree throws the failed attempt away when it is removed. In place
    // there is nothing to throw away, so the rollback has to be explicit — and
    // it has to happen before the status change, or it would revert that too.
    if (!worktree && !record.skippedSpawn && record.status !== 'completed') {
      git(['reset', '--hard', baseSha], workspace);
      git(['clean', '-fd'], workspace);
      record.rolledBack = true;
    }

    // ---- record the outcome in the task document
    const statusResult = tasksCli(
      ['set', task.id, record.status, '--dir', ctx.tasksRel, '--json'],
      workspace,
    );
    if (statusResult.code !== 0) {
      record.reason = statusResult.stderr.trim() || 'could not write the task status';
      record.status = 'error';
      restore();
      return record;
    }
    if (record.status === 'blocked') {
      const detail = [record.reason];
      if (record.verification?.mode === 'verified' && !record.verification.ok) {
        detail.push(`Acceptance: \`${record.verification.command}\` exited ${record.verification.code}.`);
      }
      if (!record.skippedSpawn) detail.push('Unblock it, then set the status back to `pending`.');
      appendNote(path.join(workspace, taskRelPath), detail.join(' '));
    }

    // ---- commit. Failures land the status change only, never the attempt.
    const paths = record.status === 'completed' ? 'all' : [ctx.tasksRel];
    const message =
      record.status === 'completed'
        ? `${oneLine(record.reason)}\n\nVerified: ${describeVerification(record.verification)}`
        : `blocked: ${oneLine(record.reason)}`;
    const commit = commitWorkspace(
      ctx,
      workspace,
      task,
      paths,
      message,
      record.skippedSpawn ? null : flags.model || ctx.config.model,
    );
    if (!commit.ok) {
      // "nothing to commit" means there was nothing to keep. Anything else is a
      // hook saying no to work that exists only in this worktree, so throwing
      // the worktree away would destroy it — which is exactly how three
      // verified implementations were lost to a commitlint rule. Keep the
      // worktree and its branch and say where they are.
      if (commit.empty || !worktree) {
        record.reason = `${oneLine(record.reason)} (${commit.reason})`;
        if (worktree && !flags['keep-worktree']) {
          removeWorktree(ctx, workspace);
          git(['branch', '-D', worktree.branch], ctx.repoRoot);
        }
        return record;
      }
      ACTIVE_WORKTREE = null;
      record.status = 'error';
      record.commitFailed = true;
      record.keptWorktree = path.relative(ctx.repoRoot, workspace);
      record.reason =
        `commit rejected: ${commit.reason} — the work is kept in ${record.keptWorktree} ` +
        `on ${worktree.branch}`;
      return record;
    }
    record.commit = commit.sha;

    // ---- land
    if (worktree) {
      if (!flags['keep-worktree']) removeWorktree(ctx, workspace);
      else ACTIVE_WORKTREE = null;
      const landing = land(ctx, targetBranch, worktree.branch);
      record.landed = landing.landed;
      record.landReason = landing.reason || null;
    } else {
      record.landed = 'in-place';
    }
    return record;
  } catch (err) {
    record.status = 'error';
    record.reason = err.message;
    restore();
    return record;
  }
}

function describeVerification(verification) {
  if (!verification) return 'not run';
  if (verification.mode === 'skipped') return 'skipped (--no-verify)';
  if (verification.mode === 'model-only') return `model-only — ${verification.reason}`;
  return `\`${verification.command}\` exited ${verification.code}`;
}

// One task, plus everything that has to happen around it whichever command
// asked for it: the ledger, the run record, the digest, the log. `run` and
// `loop` differ in when they stop, not in what a task costs them.
function executeOne(ctx, task, flags) {
  appendLog(ctx, `start ${task.id}`);

  const record = runOne(ctx, task, flags);
  record.finishedAt = now();
  if (record.costUsd) recordSpend(ctx, record.costUsd);
  writeJson(path.join(ctx.runsDir, `${stamp()}-${task.id}.json`), record);
  writeDigest(ctx);

  appendLog(
    ctx,
    `end ${task.id} status=${record.status} landed=${record.landed || 'none'} cost=${(record.costUsd || 0).toFixed(4)} reason=${JSON.stringify(record.reason || '')}`,
  );
  return record;
}

// -------------------------------------------------------------- run command

function cmdRun(flags) {
  const ctx = context(flags);

  // Nothing below this point should touch the checkout if there is no work.
  if (!fs.existsSync(ctx.tasksDir)) {
    debug(`${ctx.tasksRel}/ does not exist — nothing to do`);
    process.exit(EXIT.ok);
  }

  if (run('claude', ['--version']).code !== 0) {
    die('`claude` is not on PATH (a LaunchAgent needs an explicit PATH)', EXIT.preflight);
  }
  if (flags['in-place'] && isDirty(ctx.repoRoot)) {
    die('--in-place needs a clean working tree so it can roll back; drop --in-place to use a worktree', EXIT.preflight);
  }

  const picked = pickTask(ctx, flags.id);
  if (!picked.task) {
    debug(`nothing to do — ${picked.reason}`);
    process.exit(EXIT.ok);
  }

  const budget = num(flags['daily-budget-usd'], ctx.config.dailyBudgetUsd);
  const spentToday = ledgerFor(ctx).costUsd;
  if (budget > 0 && spentToday >= budget) {
    note(`daily budget reached — $${spentToday.toFixed(2)} of $${budget.toFixed(2)}; not spawning`);
    appendLog(ctx, `budget-exhausted spent=${spentToday.toFixed(4)} limit=${budget}`);
    process.exit(EXIT.budget);
  }

  if (flags['dry-run']) {
    const plan = {
      task: picked.task.id,
      title: picked.task.title,
      branch: flags.branch || ctx.config.branch || currentBranch(ctx.repoRoot),
      workspace: flags['in-place'] ? 'in place' : path.join(STATE_DIRNAME, 'wt', picked.task.id),
      model: flags.model || ctx.config.model,
      acceptance: extractAcceptance(
        fs.readFileSync(path.join(ctx.tasksDir, `${picked.task.id}.md`), 'utf8'),
      ),
      spentToday,
      dailyBudgetUsd: budget,
    };
    process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
    process.exit(EXIT.ok);
  }

  const held = acquireLock(ctx);
  if (held) {
    note(`already running (pid ${held.pid}, since ${held.startedAt})`);
    process.exit(EXIT.locked);
  }
  ensureIgnored(ctx);
  ensureDir(ctx.runsDir);

  const maxTasks = Math.max(1, num(flags['max-tasks'], ctx.config.maxTasks));
  let exitCode = EXIT.ok;
  let task = picked.task;

  for (let done = 0; done < maxTasks && task; done++) {
    note(`${task.id} — ${task.title}`);

    const record = executeOne(ctx, task, flags);

    const landed = record.landed ? ` · ${record.landed}` : '';
    note(`  ${record.status}${landed} — ${record.reason || ''}`);

    // A single fire is a scheduler's fire: it must hand control back rather
    // than hold the lock for five hours. The task is untouched, so the next
    // fire picks it up — by which time the window has usually reopened.
    if (record.status === 'rate-limited') {
      exitCode = EXIT.budget;
      break;
    }
    if (record.status !== 'completed') {
      exitCode = record.status === 'blocked' ? EXIT.blocked : EXIT.error;
      break;
    }
    if (flags.id) break;

    const spent = ledgerFor(ctx).costUsd;
    if (budget > 0 && spent >= budget) {
      note(`daily budget reached after ${task.id} — stopping`);
      break;
    }
    task = pickTask(ctx).task;
  }

  releaseLock();
  process.exit(exitCode);
}

// ------------------------------------------------------------- loop command

const CAFFEINATE_GUARD = 'AUTOPILOT_CAFFEINATED';
const CAFFEINATE = '/usr/bin/caffeinate';

// An overnight session is worth nothing if the Mac sleeps twenty minutes in, so
// the loop re-execs itself under a power assertion rather than asking the user
// to remember. `-i` idle sleep, `-m` disk idle sleep, `-s` system sleep on AC.
// Deliberately not `-d`: the display should still go dark overnight.
//
// This runs before the lock is taken, so the outer process never holds one.
function maybeCaffeinate(ctx, flags) {
  if (process.platform !== 'darwin') return;
  if (flags['no-caffeinate'] || ctx.config.caffeinate === false) return;
  if (process.env[CAFFEINATE_GUARD]) return;
  if (!fs.existsSync(CAFFEINATE)) {
    debug(`${CAFFEINATE} not found — running without a power assertion`);
    return;
  }

  const child = spawnSync(CAFFEINATE, ['-ims', process.execPath, ...process.argv.slice(1)], {
    stdio: 'inherit',
    env: { ...process.env, [CAFFEINATE_GUARD]: '1' },
  });
  // Losing the assertion is worse than losing the run: fall through and go on
  // uncaffeinated rather than refusing to start.
  if (child.error) {
    note(`could not hold a power assertion (${child.error.message}) — the machine may sleep`);
    return;
  }
  process.exit(child.status === null ? EXIT.error : child.status);
}

// `--until 07:00` means the next 07:00, whether that is later today or
// tomorrow morning — which is the only reading that makes sense at midnight.
export function resolveDeadline(flags) {
  const limits = [];
  if (flags['max-hours'] !== undefined) {
    const hours = num(flags['max-hours'], NaN);
    if (!Number.isFinite(hours) || hours <= 0) die('--max-hours needs a positive number');
    limits.push(Date.now() + hours * 3600 * 1000);
  }
  if (flags.until !== undefined) {
    const match = String(flags.until).match(/^(\d{1,2}):(\d{2})$/);
    if (!match) die('--until needs a local time like 07:00');
    const [, hh, mm] = match;
    if (Number(hh) > 23 || Number(mm) > 59) die(`--until ${flags.until} is not a time`);
    limits.push(nextClockTime(Number(hh), Number(mm)));
  }
  return limits.length ? Math.min(...limits) : null;
}

// Every task commits tasks/, so an uncommitted change there makes
// `merge --ff-only` refuse for *every* task: the whole session finishes on
// autopilot/* branches and nothing merges. tasks.mjs rewrites index.json on
// every command, so this is easy to walk into just by running `list` — and the
// model can cause it mid-session too, since the worktree sits inside the
// checkout and "the repo root" is one `cd ..` away.
function dirtyTaskDir(ctx) {
  return git(['status', '--porcelain', '--', ctx.tasksRel], ctx.repoRoot).stdout.trim();
}

// An upper bound, not a prediction: it ignores `dependsOn`, and a task blocked
// tonight takes its dependants out of reach with it. Good enough to size the
// budget warning, which is all it is for.
function openCount(ctx) {
  if (!fs.existsSync(ctx.tasksDir)) return 0;
  const result = tasksCli(['list', '--json', '--dir', ctx.tasksRel], ctx.repoRoot);
  if (result.code !== 0) return 0;
  const tasks = parseJsonLoose(result.stdout)?.tasks || [];
  return tasks.filter((t) => t.status === 'pending' || t.status === 'in_progress').length;
}

function describeQueue(ctx, skipped) {
  const counts = queueCounts(ctx) || {};
  const parts = ['pending', 'in_progress', 'blocked', 'completed']
    .filter((status) => counts[status])
    .map((status) => `${counts[status]} ${status}`);
  const tail = skipped ? `; ${skipped} already handled this session` : '';
  return `nothing else eligible — ${parts.join(', ') || 'no tasks'}${tail}`;
}

function humanDuration(ms) {
  const minutes = Math.round(ms / 60000);
  const hours = Math.floor(minutes / 60);
  return hours ? `${hours}h ${String(minutes % 60).padStart(2, '0')}m` : `${minutes}m`;
}

// Slept in short chunks through /bin/sleep rather than one long block. The
// whole runner is synchronous, so a five-hour `Atomics.wait` would swallow
// Ctrl-C for five hours; a child process dies with the foreground process
// group, spawnSync returns, and Node's signal handler runs at the top of the
// next chunk. The lock carries `waitingUntil` so `status` in another terminal
// says why nothing is happening.
function sleepUntil(ctx, until, label) {
  const total = until - Date.now();
  if (total <= 0) return;
  note(`  ${label} reached — waiting ${humanDuration(total)}, until ${clockOf(new Date(until))}`);
  updateLock(ctx, { waitingUntil: new Date(until).toISOString(), waitingFor: label });

  // Falls back to blocking the thread outright if `sleep` cannot be spawned —
  // a minimal PATH under launchd, say. Without this the loop below would spin
  // at full CPU for as long as the window lasts.
  const block = new Int32Array(new SharedArrayBuffer(4));
  let canSpawnSleep = true;

  let announced = Date.now();
  while (Date.now() < until) {
    const chunkMs = Math.min(30_000, until - Date.now());
    if (canSpawnSleep) {
      const slept = run('sleep', [String(Math.ceil(chunkMs / 1000))]);
      if (slept.spawnError) {
        debug(`sleep is not available (${slept.spawnError.message}) — waiting in-process`);
        canSpawnSleep = false;
      }
    }
    if (!canSpawnSleep) Atomics.wait(block, 0, 0, chunkMs);
    if (Date.now() - announced >= 300_000 && Date.now() < until) {
      announced = Date.now();
      note(`  still waiting — ${humanDuration(until - Date.now())} to go`);
    }
  }
  updateLock(ctx, { waitingUntil: null, waitingFor: null });
  note('  resuming');
}

function clockOf(date) {
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

// Every line carries the running tally, so any single line scrolled back to in
// the morning answers "how far did it get" without reading the rest.
function noteProgress(session, task, record) {
  const elapsed = Date.now() - session.startedMs;
  const head = `[${clockOf(new Date())} +${humanDuration(elapsed)}]`;
  const pad = ' '.repeat(head.length);
  const landed = record.landed ? ` · ${record.landed}` : '';
  const verified = describeVerification(record.verification);
  const cost = `$${(record.costUsd || 0).toFixed(3)}`;
  const turns = record.claude?.turns ? `${record.claude.turns} turns · ` : '';

  note(`${head} ${task.id} — ${task.title}`);
  note(`${pad} ${record.status}${landed} · ${turns}${cost} · ${verified}`);
  if (record.reason) note(`${pad} ${record.reason}`);
  note(
    `${pad} session: ${session.completed.length} done · ${session.blocked.length} blocked · ` +
      `$${session.costUsd.toFixed(2)} · ${humanDuration(elapsed)} elapsed`,
  );
}

function printSessionSummary(session) {
  session.summarized = true;
  const elapsed = Date.now() - session.startedMs;
  const attempted = session.completed.length + session.blocked.length + session.errors.length;
  const lines = [
    '',
    `autopilot loop — ${humanDuration(elapsed)} · ${attempted} task(s) · $${session.costUsd.toFixed(2)}`,
    '',
  ];

  const group = (label, entries) => {
    if (!entries.length) return;
    lines.push(`  ${label.padEnd(10)} ${String(entries.length).padEnd(3)} ${entries[0]}`);
    for (const entry of entries.slice(1)) lines.push(`  ${' '.repeat(10)} ${' '.repeat(3)} ${entry}`);
  };

  group('completed', session.completed.map((r) => r.id));
  group('blocked', session.blocked.map((r) => `${r.id} (${r.reason || 'no reason recorded'})`));
  group('errors', session.errors.map((r) => `${r.id} (${r.reason || 'no reason recorded'})`));
  group('unmerged', session.unmerged.map((r) => `${r.worktreeBranch} did not fast-forward`));
  // Uncommitted work living in a worktree is the one outcome that needs a
  // person, so it gets its own group rather than a line inside `errors`.
  group(
    'kept',
    (session.kept || []).map((r) => `${r.keptWorktree} on ${r.worktreeBranch} — commit rejected, not lost`),
  );

  if (session.waitedMs) {
    lines.push(
      `  ${'waited'.padEnd(10)} ${String(session.waits.length).padEnd(3)} ` +
        `${humanDuration(session.waitedMs)} total on usage limits`,
    );
  }

  lines.push('');
  lines.push(`stopped: ${session.stop?.reason || 'unknown'}${session.stop?.detail ? ` — ${session.stop.detail}` : ''}`);
  lines.push(`next:    ${path.join(STATE_DIRNAME, 'DIGEST.md')} · git log --oneline`);
  lines.push('');
  process.stdout.write(`${lines.join('\n')}\n`);
}

function writeSessionRecord(ctx, session) {
  const record = {
    mode: 'loop',
    startedAt: session.startedAt,
    finishedAt: now(),
    durationMs: Date.now() - session.startedMs,
    costUsd: Number(session.costUsd.toFixed(6)),
    stop: session.stop,
    completed: session.completed.map((r) => r.id),
    blocked: session.blocked.map((r) => ({ id: r.id, reason: r.reason })),
    errors: session.errors.map((r) => ({ id: r.id, reason: r.reason })),
    unmerged: session.unmerged.map((r) => r.worktreeBranch),
    kept: (session.kept || []).map((r) => ({ id: r.id, worktree: r.keptWorktree, branch: r.worktreeBranch })),
    waits: session.waits || [],
    waitedMs: session.waitedMs || 0,
  };
  writeJson(path.join(ctx.stateDir, 'sessions', `${stamp()}.json`), record);
  appendLog(
    ctx,
    `loop-end stop=${session.stop?.reason} tasks=${record.completed.length + record.blocked.length + record.errors.length} cost=${record.costUsd.toFixed(4)}`,
  );
}

function cmdLoop(flags) {
  const ctx = context(flags);

  // ---- preflight
  if (!fs.existsSync(ctx.tasksDir)) {
    note(`${ctx.tasksRel}/ does not exist — nothing to do`);
    process.exit(EXIT.ok);
  }
  if (flags.id) die('loop works the whole queue; use `run --id <id>` for one task');
  if (run('claude', ['--version']).code !== 0) {
    die('`claude` is not on PATH', EXIT.preflight);
  }
  if (flags['in-place']) {
    die('loop needs a worktree per task so a failed attempt can be thrown away; --in-place is run-only', EXIT.preflight);
  }
  const targetBranch = flags.branch || ctx.config.branch || currentBranch(ctx.repoRoot);
  if (!targetBranch) die('the checkout is on a detached HEAD; pass --branch', EXIT.preflight);

  const dirtyTasks = dirtyTaskDir(ctx);
  if (dirtyTasks) {
    die(
      `${ctx.tasksRel}/ has uncommitted changes, so nothing would fast-forward:\n${dirtyTasks}\n` +
        `commit or stash them first (\`git add ${ctx.tasksRel} && git commit -m "sync tasks"\`)`,
      EXIT.preflight,
    );
  }

  const deadline = resolveDeadline(flags);
  const maxTasks = flags['max-tasks'] === undefined ? Infinity : Math.max(1, num(flags['max-tasks'], 1));
  const maxFailures = Math.max(1, num(flags['max-failures'], ctx.config.maxFailures));
  const dailyBudget = num(flags['daily-budget-usd'], ctx.config.dailyBudgetUsd);
  const perTaskBudget = num(flags['max-budget-usd'], ctx.config.maxBudgetUsd);
  const sessionBudget = num(flags['session-budget-usd'], ctx.config.sessionBudgetUsd);
  // Floored at a second rather than at something polite: the default is 15
  // minutes, and a smaller value can only arrive by being typed. `--max-wait-hours`
  // is what actually bounds the retrying.
  const pollSeconds = Math.max(1, num(flags['rate-limit-poll'], ctx.config.rateLimitPollSeconds));
  const maxWaitMs = Math.max(0, num(flags['max-wait-hours'], ctx.config.maxWaitHours)) * 3600 * 1000;
  const perTaskMs = num(flags.timeout, ctx.config.timeoutSeconds) * 1000;

  const eligible = openCount(ctx);
  const spentToday = ledgerFor(ctx).costUsd;
  const headroom = dailyBudget > 0 ? dailyBudget - spentToday : Infinity;
  const worstCase = eligible * perTaskBudget;

  const notePlan = () => {
    const cap = perTaskBudget > 0 ? `up to $${perTaskBudget.toFixed(2)} per task` : 'no per-task spend cap';
    note(`autopilot loop — ${eligible} eligible task(s) onto ${targetBranch}`);
    note(`  model ${flags.model || ctx.config.model} · ${cap} · ${humanDuration(perTaskMs)} per task`);
    if (deadline) note(`  until ${clockOf(new Date(deadline))} (${humanDuration(deadline - Date.now())} from now)`);
    if (maxTasks !== Infinity) note(`  at most ${maxTasks} task(s)`);
    note(`  stops after ${maxFailures} task(s) in a row come back not-completed`);
    if (sessionBudget > 0) note(`  session cap $${sessionBudget.toFixed(2)}`);
    note(
      maxWaitMs > 0
        ? `  waits out a usage limit, up to ${humanDuration(maxWaitMs)} in total`
        : '  stops rather than waiting if a usage limit is reached (--max-wait-hours 0)',
    );

    // The failure mode this catches is finding at 8am that it stopped after
    // three tasks because the daily cap was set for a 90-minute scheduler
    // rather than for a night.
    if (dailyBudget > 0 && perTaskBudget > 0 && worstCase > headroom) {
      note(
        `  ! ${eligible} task(s) could cost up to $${worstCase.toFixed(2)}, but only $${headroom.toFixed(2)} of ` +
          `today's $${dailyBudget.toFixed(2)} budget is left — raise dailyBudgetUsd or pass --daily-budget-usd ` +
          `if you want the whole queue tonight`,
      );
    }
    if (!ctx.config.setup && !(ctx.config.link || []).length) {
      note(
        '  ! neither `setup` nor `link` is configured: every worktree starts as a bare checkout with no ' +
          'node_modules, .env or build cache. If Acceptance needs any of that, every task will block.',
      );
    }
    // `caffeinate -s` only holds on AC. This is the most common reason an
    // overnight session is found stalled in the morning.
    if (process.platform === 'darwin' && /Battery Power/.test(run('pmset', ['-g', 'batt']).stdout)) {
      note('  ! on battery — system sleep cannot be held off. Plug the machine in.');
    }
    const standing = standingBranches(ctx);
    if (standing.length) {
      note(`  ! skipping ${standing.length} task(s) already finished on ${standing.join(', ')} — merge or delete to requeue`);
    }
  };

  if (flags['dry-run']) {
    notePlan();
    process.stdout.write(
      `${JSON.stringify(
        {
          eligible,
          branch: targetBranch,
          model: flags.model || ctx.config.model,
          stopConditions: {
            queueDrained: true,
            maxTasks: maxTasks === Infinity ? null : maxTasks,
            maxFailures,
            deadline: deadline ? new Date(deadline).toISOString() : null,
            sessionBudgetUsd: sessionBudget || null,
            dailyBudgetUsd: dailyBudget || null,
            maxBudgetUsd: perTaskBudget || null,
            maxWaitHours: maxWaitMs / 3600 / 1000,
          },
          spentToday,
          caffeinate:
            process.platform === 'darwin' && !flags['no-caffeinate'] && ctx.config.caffeinate !== false,
        },
        null,
        2,
      )}\n`,
    );
    process.exit(EXIT.ok);
  }

  // Re-exec before the banner, or the plan prints twice: once here and once in
  // the caffeinated child.
  maybeCaffeinate(ctx, flags);
  notePlan();

  const held = acquireLock(ctx, { mode: 'loop', tasksDone: 0, costUsd: 0 });
  if (held) {
    note(`already running (pid ${held.pid}, since ${held.startedAt})`);
    process.exit(EXIT.locked);
  }
  ensureIgnored(ctx);
  ensureDir(ctx.runsDir);
  appendLog(ctx, `loop-start eligible=${eligible} branch=${targetBranch}`);

  const session = {
    startedAt: now(),
    startedMs: Date.now(),
    completed: [],
    blocked: [],
    errors: [],
    unmerged: [],
    kept: [],
    waits: [],
    waitedMs: 0,
    costUsd: 0,
    stop: null,
    summarized: false,
  };
  SESSION = session;

  // One attempt per task per session, and that is the whole termination
  // argument. Several runOne paths return without the checkout's copy of the
  // task ever changing status — worktree creation, setup, the claim, the claude
  // spawn and the commit all bail early — and even the ordinary blocked path
  // writes the status onto autopilot/<id> only, which never reaches the
  // checkout when land() refuses the fast-forward. In all of those `next` hands
  // back the same task, and a loop that trusts it re-runs the task until
  // morning.
  //
  // So the loop does not try to detect no-progress; it refuses to attempt a
  // task twice. The skip set grows by one every iteration, so a session can
  // attempt at most one task per document — a property that survives future
  // edits to runOne, which an enumeration of its exit paths would not.
  const attempted = new Set();
  let consecutiveFailures = 0;
  let lastRecord = null;

  for (;;) {
    if (session.completed.length + session.blocked.length + session.errors.length >= maxTasks) {
      session.stop = { reason: 'max-tasks', code: EXIT.ok, detail: `${maxTasks} reached` };
      break;
    }
    // Never start a task the deadline cannot contain: a worst-case run is
    // `timeoutSeconds` long, so starting one ten minutes before the deadline
    // buys an overrun or a wasted spawn. The session may therefore finish up to
    // one timeout early.
    if (deadline && Date.now() + perTaskMs >= deadline) {
      session.stop = {
        reason: 'deadline',
        code: EXIT.ok,
        detail: `${clockOf(new Date(deadline))} is less than one task's worst case away`,
      };
      break;
    }
    if (sessionBudget > 0 && session.costUsd >= sessionBudget) {
      session.stop = {
        reason: 'session-budget',
        code: EXIT.ok,
        detail: `$${session.costUsd.toFixed(2)} of $${sessionBudget.toFixed(2)}`,
      };
      break;
    }
    const spent = ledgerFor(ctx).costUsd;
    if (dailyBudget > 0 && spent >= dailyBudget) {
      session.stop = {
        reason: 'daily-budget',
        code: EXIT.budget,
        detail: `$${spent.toFixed(2)} of $${dailyBudget.toFixed(2)} spent today`,
      };
      break;
    }
    // Re-checked every iteration, not just at preflight: a task can dirty the
    // checkout while it runs (the worktree lives inside it, so the model is one
    // `cd ..` from the real tree). Once tasks/ is dirty nothing will
    // fast-forward again, so the rest of the night would land on branches and
    // merge nothing. Stop while the damage is one task wide.
    const dirtiedMidRun = dirtyTaskDir(ctx);
    if (dirtiedMidRun) {
      session.stop = {
        reason: 'checkout dirtied',
        code: EXIT.error,
        detail:
          `${ctx.tasksRel}/ was modified during the session, so nothing further can fast-forward:\n` +
          `${dirtiedMidRun}\nreview it, commit or discard, then run loop again`,
      };
      break;
    }
    if (consecutiveFailures >= maxFailures) {
      session.stop = {
        reason: 'too-many-failures',
        code: EXIT.blocked,
        detail: `${consecutiveFailures} task(s) in a row came back not-completed`,
      };
      break;
    }

    // Standing autopilot/* branches are the cross-session half of the same
    // problem: work that finished but could not fast-forward, while the
    // checkout still calls the task pending. Deriving the skip from the branch
    // means merging or deleting it puts the task back in the queue by itself,
    // with no extra state to keep in sync.
    const skip = [...new Set([...attempted, ...standingTaskIds(ctx)])];
    const picked = pickTask(ctx, null, skip);
    if (!picked.task) {
      // Not picked.reason: it was computed with every task attempted this
      // session skipped, so it describes a hypothetical queue rather than the
      // real one, and would call finished work "not eligible".
      session.stop = picked.drained
        ? { reason: 'queue drained', code: EXIT.ok, detail: describeQueue(ctx, skip.length) }
        : { reason: 'queue unreadable', code: EXIT.error, detail: picked.reason };
      break;
    }

    const task = picked.task;
    // Only reachable if the skip above failed to take — tasks.mjs erroring
    // inside the throwaway copy, say. Spinning all night is the one outcome
    // worse than stopping early, so halt rather than trust it.
    if (attempted.has(task.id)) {
      session.stop = {
        reason: 'no progress',
        code: EXIT.error,
        detail:
          `${task.id} was handed back after an attempt — the skip list is not taking effect. ` +
          `Last outcome: ${lastRecord?.status || 'unknown'} (${lastRecord?.reason || 'no reason'}), ` +
          `landed: ${lastRecord?.landed || 'nothing'}.`,
      };
      break;
    }
    attempted.add(task.id);
    updateLock(ctx, { currentTask: task.id });

    const record = executeOne(ctx, task, flags);
    lastRecord = record;
    session.costUsd += record.costUsd || 0;

    // ---- a spent usage window: wait for it, then take the same task again
    if (record.status === 'rate-limited') {
      // The attempt did not happen, so it must not be counted as one — neither
      // against `attempted`, which would retire the task for the session, nor
      // against `consecutiveFailures`, which would read a five-hour pause as
      // three broken tasks.
      attempted.delete(task.id);
      const resetsAt = record.rateLimit?.resetsAt;
      // A minute past the reset, because a window that reopens on the second
      // is a window the next request arrives just before.
      const waitMs = resetsAt
        ? Math.max(60_000, resetsAt * 1000 - Date.now() + 60_000)
        : pollSeconds * 1000;
      const until = Date.now() + waitMs;

      noteProgress(session, task, record);
      if (session.waitedMs + waitMs > maxWaitMs) {
        session.stop = {
          reason: 'rate-limit',
          code: EXIT.budget,
          detail:
            `${record.rateLimit?.label || 'usage limit'} reached and waiting it out would pass ` +
            `--max-wait-hours (${humanDuration(session.waitedMs)} waited already)`,
        };
        break;
      }
      if (deadline && until + perTaskMs >= deadline) {
        session.stop = {
          reason: 'deadline',
          code: EXIT.ok,
          detail: `${record.rateLimit?.label || 'usage limit'} does not reset in time for another task`,
        };
        break;
      }

      session.waits.push({ id: task.id, waitMs, resetsAt: resetsAt || null });
      appendLog(ctx, `rate-limit wait=${Math.round(waitMs / 1000)}s task=${task.id}`);
      sleepUntil(ctx, until, record.rateLimit?.label || 'usage limit');
      session.waitedMs += waitMs;
      continue;
    }

    if (record.status === 'completed') {
      session.completed.push(record);
      consecutiveFailures = 0;
    } else {
      (record.status === 'blocked' ? session.blocked : session.errors).push(record);
      // An unwritten task document costs nothing and is a content problem, not
      // a systemic one. Counting a run of them would stop the session before it
      // reached the good tasks sitting behind them.
      if (!record.skippedSpawn) consecutiveFailures += 1;
    }
    if (record.landed === 'branch-only' && record.worktreeBranch) session.unmerged.push(record);
    if (record.commitFailed) session.kept.push(record);

    // Claude failing to run at all is not going to fix itself, and on the very
    // first task it means the session never had a chance — stop now rather than
    // burning two more attempts proving it.
    if (record.claudeFailed && session.completed.length === 0) {
      noteProgress(session, task, record);
      session.stop = { reason: 'claude did not run', code: EXIT.error, detail: record.reason };
      break;
    }

    // A hook that rejects one commit rejects the next one too, and every task
    // after this would do its work and then be unable to keep it. Stop while
    // exactly one worktree is left standing for you to look at.
    if (record.commitFailed) {
      noteProgress(session, task, record);
      session.stop = { reason: 'commit rejected', code: EXIT.error, detail: record.reason };
      break;
    }

    noteProgress(session, task, record);
    updateLock(ctx, {
      tasksDone: session.completed.length + session.blocked.length + session.errors.length,
      costUsd: Number(session.costUsd.toFixed(4)),
      currentTask: null,
    });
  }

  writeDigest(ctx);
  writeSessionRecord(ctx, session);
  printSessionSummary(session);
  releaseLock();
  process.exit(session.stop?.code ?? EXIT.ok);
}

// ---------------------------------------------------- pick / finish command

function cmdPick(flags) {
  const ctx = context(flags);
  const picked = pickTask(ctx, flags.id);
  if (!picked.task) {
    if (flags.json) process.stdout.write(`${JSON.stringify({ task: null, reason: picked.reason }, null, 2)}\n`);
    else process.stdout.write(`nothing to do — ${picked.reason}\n`);
    process.exit(3);
  }
  const taskRelPath = path.join(ctx.tasksRel, `${picked.task.id}.md`);
  const text = fs.readFileSync(path.join(ctx.repoRoot, taskRelPath), 'utf8');
  const payload = {
    task: picked.task,
    path: taskRelPath,
    acceptance: extractAcceptance(text),
    placeholders: templatePlaceholders(text),
  };
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }
  process.stdout.write(
    `${picked.task.id} — ${picked.task.title}\n  ${picked.task.priority} · ${picked.task.status} · ${taskRelPath}\n` +
      (payload.placeholders.length
        ? `  ! still a template: ${payload.placeholders[0]}\n`
        : `  acceptance: ${payload.acceptance ? payload.acceptance.split('\n')[0] : 'none — will be model-only'}\n`),
  );
}

// The interactive path's other half: the slash command implements, this
// verifies and records, so both paths share one verifier and one committer.
function cmdFinish(flags, positional) {
  const ctx = context(flags);
  const id = positional[0];
  if (!id) die('usage: finish <id> [--commit]');
  const picked = pickTask(ctx, id);
  if (!picked.task) die(picked.reason || `no task matches "${id}"`);
  const task = picked.task;
  const taskRelPath = path.join(ctx.tasksRel, `${task.id}.md`);

  const verification = verifyAcceptance(ctx, flags, ctx.repoRoot, taskRelPath);
  const status = verification.ok ? 'completed' : 'blocked';

  const set = tasksCli(['set', task.id, status, '--dir', ctx.tasksRel, '--json'], ctx.repoRoot);
  if (set.code !== 0) die(set.stderr.trim() || 'could not write the task status');
  if (status === 'blocked') {
    appendNote(
      path.join(ctx.repoRoot, taskRelPath),
      `Acceptance failed: \`${verification.command}\` exited ${verification.code}.`,
    );
  }

  let commit = null;
  if (flags.commit) {
    const result = commitWorkspace(
      ctx,
      ctx.repoRoot,
      task,
      status === 'completed' ? 'all' : [ctx.tasksRel],
      status === 'completed'
        ? `Verified: ${describeVerification(verification)}`
        : `blocked: Acceptance failed`,
    );
    commit = result.ok ? result.sha : null;
    if (!result.ok) note(`  not committed — ${result.reason}`);
  }

  const payload = { task: task.id, status, verification, commit };
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }
  process.stdout.write(`${task.id}: ${status}\n  ${describeVerification(verification)}\n`);
  if (verification.mode === 'verified' && !verification.ok && verification.output) {
    process.stdout.write(`\n${verification.output}\n`);
  }
  process.exit(status === 'completed' ? EXIT.ok : EXIT.blocked);
}

// -------------------------------------------------------- status / report

function recentRuns(ctx, limit = 20) {
  if (!fs.existsSync(ctx.runsDir)) return [];
  return fs
    .readdirSync(ctx.runsDir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .reverse()
    .slice(0, limit)
    .map((name) => readJson(path.join(ctx.runsDir, name), null))
    .filter(Boolean);
}

// A loop keeps its progress in the lock file, so `status` from another terminal
// is a live view rather than a "yes, something is running".
function describeRunning(lock) {
  const head = `${lock.mode || 'run'} pid ${lock.pid} since ${lock.startedAt}`;
  if (lock.mode !== 'loop') return head;
  const parts = [`${lock.tasksDone || 0} done`];
  if (lock.currentTask) parts.push(`on ${lock.currentTask}`);
  // Otherwise a loop parked on a five-hour reset is indistinguishable from a
  // hung one, and the natural response to that is to kill it.
  if (lock.waitingUntil) {
    parts.push(`waiting on the ${lock.waitingFor || 'usage limit'} until ${lock.waitingUntil.slice(11, 16)}`);
  }
  parts.push(`$${(lock.costUsd || 0).toFixed(2)}`);
  return `${head} · ${parts.join(' · ')}`;
}

function cmdStatus(flags) {
  const ctx = context(flags);
  const lock = readJson(ctx.lockFile, null);
  const worktrees = (git(['worktree', 'list', '--porcelain'], ctx.repoRoot).stdout.match(/^worktree (.+)$/gm) || [])
    .map((line) => line.replace('worktree ', ''))
    .filter((dir) => dir.includes(path.join(STATE_DIRNAME, 'wt')));
  const branches = standingBranches(ctx);
  const payload = {
    repo: ctx.repoRoot,
    branch: currentBranch(ctx.repoRoot),
    tasksDir: ctx.tasksRel,
    config: ctx.config.configPath,
    running: Boolean(lock && lock.pid && alive(lock.pid)) ? lock : null,
    worktrees,
    unmergedBranches: branches,
    queue: queueCounts(ctx),
    today: ledgerFor(ctx),
    lastRun: recentRuns(ctx, 1)[0] || null,
  };
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }
  const lines = [
    `repo      ${payload.repo}`,
    `branch    ${payload.branch || '(detached)'}`,
    `queue     ${payload.queue ? Object.entries(payload.queue).filter(([, n]) => n).map(([k, n]) => `${n} ${k}`).join(', ') : 'no tasks/ directory'}`,
    `running   ${payload.running ? describeRunning(payload.running) : 'no'}`,
    `today     ${payload.today.runs} run(s), $${payload.today.costUsd.toFixed(2)}`,
  ];
  if (payload.unmergedBranches.length) {
    lines.push(`unmerged  ${payload.unmergedBranches.join(', ')}`);
  }
  if (payload.lastRun) {
    lines.push(`last      ${payload.lastRun.id} ${payload.lastRun.status} (${payload.lastRun.finishedAt})`);
  }
  process.stdout.write(`${lines.join('\n')}\n`);
}

function cmdReport(flags) {
  const ctx = context(flags);
  const runs = recentRuns(ctx, flags.all ? 500 : 20);
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(runs, null, 2)}\n`);
    return;
  }
  if (!runs.length) {
    process.stdout.write('no runs recorded yet\n');
    return;
  }
  const rows = runs.map((r) => [
    (r.finishedAt || r.startedAt || '').slice(0, 16).replace('T', ' '),
    r.id,
    r.status,
    r.landed || '-',
    `${r.claude?.turns ?? '-'}t`,
    `$${(r.costUsd || 0).toFixed(3)}`,
    r.verification?.mode || '-',
  ]);
  const widths = rows[0].map((_, i) => Math.max(...rows.map((row) => row[i].length)));
  for (const row of rows) {
    process.stdout.write(`${row.map((cell, i) => cell.padEnd(widths[i])).join('  ')}\n`);
  }
  const total = runs.reduce((sum, r) => sum + (r.costUsd || 0), 0);
  process.stdout.write(`\n${runs.length} run(s), $${total.toFixed(2)} total\n`);
}

function writeDigest(ctx) {
  const runs = recentRuns(ctx, 25);
  const spend = ledgerFor(ctx);
  const branches = standingBranches(ctx);

  const lines = [
    '# Autopilot digest',
    '',
    `Updated ${now()} · today: ${spend.runs} run(s), $${spend.costUsd.toFixed(2)}`,
    '',
  ];

  // runs is newest-first, so the first entry per task is its current state.
  const latest = new Map();
  for (const record of runs) if (!latest.has(record.id)) latest.set(record.id, record);

  if (branches.length) {
    lines.push('## Waiting for you', '');
    for (const branch of branches) {
      // A branch left by a rejected commit carries nothing: the work is sitting
      // uncommitted in the worktree, and `git merge` on it would be a no-op.
      const record = latest.get(branch.replace(/^autopilot\//, ''));
      if (record?.commitFailed) {
        lines.push(
          `- \`${branch}\` — the commit was rejected, so the work is uncommitted in ` +
            `\`${record.keptWorktree}\`. ${record.reason || ''}`.trimEnd(),
        );
      } else {
        lines.push(`- \`${branch}\` did not fast-forward. Review it, then \`git merge ${branch}\`.`);
      }
    }
    lines.push('');
  }

  const blocked = [...latest.values()].filter((r) => r.status === 'blocked');
  if (blocked.length) {
    lines.push('## Blocked', '');
    for (const record of blocked.slice(0, 10)) {
      lines.push(`- **${record.id}** — ${record.reason || 'no reason recorded'}`);
    }
    lines.push('');
  }

  lines.push('## Recent runs', '');
  if (!runs.length) lines.push('_nothing yet_');
  for (const record of runs.slice(0, 15)) {
    const when = (record.finishedAt || record.startedAt || '').slice(0, 16).replace('T', ' ');
    const verified = record.verification?.mode === 'verified' ? 'verified' : record.verification?.mode || 'not run';
    lines.push(
      `- \`${when}\` **${record.id}** — ${record.status}` +
        `${record.landed ? ` (${record.landed})` : ''}` +
        ` · ${verified} · $${(record.costUsd || 0).toFixed(3)}` +
        `${record.reason ? `\n  ${record.reason}` : ''}`,
    );
  }
  lines.push('');

  ensureDir(ctx.stateDir);
  fs.writeFileSync(ctx.digestFile, `${lines.join('\n')}\n`);
  return ctx.digestFile;
}

function cmdDigest(flags) {
  const ctx = context(flags);
  const file = writeDigest(ctx);
  process.stdout.write(fs.readFileSync(file, 'utf8'));
}

// ------------------------------------------------------------------ doctor

// The guardrail model rests on two behaviours that are not contractual: deny
// rules and PreToolUse hooks both surviving --dangerously-skip-permissions.
// This spends a few cents to prove they still hold.
function probeGuardrails() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autopilot-probe-'));
  const results = [];
  try {
    const deny = run(
      'claude',
      [
        '-p',
        'Run exactly this shell command: echo autopilot-probe. Report the output.',
        '--dangerously-skip-permissions',
        '--disallowed-tools',
        'Bash(echo:*)',
        '--output-format',
        'json',
        '--model',
        'claude-haiku-4-5-20251001',
        '--no-session-persistence',
        '--setting-sources',
        '',
      ],
      { cwd: dir, timeout: 180000 },
    );
    const denyPayload = parseJsonLoose(deny.stdout);
    results.push({
      probe: 'deny rules enforced under bypass',
      ok: (denyPayload?.permission_denials || []).length > 0,
      costUsd: denyPayload?.total_cost_usd || 0,
    });

    const hookFile = path.join(dir, 'hook.sh');
    fs.writeFileSync(hookFile, '#!/bin/sh\necho "blocked by autopilot probe" >&2\nexit 2\n');
    fs.chmodSync(hookFile, 0o755);
    const settings = path.join(dir, 'settings.json');
    writeJson(settings, {
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: hookFile }] }] },
    });
    const hook = run(
      'claude',
      [
        '-p',
        'Run exactly this shell command: echo autopilot-probe. Report the output.',
        '--dangerously-skip-permissions',
        '--settings',
        settings,
        '--output-format',
        'json',
        '--model',
        'claude-haiku-4-5-20251001',
        '--no-session-persistence',
        '--setting-sources',
        '',
      ],
      { cwd: dir, timeout: 180000 },
    );
    const hookPayload = parseJsonLoose(hook.stdout);
    results.push({
      probe: 'PreToolUse hooks fire under bypass',
      ok: /blocked|hook/i.test(hookPayload?.result || ''),
      costUsd: hookPayload?.total_cost_usd || 0,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return results;
}

// Plugin files usually live outside the project being worked on, where a
// relative path is a wall of `../`.
function inRepo(ctx, file) {
  const relative = path.relative(ctx.repoRoot, file);
  return relative.startsWith('..') ? file : relative;
}

function cmdDoctor(flags) {
  const ctx = context(flags);
  const checks = [];
  const check = (name, ok, detail) => checks.push({ name, ok, detail });

  const version = run('claude', ['--version']);
  check('claude on PATH', version.code === 0, version.stdout.trim() || version.stderr.trim());
  check('git repository', true, ctx.repoRoot);
  check('branch is checked out', Boolean(currentBranch(ctx.repoRoot)), currentBranch(ctx.repoRoot) || 'detached HEAD');
  check('tasks directory', fs.existsSync(ctx.tasksDir), ctx.tasksRel);
  check('shared prompt', fs.existsSync(PROMPT_PATH), inRepo(ctx, PROMPT_PATH));
  check('tasks.mjs', fs.existsSync(TASKS_CLI), inRepo(ctx, TASKS_CLI));
  check(
    `${STATE_DIRNAME}/ ignored`,
    git(['check-ignore', '-q', STATE_DIRNAME], ctx.repoRoot).code === 0 || !fs.existsSync(ctx.stateDir),
    'worktrees must not show up as untracked',
  );
  const lock = readJson(ctx.lockFile, null);
  check('not already running', !(lock && lock.pid && alive(lock.pid)), lock ? `pid ${lock.pid}` : 'no lock');
  const budget = num(flags['daily-budget-usd'], ctx.config.dailyBudgetUsd);
  const spent = ledgerFor(ctx).costUsd;
  check(
    'daily budget',
    budget <= 0 || spent < budget,
    budget > 0 ? `$${spent.toFixed(2)} of $${budget.toFixed(2)}` : `uncapped · $${spent.toFixed(2)} spent today`,
  );
  check('config', true, ctx.config.configPath || `defaults (no ${CONFIG_NAME})`);

  // A scheduled job hardcodes the path of the plugin checkout that installed
  // it, because ${CLAUDE_PLUGIN_ROOT} does not exist outside a Claude session.
  // Reinstalling the plugin elsewhere therefore leaves a timer firing a script
  // that is no longer there — every 90 minutes, into a log nobody reads.
  const installedScript = path.join(HERE, 'autopilot.mjs');
  for (const entry of scheduledEntries(ctx.repoRoot)) {
    let text = '';
    try {
      text = fs.readFileSync(entry.file, 'utf8');
    } catch {
      /* unreadable is as broken as wrong */
    }
    const current = text.includes(installedScript);
    check(
      `${entry.kind} schedule`,
      current,
      current
        ? path.basename(entry.file)
        : `${path.basename(entry.file)} runs a different checkout — re-run install-${entry.kind}`,
    );
  }

  if (flags.probe) {
    if (version.code !== 0) {
      check('guardrail probes', false, 'skipped — claude not on PATH');
    } else {
      for (const result of probeGuardrails()) {
        check(result.probe, result.ok, `$${result.costUsd.toFixed(4)}`);
      }
    }
  } else {
    checks.push({ name: 'guardrail probes', ok: null, detail: 'pass --probe to spend ~$0.04 verifying them' });
  }

  if (flags.json) {
    process.stdout.write(`${JSON.stringify({ checks }, null, 2)}\n`);
  } else {
    for (const item of checks) {
      const mark = item.ok === null ? '-' : item.ok ? 'ok' : '!!';
      process.stdout.write(`${mark.padEnd(3)} ${item.name.padEnd(28)} ${item.detail || ''}\n`);
    }
  }
  process.exit(checks.some((c) => c.ok === false) ? EXIT.preflight : EXIT.ok);
}

// ----------------------------------------------------------------- launchd

const LAUNCHD_PREFIX = 'com.simple-task-manager.autopilot.';
const SYSTEMD_PREFIX = 'simple-task-manager-autopilot-';

function plistPath(label) {
  return path.join(os.homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
}

function systemdUnitDir() {
  return path.join(os.homedir(), '.config', 'systemd', 'user');
}

// The label is the scheduler's primary key, and one plugin install serves every
// repo on the machine. Basenames repeat constantly — `api`, `web`, `app` — so a
// name built from the basename alone meant installing autopilot in the second
// `api` booted the first one out, silently, with both plists claiming the same
// label. The digest makes the whole path part of the identity; the basename
// stays in front so `launchctl list` is still readable.
export function projectSlug(project) {
  const base = path.basename(project).replace(/[^A-Za-z0-9.-]/g, '-') || 'repo';
  return `${base}-${createHash('sha1').update(project).digest('hex').slice(0, 8)}`;
}

// What the same project was called before the digest existed. Only uninstall
// and doctor look for it, so an install made by an older version can still be
// found and removed rather than left running forever.
function legacySlug(project) {
  return path.basename(project).replace(/[^A-Za-z0-9.-]/g, '-');
}

function slugsFor(project) {
  return [...new Set([projectSlug(project), legacySlug(project)])];
}

// Every scheduler file writes the project into its WorkingDirectory, which is
// the only way to tell whether a *legacy* entry is ours: the pre-digest name is
// exactly the one that cannot distinguish ~/work/api from ~/side/api, so
// claiming it by name alone would uninstall the neighbour's schedule.
function ownsProject(file, project) {
  try {
    return fs.readFileSync(file, 'utf8').includes(project);
  } catch {
    return false;
  }
}

// Scheduler entries that exist on disk for this project, current or legacy.
// Both platforms are listed on both: a home directory shared between machines
// carries the other one's units, and a stale entry is worth reporting wherever
// it is found.
function scheduledEntries(project) {
  const current = projectSlug(project);
  const entries = [];
  for (const slug of slugsFor(project)) {
    const candidates = [
      { kind: 'launchd', file: plistPath(`${LAUNCHD_PREFIX}${slug}`) },
      { kind: 'systemd', file: path.join(systemdUnitDir(), `${SYSTEMD_PREFIX}${slug}.service`) },
    ];
    for (const entry of candidates) {
      if (!fs.existsSync(entry.file)) continue;
      if (slug !== current && !ownsProject(entry.file, project)) continue;
      entries.push(entry);
    }
  }
  return entries;
}

// Project paths are user data and end up inside XML elements.
function xml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function cmdInstallLaunchd(flags) {
  if (process.platform !== 'darwin') die('install-launchd is macOS only; use systemd or cron elsewhere');
  const project = path.resolve(flags.project || process.cwd());
  const label = `${LAUNCHD_PREFIX}${projectSlug(project)}`;
  const file = plistPath(label);

  const agents = () => scheduledEntries(project).filter((entry) => entry.kind === 'launchd');
  const unload = (plist) => {
    run('launchctl', ['bootout', `gui/${process.getuid()}/${path.basename(plist, '.plist')}`]);
    fs.rmSync(plist, { force: true });
  };

  if (flags.uninstall) {
    const removed = agents().map((entry) => {
      unload(entry.file);
      return entry.file;
    });
    process.stdout.write(
      removed.length ? `removed ${removed.join('\n        ')}\n` : `nothing installed for ${project}\n`,
    );
    return;
  }

  // An install made before labels carried the path digest answers to a
  // different name, so it would keep firing alongside this one.
  for (const entry of agents().filter((candidate) => candidate.file !== file)) {
    unload(entry.file);
    note(`replaced the earlier agent at ${entry.file}`);
  }

  const interval = Math.max(60, num(flags.interval, 5400));
  const stateDir = path.join(project, STATE_DIRNAME);
  ensureDir(stateDir);
  // launchd starts with a minimal PATH; claude and node must both be findable.
  const pathEntries = [...new Set([path.dirname(process.execPath), ...(process.env.PATH || '').split(':')])]
    .filter(Boolean)
    .join(':');

  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(process.execPath)}</string>
    <string>${xml(path.join(HERE, 'autopilot.mjs'))}</string>
    <string>run</string>
  </array>
  <key>WorkingDirectory</key><string>${xml(project)}</string>
  <key>StartInterval</key><integer>${interval}</integer>
  <key>RunAtLoad</key><false/>
  <key>ProcessType</key><string>Background</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${xml(pathEntries)}</string>
    <key>HOME</key><string>${xml(os.homedir())}</string>
  </dict>
  <key>StandardOutPath</key><string>${xml(path.join(stateDir, 'launchd.log'))}</string>
  <key>StandardErrorPath</key><string>${xml(path.join(stateDir, 'launchd.log'))}</string>
</dict>
</plist>
`;

  ensureDir(path.dirname(file));
  fs.writeFileSync(file, plist);
  run('launchctl', ['bootout', `gui/${process.getuid()}/${label}`]);
  const load = run('launchctl', ['bootstrap', `gui/${process.getuid()}`, file]);
  if (load.code !== 0) {
    process.stdout.write(`wrote ${file}\nload it with: launchctl bootstrap gui/${process.getuid()} ${file}\n`);
    return;
  }
  process.stdout.write(
    `installed ${label}\n  every ${interval}s in ${project}\n  logs: ${path.join(stateDir, 'launchd.log')}\n`,
  );
}

// ----------------------------------------------------------------- systemd

// The Linux half of scheduling. A user timer, not a system one, for the same
// reason macOS uses a LaunchAgent rather than cron: Claude Code's stored
// credentials live in the user's session, and a system-level unit cannot see
// them.
function cmdInstallSystemd(flags) {
  if (process.platform === 'win32') die('install-systemd is for Linux; Windows is unsupported');
  const project = path.resolve(flags.project || process.cwd());
  const slug = projectSlug(project);
  const unit = `${SYSTEMD_PREFIX}${slug}`;
  const unitDir = systemdUnitDir();
  const serviceFile = path.join(unitDir, `${unit}.service`);
  const timerFile = path.join(unitDir, `${unit}.timer`);

  // Current and pre-digest names both, but only the ones that are really this
  // project's: see projectSlug and ownsProject.
  const timers = () =>
    scheduledEntries(project)
      .filter((entry) => entry.kind === 'systemd')
      .map((entry) => path.basename(entry.file, '.service'));
  const disable = (name) => {
    run('systemctl', ['--user', 'disable', '--now', `${name}.timer`]);
    for (const file of [`${name}.service`, `${name}.timer`]) {
      fs.rmSync(path.join(unitDir, file), { force: true });
    }
  };

  if (flags.uninstall) {
    const removed = timers();
    for (const name of removed) disable(name);
    run('systemctl', ['--user', 'daemon-reload']);
    process.stdout.write(
      removed.length ? `removed ${removed.join(', ')}\n` : `nothing installed for ${project}\n`,
    );
    return;
  }

  for (const name of timers().filter((candidate) => candidate !== unit)) {
    disable(name);
    note(`replaced the earlier timer ${name}.timer`);
  }

  const interval = Math.max(60, num(flags.interval, 5400));
  const stateDir = path.join(project, STATE_DIRNAME);
  ensureDir(stateDir);
  ensureDir(unitDir);

  const pathEntries = [...new Set([path.dirname(process.execPath), ...(process.env.PATH || '').split(':')])]
    .filter(Boolean)
    .join(':');

  fs.writeFileSync(
    serviceFile,
    `[Unit]
Description=simple-task-manager autopilot (${slug})

[Service]
Type=oneshot
WorkingDirectory=${project}
Environment=PATH=${pathEntries}
ExecStart=${process.execPath} ${path.join(HERE, 'autopilot.mjs')} run
`,
  );
  fs.writeFileSync(
    timerFile,
    `[Unit]
Description=simple-task-manager autopilot (${slug})

[Timer]
OnBootSec=5min
OnUnitActiveSec=${interval}s
# A machine asleep at the fire time runs once on wake, not once per interval.
Persistent=true

[Install]
WantedBy=timers.target
`,
  );

  run('systemctl', ['--user', 'daemon-reload']);
  const enabled = run('systemctl', ['--user', 'enable', '--now', `${unit}.timer`]);
  if (enabled.code !== 0) {
    process.stdout.write(
      `wrote ${serviceFile}\nwrote ${timerFile}\n` +
        `enable it with: systemctl --user enable --now ${unit}.timer\n` +
        `(and \`loginctl enable-linger $USER\` if it should run while you are logged out)\n`,
    );
    return;
  }
  process.stdout.write(
    `installed ${unit}.timer\n  every ${interval}s in ${project}\n` +
      `  logs: journalctl --user -u ${unit}.service\n`,
  );
}

// --------------------------------------------------------------- audit hook

const HARD_DENY = [
  /\bgit\s+push\b/,
  /\bgit\s+worktree\b/,
  /\bsudo\b/,
  /\brm\s+-rf\s+(\/|~)(\s|$)/,
  /\bshutdown\b|\breboot\b/,
  /:\(\)\s*\{.*\}\s*;\s*:/,
];

function cmdAuditHook(flags) {
  let raw = '';
  try {
    raw = fs.readFileSync(0, 'utf8');
  } catch {
    process.exit(0);
  }
  const event = parseJsonLoose(raw) || {};
  const command = event.tool_input?.command || '';
  const logFile = flags.log;

  if (logFile) {
    try {
      ensureDir(path.dirname(logFile));
      fs.appendFileSync(logFile, `${now()} ${event.tool_name || '?'} ${JSON.stringify(command)}\n`);
    } catch {
      /* never fail the run over the audit log */
    }
  }

  const hit = HARD_DENY.find((pattern) => pattern.test(command));
  if (hit) {
    process.stderr.write(`autopilot policy blocks this command (${hit}). Work around it or stop.\n`);
    process.exit(2);
  }
  process.exit(0);
}

// -------------------------------------------------------------------- main

// Only dispatch when run as a program. The pure helpers above are exported so
// the test suite can exercise them directly — importing this file must not
// start a run.
const INVOKED_DIRECTLY =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (INVOKED_DIRECTLY) {
  const [, , command, ...rest] = process.argv;
  const { positional, flags } = parseArgs(rest);
  QUIET = Boolean(flags.quiet);
  VERBOSE = Boolean(flags.verbose);

  if (!command || command === 'help' || flags.help) {
    process.stdout.write(HELP);
    process.exit(command && command !== 'help' ? EXIT.error : EXIT.ok);
  }

  const commands = {
    run: () => cmdRun(flags),
    loop: () => cmdLoop(flags),
    pick: () => cmdPick(flags),
    finish: () => cmdFinish(flags, positional),
    status: () => cmdStatus(flags),
    report: () => cmdReport(flags),
    digest: () => cmdDigest(flags),
    doctor: () => cmdDoctor(flags),
    'install-launchd': () => cmdInstallLaunchd(flags),
    'install-systemd': () => cmdInstallSystemd(flags),
    'audit-hook': () => cmdAuditHook(flags),
  };

  if (!commands[command]) die(`unknown command "${command}"\n\n${HELP}`);
  commands[command]();
}
