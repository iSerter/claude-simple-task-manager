#!/usr/bin/env node
// Structural checks on the plugin itself.
//
// The failure this exists to catch: a renamed or moved script leaves every
// `${CLAUDE_PLUGIN_ROOT}/scripts/...` reference in the commands and skills
// pointing at nothing. Claude Code does not validate those paths, so the break
// is invisible until a user runs the command — in whichever repo they happened
// to install the plugin into. Nothing else in the test suite covers it, because
// the markdown is never executed.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const problems = [];

function fail(message) {
  problems.push(message);
}

function walk(dir, filter) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (fs.statSync(full).isDirectory()) out.push(...walk(full, filter));
    else if (filter(name)) out.push(full);
  }
  return out;
}

const markdown = [
  ...walk(path.join(ROOT, 'commands'), (n) => n.endsWith('.md')),
  ...walk(path.join(ROOT, 'skills'), (n) => n.endsWith('.md')),
  ...walk(path.join(ROOT, 'prompts'), (n) => n.endsWith('.md')),
];

// ---- every ${CLAUDE_PLUGIN_ROOT} path must resolve
const PLUGIN_PATH = /\$\{CLAUDE_PLUGIN_ROOT\}\/([A-Za-z0-9._/-]+)/g;
for (const file of markdown) {
  const text = fs.readFileSync(file, 'utf8');
  for (const match of text.matchAll(PLUGIN_PATH)) {
    const target = path.join(ROOT, match[1]);
    if (!fs.existsSync(target)) {
      fail(`${path.relative(ROOT, file)}: \${CLAUDE_PLUGIN_ROOT}/${match[1]} does not exist`);
    }
  }
}

// ---- commands must have the frontmatter Claude Code reads
for (const file of walk(path.join(ROOT, 'commands'), (n) => n.endsWith('.md'))) {
  const text = fs.readFileSync(file, 'utf8');
  if (!text.startsWith('---\n')) {
    fail(`${path.relative(ROOT, file)}: missing frontmatter`);
    continue;
  }
  const end = text.indexOf('\n---', 4);
  const front = text.slice(4, end === -1 ? undefined : end);
  if (!/^description:\s*\S/m.test(front)) {
    fail(`${path.relative(ROOT, file)}: frontmatter has no description`);
  }
}

// ---- skills must declare name and description, and the name must match the dir
for (const dir of fs.existsSync(path.join(ROOT, 'skills'))
  ? fs.readdirSync(path.join(ROOT, 'skills'))
  : []) {
  const file = path.join(ROOT, 'skills', dir, 'SKILL.md');
  if (!fs.existsSync(file)) {
    fail(`skills/${dir}: no SKILL.md`);
    continue;
  }
  const text = fs.readFileSync(file, 'utf8');
  const name = text.match(/^name:\s*(\S+)/m);
  if (!name) fail(`skills/${dir}/SKILL.md: no name`);
  else if (name[1] !== dir) fail(`skills/${dir}/SKILL.md: name "${name[1]}" does not match the directory`);
  if (!/^description:\s*\S/m.test(text)) fail(`skills/${dir}/SKILL.md: no description`);
}

// ---- the scripts must at least parse, and every documented subcommand exist
for (const script of ['scripts/tasks.mjs', 'scripts/autopilot.mjs']) {
  const full = path.join(ROOT, script);
  if (!fs.existsSync(full)) {
    fail(`${script} is missing`);
    continue;
  }
  const text = fs.readFileSync(full, 'utf8');
  if (!text.startsWith('#!/usr/bin/env node')) fail(`${script}: no shebang`);
}

// Commands referenced in the markdown must be dispatchable by the script that
// is supposed to answer them.
const dispatch = {
  'scripts/tasks.mjs': new Set(
    [...fs.readFileSync(path.join(ROOT, 'scripts/tasks.mjs'), 'utf8').matchAll(
      /^\s{2}([a-z-]+): \(\) =>/gm,
    )].map((m) => m[1]),
  ),
  'scripts/autopilot.mjs': new Set(
    [...fs.readFileSync(path.join(ROOT, 'scripts/autopilot.mjs'), 'utf8').matchAll(
      /^\s{4}'?([a-z-]+)'?: \(\) =>/gm,
    )].map((m) => m[1]),
  ),
};

const INVOCATION = /\$\{CLAUDE_PLUGIN_ROOT\}\/(scripts\/[a-z-]+\.mjs)\s+([a-z-]+)/g;
for (const file of markdown) {
  const text = fs.readFileSync(file, 'utf8');
  for (const match of text.matchAll(INVOCATION)) {
    const [, script, subcommand] = match;
    const known = dispatch[script];
    if (known && known.size && !known.has(subcommand)) {
      fail(`${path.relative(ROOT, file)}: ${script} has no "${subcommand}" command`);
    }
  }
}

// ---- plugin manifests must be valid and agree with each other
const pluginFile = path.join(ROOT, '.claude-plugin', 'plugin.json');
const marketFile = path.join(ROOT, '.claude-plugin', 'marketplace.json');
let plugin = null;
try {
  plugin = JSON.parse(fs.readFileSync(pluginFile, 'utf8'));
} catch (err) {
  fail(`.claude-plugin/plugin.json: ${err.message}`);
}
if (plugin) {
  for (const key of ['name', 'version', 'description']) {
    if (!plugin[key]) fail(`.claude-plugin/plugin.json: missing ${key}`);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  if (plugin.version !== pkg.version) {
    fail(`plugin.json version ${plugin.version} does not match package.json ${pkg.version}`);
  }
}
if (fs.existsSync(marketFile)) {
  try {
    const market = JSON.parse(fs.readFileSync(marketFile, 'utf8'));
    if (plugin && !market.plugins?.some((p) => p.name === plugin.name)) {
      fail(`marketplace.json does not list the plugin "${plugin.name}"`);
    }
  } catch (err) {
    fail(`.claude-plugin/marketplace.json: ${err.message}`);
  }
}

// ---- hooks, if shipped, must be valid JSON and point at real files
const hooksFile = path.join(ROOT, 'hooks', 'hooks.json');
if (fs.existsSync(hooksFile)) {
  try {
    const hooks = JSON.parse(fs.readFileSync(hooksFile, 'utf8'));
    const text = JSON.stringify(hooks);
    for (const match of text.matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/([A-Za-z0-9._/-]+)/g)) {
      if (!fs.existsSync(path.join(ROOT, match[1]))) {
        fail(`hooks/hooks.json: ${match[1]} does not exist`);
      }
    }
  } catch (err) {
    fail(`hooks/hooks.json: ${err.message}`);
  }
}

// ---- documentation links to files in the repo must resolve
const docs = [...walk(path.join(ROOT, 'docs'), (n) => n.endsWith('.md')), path.join(ROOT, 'README.md')];
for (const file of docs) {
  if (!fs.existsSync(file)) continue;
  const text = fs.readFileSync(file, 'utf8');
  for (const match of text.matchAll(/\]\((?!https?:|#|mailto:)([^)#\s]+)/g)) {
    const target = path.resolve(path.dirname(file), match[1]);
    if (!fs.existsSync(target)) {
      fail(`${path.relative(ROOT, file)}: link to ${match[1]} does not resolve`);
    }
  }
}

if (problems.length) {
  process.stderr.write(`plugin lint: ${problems.length} problem(s)\n`);
  for (const problem of problems) process.stderr.write(`  ! ${problem}\n`);
  process.exit(1);
}
process.stdout.write('plugin lint: ok\n');
