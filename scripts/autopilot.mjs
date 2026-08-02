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
]);

const DEFAULTS = {
  // Sonnet by default: this runs unattended every 90 minutes and the cost
  // difference compounds. Override per project, or with --model.
  model: 'sonnet',
  fallbackModel: 'opus',
  maxBudgetUsd: 5,
  dailyBudgetUsd: 15,
  timeoutSeconds: 1800,
  acceptanceTimeoutSeconds: 600,
  setupTimeoutSeconds: 900,
  maxTasks: 1,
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
  pick [--json]            show what would run next (read-only, changes nothing)
  finish <id> [--commit]   verify + set status for work already done here
  status                   lock, in-flight worktrees, queue, today's spend
  report [--all]           recent runs: outcome, turns, cost, verification
  digest                   rewrite and print ${STATE_DIRNAME}/DIGEST.md
  doctor [--probe]         preflight checks (--probe also re-verifies guardrails)
  install-launchd          schedule it (--interval 5400, --uninstall)
  audit-hook               PreToolUse hook entry point (used internally)

run options:
  --id <id>                a specific task instead of the queue's next
  --dir <tasks>            task directory (default: tasks)
  --max-tasks <n>          tasks per invocation (default 1)
  --model <alias>          override the configured model
  --branch <name>          land onto this branch instead of the checked-out one
  --max-budget-usd <n>     per-task spend cap
  --daily-budget-usd <n>   per-day spend cap, checked before spawning anything
  --timeout <seconds>      per-task wall clock
  --in-place               work in the checkout instead of a worktree (needs a clean tree)
  --keep-worktree          leave the worktree behind for inspection
  --no-verify              skip the independent Acceptance run (not recommended)
  --dry-run                resolve and print the plan; spawn nothing

exit codes: ${EXIT.ok} done or nothing to do · ${EXIT.error} runner error · ${EXIT.preflight} preflight failed
            ${EXIT.blocked} task blocked · ${EXIT.locked} already running · ${EXIT.budget} budget exhausted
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
function parseJsonLoose(text) {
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

function writeJson(file, value) {
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

// ----------------------------------------------------------------- context

function loadConfig(repoRoot) {
  const file = path.join(repoRoot, CONFIG_NAME);
  const raw = readJson(file, {});
  if (raw === null || typeof raw !== 'object') die(`${CONFIG_NAME} is not a JSON object`);
  return { ...DEFAULTS, ...raw, configPath: fs.existsSync(file) ? file : null };
}

function context(flags) {
  const cwd = process.cwd();
  const repoRoot = gitLine(['rev-parse', '--show-toplevel'], cwd);
  if (!repoRoot) die('not inside a git repository', EXIT.preflight);

  const config = loadConfig(repoRoot);
  const tasksRel = flags.dir || config.tasksDir || process.env.SIMPLE_TASKS_DIR || 'tasks';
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

process.on('exit', () => {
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
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => process.exit(EXIT.error));
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function acquireLock(ctx) {
  ensureDir(ctx.stateDir);
  const existing = readJson(ctx.lockFile, null);
  if (existing && existing.pid && alive(existing.pid)) return existing;
  if (existing) debug(`reclaiming stale lock from pid ${existing.pid}`);
  writeJson(ctx.lockFile, { pid: process.pid, startedAt: now() });
  HELD_LOCK = ctx.lockFile;
  return null;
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

// tasks.mjs rewrites index.json on every command, so asking it a question in
// the real checkout would dirty the user's tree on every fire — including the
// empty-queue fires that are supposed to leave no trace. Ask a throwaway copy
// instead; it is only markdown.
function withTasksCopy(ctx, fn) {
  if (!fs.existsSync(ctx.tasksDir)) return fn(null);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'autopilot-tasks-'));
  try {
    fs.cpSync(ctx.tasksDir, path.join(temp, ctx.tasksRel), { recursive: true });
    return fn(temp);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function tasksCli(args, cwd, options = {}) {
  return node([TASKS_CLI, ...args], { cwd, ...options });
}

function pickTask(ctx, id) {
  return withTasksCopy(ctx, (temp) => {
    if (!temp) return { task: null, reason: `${ctx.tasksRel}/ does not exist` };

    if (id) {
      const result = tasksCli(['list', '--all', '--json', '--dir', ctx.tasksRel], temp);
      if (result.code !== 0) return { task: null, reason: result.stderr.trim() || 'list failed' };
      const parsed = parseJsonLoose(result.stdout);
      const tasks = parsed?.tasks || [];
      const match =
        tasks.find((t) => t.id === id) ||
        tasks.find((t) => String(t.number) === String(id)) ||
        tasks.find((t) => t.id.includes(id));
      if (!match) return { task: null, reason: `no task matches "${id}"` };
      return { task: match };
    }

    const result = tasksCli(['next', '--json', '--dir', ctx.tasksRel], temp);
    if (result.code === 3) {
      return { task: null, reason: parseJsonLoose(result.stdout)?.reason || 'nothing eligible' };
    }
    if (result.code !== 0) return { task: null, reason: result.stderr.trim() || 'next failed' };
    return { task: parseJsonLoose(result.stdout)?.task || null };
  });
}

function queueCounts(ctx) {
  return withTasksCopy(ctx, (temp) => {
    if (!temp) return null;
    const result = tasksCli(['list', '--all', '--json', '--dir', ctx.tasksRel], temp);
    if (result.code !== 0) return null;
    return parseJsonLoose(result.stdout)?.counts || null;
  });
}

// ------------------------------------------------------- the task document

// Template placeholders look like `{describe the thing}`. Catching them here
// means an unwritten task never costs a Claude spawn.
//
// Code is stripped first, and `${VAR}` is excluded, because a written task is
// full of braces that mean something. Over-matching here would strand real
// work in `blocked` forever, which is worse than one wasted spawn.
function templatePlaceholders(text) {
  const prose = text.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
  const matches = prose.match(/(?<!\$)\{[A-Za-z][^}\n]{12,}\}/g) || [];
  return [...new Set(matches)].slice(0, 3);
}

// The template ships `{the exact command to run, e.g. npm test -- ...}` as the
// whole Acceptance block. A real command may well contain braces of its own —
// shell expansion, an arrow function — so only a command that is *entirely* one
// brace span counts as unwritten.
function isPlaceholderCommand(command) {
  return /^\{[^{}]*\}$/.test(command.trim());
}

function sectionOf(text, heading) {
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

function extractAcceptance(text) {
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

function appendNote(file, text) {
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
  fs.writeFileSync(file, updated.endsWith('\n') ? updated : `${updated}\n`);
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

function parseSentinel(text) {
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
    '--max-budget-usd',
    String(num(flags['max-budget-usd'], config.maxBudgetUsd)),
    '--setting-sources',
    config.settingSources,
    '--settings',
    ctx.settingsFile,
    '--tools',
    config.tools.join(','),
  ];
  if (config.fallbackModel && config.fallbackModel !== model) {
    args.push('--fallback-model', config.fallbackModel);
  }
  if (config.disallowedTools.length) args.push('--disallowed-tools', ...config.disallowedTools);
  return args;
}

function invokeClaude(ctx, flags, prompt, cwd) {
  writeSettingsOverlay(ctx);
  const timeout = num(flags.timeout, ctx.config.timeoutSeconds) * 1000;
  const started = Date.now();
  const result = run('claude', claudeArgs(ctx, flags, prompt), { cwd, timeout });
  const payload = parseJsonLoose(result.stdout);
  return {
    ok: result.code === 0 && payload && payload.is_error !== true,
    timedOut: result.timedOut,
    spawnError: result.spawnError,
    durationMs: Date.now() - started,
    costUsd: payload?.total_cost_usd || 0,
    turns: payload?.num_turns || 0,
    denials: payload?.permission_denials || [],
    text: payload?.result || '',
    raw: payload,
    stderr: result.stderr.slice(-4000),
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

function createWorktree(ctx, task, baseSha) {
  const branch = `autopilot/${task.id}`;
  const dir = path.join(ctx.stateDir, 'wt', task.id);

  // A previous crash can leave both behind; neither is precious.
  if (fs.existsSync(dir)) git(['worktree', 'remove', '--force', dir], ctx.repoRoot);
  git(['worktree', 'prune'], ctx.repoRoot);
  if (gitLine(['rev-parse', '--verify', '--quiet', branch], ctx.repoRoot)) {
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

function commitWorkspace(ctx, workspace, task, paths, message, model) {
  const add = paths === 'all' ? ['add', '-A'] : ['add', '--', ...paths];
  if (git(add, workspace).code !== 0) return { ok: false, reason: 'git add failed' };
  if (!git(['diff', '--cached', '--quiet'], workspace).code) {
    return { ok: false, reason: 'nothing to commit' };
  }
  const attribution = model
    ? `Implemented by simple-task-manager autopilot (${model}).`
    : 'Recorded by simple-task-manager.';
  const body = `${task.id}: ${task.title}\n\n${message}\n\n${attribution}\n\nCo-Authored-By: Claude <noreply@anthropic.com>`;
  const result = git(['commit', '--quiet', '-m', body], workspace);
  if (result.code !== 0) return { ok: false, reason: result.stderr.trim() || 'git commit failed' };
  return { ok: true, sha: gitLine(['rev-parse', 'HEAD'], workspace) };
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
    const created = createWorktree(ctx, task, baseSha);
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
        ? `${record.reason}\n\nVerified: ${describeVerification(record.verification)}`
        : `blocked: ${record.reason}`;
    const commit = commitWorkspace(
      ctx,
      workspace,
      task,
      paths,
      message,
      record.skippedSpawn ? null : flags.model || ctx.config.model,
    );
    if (!commit.ok) {
      record.reason = `${record.reason} (${commit.reason})`;
      if (worktree && !flags['keep-worktree']) {
        removeWorktree(ctx, workspace);
        git(['branch', '-D', worktree.branch], ctx.repoRoot);
      }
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
    appendLog(ctx, `start ${task.id}`);

    const record = runOne(ctx, task, flags);
    record.finishedAt = now();
    if (record.costUsd) recordSpend(ctx, record.costUsd);
    writeJson(path.join(ctx.runsDir, `${stamp()}-${task.id}.json`), record);
    writeDigest(ctx);

    const landed = record.landed ? ` · ${record.landed}` : '';
    note(`  ${record.status}${landed} — ${record.reason || ''}`);
    appendLog(
      ctx,
      `end ${task.id} status=${record.status} landed=${record.landed || 'none'} cost=${(record.costUsd || 0).toFixed(4)} reason=${JSON.stringify(record.reason || '')}`,
    );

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

function cmdStatus(flags) {
  const ctx = context(flags);
  const lock = readJson(ctx.lockFile, null);
  const worktrees = (git(['worktree', 'list', '--porcelain'], ctx.repoRoot).stdout.match(/^worktree (.+)$/gm) || [])
    .map((line) => line.replace('worktree ', ''))
    .filter((dir) => dir.includes(path.join(STATE_DIRNAME, 'wt')));
  const branches = (git(['branch', '--list', 'autopilot/*'], ctx.repoRoot).stdout || '')
    .split('\n')
    .map((line) => line.replace(/^[*+ ]+/, '').trim())
    .filter(Boolean);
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
    `running   ${payload.running ? `pid ${payload.running.pid} since ${payload.running.startedAt}` : 'no'}`,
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
  const branches = (git(['branch', '--list', 'autopilot/*'], ctx.repoRoot).stdout || '')
    .split('\n')
    .map((line) => line.replace(/^[*+ ]+/, '').trim())
    .filter(Boolean);

  const lines = [
    '# Autopilot digest',
    '',
    `Updated ${now()} · today: ${spend.runs} run(s), $${spend.costUsd.toFixed(2)}`,
    '',
  ];

  if (branches.length) {
    lines.push('## Waiting for you', '');
    for (const branch of branches) {
      lines.push(`- \`${branch}\` did not fast-forward. Review it, then \`git merge ${branch}\`.`);
    }
    lines.push('');
  }

  // runs is newest-first, so the first entry per task is its current state.
  const latest = new Map();
  for (const record of runs) if (!latest.has(record.id)) latest.set(record.id, record);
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
  check('daily budget', budget <= 0 || spent < budget, `$${spent.toFixed(2)} of $${budget.toFixed(2)}`);
  check('config', true, ctx.config.configPath || `defaults (no ${CONFIG_NAME})`);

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

function plistPath(label) {
  return path.join(os.homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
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
  const slug = path.basename(project).replace(/[^A-Za-z0-9.-]/g, '-');
  const label = `com.simple-task-manager.autopilot.${slug}`;
  const file = plistPath(label);

  if (flags.uninstall) {
    run('launchctl', ['bootout', `gui/${process.getuid()}/${label}`]);
    if (fs.existsSync(file)) fs.rmSync(file);
    process.stdout.write(`removed ${file}\n`);
    return;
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
  pick: () => cmdPick(flags),
  finish: () => cmdFinish(flags, positional),
  status: () => cmdStatus(flags),
  report: () => cmdReport(flags),
  digest: () => cmdDigest(flags),
  doctor: () => cmdDoctor(flags),
  'install-launchd': () => cmdInstallLaunchd(flags),
  'audit-hook': () => cmdAuditHook(flags),
};

if (!commands[command]) die(`unknown command "${command}"\n\n${HELP}`);
commands[command]();
