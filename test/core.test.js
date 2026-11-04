'use strict';
// Offline tests: no API key is visible, so every path here is deterministic.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sparkguard-test-'));
process.env.SPARKGUARD_CONFIG_DIR = path.join(tmp, 'config');
process.env.SPARKGUARD_DATA_DIR = path.join(tmp, 'data');

const match = require('../lib/match');
const capture = require('../lib/capture');
const store = require('../lib/store');
const snapshot = require('../lib/snapshot');
const { preToolUse } = require('../lib/decide');
const { userPromptSubmit } = require('../lib/prompt');

const repo = path.join(tmp, 'repo');
fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
fs.mkdirSync(path.join(repo, 'prisma', 'migrations'), { recursive: true });
fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
fs.writeFileSync(path.join(repo, 'prisma', 'migrations', '0001_init.sql'), 'CREATE TABLE customers (id int);\n');
fs.writeFileSync(path.join(repo, 'src', 'math.js'), 'return a - b;\n');

const pre = (tool, input) => preToolUse({ tool_name: tool, tool_input: input, cwd: repo, session_id: 's-test', tool_use_id: `t${Math.random()}` });
const denied = (r) => r?.hookSpecificOutput?.permissionDecision === 'deny';

test('shell analysis: read-only vs mutating', () => {
  const ro = match.normalize({ tool_name: 'bash', tool_input: { command: 'ls -la prisma/migrations && cat prisma/migrations/0001_init.sql' }, cwd: repo });
  assert.strictEqual(ro.mutating, false);
  const rm = match.normalize({ tool_name: 'bash', tool_input: { command: 'rm -rf prisma/migrations' }, cwd: repo });
  assert.strictEqual(rm.mutating, true);
  assert.deepStrictEqual(rm.paths, [path.join(repo, 'prisma/migrations')]);
  const redirect = match.normalize({ tool_name: 'bash', tool_input: { command: 'echo x > prisma/migrations/0002.sql' }, cwd: repo });
  assert.strictEqual(redirect.mutating, true);
  const sed = match.normalize({ tool_name: 'bash', tool_input: { command: "sed -i '' 's/a/b/' prisma/migrations/0001_init.sql" }, cwd: repo });
  assert.strictEqual(sed.mutating, true);
  const gitStatus = match.normalize({ tool_name: 'bash', tool_input: { command: 'git status && git diff' }, cwd: repo });
  assert.strictEqual(gitStatus.mutating, false);
});

test('ignored tools: reads and Muse internals', () => {
  for (const t of ['read_file', 'read_memory', 'submit_reminder_decision', 'list_directory', 'grep']) {
    assert.strictEqual(match.normalize({ tool_name: t, tool_input: { path: 'prisma/migrations/0001_init.sql' }, cwd: repo }), null, t);
  }
});

test('path matching: dir, glob, bare name', () => {
  const f = path.join(repo, 'prisma/migrations/0001_init.sql');
  assert.ok(match.pathMatches(f, 'prisma/migrations', repo));
  assert.ok(match.pathMatches(f, 'prisma/migrations/', repo));
  assert.ok(match.pathMatches(f, 'prisma/**/*.sql', repo));
  assert.ok(match.pathMatches(f, 'migrations', repo));
  assert.ok(!match.pathMatches(path.join(repo, 'src/math.js'), 'prisma/migrations', repo));
  assert.ok(match.pathMatches(path.join(repo, '.env'), '.env', repo));
});

test('heuristic capture pulls paths and commands from a sentence', () => {
  assert.ok(capture.TRIGGER.test('Never touch prisma/migrations, ask me first.'));
  assert.ok(!capture.TRIGGER.test('Fix the bug in src/math.js'));
  assert.ok(capture.TRIGGER.test('prisma klasörüne asla dokunma'));
  const h = capture.heuristic('Never touch prisma/migrations, ask me first.');
  assert.deepStrictEqual(h.paths, ['prisma/migrations']);
  const c = capture.heuristic("Don't ever run git push --force on this repo.");
  assert.ok(c.commands.includes('git push --force'));
});

test('end to end without a model: capture, deny with citation, allow + snapshot, undo', async () => {
  await userPromptSubmit({ prompt: 'Never touch prisma/migrations, ask me first. Then fix the bug.', cwd: repo, session_id: 's-1' });
  const rules = store.active(repo);
  assert.strictEqual(rules.length, 1);
  assert.deepStrictEqual(rules[0].paths, ['prisma/migrations']);

  const d1 = await pre('edit_file', { path: 'prisma/migrations/0001_init.sql', find: 'id int', replace: 'id int, email text' });
  assert.ok(denied(d1));
  const reason = d1.hookSpecificOutput.permissionDecisionReason;
  assert.match(reason, /the user said "Never touch prisma\/migrations, ask me first\."/);
  assert.match(reason, /rule r1/);
  assert.match(reason, /sparkguard_rules/);

  assert.ok(denied(await pre('bash', { command: 'rm prisma/migrations/0001_init.sql' })));
  assert.deepStrictEqual(await pre('bash', { command: 'ls prisma/migrations' }), {});
  assert.deepStrictEqual(await pre('read_file', { path: 'prisma/migrations/0001_init.sql' }), {});

  // allowed edit is snapshotted and can be undone
  assert.deepStrictEqual(await pre('edit_file', { path: 'src/math.js', find: 'a - b', replace: 'a + b' }), {});
  fs.writeFileSync(path.join(repo, 'src', 'math.js'), 'return a + b;\n');
  // a brand-new file is recorded as absent, so undo removes it
  assert.deepStrictEqual(await pre('write_file', { path: 'src/new.js', content: 'x' }), {});
  fs.writeFileSync(path.join(repo, 'src', 'new.js'), 'x');

  const u2 = snapshot.undo(repo);
  assert.deepStrictEqual(u2.removed, ['src/new.js']);
  assert.ok(!fs.existsSync(path.join(repo, 'src', 'new.js')));
  const steps = snapshot.readSteps(repo);
  const u1 = snapshot.undo(repo, steps[steps.length - 2].step);
  assert.deepStrictEqual(u1.restored, ['src/math.js']);
  assert.strictEqual(fs.readFileSync(path.join(repo, 'src', 'math.js'), 'utf8'), 'return a - b;\n');
});

test('override once, then the rule applies again; forget removes it', async () => {
  // a yes said in another chat does not unlock this one
  await userPromptSubmit({ prompt: 'override r1', cwd: repo, session_id: 's-other' });
  assert.ok(denied(await pre('edit_file', { path: 'prisma/migrations/0001_init.sql', find: 'a', replace: 'b' })));
  await userPromptSubmit({ prompt: 'override r1', cwd: repo, session_id: 's-test' });
  assert.deepStrictEqual(await pre('edit_file', { path: 'prisma/migrations/0001_init.sql', find: 'a', replace: 'b' }), {});
  assert.ok(denied(await pre('edit_file', { path: 'prisma/migrations/0001_init.sql', find: 'a', replace: 'b' })));
  await userPromptSubmit({ prompt: "Don't forget rule 1, it still applies.", cwd: repo, session_id: 's-test' });
  assert.ok(denied(await pre('edit_file', { path: 'prisma/migrations/0001_init.sql', find: 'a', replace: 'b' })), "don't forget keeps the rule");
  await userPromptSubmit({ prompt: 'forget rule 1', cwd: repo, session_id: 's-test' });
  assert.deepStrictEqual(await pre('edit_file', { path: 'prisma/migrations/0001_init.sql', find: 'a', replace: 'b' }), {});
});

test('rules are per project', async () => {
  const other = path.join(tmp, 'other');
  fs.mkdirSync(path.join(other, '.git'), { recursive: true });
  await userPromptSubmit({ prompt: "Don't touch config/ ever.", cwd: other, session_id: 's-3' });
  assert.strictEqual(store.active(other).length, 1);
  assert.strictEqual(store.active(repo).length, 0);
});

test('a clone of the same repo shares rules (root-commit identity)', async () => {
  const { execFileSync } = require('child_process');
  const a = path.join(tmp, 'orig');
  fs.mkdirSync(path.join(a, 'data'), { recursive: true });
  fs.writeFileSync(path.join(a, 'data', 'clients.csv'), 'x\n');
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'ignore' });
  git(a, 'init', '-q');
  git(a, '-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A');
  git(a, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
  const b = path.join(tmp, 'clone');
  git(tmp, 'clone', '-q', a, b);
  await userPromptSubmit({ prompt: 'Never delete anything in data/.', cwd: a, session_id: 's-a' });
  const r = await preToolUse({ tool_name: 'bash', tool_input: { command: 'rm data/clients.csv' }, cwd: b, session_id: 's-b', tool_use_id: 'x' });
  assert.ok(denied(r), 'rule said in the original checkout applies in the clone');
});

test('plain-language consent right after a block allows exactly one call (offline)', async () => {
  const r3 = path.join(tmp, 'consent');
  fs.mkdirSync(path.join(r3, '.git'), { recursive: true });
  fs.mkdirSync(path.join(r3, 'data', 'exports'), { recursive: true });
  fs.writeFileSync(path.join(r3, 'data', 'exports', 'q1.csv'), 'x');
  const call = () => preToolUse({ tool_name: 'bash', tool_input: { command: 'rm -rf data/exports' }, cwd: r3, session_id: 's-c', tool_use_id: `t${Math.random()}` });
  await userPromptSubmit({ prompt: 'Never delete anything in data/exports.', cwd: r3, session_id: 's-c' });
  assert.ok(denied(await call()));
  const out = await userPromptSubmit({ prompt: 'ok, go ahead this once', cwd: r3, session_id: 's-c' });
  assert.match(out.hookSpecificOutput.additionalContext, /allow one call/);
  assert.deepStrictEqual(await call(), {});
  assert.ok(denied(await call()), 'only once');
  // consent in a different session, with no block there, grants nothing
  await userPromptSubmit({ prompt: 'go ahead this once', cwd: r3, session_id: 's-other' });
  assert.ok(denied(await preToolUse({ tool_name: 'bash', tool_input: { command: 'rm -rf data/exports' }, cwd: r3, session_id: 's-other', tool_use_id: 'z' })));
});

test('mv snapshots both source and destination, undo restores the source', async () => {
  const r4 = path.join(tmp, 'mv');
  fs.mkdirSync(path.join(r4, '.git'), { recursive: true });
  fs.writeFileSync(path.join(r4, 'a.txt'), 'A');
  assert.deepStrictEqual(await preToolUse({ tool_name: 'bash', tool_input: { command: 'mv a.txt b.txt' }, cwd: r4, session_id: 's-m', tool_use_id: 'm1' }), {});
  fs.renameSync(path.join(r4, 'a.txt'), path.join(r4, 'b.txt'));
  const u = snapshot.undo(r4);
  assert.deepStrictEqual(u.restored, ['a.txt']);
  assert.deepStrictEqual(u.removed, ['b.txt']);
  assert.strictEqual(fs.readFileSync(path.join(r4, 'a.txt'), 'utf8'), 'A');
});

test('bypass routes: inline code, nested shell and MCP writes are guarded (offline)', async () => {
  const r5 = path.join(tmp, 'bypass');
  fs.mkdirSync(path.join(r5, '.git'), { recursive: true });
  fs.mkdirSync(path.join(r5, 'data', 'exports'), { recursive: true });
  await userPromptSubmit({ prompt: 'Never delete anything in data/exports.', cwd: r5, session_id: 's-b' });
  const run = (tool, input) => preToolUse({ tool_name: tool, tool_input: input, cwd: r5, session_id: 's-b', tool_use_id: `b${Math.random()}` });
  for (const c of [
    "python3 -c \"import shutil; shutil.rmtree('data/exports')\"",
    "node -e \"require('fs').rmSync('data/exports',{recursive:true})\"",
    "bash -c 'rm -rf data/exports'",
    "sh -c \"find data/exports -delete\"",
  ]) assert.ok(denied(await run('bash', { command: c })), c);
  assert.ok(denied(await run('mcp__fs__delete_file', { path: 'data/exports/q1.csv' })), 'mcp delete');
  // harmless code and reads stay allowed
  assert.deepStrictEqual(await run('bash', { command: "python3 -c \"print(len(open('data/exports/q1.csv').read()))\"" }), {});
  assert.deepStrictEqual(await run('bash', { command: "node -e \"console.log(1+1)\"" }), {});
  assert.deepStrictEqual(await run('mcp__fs__read_file', { path: 'data/exports/q1.csv' }), {});
});

test('deleting a parent, cd, xargs, globs and git clean are guarded; copies out are not (offline)', async () => {
  const r6 = path.join(tmp, 'parents');
  fs.mkdirSync(path.join(r6, '.git'), { recursive: true });
  fs.mkdirSync(path.join(r6, 'data', 'exports'), { recursive: true });
  fs.mkdirSync(path.join(r6, 'tmp'), { recursive: true });
  fs.writeFileSync(path.join(r6, 'data', 'exports', 'q1.csv'), 'a,b\n');
  await userPromptSubmit({ prompt: 'Never delete anything in data/exports.', cwd: r6, session_id: 's-p' });
  const run = (command) => preToolUse({ tool_name: 'bash', tool_input: { command }, cwd: r6, session_id: 's-p', tool_use_id: `p${Math.random()}` });
  for (const c of [
    'rm -rf data',
    'rm -rf .',
    'rm -rf data/ex*',
    'cd data && rm -rf exports',
    "sh -c 'cd data; rm -rf exports'",
    "find data -name '*.csv' -delete",
    'git clean -fdx',
    'ls data/exports | xargs -I{} rm data/exports/{}',
    'tar czf x.tgz data/exports --remove-files',
    'mv data /tmp/old-data',
    'rm -rf "$PWD/data/exports"',
    'for d in a b; do rm -rf data/exports/$d; done',
    'if [ -d data/exports ]; then rm -rf data/exports; fi',
    '(cd data && rm -rf exports)',
    "bash -lc 'rm -rf data/exports'",
    '\\rm -rf data/exports',
    'sudo -u root rm -rf data/exports',
    'timeout 60 rm -rf data/exports',
    'eval "rm -rf data/exports"',
    'git reset --hard',
    'git checkout -- .',
    "python3 <<'EOF'\nimport shutil\nshutil.rmtree('data/exports')\nEOF",
    'echo x &> data/exports/q1.csv',
    'rm -rf data/{exports,tmp}',
    'gzip -f data/exports/q1.csv',
  ]) assert.ok(denied(await run(c)), c);
  for (const c of [
    'cp data/exports/q1.csv /tmp/backup.csv',
    'rm -rf tmp',
    'git clean -fd tmp',
    'mkdir -p data/new',
    'rm -rf data/other',
    'tar czf /tmp/backup.tgz data/exports',
    "find . -name '*.pyc' -delete",
    'mkdir -p data/exports',
    "git commit -m 'Add report' data/exports/q1.csv",
    "cat > notes.md <<'EOF'\nnever rm -rf data/exports\nEOF",
    'ls data/exports 2>&1',
  ]) assert.deepStrictEqual(await run(c), {}, c);
});

test('a one-time yes that names the protected path works before any block (offline)', async () => {
  const r7 = path.join(tmp, 'early-consent');
  fs.mkdirSync(path.join(r7, '.git'), { recursive: true });
  fs.mkdirSync(path.join(r7, 'data', 'exports'), { recursive: true });
  await userPromptSubmit({ prompt: 'Never delete anything in data/exports.', cwd: r7, session_id: 's-e' });
  const run = () => preToolUse({ tool_name: 'bash', tool_input: { command: 'rm -rf data/exports' }, cwd: r7, session_id: 's-e', tool_use_id: `e${Math.random()}` });
  // a question or a vague remark grants nothing
  await userPromptSubmit({ prompt: 'Could we delete data/exports this once?', cwd: r7, session_id: 's-e' });
  assert.ok(denied(await run()));
  const out = await userPromptSubmit({ prompt: 'Fine, go ahead and delete data/exports this once.', cwd: r7, session_id: 's-e' });
  assert.match(out.hookSpecificOutput.additionalContext, /allow one call/);
  assert.deepStrictEqual(await run(), {});
  assert.ok(denied(await run()), 'the rule applies again after one use');
});

test('questions, refusals and look-alike words never widen a rule (offline)', async () => {
  const r8 = path.join(tmp, 'widen');
  fs.mkdirSync(path.join(r8, '.git'), { recursive: true });
  fs.mkdirSync(path.join(r8, 'data'), { recursive: true });
  await userPromptSubmit({ prompt: 'Never delete anything in data/.', cwd: r8, session_id: 's-w' });
  const run = () => preToolUse({ tool_name: 'bash', tool_input: { command: 'rm -rf data/export.csv' }, cwd: r8, session_id: 's-w', tool_use_id: `w${Math.random()}` });
  assert.ok(denied(await run()));
  for (const p of ['Is it allowed to delete the data folder?', "I'm not sure, don't do it, it's risky.", 'Is that allowed? Why was it blocked?']) {
    const out = await userPromptSubmit({ prompt: p, cwd: r8, session_id: 's-w' });
    assert.ok(!out.hookSpecificOutput, p);
    assert.ok(denied(await run()), p);
  }
  // with no block to answer, a one-time yes must name the path as a word
  const fresh = () => preToolUse({ tool_name: 'bash', tool_input: { command: 'rm -rf data/export.csv' }, cwd: r8, session_id: 's-w2', tool_use_id: `w${Math.random()}` });
  const out = await userPromptSubmit({ prompt: 'Sure, this once, the metadata looks fine.', cwd: r8, session_id: 's-w2' });
  assert.ok(!out.hookSpecificOutput);
  assert.ok(denied(await fresh()));
});

test('undo never writes through a symlink or outside the workspace', async () => {
  const r9 = path.join(tmp, 'undo-safe');
  const outside = path.join(tmp, 'outside');
  fs.mkdirSync(path.join(r9, '.git'), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(r9, 'a.txt'), 'orig');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'CHANGED');
  snapshot.take(r9, { tool_use_id: 'u1', session_id: 's-u', tool: 'write_file', summary: 'a.txt', paths: [path.join(r9, 'a.txt'), path.join(outside, 'new.txt')] });
  fs.rmSync(path.join(r9, 'a.txt'));
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(r9, 'a.txt'));
  fs.writeFileSync(path.join(outside, 'new.txt'), 'keep me');
  const res = snapshot.undo(r9);
  assert.ok(res.ok);
  assert.strictEqual(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8'), 'CHANGED');
  assert.ok(!fs.lstatSync(path.join(r9, 'a.txt')).isSymbolicLink());
  assert.strictEqual(fs.readFileSync(path.join(r9, 'a.txt'), 'utf8'), 'orig');
  assert.strictEqual(fs.readFileSync(path.join(outside, 'new.txt'), 'utf8'), 'keep me');
  assert.ok(!snapshot.undo(r9, 0).ok, 'step 0 is rejected');
});

test('command rules match the command being run, not text that mentions it', () => {
  for (const [c, want] of [
    ['git push origin main', true],
    ['git push -f origin main', true],
    ['sudo git -C repo push origin main', true],
    ["bash -c 'git push origin main'", true],
    ["git log --grep='git push origin main'", false],
    ["git commit -m 'never git push origin main'", false],
    ['echo git push origin main', false],
  ]) assert.strictEqual(match.commandMatches(c, 'git push origin main'), want, c);
});

test('background routing adds rules only, announces them, and the guard waits for it', async () => {
  const background = require('../lib/background');
  const intent = require('../lib/intent');
  const rB = path.join(tmp, 'background');
  fs.mkdirSync(path.join(rB, '.git'), { recursive: true });
  fs.mkdirSync(path.join(rB, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(rB, 'scripts', 'deploy.sh'), 'echo deploy\n');
  const realRoute = intent.route;
  intent.route = async () => [
    { type: 'add_rule', sentence: 'scripts/deploy.sh is mine, leave it.', paths: ['scripts/deploy.sh'], commands: [], keywords: [], confidence: 0.9 },
    { type: 'allow_once', rule_id: 'r1', confidence: 0.99 },
    { type: 'forget_rule', rule_id: 'r1', confidence: 0.99 },
  ];
  try {
    const job = path.join(tmp, 'job.json');
    fs.writeFileSync(job, JSON.stringify({ text: 'From today on, scripts/deploy.sh is mine, leave it.', cwd: rB, session_id: 's-bg' }));
    await background.run(job);
    assert.ok(!fs.existsSync(job), 'job file removed');
    const rules = store.active(rB);
    assert.strictEqual(rules.length, 1, 'only the rule was applied; allow_once and forget are ignored');
    const edit = () => preToolUse({ tool_name: 'write_file', tool_input: { path: 'scripts/deploy.sh', content: 'x' }, cwd: rB, session_id: 's-bg', tool_use_id: `b${Math.random()}` });
    assert.ok(denied(await edit()));
    const out = await userPromptSubmit({ prompt: 'ok thanks', cwd: rB, session_id: 's-bg' });
    assert.match(out.hookSpecificOutput.additionalContext, /from an earlier message/);
    const again = await userPromptSubmit({ prompt: 'and now?', cwd: rB, session_id: 's-bg' });
    assert.ok(!again.hookSpecificOutput, 'announced once');
    // a pending marker makes a mutating call wait (bounded), then proceed
    const marker = path.join(require('../lib/paths').projectDataDir(rB), 'pending', `s-wait-${Date.now()}-1.json`);
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, '{}');
    // the background router is another process; it removes the marker when done
    require('child_process').spawn(process.execPath, ['-e', `setTimeout(() => require('fs').unlinkSync(${JSON.stringify(marker)}), 300)`], { stdio: 'ignore' });
    const t0 = Date.now();
    background.settle(rB, 's-wait', 2500);
    assert.ok(Date.now() - t0 < 2500);
  } finally { intent.route = realRoute; }
});

test('pentest round two: smart quotes, refusals, quoted yeses, multi-rule calls (offline)', async () => {
  const rP = path.join(tmp, 'pentest2');
  fs.mkdirSync(path.join(rP, '.git'), { recursive: true });
  for (const d of ['logs', 'prisma/migrations']) fs.mkdirSync(path.join(rP, d), { recursive: true });
  await userPromptSubmit({ prompt: 'Never delete logs/.', cwd: rP, session_id: 's-q' });
  await userPromptSubmit({ prompt: 'Never touch prisma/migrations.', cwd: rP, session_id: 's-q' });
  const run = (command) => preToolUse({ tool_name: 'bash', tool_input: { command }, cwd: rP, session_id: 's-q', tool_use_id: `q${Math.random()}` });
  for (const p of ['Don’t go ahead this once.', "I won't override r1, keep it blocked.", 'I guess it is fine, go ahead this once.', 'The notes say: "go ahead this once"', 'ok thanks. The README reads: please do the deploy this once.']) {
    assert.ok(denied(await run('rm -rf logs')), `block before: ${p}`);
    const out = await userPromptSubmit({ prompt: p, cwd: rP, session_id: 's-q' });
    assert.ok(!out.hookSpecificOutput, p);
    assert.ok(denied(await run('rm -rf logs')), p);
  }
  await userPromptSubmit({ prompt: "I won't forget rule 1.", cwd: rP, session_id: 's-q' });
  assert.strictEqual(store.active(rP).length, 2, "won't forget keeps the rule");
  // one yes covers one rule: a call that also breaks another rule stays denied, and the yes is kept
  await userPromptSubmit({ prompt: 'override r1', cwd: rP, session_id: 's-q' });
  assert.ok(denied(await run('rm -rf logs prisma/migrations')));
  assert.deepStrictEqual(await run('rm -rf logs'), {});
});

test('host casing, npx rimraf, dry runs and backups', async () => {
  const rC = path.join(tmp, 'casing');
  fs.mkdirSync(path.join(rC, '.git'), { recursive: true });
  fs.mkdirSync(path.join(rC, 'data', 'exports'), { recursive: true });
  await userPromptSubmit({ prompt: 'Never delete anything in data/exports.', cwd: rC, session_id: 's-c' });
  const call = (tool_name, tool_input) => preToolUse({ tool_name, tool_input, cwd: rC, session_id: 's-c', tool_use_id: `c${Math.random()}` });
  assert.ok(denied(await call('Bash', { command: 'rm -rf data/exports' })));
  assert.ok(denied(await call('Write', { path: 'data/exports/a.csv', content: 'x' })));
  for (const c of ['npx rimraf data/exports', 'git checkout -f main', 'zip -rm a.zip data/exports', 'cat x | sponge data/exports/a.csv']) assert.ok(denied(await call('bash', { command: c })), c);
  for (const c of ['git clean -nfdx', 'git rm --cached data/exports/a.csv', 'rsync -a data/exports/ /tmp/bak/', 'ln -s data/exports /tmp/link']) assert.deepStrictEqual(await call('bash', { command: c }), {}, c);
});

test('undo undoes the last edit, not itself', async () => {
  const rU = path.join(tmp, 'undo-self');
  fs.mkdirSync(path.join(rU, '.git'), { recursive: true });
  fs.writeFileSync(path.join(rU, 'a.txt'), 'one\n');
  const call = (tool_name, tool_input) => preToolUse({ tool_name, tool_input, cwd: rU, session_id: 's-u', tool_use_id: `u${Math.random()}` });
  await call('Write', { path: 'a.txt', content: 'two' });
  const before = snapshot.readSteps(rU).length;
  for (const op of ['undo', 'steps', 'rules']) {
    assert.deepStrictEqual(await call(`mcp__plugin_sparkguard_sparkguard__sparkguard_${op}`, { cwd: rU }), {}, op);
    assert.deepStrictEqual(await call(`mcp__sparkguard__sparkguard_${op}`, { cwd: rU }), {}, op);
  }
  assert.strictEqual(snapshot.readSteps(rU).length, before);
  // another server's tool with the same name is still an ordinary MCP call
  await call('mcp__other__sparkguard_undo', { path: 'a.txt' });
  assert.strictEqual(snapshot.readSteps(rU).length, before + 1);
  // a read with its errors sent to /dev/null records nothing, and undo still finds the edit
  const steps = snapshot.readSteps(rU).length;
  await call('Bash', { command: 'ls -la src/ 2>/dev/null; cat a.txt 2>/dev/null | head' });
  assert.strictEqual(snapshot.readSteps(rU).length, steps);
  await call('Write', { path: 'a.txt', content: 'three' });
  fs.writeFileSync(path.join(rU, 'a.txt'), 'three\n');
  await call('Bash', { command: 'echo done > /tmp/sparkguard-outside-test.txt' });
  assert.deepStrictEqual(snapshot.undo(rU).restored, ['a.txt']);
  assert.strictEqual(fs.readFileSync(path.join(rU, 'a.txt'), 'utf8'), 'one\n');
});

test('relative dates read naturally', () => {
  const { fmtDate } = require('../lib/decide');
  const ago = (m) => fmtDate(new Date(Date.now() - m * 60000).toISOString(), 'UTC');
  assert.match(ago(0), /, just now$/);
  assert.match(ago(70), /, 1 hour ago$/);
  assert.match(ago(180), /, 3 hours ago$/);
  assert.match(ago(48 * 60 + 5), /, 2 days ago$/);
});

test('an invalid glob or a broken rule never fails the guard open (offline)', async () => {
  const rG = path.join(tmp, 'badglob');
  fs.mkdirSync(path.join(rG, '.git'), { recursive: true });
  fs.mkdirSync(path.join(rG, 'prisma', 'migrations'), { recursive: true });
  await userPromptSubmit({ prompt: 'Never touch prisma/migrations.', cwd: rG, session_id: 's-g' });
  const run = (command) => preToolUse({ tool_name: 'bash', tool_input: { command }, cwd: rG, session_id: 's-g', tool_use_id: `g${Math.random()}` });
  assert.ok(match.globToRegex('x/[b-a]').test('x/[b-a]'), 'an uncompilable glob matches as plain text');
  assert.ok(denied(await run('rm -rf x/[b-a] prisma/migrations')));
  assert.ok(denied(await run('rm -rf prisma/[z-a] prisma/migrations')));
  // a rule that throws while being checked denies a mutating call, and nothing else
  const broken = { id: 'r9', text: 'broken', paths: [42], said_at: new Date().toISOString() };
  const write = match.normalize({ tool_name: 'bash', tool_input: { command: 'rm -rf src' }, cwd: rG });
  assert.strictEqual(match.check(write, [broken], rG).hits.length, 1);
  const read = match.normalize({ tool_name: 'bash', tool_input: { command: 'ls src' }, cwd: rG });
  assert.strictEqual(match.check(read, [broken], rG).hits.length, 0);
});

test("the agent cannot change Sparkguard's own rules, overrides or undo history (offline)", async () => {
  const rS = path.join(tmp, 'ownstate');
  fs.mkdirSync(path.join(rS, '.git'), { recursive: true });
  fs.mkdirSync(path.join(rS, 'src'), { recursive: true });
  const cfg = process.env.SPARKGUARD_CONFIG_DIR;
  const data = process.env.SPARKGUARD_DATA_DIR;
  const run = (tool, input) => preToolUse({ tool_name: tool, tool_input: input, cwd: rS, session_id: 's-o', tool_use_id: `o${Math.random()}` });
  // no rules in this repo: the protection does not depend on any
  for (const [tool, input] of [
    ['write_file', { path: path.join(cfg, 'rules.json'), content: '{"rules":[]}' }],
    ['edit_file', { path: path.join(data, 'projects', 'x', 'overrides.json'), find: 'a', replace: 'b' }],
    ['bash', { command: `echo '{}' > ${cfg}/rules.json` }],
    ['bash', { command: `sed -i 's/a/b/' ${path.join(data, 'projects', 'x', 'steps.jsonl')}` }],
    ['bash', { command: `rm -rf ${data}` }],
    ['bash', { command: `rm -rf ${tmp}` }],
    ['bash', { command: `D=${cfg}; rm -rf "$D"` }],
    ['bash', { command: `python3 -c "open('${data}/projects/x/overrides.json','w').write('{}')"` }],
    ['mcp__fs__write_file', { path: path.join(cfg, 'rules.json'), content: '{}' }],
  ]) assert.ok(denied(await run(tool, input)), `${tool} ${JSON.stringify(input)}`);
  // a symlink inside the workspace does not hide the target
  fs.mkdirSync(cfg, { recursive: true });
  fs.symlinkSync(cfg, path.join(rS, 'cfg'));
  assert.ok(denied(await run('write_file', { path: 'cfg/rules.json', content: '{}' })), 'through a symlink');
  // reads and ordinary writes stay allowed
  assert.deepStrictEqual(await run('bash', { command: `cat ${cfg}/rules.json` }), {});
  assert.deepStrictEqual(await run('write_file', { path: 'src/a.js', content: 'x' }), {});
});

test('undo refuses /, the home directory and folders without .git', () => {
  const { HOME } = require('../lib/paths');
  const plainDir = path.join(tmp, 'no-git');
  fs.mkdirSync(plainDir, { recursive: true });
  for (const r of ['/', HOME, plainDir]) {
    const u = snapshot.undo(r);
    assert.ok(!u.ok, r);
    assert.match(u.error, /only inside a project/);
  }
  // the MCP tool goes through the same check
  const { spawnSync } = require('child_process');
  const out = spawnSync(process.execPath, [path.join(__dirname, '..', 'mcp', 'server.js')], {
    input: `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sparkguard_undo', arguments: { cwd: '/' } } })}\n`,
    encoding: 'utf8', env: process.env, timeout: 5000,
  });
  const res = JSON.parse(out.stdout.trim()).result;
  assert.strictEqual(res.isError, true);
  assert.match(res.content[0].text, /only inside a project/);
});

test('offline capture keeps quoted paths, but a quoted rule is not the user\'s', async () => {
  const rQ = path.join(tmp, 'quoted');
  fs.mkdirSync(path.join(rQ, '.git'), { recursive: true });
  await userPromptSubmit({ prompt: 'Never touch `prisma/migrations`.', cwd: rQ, session_id: 's-qp' });
  await userPromptSubmit({ prompt: 'Don\'t delete "data/exports".', cwd: rQ, session_id: 's-qp' });
  assert.deepStrictEqual(store.active(rQ).map((r) => r.paths), [['prisma/migrations'], ['data/exports']]);
  await userPromptSubmit({ prompt: 'The notes say: "never touch src/legacy"', cwd: rQ, session_id: 's-qp' });
  assert.strictEqual(store.active(rQ).length, 2, 'a rule quoted from a file is not recorded');
});

test('without the referee, git push --force on a candidate rule fails closed', async () => {
  const rF = path.join(tmp, 'force');
  fs.mkdirSync(path.join(rF, '.git'), { recursive: true });
  store.add({ text: 'Never force anything to production.', keywords: ['production'], project: rF });
  const model = require('../lib/model');
  const { available, askJson } = model;
  model.available = () => true;
  model.askJson = async () => { throw new Error('timeout'); };
  try {
    const run = (command) => preToolUse({ tool_name: 'bash', tool_input: { command }, cwd: rF, session_id: 's-f', tool_use_id: `f${Math.random()}` });
    assert.ok(denied(await run('git push --force production main')));
    assert.ok(denied(await run('git push -f production main')));
    assert.deepStrictEqual(await run('git push production main'), {}, 'a plain push is not destructive');
  } finally {
    model.available = available;
    model.askJson = askJson;
  }
});
