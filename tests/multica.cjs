'use strict';

// Isolated logs only: never read the developer's actual agent history.
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const { parseTaskPath, multicaProjectName } = require('../src/multica');
const { snapshot } = require('../src/server');

const watcherPath = path.join(__dirname, '../src/watcher.js');
const localRequire = createRequire(watcherPath);
const source = fs.readFileSync(watcherPath, 'utf8');
const HOUR = 3600000;
const NOW = Date.parse('2026-12-01T10:00:00Z');

function loadWatcher(t, opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wmad-multica-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let now = NOW;
  class Clock extends Date { static now() { return now; } }
  const mod = { exports: {} };
  vm.runInNewContext(source, {
    module: mod, Buffer, Date: Clock, process: { env: {}, platform: process.platform }, setInterval, clearInterval,
    require: (name) => (name === 'os' ? { homedir: () => root } : localRequire(name)),
  }, { filename: watcherPath });
  const watcher = new mod.exports.Watcher({ hours: 24, ...opts });
  return { root, watcher, advance: (ms) => { now += ms; } };
}

test('parseTaskPath and multicaProjectName extract workspace and issue key', () => {
  const p = '/Users/dev/multica_workspaces_desktop-multica.example.com/moego-ai-0ae98e9160fd/ai-284-47616a31e6f4/workdir';
  const parsed = parseTaskPath(p);
  assert.equal(parsed.workspace, 'moego-ai');
  assert.equal(parsed.issueKey, 'AI-284');
  assert.equal(multicaProjectName(p), 'moego-ai');
  assert.equal(parseTaskPath('/Users/dev/Github/normal-repo'), null);
  assert.equal(multicaProjectName('/Users/dev/Github/normal-repo'), null);
});

test('Watcher discovers isolated Multica codex-home, enriches agy/codex from daemon.log, and filters with multicaOnly', (t) => {
  const f = loadWatcher(t);
  const wsRoot = path.join(f.root, 'multica_workspaces_desktop-test');
  const wsDir = path.join(wsRoot, 'moego-ai-0ae98e9160fd');

  // 1. Multica Codex task in isolated codex-home
  const codexTaskDir = path.join(wsDir, 'ai-344-061c1a2091bf');
  const codexId = '01a230cc-2c09-7931-8365-1f502b6fb64e';
  const codexFile = path.join(codexTaskDir, 'codex-home', 'sessions', '2026', '12', '01', `rollout-2026-12-01-${codexId}.jsonl`);
  fs.mkdirSync(path.dirname(codexFile), { recursive: true });
  fs.writeFileSync(codexFile, [
    JSON.stringify({ timestamp: new Date(NOW - HOUR).toISOString(), type: 'session_meta', payload: { cwd: path.join(codexTaskDir, 'workdir') } }),
    JSON.stringify({ timestamp: new Date(NOW - 1000).toISOString(), type: 'event_msg', payload: { type: 'task_started' } }),
  ].join('\n') + '\n');
  fs.utimesSync(codexFile, new Date(NOW - 1000), new Date(NOW - 1000));

  // 2. Fresh Antigravity task (no history.jsonl or annotations, linked via prompt issue UUID -> daemon.log)
  const freshAgyId = 'bdfaaff8-1b8c-4a65-b2c4-df8265ad03f8';
  const freshAgyIssue = '01a230cc-82fd-740f-8906-81f4b8227293';
  const freshAgyFile = path.join(f.root, '.gemini', 'antigravity-cli', 'brain', freshAgyId, '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(freshAgyFile), { recursive: true });
  fs.writeFileSync(freshAgyFile, JSON.stringify({
    type: 'USER_INPUT',
    created_at: new Date(NOW - 2000).toISOString(),
    content: `<USER_REQUEST>You are running as a local coding agent for a Multica workspace.\n\nYour assigned issue ID is: ${freshAgyIssue}\n</USER_REQUEST>`,
  }) + '\n');
  fs.utimesSync(freshAgyFile, new Date(NOW - 2000), new Date(NOW - 2000));

  // 3. Subagent spawned by the fresh Antigravity task
  const subAgyId = '11111111-2222-4333-8444-555555555555';
  const subAgyFile = path.join(f.root, '.gemini', 'antigravity-cli', 'brain', subAgyId, '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(subAgyFile), { recursive: true });
  fs.writeFileSync(subAgyFile, JSON.stringify({
    type: 'SYSTEM_MESSAGE',
    step_index: 0,
    created_at: new Date(NOW - 1500).toISOString(),
    content: `sender=${freshAgyId} content=inspect logs`,
  }) + '\n');
  fs.utimesSync(subAgyFile, new Date(NOW - 1500), new Date(NOW - 1500));

  // 4. Ordinary non-Multica Codex chat
  const normalId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const normalFile = path.join(f.root, '.codex', 'sessions', '2026', '12', '01', `rollout-${normalId}.jsonl`);
  fs.mkdirSync(path.dirname(normalFile), { recursive: true });
  fs.writeFileSync(normalFile, [
    JSON.stringify({ timestamp: new Date(NOW - HOUR).toISOString(), type: 'session_meta', payload: { cwd: '/Users/dev/normal-repo' } }),
    JSON.stringify({ timestamp: new Date(NOW - 500).toISOString(), type: 'event_msg', payload: { type: 'task_started' } }),
  ].join('\n') + '\n');
  fs.utimesSync(normalFile, new Date(NOW - 500), new Date(NOW - 500));

  // 5. Multica daemon.log under profile
  const logFile = path.join(f.root, '.multica', 'profiles', 'desktop-test', 'daemon.log');
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.writeFileSync(logFile, [
    `16:50:10.000 INF picked task component=daemon task=task-codex issue=issue-344 agent="Shisa - Code Reviewer" provider=codex`,
    `16:50:11.000 INF starting agent component=daemon task=task-codex provider=codex workdir=${path.join(codexTaskDir, 'workdir')} model=gpt-5`,
    `16:50:40.000 INF picked task component=daemon task=task-agy issue=${freshAgyIssue} agent="Usagi - Retell 专家" provider=antigravity`,
    `16:50:41.000 INF starting agent component=daemon task=task-agy provider=antigravity workdir=${path.join(wsDir, 'ai-353-c914e3952c3e', 'workdir')} model=gemini-4-neon-high`,
  ].join('\n') + '\n');

  f.watcher.tick();
  const all = snapshot(f.watcher, { privacy: false }).sessions;
  assert.equal(all.length, 4);

  const codex = all.find((s) => s.id === codexId);
  assert.ok(codex, 'isolated Multica codex session discovered');
  assert.equal(codex.title, 'AI-344 · Shisa - Code Reviewer');
  assert.equal(codex.project, 'moego-ai');

  const agy = all.find((s) => s.id === freshAgyId);
  assert.ok(agy, 'fresh Multica antigravity session discovered');
  assert.equal(agy.title, 'AI-353 · Usagi - Retell 专家');
  assert.equal(agy.project, 'moego-ai');
  assert.equal(agy.cwd, path.join(wsDir, 'ai-353-c914e3952c3e', 'workdir'));

  const sub = all.find((s) => s.id === subAgyId);
  assert.ok(sub && sub.subagent);
  assert.equal(sub.cwd, path.join(wsDir, 'ai-353-c914e3952c3e', 'workdir'));

  // Enable multicaOnly filter
  f.watcher.multicaOnly = true;
  const filtered = f.watcher.sessions();
  assert.equal(filtered.length, 3);
  assert.equal(filtered.some((s) => s.id === normalId), false, 'non-Multica session excluded');
  assert.equal(filtered.some((s) => s.id === subAgyId), true, 'Multica subagent retained');
});
