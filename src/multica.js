'use strict';

const fs = require('fs');
const path = require('path');

const MAX_LOG_TAIL_BYTES = 4 * 1024 * 1024;
const UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const ISSUE_PROMPT_RE = /Your assigned issue ID is:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const STATUS_MAP_RE = /Status map for ([A-Z][A-Z0-9]+-\d+):/;

function ls(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}

function statSafe(f) {
  try { return fs.statSync(f); } catch { return null; }
}

function readTail(file, size, maxBytes = MAX_LOG_TAIL_BYTES) {
  const start = Math.max(0, size - maxBytes);
  const len = size - start;
  if (len <= 0) return '';
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, start);
    const text = buf.toString('utf8');
    if (start > 0) {
      const nl = text.indexOf('\n');
      return nl < 0 ? '' : text.slice(nl + 1);
    }
    return text;
  } finally {
    fs.closeSync(fd);
  }
}

// Parse logfmt-style key=value pairs (supports quoted values with spaces).
function parseLogFields(line) {
  const fields = Object.create(null);
  const re = /([a-zA-Z_][a-zA-Z0-9_]*)=(?:"((?:[^"\\]|\\.)*)"|(\S+))/g;
  let m;
  while ((m = re.exec(line)) !== null) {
    fields[m[1]] = m[2] !== undefined ? m[2].replace(/\\"/g, '"').replace(/\\\\/g, '\\') : m[3];
  }
  return fields;
}

function workspaceRoots(home, env = process.env) {
  if (env.WMAD_MULTICA_WORKSPACES) {
    return env.WMAD_MULTICA_WORKSPACES
      .split(path.delimiter)
      .map((p) => p.trim())
      .filter(Boolean);
  }
  const roots = [];
  for (const e of ls(home)) {
    if (e.isDirectory() && (e.name === 'multica_workspaces' || e.name.startsWith('multica_workspaces_'))) {
      roots.push(path.join(home, e.name));
    }
  }
  return roots;
}

function daemonLogFiles(home, env = process.env) {
  const base = env.WMAD_MULTICA_HOME || path.join(home, '.multica');
  const out = [];
  const rootLog = path.join(base, 'daemon.log');
  if (statSafe(rootLog)) out.push(rootLog);
  const profilesDir = path.join(base, 'profiles');
  for (const e of ls(profilesDir)) {
    if (!e.isDirectory()) continue;
    const f = path.join(profilesDir, e.name, 'daemon.log');
    if (statSafe(f)) out.push(f);
  }
  return out;
}

// Extract workspace name and issue key (e.g. AI-284) from a Multica path like:
// ~/multica_workspaces_.../moego-ai-0ae98e9160fd/ai-284-47616a31e6f4/workdir
function parseTaskPath(p) {
  if (!p) return null;
  const parts = path.normalize(p).split(path.sep);
  const idx = parts.findIndex((seg) => seg === 'multica_workspaces' || seg.startsWith('multica_workspaces_'));
  if (idx < 0 || idx + 2 >= parts.length) return null;
  const wsSeg = parts[idx + 1];
  const taskSeg = parts[idx + 2];
  if (!wsSeg || !taskSeg || wsSeg.startsWith('.') || taskSeg.startsWith('.')) return null;
  const workspace = wsSeg.replace(/-[0-9a-f]{12}$/i, '') || wsSeg;
  const issueMatch = taskSeg.match(/^([a-zA-Z][a-zA-Z0-9]*-\d+)(?:-[0-9a-f]{6,})?$/i);
  const issueKey = issueMatch ? issueMatch[1].toUpperCase() : null;
  const taskDir = parts.slice(0, idx + 3).join(path.sep) || path.sep;
  return { workspace, taskSeg, issueKey, taskDir, workdir: path.join(taskDir, 'workdir') };
}

function multicaProjectName(cwd) {
  const info = parseTaskPath(cwd);
  if (!info) return null;
  return info.workspace;
}

// Discover Codex session logs inside Multica's per-task isolated codex-home directories.
function multicaCodexFiles(sinceMs, { home, env = process.env } = {}) {
  const out = [];
  for (const root of workspaceRoots(home, env)) {
    for (const ws of ls(root)) {
      if (!ws.isDirectory() || ws.name.startsWith('.')) continue;
      const wsDir = path.join(root, ws.name);
      for (const task of ls(wsDir)) {
        if (!task.isDirectory() || task.name.startsWith('.')) continue;
        const taskDir = path.join(wsDir, task.name);
        const codexSessions = path.join(taskDir, 'codex-home', 'sessions');
        if (!statSafe(codexSessions)) continue;
        for (const y of ls(codexSessions)) {
          if (!y.isDirectory()) continue;
          for (const m of ls(path.join(codexSessions, y.name))) {
            if (!m.isDirectory()) continue;
            for (const d of ls(path.join(codexSessions, y.name, m.name))) {
              if (!d.isDirectory()) continue;
              const dir = path.join(codexSessions, y.name, m.name, d.name);
              for (const f of ls(dir)) {
                if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
                const file = path.join(dir, f.name);
                const st = statSafe(file);
                if (!st || st.mtimeMs < sinceMs) continue;
                const id = (f.name.match(new RegExp(`${UUID_RE.source}\\.jsonl$`, 'i')) || [])[1] || f.name;
                out.push({ agent: 'codex', file, id, multicaTaskDir: taskDir });
              }
            }
          }
        }
      }
    }
  }
  return out;
}

class MulticaIndex {
  constructor() {
    this.fileSig = '';
    this.byTask = new Map();
    this.bySession = new Map();
    this.byWorkdir = new Map();
    this.byIssueId = new Map();
  }

  refresh({ home, env = process.env } = {}) {
    const files = daemonLogFiles(home, env);
    const stats = [];
    for (const f of files) {
      const st = statSafe(f);
      if (st) stats.push({ file: f, mtimeMs: st.mtimeMs, size: st.size });
    }
    const sig = stats.map((x) => `${x.file}:${x.mtimeMs}:${x.size}`).join('|');
    if (sig === this.fileSig) return false;
    this.fileSig = sig;

    const byTask = new Map();
    const bySession = new Map();
    const byWorkdir = new Map();
    const byIssueId = new Map();

    for (const { file, size } of stats) {
      let text = '';
      try { text = readTail(file, size); } catch { continue; }
      for (const line of text.split('\n')) {
        if (!line) continue;
        if (line.includes('picked task ')) {
          const f = parseLogFields(line);
          if (!f.task) continue;
          const entry = byTask.get(f.task) || { taskId: f.task };
          if (f.issue) entry.issueId = f.issue;
          if (f.agent) entry.agentName = f.agent;
          if (f.provider) entry.provider = f.provider;
          byTask.set(f.task, entry);
          if (entry.issueId) byIssueId.set(entry.issueId, entry);
        } else if (line.includes('starting agent ')) {
          const f = parseLogFields(line);
          if (!f.task) continue;
          const entry = byTask.get(f.task) || { taskId: f.task };
          if (f.provider) entry.provider = f.provider;
          if (f.workdir) {
            entry.workdir = f.workdir;
            const parsed = parseTaskPath(f.workdir);
            if (parsed) {
              entry.workspace = parsed.workspace;
              if (parsed.issueKey) entry.issueKey = parsed.issueKey;
              entry.taskDir = parsed.taskDir;
            }
            byWorkdir.set(path.normalize(f.workdir), entry);
          }
          if (f.model) entry.model = f.model;
          byTask.set(f.task, entry);
          if (entry.issueId) byIssueId.set(entry.issueId, entry);
        } else if (line.includes('resuming session ') || line.includes('agent result detail ')) {
          const f = parseLogFields(line);
          if (!f.task || !f.session_id) continue;
          const entry = byTask.get(f.task) || { taskId: f.task };
          entry.sessionId = f.session_id;
          byTask.set(f.task, entry);
          bySession.set(f.session_id, entry);
        }
      }
    }

    this.byTask = byTask;
    this.bySession = bySession;
    this.byWorkdir = byWorkdir;
    this.byIssueId = byIssueId;
    return true;
  }

  lookup(session) {
    if (!session) return null;
    if (session.id && this.bySession.has(session.id)) return this.bySession.get(session.id);
    if (session.sessionId && this.bySession.has(session.sessionId)) return this.bySession.get(session.sessionId);
    if (session.cwd) {
      const norm = path.normalize(session.cwd);
      if (this.byWorkdir.has(norm)) return this.byWorkdir.get(norm);
    }
    if (session.multicaTaskDir) {
      const wd = path.normalize(path.join(session.multicaTaskDir, 'workdir'));
      if (this.byWorkdir.has(wd)) return this.byWorkdir.get(wd);
    }
    if (typeof session.prompt === 'string') {
      const m = session.prompt.match(ISSUE_PROMPT_RE);
      if (m && this.byIssueId.has(m[1])) return this.byIssueId.get(m[1]);
    }
    return null;
  }
}

function enrichSession(s, index) {
  const meta = index ? index.lookup(s) : null;
  const pathInfo = parseTaskPath(s.cwd || s.multicaTaskDir || meta?.workdir);
  const promptIsMultica = typeof s.prompt === 'string' && s.prompt.includes('local coding agent for a Multica workspace');
  if (!meta && !pathInfo && !promptIsMultica) return s;

  const cwd = s.cwd || meta?.workdir || pathInfo?.workdir || null;
  const promptIssueKey = typeof s.prompt === 'string' ? (s.prompt.match(STATUS_MAP_RE) || [])[1] : null;
  const issueKey = meta?.issueKey || pathInfo?.issueKey || promptIssueKey || null;
  const agentName = meta?.agentName || null;
  const label = [issueKey, agentName].filter(Boolean).join(' · ') || null;

  let title = s.title;
  if (label && (!title || title.startsWith('You are running as a local coding agent'))) {
    title = label;
  }

  return {
    ...s,
    cwd,
    title,
    multica: true,
    ...(meta?.taskId ? { multicaTaskId: meta.taskId } : {}),
    ...(issueKey ? { multicaIssue: issueKey } : {}),
    ...(agentName ? { multicaAgent: agentName } : {}),
  };
}

module.exports = {
  workspaceRoots,
  daemonLogFiles,
  parseTaskPath,
  multicaProjectName,
  multicaCodexFiles,
  MulticaIndex,
  enrichSession,
};
