#!/usr/bin/env node
// simple-task-manager — task index engine.
//
// Task documents are the source of truth; index.json is derived from their
// frontmatter by `sync`. Delete the index and re-sync to rebuild it.
//
// Zero dependencies, Node >= 18.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATE_PATH = path.join(
  HERE,
  '..',
  'skills',
  'simple-tasks-management',
  'templates',
  'task.md',
);

const STATUSES = ['pending', 'in_progress', 'blocked', 'completed', 'cancelled'];
const PRIORITIES = ['P0', 'P1', 'P2', 'P3'];
const SATISFIED = new Set(['completed', 'cancelled']);
const FILE_RE = /^(\d{2,})-(.+)\.md$/;
const INDEX_VERSION = 1;

const BOOLEAN_FLAGS = new Set([
  'json',
  'all',
  'dry-run',
  'delete',
  'include-cancelled',
  'quiet',
  'help',
  'force',
]);

// How long a `<dir>/.lock` may exist before another process reclaims it. Long
// enough that no honest command is still holding it, short enough that a
// crashed run does not wedge the queue for a human.
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 5_000;

const HELP = `simple-task-manager — markdown task queue

usage: node tasks.mjs <command> [args] [--dir tasks] [--json]

commands:
  init                                  create <dir>/, <dir>/archive/ and an empty index
  sync                                  rebuild index.json from the task documents
  list [--status s] [--all]             list tasks (archived hidden unless --all)
  next [--skip id,id]                   the task to work on next (exit 3 if none)
                                          --skip excludes those ids from selection only;
                                          dependencies are still judged on real status
  new --title "..." [--priority P1]     create the next numbered task document
      [--tags a,b] [--depends-on id,id]   (--force to allow a not-yet-written dependency)
      [--status pending]
  set <id|number> <status>              set status in the document and the index
  clear [--include-cancelled]           archive finished documents to <dir>/archive/
        [--delete] [--dry-run]            (--delete drops the document and its index entry)
  validate                              report drift between documents and index

statuses:   ${STATUSES.join(' | ')}
priorities: ${PRIORITIES.join(' | ')}
`;

// ---------------------------------------------------------------- utilities

function fail(message, code = 1) {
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
    if (next === undefined || next.startsWith('--')) fail(`--${key} needs a value`);
    flags[key] = next;
    i++;
  }
  return { positional, flags };
}

function slugify(text) {
  const slug = String(text)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50)
    .replace(/-+$/g, '');
  return slug || 'task';
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

function now() {
  return new Date().toISOString();
}

function toList(value) {
  if (value === null || value === undefined || value === '') return [];
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  return String(value)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

// Every write in this file goes through here. A task queue is edited by an
// interactive session, a scheduler and a human, sometimes within seconds of
// each other; a process killed mid-write must not leave a half-written index
// or a truncated task document behind. Rename is atomic within a filesystem,
// and the temp file is deliberately a sibling so it always is one.
function writeFileAtomic(file, text) {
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

// ------------------------------------------------------------------- locking
//
// Serializes the read-modify-write that every command performs. mkdir is
// atomic on every platform we support, which is the whole reason it is the
// lock rather than a pidfile.
//
// Failing to take the lock is never fatal: a queue that cannot be edited is a
// worse outcome than a rare interleaved write, and this plugin is meant to run
// unattended in repos nobody is watching.

function lockPath(dir) {
  return path.join(dir, '.lock');
}

function acquireLock(dir) {
  if (!fs.existsSync(dir)) return null;
  const file = lockPath(dir);
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.mkdirSync(file);
      return file;
    } catch (err) {
      if (err.code !== 'EEXIST') return null;
      let age = 0;
      try {
        age = Date.now() - fs.statSync(file).mtimeMs;
      } catch {
        continue; // it vanished under us; try again
      }
      if (age > LOCK_STALE_MS) {
        try {
          fs.rmSync(file, { recursive: true, force: true });
        } catch {
          /* someone else got there first */
        }
        continue;
      }
      if (Date.now() >= deadline) {
        process.stderr.write(
          `warning: ${path.relative(process.cwd(), file) || file} is held by another process; ` +
            `proceeding anyway\n`,
        );
        return null;
      }
      // Busy-wait deliberately: Atomics.wait is the only synchronous sleep
      // available, and the whole script is synchronous by design.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
}

let HELD_LOCK = null;

function releaseLock() {
  if (!HELD_LOCK) return;
  try {
    fs.rmSync(HELD_LOCK, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
  HELD_LOCK = null;
}

// Commands signal their result with process.exit — `next` exits 3, `validate`
// exits 2, `fail` exits 1 — and process.exit does not run `finally`. The exit
// hook is therefore the only release path that actually covers every command.
process.on('exit', releaseLock);
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => process.exit(130));
}

function withLock(dir, fn) {
  HELD_LOCK = acquireLock(dir);
  try {
    return fn();
  } finally {
    releaseLock();
  }
}

// ------------------------------------------------------------ frontmatter io
//
// A deliberately small YAML subset: flat `key: scalar`, inline `[a, b]` lists,
// and `-` block lists. That covers everything the template writes and every
// hand-written document we are willing to adopt.

function parseScalar(raw) {
  let s = raw.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  // A comment must be ` # ` — whitespace on *both* sides of the hash. Strict
  // YAML only requires whitespace before it, but that reading silently eats
  // the rest of `title: Fix the #1 bug`, and sync would then write the
  // truncation back over the user's document. Losing a title is far worse than
  // failing to strip an unusual comment, and `# ` still covers every comment
  // this project's own documentation writes.
  s = s.replace(/\s+#(\s.*)?$/, '').trim();
  if (s === '' || s === 'null' || s === '~') return null;
  if (s === 'true') return true;
  if (s === 'false') return false;
  return s;
}

function parseInlineList(raw) {
  const open = raw.indexOf('[');
  const close = raw.lastIndexOf(']');
  if (open === -1 || close < open) return [];
  return raw
    .slice(open + 1, close)
    .split(',')
    .map((part) => parseScalar(part))
    .filter((v) => v !== null && v !== '');
}

function parseYamlBlock(lines) {
  const data = {};
  // The text each key was spelled with, so a value that survives the round trip
  // can be written back exactly as the author typed it. See `stringifyFrontmatter`.
  const raw = {};
  let listKey = null;
  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const item = line.match(/^\s*-\s+(.*)$/);
    if (item && listKey) {
      const value = parseScalar(item[1]);
      if (value !== null && value !== '') data[listKey].push(value);
      continue;
    }
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const [, key, rest] = kv;
    const trimmed = rest.trim();
    if (trimmed === '') {
      data[key] = [];
      listKey = key;
      continue;
    }
    listKey = null;
    data[key] = trimmed.startsWith('[') ? parseInlineList(trimmed) : parseScalar(trimmed);
    raw[key] = trimmed;
  }
  return { data, raw };
}

function parseFrontmatter(text) {
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return { data: null, raw: {}, body: text };
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      end = i;
      break;
    }
  }
  if (end === -1) return { data: null, raw: {}, body: text };
  const { data, raw } = parseYamlBlock(lines.slice(1, end));
  return {
    data,
    raw,
    body: lines.slice(end + 1).join('\n').replace(/^\n+/, ''),
  };
}

function formatScalar(value) {
  if (value === null || value === undefined || value === '') return '""';
  const s = String(value);
  if (/^[A-Za-z0-9][A-Za-z0-9 ._/()+-]*$/.test(s) && !/\s$/.test(s)) return s;
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function formatList(values) {
  if (!values || values.length === 0) return '[]';
  return `[${values.map((v) => formatScalar(v)).join(', ')}]`;
}

const FIELD_ORDER = ['id', 'title', 'status', 'priority', 'tags', 'dependsOn', 'created'];

// `'a — b'` and `"a — b"` are the same string, and so are `tags: [ a ]` and
// `tags: [a]`. Re-spelling one as the other leaves every document dirty after a
// sync that changed nothing, which is enough to stop autopilot from
// fast-forwarding. So keep the author's text whenever it parses back to the
// value we are about to write; only a real change re-formats the line.
function preserved(text, value) {
  if (text === undefined) return null;
  const parsed = text.startsWith('[') ? parseInlineList(text) : parseScalar(text);
  if (Array.isArray(value)) {
    const same =
      Array.isArray(parsed) &&
      parsed.length === value.length &&
      parsed.every((v, i) => v === value[i]);
    return same ? text : null;
  }
  if (Array.isArray(parsed)) return null;
  // A missing scalar is written as `""`, and both `null` and `''` mean that.
  const normalize = (v) => (v === null || v === undefined ? '' : String(v));
  return normalize(parsed) === normalize(value) ? text : null;
}

function formatField(key, value, raw) {
  const kept = preserved(raw[key], value);
  if (kept !== null) return `${key}: ${kept}`;
  return `${key}: ${Array.isArray(value) ? formatList(value) : formatScalar(value)}`;
}

function stringifyFrontmatter(meta, extras = {}, raw = {}) {
  const lines = ['---'];
  for (const key of FIELD_ORDER) {
    lines.push(formatField(key, meta[key], raw));
  }
  for (const [key, value] of Object.entries(extras)) {
    if (FIELD_ORDER.includes(key)) continue;
    lines.push(formatField(key, value, raw));
  }
  lines.push('---');
  return lines.join('\n');
}

function writeDocument(file, meta, extras, body, raw = {}) {
  const text = `${stringifyFrontmatter(meta, extras, raw)}\n\n${body.replace(/^\n+/, '')}`;
  writeFileAtomic(file, text.endsWith('\n') ? text : `${text}\n`);
}

// ------------------------------------------------------------------ scanning

function gitRoot(cwd) {
  const result = spawnSync('git', ['rev-parse', '--show-toplevel'], {
    cwd,
    encoding: 'utf8',
    timeout: 5_000,
  });
  return result.status === 0 ? result.stdout.trim() : null;
}

// The queue belongs to the project, not to whichever directory the command was
// typed in. Resolving against the cwd alone means a session started one level
// down — a monorepo package, a `cd` inside a Bash call — quietly starts a
// *second* queue at packages/api/tasks/, which autopilot never sees because it
// anchors on the repository root. Two queues, no error, and the work in the
// wrong one is invisible.
//
// The anchoring is deliberately narrow: only a relative path, only when the cwd
// has no such directory of its own, only onto a root that already has one, and
// never for `init` — which is the one command whose entire job is to make a
// queue *here*, and so the way a monorepo package opts into its own. A command
// run at the root is unchanged, including the git call, which that path skips.
let RESOLVED_DIR = null;

function resolveDir(flags, anchor = true) {
  if (RESOLVED_DIR) return RESOLVED_DIR;
  const requested = flags.dir || process.env.SIMPLE_TASKS_DIR || 'tasks';
  const cwd = process.cwd();
  RESOLVED_DIR = path.resolve(cwd, requested);
  if (!anchor || path.isAbsolute(requested) || fs.existsSync(RESOLVED_DIR)) return RESOLVED_DIR;

  for (const root of [gitRoot(cwd), process.env.CLAUDE_PROJECT_DIR]) {
    if (!root) continue;
    const candidate = path.resolve(root, requested);
    if (candidate !== RESOLVED_DIR && fs.existsSync(candidate)) {
      RESOLVED_DIR = candidate;
      break;
    }
  }
  return RESOLVED_DIR;
}

function indexPath(dir) {
  return path.join(dir, 'index.json');
}

function archiveDir(dir) {
  return path.join(dir, 'archive');
}

// The index is derived, so a corrupt one is a rebuild rather than an error.
// Dying here would take out every command in the repo — including the `sync`
// that would have fixed it — over a file the documents can regenerate.
function readIndex(dir) {
  const file = indexPath(dir);
  if (!fs.existsSync(file)) return { version: INDEX_VERSION, tasks: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object') throw new Error('not an object');
    if (!Array.isArray(parsed.tasks)) parsed.tasks = [];
    return parsed;
  } catch (err) {
    process.stderr.write(
      `warning: ${path.relative(process.cwd(), file) || file} is unreadable (${err.message}) — ` +
        `rebuilding it from the task documents\n`,
    );
    return { version: INDEX_VERSION, tasks: [], corrupt: true };
  }
}

// Everything except the timestamp. Two indexes with the same fingerprint
// describe the same queue, so rewriting the file would change nothing a reader
// cares about.
function indexFingerprint(index) {
  const { generatedAt, corrupt, ...rest } = index;
  return JSON.stringify(rest);
}

// Only writes when the derived queue actually changed.
//
// The alternative — stamping `generatedAt` on every run — meant that asking a
// read-only question (`list`, `next`) left a modified index.json in the user's
// tree. That produced git noise on every query, and it made `merge --ff-only`
// fail for every autopilot task, which is the failure that ends an unattended
// night with nothing merged.
function writeIndex(dir, tasks, known) {
  const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  for (const task of tasks) counts[task.status] = (counts[task.status] || 0) + 1;
  const index = {
    version: INDEX_VERSION,
    generatedAt: now(),
    counts: { ...counts, archived: tasks.filter((t) => t.archived).length, total: tasks.length },
    tasks,
  };

  // `known` is the index the caller already read; re-reading it here would
  // report a corrupt file twice for one command.
  const previous = known || readIndex(dir);
  if (!previous.corrupt && fs.existsSync(indexPath(dir))) {
    if (indexFingerprint(previous) === indexFingerprint(index)) return previous;
  }

  writeFileAtomic(indexPath(dir), `${JSON.stringify(index, null, 2)}\n`);
  return index;
}

function scanDocuments(dir) {
  const documents = [];
  const ignored = [];
  const scan = (sub, archived) => {
    const abs = sub ? path.join(dir, sub) : dir;
    if (!fs.existsSync(abs)) return;
    for (const name of fs.readdirSync(abs).sort()) {
      const full = path.join(abs, name);
      if (!fs.statSync(full).isFile()) continue;
      if (!name.endsWith('.md')) continue;
      const match = name.match(FILE_RE);
      if (!match) {
        ignored.push(path.relative(dir, full));
        continue;
      }
      documents.push({
        file: path.relative(dir, full),
        full,
        name,
        archived,
        number: Number(match[1]),
        slug: match[2],
        id: name.slice(0, -3),
      });
    }
  };
  scan('', false);
  scan('archive', true);
  return { documents, ignored };
}

function firstHeading(body) {
  const match = body.match(/^#\s+(.+)$/m);
  return match ? match[1].trim() : null;
}

function fileDate(file) {
  try {
    const stat = fs.statSync(file);
    const birth = stat.birthtimeMs > 0 ? stat.birthtime : stat.mtime;
    const date = birth && birth.getTime() > 0 ? birth : new Date();
    return date.toISOString().slice(0, 10);
  } catch {
    return today();
  }
}

// Normalize a document's frontmatter, writing it back only when it changed.
// This is how a hand-dropped markdown file gets adopted into the queue.
function normalizeDocument(doc) {
  const text = fs.readFileSync(doc.full, 'utf8');
  const { data, raw, body } = parseFrontmatter(text);
  const meta = data || {};

  const rawTitle = Array.isArray(meta.title) ? meta.title.join(', ') : meta.title;
  const title =
    (rawTitle && String(rawTitle).trim()) ||
    firstHeading(body) ||
    doc.slug.replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase());

  const status = STATUSES.includes(meta.status) ? meta.status : 'pending';
  const priority = PRIORITIES.includes(meta.priority) ? meta.priority : 'P2';
  const tags = toList(meta.tags);
  const dependsOn = toList(meta.dependsOn ?? meta.depends_on ?? meta['depends-on']);
  // birthtime is 0 on filesystems that do not record it, which would date every
  // adopted document to 1970. mtime is always real, and today is always sane.
  const created = (meta.created && String(meta.created).trim()) || fileDate(doc.full);

  const next = { id: doc.id, title, status, priority, tags, dependsOn, created };
  const extras = {};
  for (const [key, value] of Object.entries(meta)) {
    if (FIELD_ORDER.includes(key)) continue;
    if (['depends_on', 'depends-on'].includes(key)) continue;
    extras[key] = value;
  }

  const rewritten = `${stringifyFrontmatter(next, extras, raw)}\n\n${body.replace(/^\n+/, '')}`;
  const normalized = rewritten.endsWith('\n') ? rewritten : `${rewritten}\n`;
  const changed = normalized !== text;
  if (changed) writeFileAtomic(doc.full, normalized);

  return { ...doc, ...next, adopted: data === null, normalized: changed };
}

// --------------------------------------------------------------------- sync

function sync(dir) {
  if (!fs.existsSync(dir)) fail(`${path.relative(process.cwd(), dir) || dir} does not exist — run \`init\` first.`);

  const previous = readIndex(dir);
  const byId = new Map(previous.tasks.map((t) => [t.id, t]));
  const { documents, ignored } = scanDocuments(dir);

  const added = [];
  const updated = [];
  const adopted = [];
  const tasks = [];

  for (const doc of documents) {
    const meta = normalizeDocument(doc);
    const prior = byId.get(meta.id);
    const timestamp = now();

    const task = {
      id: meta.id,
      number: meta.number,
      slug: meta.slug,
      file: meta.file,
      title: meta.title,
      status: meta.status,
      priority: meta.priority,
      tags: meta.tags,
      dependsOn: meta.dependsOn,
      created: meta.created,
      updatedAt: prior?.updatedAt || timestamp,
      completedAt: prior?.completedAt || null,
      archived: meta.archived,
      archivedAt: prior?.archivedAt || null,
    };

    if (!prior) {
      added.push(task);
    } else if (prior.status !== task.status) {
      task.updatedAt = timestamp;
      updated.push({ ...task, from: prior.status });
    }
    if (meta.adopted) adopted.push(task);

    if (task.status === 'completed' && !task.completedAt) task.completedAt = timestamp;
    if (task.status !== 'completed') task.completedAt = null;
    if (task.archived && !task.archivedAt) task.archivedAt = timestamp;
    if (!task.archived) task.archivedAt = null;

    tasks.push(task);
  }

  tasks.sort((a, b) => a.number - b.number);
  const present = new Set(tasks.map((t) => t.id));
  const removed = previous.tasks.filter((t) => !present.has(t.id));

  const index = writeIndex(dir, tasks, previous);
  return {
    index,
    tasks,
    added,
    updated,
    removed,
    adopted,
    ignored,
    corrupt: Boolean(previous.corrupt),
    previousVersion: previous.version,
  };
}

// ------------------------------------------------------------------ ordering

// Dependencies are judged on real status only — never on whether the caller
// asked to skip the dependency.
//
// `--skip` means "do not hand me this task again", not "pretend it failed". A
// loop skips every task it has already attempted, including the ones that
// completed and landed; letting skip mark those unsatisfied would make a
// dependent task unreachable for the rest of the session, so a queue with any
// dependsOn edge could never be drained in one run.
//
// Real status already answers the question correctly in every case: a task that
// completed reads as satisfied, and one that blocked, errored, or finished on a
// branch that did not land is still pending or blocked in the checkout, so its
// dependants correctly stay out of reach.
function dependenciesSatisfied(task, byId) {
  return task.dependsOn.every((dep) => {
    const target = byId.get(dep);
    return target ? SATISFIED.has(target.status) : false;
  });
}

// Priority first, then document number. In-progress work outranks everything
// so a resumed session picks up where it left off rather than starting a
// second task in parallel.
//
// `skip` is how an unattended loop asks "what is next, given that I have
// already tried these and they did not land". Keeping it here rather than in
// the caller means there is exactly one implementation of the queue order.
function pickNext(tasks, skip = new Set()) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const eligible = tasks
    .filter((t) => !t.archived && (t.status === 'pending' || t.status === 'in_progress'))
    .filter((t) => !skip.has(t.id))
    .filter((t) => dependenciesSatisfied(t, byId));

  eligible.sort((a, b) => {
    if ((a.status === 'in_progress') !== (b.status === 'in_progress')) {
      return a.status === 'in_progress' ? -1 : 1;
    }
    const priority = PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority);
    if (priority !== 0) return priority;
    return a.number - b.number;
  });

  return eligible[0] || null;
}

function resolveTask(tasks, ref) {
  const value = String(ref).trim();
  const exact = tasks.find((t) => t.id === value || t.file === value);
  if (exact) return exact;

  if (/^\d+$/.test(value)) {
    const number = Number(value);
    const matches = tasks.filter((t) => t.number === number);
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) fail(`${value} matches ${matches.length} tasks`);
  }

  const partial = tasks.filter((t) => t.id.includes(value) || t.slug.includes(value));
  if (partial.length === 1) return partial[0];
  if (partial.length > 1) {
    fail(`"${value}" is ambiguous — matches ${partial.map((t) => t.id).join(', ')}`);
  }
  return null;
}

// ------------------------------------------------------------------ commands

function out(flags, payload, human) {
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else if (!flags.quiet) {
    process.stdout.write(`${human}\n`);
  }
}

function statusLine(index) {
  const parts = STATUSES.filter((s) => index.counts[s] > 0).map((s) => `${index.counts[s]} ${s}`);
  return `${index.counts.total} task${index.counts.total === 1 ? '' : 's'}${
    parts.length ? ` (${parts.join(', ')})` : ''
  }`;
}

function cmdInit(flags) {
  const dir = resolveDir(flags);
  fs.mkdirSync(archiveDir(dir), { recursive: true });
  const created = !fs.existsSync(indexPath(dir));
  if (created) writeIndex(dir, []);
  const result = sync(dir);
  out(
    flags,
    { dir, created, ...summarize(result) },
    `${path.relative(process.cwd(), dir) || dir}/ ready — ${statusLine(result.index)}`,
  );
}

function summarize(result) {
  return {
    counts: result.index.counts,
    added: result.added.map((t) => t.id),
    updated: result.updated.map((t) => ({ id: t.id, from: t.from, to: t.status })),
    removed: result.removed.map((t) => t.id),
    adopted: result.adopted.map((t) => t.id),
    ignored: result.ignored,
  };
}

function cmdSync(flags) {
  const dir = resolveDir(flags);
  const result = sync(dir);
  const lines = [`${path.relative(process.cwd(), dir) || dir}/ — ${statusLine(result.index)}`];
  for (const task of result.added) lines.push(`  + added    ${task.id} (${task.status})`);
  for (const task of result.updated) {
    lines.push(`  ~ updated  ${task.id} (${task.from} → ${task.status})`);
  }
  for (const task of result.removed) lines.push(`  - removed  ${task.id} (document is gone)`);
  for (const task of result.adopted) {
    lines.push(`  * adopted  ${task.id} (frontmatter written for you)`);
  }
  for (const name of result.ignored) {
    lines.push(`  ? ignored  ${name} (expected NN-slug.md)`);
  }
  if (lines.length === 1) lines.push('  no changes');
  out(flags, summarize(result), lines.join('\n'));
}

function cmdList(flags) {
  const dir = resolveDir(flags);
  const { tasks, index } = sync(dir);
  let visible = flags.all ? tasks : tasks.filter((t) => !t.archived);
  if (flags.status) {
    const wanted = toList(flags.status);
    for (const status of wanted) {
      if (!STATUSES.includes(status)) fail(`unknown status "${status}"`);
    }
    visible = visible.filter((t) => wanted.includes(t.status));
  }

  const lines = visible.map((t) => {
    const flagsText = [
      t.priority,
      t.archived ? 'archived' : null,
      t.dependsOn.length ? `needs ${t.dependsOn.join(',')}` : null,
      t.tags.length ? `#${t.tags.join(' #')}` : null,
    ]
      .filter(Boolean)
      .join(' · ');
    return `  ${t.id.padEnd(34)} ${t.status.padEnd(12)} ${flagsText}`;
  });

  out(
    flags,
    { counts: index.counts, tasks: visible },
    lines.length ? lines.join('\n') : '  no matching tasks',
  );
}

function cmdNext(flags) {
  const dir = resolveDir(flags);
  const { tasks } = sync(dir);
  const skip = new Set(toList(flags.skip));
  const task = pickNext(tasks, skip);
  if (!task) {
    const open = tasks.filter((t) => !t.archived && !SATISFIED.has(t.status) && !skip.has(t.id));
    const reason = open.length
      ? `${open.length} open task(s), but every one is blocked or waiting on an unfinished dependency`
      : skip.size
        ? 'no open tasks beyond the ones already attempted'
        : 'no open tasks';
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ task: null, reason }, null, 2)}\n`);
    } else {
      process.stdout.write(`nothing to do next — ${reason}\n`);
    }
    process.exit(3);
  }
  out(
    flags,
    { task, path: path.join(path.relative(process.cwd(), dir) || dir, task.file) },
    `${task.id} — ${task.title}\n  ${task.priority} · ${task.status} · ${path.join(
      path.relative(process.cwd(), dir) || dir,
      task.file,
    )}`,
  );
}

function cmdNew(flags, positional) {
  const dir = resolveDir(flags);
  if (!fs.existsSync(dir)) fs.mkdirSync(archiveDir(dir), { recursive: true });

  const title = String(flags.title || positional.join(' ')).trim();
  if (!title) fail('a title is required: new --title "Add auth middleware"');

  const priority = flags.priority ? String(flags.priority).toUpperCase() : 'P2';
  if (!PRIORITIES.includes(priority)) fail(`unknown priority "${priority}"`);
  const status = flags.status ? String(flags.status) : 'pending';
  if (!STATUSES.includes(status)) fail(`unknown status "${status}"`);

  const { documents } = scanDocuments(dir);

  // An id that does not exist is never satisfied, so `next` will refuse to hand
  // this task out — forever, silently. An unattended loop reads that as a
  // drained queue and exits 0, which looks exactly like a clean night.
  const dependsOn = toList(flags['depends-on'] ?? flags.dependsOn);
  if (!flags.force) {
    const known = new Set(documents.map((doc) => doc.id));
    const unknown = dependsOn.filter((dep) => !known.has(dep));
    if (unknown.length) {
      const near = [...known].filter((id) =>
        unknown.some((dep) => id.includes(dep) || dep.includes(id)),
      );
      fail(
        `unknown dependency: ${unknown.join(', ')}\n` +
          (near.length ? `  did you mean: ${near.join(', ')}\n` : '') +
          `  a task waiting on an id that does not exist is never eligible.\n` +
          `  pass --force if the dependency is a task you are about to write.`,
      );
    }
  }

  const highest = documents.reduce((max, doc) => Math.max(max, doc.number), 0);
  const number = highest + 1;
  const id = `${String(number).padStart(2, '0')}-${slugify(title)}`;
  const file = path.join(dir, `${id}.md`);
  if (fs.existsSync(file)) fail(`${file} already exists`);

  if (!fs.existsSync(TEMPLATE_PATH)) fail(`template missing at ${TEMPLATE_PATH}`);
  const { body } = parseFrontmatter(fs.readFileSync(TEMPLATE_PATH, 'utf8'));

  writeDocument(
    file,
    {
      id,
      title,
      status,
      priority,
      tags: toList(flags.tags),
      dependsOn,
      created: today(),
    },
    {},
    body.replace(/\{\{TITLE\}\}/g, title),
  );

  const result = sync(dir);
  const relative = path.relative(process.cwd(), file);
  out(
    flags,
    { id, path: relative, title, priority, status, counts: result.index.counts },
    `created ${relative}\n  ${id} · ${priority} · ${status}\n  fill in the body — the template sections are placeholders.`,
  );
}

function cmdSet(flags, positional) {
  const dir = resolveDir(flags);
  const [ref, status] = positional;
  if (!ref || !status) fail('usage: set <id|number> <status>');
  if (!STATUSES.includes(status)) {
    fail(`unknown status "${status}" — expected one of ${STATUSES.join(', ')}`);
  }

  const { tasks } = sync(dir);
  const task = resolveTask(tasks, ref);
  if (!task) fail(`no task matches "${ref}"`);

  const full = path.join(dir, task.file);
  const { data, raw, body } = parseFrontmatter(fs.readFileSync(full, 'utf8'));
  const previous = data.status;
  const extras = Object.fromEntries(
    Object.entries(data).filter(([key]) => !FIELD_ORDER.includes(key)),
  );
  writeDocument(
    full,
    {
      id: data.id,
      title: data.title,
      status,
      priority: data.priority,
      tags: toList(data.tags),
      dependsOn: toList(data.dependsOn),
      created: data.created,
    },
    extras,
    body,
    raw,
  );

  const result = sync(dir);
  const updated = result.tasks.find((t) => t.id === task.id);
  out(
    flags,
    { task: updated, from: previous, to: status, counts: result.index.counts },
    `${task.id}: ${previous} → ${status}`,
  );
}

function cmdClear(flags) {
  const dir = resolveDir(flags);
  const { tasks } = sync(dir);
  const wanted = flags['include-cancelled'] ? ['completed', 'cancelled'] : ['completed'];
  const targets = tasks.filter((t) => !t.archived && wanted.includes(t.status));

  if (targets.length === 0) {
    out(flags, { cleared: [], dryRun: Boolean(flags['dry-run']), mode: flags.delete ? 'delete' : 'archive' },
      `nothing to clear — no ${wanted.join(' or ')} tasks outside the archive`);
    return;
  }

  const verb = flags.delete ? 'delete' : 'archive';
  if (flags['dry-run']) {
    const lines = targets.map((t) => `  would ${verb} ${t.file} (${t.status})`);
    out(
      flags,
      { cleared: targets.map((t) => t.id), dryRun: true, mode: verb },
      `${targets.length} document(s) to ${verb}:\n${lines.join('\n')}`,
    );
    return;
  }

  fs.mkdirSync(archiveDir(dir), { recursive: true });
  for (const task of targets) {
    const from = path.join(dir, task.file);
    if (flags.delete) {
      fs.rmSync(from);
    } else {
      fs.renameSync(from, path.join(archiveDir(dir), path.basename(task.file)));
    }
  }

  const result = sync(dir);
  const lines = targets.map((t) => `  ${verb}d ${t.id}`);
  // The index is derived from the documents, so deleting one drops its entry too.
  // Archiving is the only way to clear the queue and keep the record.
  if (flags.delete) lines.push('  (their index entries are gone too — git history is the record)');
  out(
    flags,
    { cleared: targets.map((t) => t.id), dryRun: false, mode: verb, counts: result.index.counts },
    `${targets.length} document(s) ${verb}d\n${lines.join('\n')}`,
  );
}

function findCycles(tasks) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const state = new Map();
  const cycles = [];

  const visit = (id, trail) => {
    if (state.get(id) === 'done') return;
    if (state.get(id) === 'open') {
      cycles.push([...trail.slice(trail.indexOf(id)), id].join(' → '));
      return;
    }
    state.set(id, 'open');
    for (const dep of byId.get(id)?.dependsOn || []) {
      if (byId.has(dep)) visit(dep, [...trail, id]);
    }
    state.set(id, 'done');
  };

  for (const task of tasks) visit(task.id, []);
  return [...new Set(cycles)];
}

function cmdValidate(flags) {
  const dir = resolveDir(flags);
  const result = sync(dir);
  const { tasks, ignored, removed } = result;
  const problems = [];

  for (const task of removed) {
    problems.push(`index entry ${task.id} had no document (dropped from the index)`);
  }
  for (const name of ignored) {
    problems.push(`${name} is not named NN-slug.md and was skipped`);
  }

  const seenNumbers = new Map();
  for (const task of tasks) {
    const clash = seenNumbers.get(task.number);
    if (clash) problems.push(`duplicate number ${task.number}: ${clash} and ${task.id}`);
    else seenNumbers.set(task.number, task.id);
  }

  const ids = new Set(tasks.map((t) => t.id));
  for (const task of tasks) {
    for (const dep of task.dependsOn) {
      if (!ids.has(dep)) problems.push(`${task.id} depends on unknown task "${dep}"`);
    }
  }
  for (const cycle of findCycles(tasks)) problems.push(`dependency cycle: ${cycle}`);

  if (result.corrupt) problems.push('index.json was unreadable and has been rebuilt');
  const previousVersion = result.previousVersion;
  if (previousVersion && previousVersion !== INDEX_VERSION) {
    problems.push(`index.json is version ${previousVersion}, expected ${INDEX_VERSION}`);
  }

  out(
    flags,
    { ok: problems.length === 0, problems, counts: result.index.counts },
    problems.length
      ? `${problems.length} problem(s):\n${problems.map((p) => `  ! ${p}`).join('\n')}`
      : `ok — ${statusLine(result.index)}, no drift`,
  );
  if (problems.length) process.exit(2);
}

// ---------------------------------------------------------------------- main

const [, , command, ...rest] = process.argv;
const { positional, flags } = parseArgs(rest);

if (!command || command === 'help' || flags.help) {
  process.stdout.write(HELP);
  process.exit(command && command !== 'help' ? 1 : 0);
}

const commands = {
  init: () => cmdInit(flags),
  sync: () => cmdSync(flags),
  list: () => cmdList(flags),
  next: () => cmdNext(flags),
  new: () => cmdNew(flags, positional),
  set: () => cmdSet(flags, positional),
  clear: () => cmdClear(flags),
  validate: () => cmdValidate(flags),
};

if (!commands[command]) fail(`unknown command "${command}"\n\n${HELP}`);

// Every command is a read-modify-write over the same documents and index, so
// they all run under the directory lock — including the read-only ones, which
// still re-derive the index on the way through.
//
// Resolving the directory here rather than inside each command also fixes it
// for the whole process: the lock and the command can never disagree about
// which queue they are working on.
withLock(resolveDir(flags, command !== 'init'), commands[command]);
