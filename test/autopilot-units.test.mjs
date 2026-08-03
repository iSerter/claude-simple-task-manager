// autopilot.mjs — the pure functions.
//
// These four parsers decide whether unattended work lands or is thrown away, so
// each one is tested against the shape it actually meets in the wild: a real
// task document, a real model reply, a real fenced block.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  extractAcceptance,
  templatePlaceholders,
  isPlaceholderCommand,
  parseSentinel,
  sectionOf,
  appendNote,
  resolveDeadline,
  parseJsonLoose,
  parseRateLimit,
  parseResetAt,
  conventionalSubject,
  commitHeader,
  wrapBody,
  buildCommitMessage,
  oneLine,
} from '../scripts/autopilot.mjs';
import { mktemp, rm } from './helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEMPLATE = fs.readFileSync(
  path.join(ROOT, 'skills', 'simple-tasks-management', 'templates', 'task.md'),
  'utf8',
);

describe('extractAcceptance', () => {
  const wrap = (section) => `# T\n\n## Steps\n\n1. do it\n\n## Acceptance\n\n${section}\n\n## Notes\n\nnone\n`;

  test('takes the fenced shell command', () => {
    assert.equal(extractAcceptance(wrap('```sh\nnpm test\n```')), 'npm test');
  });

  test('accepts bash, shell, zsh, console and an unlabelled fence', () => {
    for (const lang of ['bash', 'shell', 'zsh', 'console', '']) {
      assert.equal(extractAcceptance(wrap('```' + lang + '\nnpm test\n```')), 'npm test', lang);
    }
  });

  test('keeps a multi-line command', () => {
    assert.equal(extractAcceptance(wrap('```sh\nnpm ci\nnpm test\n```')), 'npm ci\nnpm test');
  });

  test('skips a non-shell fence and takes the shell one after it', () => {
    const section = '```json\n{"not": "a command"}\n```\n\n```sh\nnpm test\n```';
    assert.equal(extractAcceptance(wrap(section)), 'npm test');
  });

  test('ignores prose and bullet assertions above the fence', () => {
    const section = 'Anyone can check this:\n\n- the endpoint returns 200\n\n```sh\ncurl -f localhost\n```';
    assert.equal(extractAcceptance(wrap(section)), 'curl -f localhost');
  });

  test('returns null when there is no Acceptance section', () => {
    assert.equal(extractAcceptance('# T\n\n## Steps\n\n1. do it\n'), null);
  });

  test('returns null for an empty fence', () => {
    assert.equal(extractAcceptance(wrap('```sh\n```')), null);
  });

  test('returns null for an unterminated fence rather than running the rest of the file', () => {
    assert.equal(extractAcceptance('## Acceptance\n\n```sh\nnpm test\n\n## Notes\n'), null);
  });

  test('stops at the next same-level heading', () => {
    const text = '## Acceptance\n\nnothing runnable\n\n## Notes\n\n```sh\nrm -rf /\n```\n';
    assert.equal(extractAcceptance(text), null, 'a fence under Notes is not acceptance');
  });

  test('does not reach into a deeper subsection of the next section', () => {
    const text = '## Acceptance\n\n```sh\nnpm test\n```\n\n## Notes\n\n```sh\nwrong\n```\n';
    assert.equal(extractAcceptance(text), 'npm test');
  });

  test('the shipped template yields only a placeholder', () => {
    const command = extractAcceptance(TEMPLATE);
    assert.ok(command, 'the template does have a fenced block');
    assert.ok(isPlaceholderCommand(command), 'and it is recognised as unwritten');
  });
});

describe('isPlaceholderCommand', () => {
  test('recognises a whole-value brace span', () => {
    assert.equal(isPlaceholderCommand('{the exact command to run}'), true);
    assert.equal(isPlaceholderCommand('  {fill me in}  '), true);
  });

  test('leaves a real command alone even when it contains braces', () => {
    for (const command of [
      'npm test',
      'node -e "console.log({a:1})"',
      'awk \'{print $1}\' file',
      'test ${FOO:-x} = x',
      'jq \'{name}\' out.json',
    ]) {
      assert.equal(isPlaceholderCommand(command), false, command);
    }
  });
});

describe('templatePlaceholders', () => {
  test('fires on the shipped template', () => {
    assert.ok(templatePlaceholders(TEMPLATE).length > 0);
  });

  test('does not fire on a written task', () => {
    const written = `# Add auth\n\n## Problem\n\nRequests are unauthenticated.\n\n## Acceptance\n\n\`\`\`sh\nnpm test\n\`\`\`\n`;
    assert.deepEqual(templatePlaceholders(written), []);
  });

  test('ignores braces inside code fences and inline code', () => {
    const text = '# T\n\n```js\nconst x = {alpha: "a long enough literal"};\n```\n\nand `{another long inline one}` here.\n';
    assert.deepEqual(templatePlaceholders(text), []);
  });

  test('ignores shell interpolation', () => {
    assert.deepEqual(templatePlaceholders('Run it against ${SOME_LONG_VARIABLE_NAME} first.'), []);
  });

  test('ignores a short brace span', () => {
    assert.deepEqual(templatePlaceholders('Set {x} to true.'), []);
  });

  test('reports at most three, de-duplicated', () => {
    const text = Array.from({ length: 9 }, (_, i) => `{placeholder number ${i} goes here}`).join('\n');
    assert.equal(templatePlaceholders(text).length, 3);
  });
});

describe('parseSentinel', () => {
  test('reads completed and blocked', () => {
    assert.deepEqual(parseSentinel('AUTOPILOT_RESULT: completed — did it'), {
      status: 'completed',
      reason: 'did it',
    });
    assert.equal(parseSentinel('AUTOPILOT_RESULT: blocked — no tests').status, 'blocked');
  });

  test('takes the last line when the model restates itself', () => {
    const text = 'AUTOPILOT_RESULT: blocked — first thought\n\nActually:\n\nAUTOPILOT_RESULT: completed — done';
    assert.equal(parseSentinel(text).status, 'completed');
  });

  test('accepts a colon or a hyphen as the separator', () => {
    assert.equal(parseSentinel('AUTOPILOT_RESULT: completed: fine').reason, 'fine');
    assert.equal(parseSentinel('AUTOPILOT_RESULT: completed - fine').reason, 'fine');
  });

  test('is case-insensitive on the status', () => {
    assert.equal(parseSentinel('AUTOPILOT_RESULT: COMPLETED — done').status, 'completed');
  });

  // The default must be blocked. Reading a missing or unparseable result as
  // "completed" would commit unverified work and mark the task done.
  test('defaults to blocked when the line is missing', () => {
    assert.equal(parseSentinel('I finished the task successfully!').status, 'blocked');
  });

  test('defaults to blocked on empty output', () => {
    assert.equal(parseSentinel('').status, 'blocked');
    assert.equal(parseSentinel(null).status, 'blocked');
    assert.equal(parseSentinel(undefined).status, 'blocked');
  });

  test('survives a missing reason', () => {
    assert.equal(parseSentinel('AUTOPILOT_RESULT: completed').reason, 'no reason given');
  });
});

describe('sectionOf and appendNote', () => {
  test('finds a section at any heading level', () => {
    assert.ok(sectionOf('### Notes\n\nx\n', 'Notes'));
    assert.ok(sectionOf('# Notes\n\nx\n', 'Notes'));
    assert.equal(sectionOf('# Other\n\nx\n', 'Notes'), null);
  });

  test('appends into an existing Notes section', () => {
    const dir = mktemp();
    const file = path.join(dir, 't.md');
    fs.writeFileSync(file, '# T\n\n## Steps\n\n1. x\n\n## Notes\n\nExisting note.\n');
    appendNote(file, 'the blocker');
    const text = fs.readFileSync(file, 'utf8');
    assert.match(text, /Existing note\./);
    assert.match(text, /the blocker/);
    assert.equal(text.match(/## Notes/g).length, 1, 'no second Notes heading');
    rm(dir);
  });

  test('creates a Notes section when there is none', () => {
    const dir = mktemp();
    const file = path.join(dir, 't.md');
    fs.writeFileSync(file, '# T\n\n## Steps\n\n1. x\n');
    appendNote(file, 'the blocker');
    const text = fs.readFileSync(file, 'utf8');
    assert.match(text, /## Notes/);
    assert.match(text, /the blocker/);
    rm(dir);
  });

  test('keeps content that follows Notes', () => {
    const dir = mktemp();
    const file = path.join(dir, 't.md');
    fs.writeFileSync(file, '# T\n\n## Notes\n\nfirst\n\n## Appendix\n\nkeep me\n');
    appendNote(file, 'the blocker');
    const text = fs.readFileSync(file, 'utf8');
    assert.match(text, /## Appendix/);
    assert.match(text, /keep me/);
    assert.ok(text.indexOf('the blocker') < text.indexOf('## Appendix'), 'appended into Notes');
    rm(dir);
  });

  test('two blockers both survive', () => {
    const dir = mktemp();
    const file = path.join(dir, 't.md');
    fs.writeFileSync(file, '# T\n\n## Notes\n\n');
    appendNote(file, 'first blocker');
    appendNote(file, 'second blocker');
    const text = fs.readFileSync(file, 'utf8');
    assert.match(text, /first blocker/);
    assert.match(text, /second blocker/);
    rm(dir);
  });
});

describe('resolveDeadline', () => {
  test('returns null with no bound', () => {
    assert.equal(resolveDeadline({}), null);
  });

  test('--until resolves to the next occurrence, always in the future', () => {
    for (const time of ['00:00', '07:30', '12:00', '23:59']) {
      const at = resolveDeadline({ until: time });
      assert.ok(at > Date.now(), `${time} is in the future`);
      assert.ok(at - Date.now() <= 24 * 3600 * 1000 + 1000, `${time} is within a day`);
    }
  });

  test('--max-hours is now plus the hours', () => {
    const at = resolveDeadline({ 'max-hours': '2' });
    const expected = Date.now() + 2 * 3600 * 1000;
    assert.ok(Math.abs(at - expected) < 5000);
  });

  test('the tighter of the two wins', () => {
    const at = resolveDeadline({ 'max-hours': '0.05', until: '23:59' });
    assert.ok(at - Date.now() < 10 * 60 * 1000);
  });
});

describe('parseJsonLoose', () => {
  test('parses a clean object', () => {
    assert.deepEqual(parseJsonLoose('{"a":1}'), { a: 1 });
  });

  test('survives a warning line ahead of the payload', () => {
    assert.deepEqual(parseJsonLoose('warning: something\n{"a":1}'), { a: 1 });
  });

  test('returns null on nothing usable', () => {
    assert.equal(parseJsonLoose(''), null);
    assert.equal(parseJsonLoose('not json at all'), null);
  });
});

describe('parseRateLimit', () => {
  test('recognises the CLI wording for each window', () => {
    for (const [text, label] of [
      ["You've hit your session limit", 'session limit'],
      ["You've hit your weekly limit · resets Thursday", 'weekly limit'],
      ["You've hit your Opus limit", 'Opus limit'],
      ["You've hit your usage credit limit", 'usage credit limit'],
      // Says a limit was hit but not which one, so it keeps the generic label.
      ['Claude AI usage limit reached', 'usage limit'],
      ['{"type":"rate_limit_error","message":"..."}', 'usage limit'],
    ]) {
      const hit = parseRateLimit(text);
      assert.ok(hit, `not detected: ${text}`);
      assert.equal(hit.label, label);
    }
  });

  // The expensive false positive: a task *about* rate limiting, whose summary
  // says so. Waiting five hours on that is worse than the bug being fixed.
  test('ordinary prose about rate limits is not a rate limit', () => {
    assert.equal(parseRateLimit('added a rate limiter to the login route; 429s are now returned'), null);
    assert.equal(parseRateLimit('AUTOPILOT_RESULT: completed — the API is rate limited per IP'), null);
    assert.equal(parseRateLimit('all 281 tests pass'), null);
    assert.equal(parseRateLimit(''), null);
  });
});

describe('parseResetAt', () => {
  const NOW = Date.UTC(2026, 7, 3, 12, 0, 0);

  test('reads the legacy pipe-delimited epoch', () => {
    const at = parseResetAt(`Claude AI usage limit reached|${Math.round(NOW / 1000) + 3600}`, NOW);
    assert.equal(at, Math.round(NOW / 1000) + 3600);
  });

  test('reads a labelled epoch, in seconds or milliseconds', () => {
    assert.equal(parseResetAt(`"resets_at": ${Math.round(NOW / 1000) + 60}`, NOW), Math.round(NOW / 1000) + 60);
    assert.equal(parseResetAt(`anthropic-ratelimit-unified-reset: ${NOW + 60000}`, NOW), Math.round(NOW / 1000) + 60);
  });

  test('ignores a reset that has already passed', () => {
    assert.equal(parseResetAt(`usage limit reached|${Math.round(NOW / 1000) - 3600}`, NOW), null);
  });

  test('reads a relative duration', () => {
    assert.equal(parseResetAt('resets in 45 minutes', NOW), Math.round(NOW / 1000) + 45 * 60);
    assert.equal(parseResetAt('resets in 2 hours', NOW), Math.round(NOW / 1000) + 2 * 3600);
  });

  test('reads a wall-clock time as the next occurrence of it', () => {
    const at = parseResetAt('resets 3pm', NOW);
    assert.ok(at > NOW / 1000, 'always in the future');
    assert.ok(at - NOW / 1000 <= 24 * 3600, 'and within a day');
    assert.equal(new Date(at * 1000).getHours(), 15);
  });

  test('says so when there is no reset time to read', () => {
    assert.equal(parseResetAt("You've hit your session limit", NOW), null);
  });
});

describe('commit messages', () => {
  test('the number prefix in a title becomes the scope, not the subject', () => {
    assert.equal(
      conventionalSubject("67 — Retry the results email instead of stranding the lead in 'pending'"),
      "retry the results email instead of stranding the lead in 'pending'",
    );
  });

  test('an identifier keeps its case; an ordinary word does not', () => {
    assert.equal(conventionalSubject('NurtureCron should retry'), 'NurtureCron should retry');
    assert.equal(conventionalSubject('API returns 400'), 'API returns 400');
    assert.equal(conventionalSubject('Stop 400ing the quiz'), 'stop 400ing the quiz');
  });

  test('a trailing full stop is dropped — commitlint rejects it', () => {
    assert.equal(conventionalSubject('do the thing.'), 'do the thing');
  });

  test('the header is truncated at a word boundary, under the limit', () => {
    const subject = conventionalSubject(
      '69 — Fail loudly when a rotated refresh token never reaches SecureStore and the session dies silently',
    );
    const header = commitHeader('chore', 'task-69', subject, 100);
    assert.ok(header.length <= 100, `${header.length} chars: ${header}`);
    assert.match(header, /^chore\(task-69\): fail loudly when a rotated refresh token/);
    assert.doesNotMatch(header, / $/);
  });

  test('body lines are wrapped, and an unbreakable token is left alone', () => {
    const wrapped = wrapBody(`${'word '.repeat(60)}\n\nhttps://example.com/${'x'.repeat(120)}`, 100);
    const lines = wrapped.split('\n');
    assert.ok(lines.filter((l) => !l.startsWith('https://')).every((l) => l.length <= 100));
    assert.ok(lines.some((l) => l.startsWith('https://') && l.length > 100), 'the URL is not broken');
    assert.ok(wrapped.includes('\n\n'), 'blank lines survive');
  });

  test('the whole message satisfies the rules that rejected the old one', () => {
    const message = buildCommitMessage(
      { id: '67-retry-leads-stranded-in-pending', number: 67, title: "67 — Retry the results email instead of stranding the lead in 'pending'" },
      `${'a long sentence about what landed '.repeat(8)}\n\nVerified: model-only — no runnable Acceptance block`,
      'sonnet',
      { type: 'chore', width: 100 },
    );
    const lines = message.split('\n');
    assert.match(lines[0], /^chore\(task-67\): .+[^.]$/, 'type, scope, subject, no full stop');
    assert.ok(lines[0].length <= 100, 'header within 100');
    assert.equal(lines[1], '', 'blank line after the header');
    assert.ok(lines.every((l) => l.length <= 100), 'every line within 100');
    assert.match(message, /^Task: 67-retry-leads-stranded-in-pending$/m, 'the id survives in the body');
    assert.match(message, /Implemented by simple-task-manager autopilot \(sonnet\)\./);
    assert.match(message, /Co-Authored-By: Claude <noreply@anthropic\.com>$/);
  });

  test('a task with no number still gets a scope', () => {
    const message = buildCommitMessage({ id: 'some-task', title: 'Do it' }, 'done', null);
    assert.match(message.split('\n')[0], /^chore\(some-task\): do it$/);
  });
});

describe('oneLine', () => {
  // Hook output is the reason this exists: lint-staged alone contributes a
  // dozen progress lines to a rejected commit, and they used to be pasted
  // straight into the next commit body and the digest.
  test('collapses multi-line hook output', () => {
    assert.equal(oneLine('[STARTED] one\n[COMPLETED] one\n\nhusky - failed'), '[STARTED] one [COMPLETED] one husky - failed');
  });

  test('truncates rather than growing without bound', () => {
    const out = oneLine('x '.repeat(400), 50);
    assert.equal(out.length, 50);
    assert.ok(out.endsWith('…'));
  });
});
