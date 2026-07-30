#!/usr/bin/env node
// simple-task-manager — task index engine.
//
// Task documents are the source of truth; index.json is derived from their
// frontmatter by `sync`. Delete the index and re-sync to rebuild it.
//
// Zero dependencies, Node >= 18.

import fs from 'node:fs';
import path from 'node:path';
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
]);

const HELP = `simple-task-manager — markdown task queue

usage: node tasks.mjs <command> [args] [--dir tasks] [--json]

commands:
  init                                  create <dir>/, <dir>/archive/ and an empty index
  sync                                  rebuild index.json from the task documents
  list [--status s] [--all]             list tasks (archived hidden unless --all)
  next                                  the task to work on next (exit 3 if none)
  new --title "..." [--priority P1]     create the next numbered task document
      [--tags a,b] [--depends-on id,id]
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
  s = s.replace(/\s+#.*$/, '').trim();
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
  }
  return data;
}

function parseFrontmatter(text) {
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return { data: null, body: text };
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      end = i;
      break;
    }
  }
  if (end === -1) return { data: null, body: text };
  return {
    data: parseYamlBlock(lines.slice(1, end)),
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

function stringifyFrontmatter(meta, extras = {}) {
  const lines = ['---'];
  for (const key of FIELD_ORDER) {
    const value = meta[key];
    lines.push(`${key}: ${Array.isArray(value) ? formatList(value) : formatScalar(value)}`);
  }
  for (const [key, value] of Object.entries(extras)) {
    if (FIELD_ORDER.includes(key)) continue;
    lines.push(`${key}: ${Array.isArray(value) ? formatList(value) : formatScalar(value)}`);
  }
  lines.push('---');
  return lines.join('\n');
}

function writeDocument(file, meta, extras, body) {
  const text = `${stringifyFrontmatter(meta, extras)}\n\n${body.replace(/^\n+/, '')}`;
  fs.writeFileSync(file, text.endsWith('\n') ? text : `${text}\n`);
}

// ------------------------------------------------------------------ scanning

function resolveDir(flags) {
  const dir = flags.dir || process.env.SIMPLE_TASKS_DIR || 'tasks';
  return path.resolve(process.cwd(), dir);
}

function indexPath(dir) {
  return path.join(dir, 'index.json');
}

function archiveDir(dir) {
  return path.join(dir, 'archive');
}

function readIndex(dir) {
  const file = indexPath(dir);
  if (!fs.existsSync(file)) return { version: INDEX_VERSION, tasks: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(parsed.tasks)) parsed.tasks = [];
    return parsed;
  } catch (err) {
    fail(`${file} is not valid JSON (${err.message}). Delete it and re-run sync to rebuild.`);
  }
}

function writeIndex(dir, tasks) {
  const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  for (const task of tasks) counts[task.status] = (counts[task.status] || 0) + 1;
  const index = {
    version: INDEX_VERSION,
    generatedAt: now(),
    counts: { ...counts, archived: tasks.filter((t) => t.archived).length, total: tasks.length },
    tasks,
  };
  fs.writeFileSync(indexPath(dir), `${JSON.stringify(index, null, 2)}\n`);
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

// Normalize a document's frontmatter, writing it back only when it changed.
// This is how a hand-dropped markdown file gets adopted into the queue.
function normalizeDocument(doc) {
  const text = fs.readFileSync(doc.full, 'utf8');
  const { data, body } = parseFrontmatter(text);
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
  const created =
    (meta.created && String(meta.created).trim()) ||
    fs.statSync(doc.full).birthtime.toISOString().slice(0, 10);

  const next = { id: doc.id, title, status, priority, tags, dependsOn, created };
  const extras = {};
  for (const [key, value] of Object.entries(meta)) {
    if (FIELD_ORDER.includes(key)) continue;
    if (['depends_on', 'depends-on'].includes(key)) continue;
    extras[key] = value;
  }

  const rewritten = `${stringifyFrontmatter(next, extras)}\n\n${body.replace(/^\n+/, '')}`;
  const normalized = rewritten.endsWith('\n') ? rewritten : `${rewritten}\n`;
  const changed = normalized !== text;
  if (changed) fs.writeFileSync(doc.full, normalized);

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

  const index = writeIndex(dir, tasks);
  return { index, tasks, added, updated, removed, adopted, ignored };
}

// ------------------------------------------------------------------ ordering

function dependenciesSatisfied(task, byId) {
  return task.dependsOn.every((dep) => {
    const target = byId.get(dep);
    return target ? SATISFIED.has(target.status) : false;
  });
}

// Priority first, then document number. In-progress work outranks everything
// so a resumed session picks up where it left off rather than starting a
// second task in parallel.
function pickNext(tasks) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const eligible = tasks
    .filter((t) => !t.archived && (t.status === 'pending' || t.status === 'in_progress'))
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
  const task = pickNext(tasks);
  if (!task) {
    const open = tasks.filter((t) => !t.archived && !SATISFIED.has(t.status));
    const reason = open.length
      ? `${open.length} open task(s), but every one is blocked or waiting on an unfinished dependency`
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
      dependsOn: toList(flags['depends-on'] ?? flags.dependsOn),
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
  const { data, body } = parseFrontmatter(fs.readFileSync(full, 'utf8'));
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
  const before = readIndex(dir);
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

  const staleIndex = before.version && before.version !== INDEX_VERSION;
  if (staleIndex) problems.push(`index.json is version ${before.version}, expected ${INDEX_VERSION}`);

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
commands[command]();
