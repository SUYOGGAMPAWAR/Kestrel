import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { executeShellCommand, resolveSafePath } from './tools.js';

const SIMULATIONS = new Map();
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'frames', 'out', '.next', '__pycache__']);

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function copyWorkspaceToSandbox(srcRoot, dstRoot) {
  fs.mkdirSync(dstRoot, { recursive: true });
  for (const entry of fs.readdirSync(srcRoot, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) {
      continue;
    }
    const srcPath = path.join(srcRoot, entry.name);
    const dstPath = path.join(dstRoot, entry.name);
    if (entry.isDirectory()) {
      copyWorkspaceToSandbox(srcPath, dstPath);
    } else if (entry.isFile()) {
      const stat = fs.statSync(srcPath);
      if (stat.size <= 2 * 1024 * 1024) {
        fs.copyFileSync(srcPath, dstPath);
      }
    }
  }
}

function snapshotFiles(root, base = root, out = new Map()) {
  if (!fs.existsSync(root)) return out;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      snapshotFiles(full, base, out);
    } else if (entry.isFile()) {
      const rel = path.relative(base, full).replace(/\\/g, '/');
      try {
        const buf = fs.readFileSync(full);
        if (!buf.includes(0) && buf.length <= 512 * 1024) {
          out.set(rel, buf.toString('utf8'));
        }
      } catch {
        // ignore unreadable file
      }
    }
  }
  return out;
}

function detectTestCommand(workspaceRoot, customCmd = '') {
  if (customCmd && String(customCmd).trim()) return String(customCmd).trim();
  const pkgPath = path.join(workspaceRoot, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg.scripts?.test && !/no test specified/i.test(pkg.scripts.test)) return 'npm test';
    } catch {
      // ignore
    }
  }
  if (fs.existsSync(path.join(workspaceRoot, 'pyproject.toml'))) return 'pytest';
  return '';
}

export async function runSimulation({ store, engine, channelId, prompt, testCmd = '' }) {
  const ch = store.getChannel(channelId);
  const realWorkspace = store.getChannelWorkspaceRoot(ch);
  const sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kestryn-sim-'));
  copyWorkspaceToSandbox(realWorkspace, sandboxDir);

  const before = snapshotFiles(sandboxDir);
  const simMessages = [];
  const simStore = Object.create(store);
  simStore.state = {
    ...store.state,
    workspaceRoot: sandboxDir,
    permissionMode: 'auto',
    messages: Array.isArray(store.state?.messages) ? store.state.messages.map((m) => ({ ...m })) : [],
    channels: Array.isArray(store.state?.channels) ? store.state.channels.map((c) => ({ ...c })) : [],
  };
  if (typeof store.getGovernance === 'function') {
    simStore.getGovernance = () => ({ ...store.getGovernance(), permissionMode: 'auto' });
  }
  simStore.addMessage = (msg) => {
    const entry = { ...msg, id: msg?.id || `sim_msg_${simMessages.length + 1}` };
    simMessages.push(entry);
    simStore.state.messages.push(entry);
    return entry;
  };
  simStore.getChannelWorkspaceRoot = () => sandboxDir;
  simStore.saveState = () => {};

  const SimEngine = engine.constructor;
  const simEngine = new SimEngine(simStore);
  const msgs = await simEngine.sendMessage({
    channelId,
    prompt: `[SANDBOX SIMULATION] Solve and edit files in this isolated workspace so tests pass:\n${prompt}`,
    autoRoute: true,
  });

  const after = snapshotFiles(sandboxDir);
  const changes = [];
  for (const [relPath, afterText] of after.entries()) {
    const prevText = before.get(relPath);
    if (prevText !== afterText) {
      changes.push({
        relPath,
        kind: prevText === undefined ? 'created' : 'modified',
        before: prevText || '',
        beforeHash: prevText === undefined ? null : sha256(prevText),
        after: afterText,
      });
    }
  }

  const gov = typeof store.getGovernance === 'function' ? store.getGovernance() : {};
  const verifyCmd = detectTestCommand(sandboxDir, testCmd);
  let testResult = { ran: false, ok: false, command: '', output: '' };
  if (verifyCmd) {
    const res = await executeShellCommand(verifyCmd, {
      cwd: sandboxDir,
      timeoutMs: 45_000,
      sandboxMode: gov.sandboxMode || 'off',
      requireSandbox: Boolean(gov.requireSandbox),
    });
    testResult = {
      ran: true,
      ok: res.exitCode === 0 && changes.length > 0,
      command: verifyCmd,
      exitCode: res.exitCode,
      output: `${res.stdout || ''}\n${res.stderr || ''}`.trim().slice(-2000),
    };
  }

  const simId = `sim_${crypto.randomBytes(6).toString('hex')}`;
  const entry = {
    simId,
    workspaceRoot: realWorkspace,
    sandboxDir,
    changes,
    testResult,
    summary: msgs.map((m) => m.content).filter(Boolean).join('\n\n').slice(0, 3000),
    createdAt: Date.now(),
  };
  SIMULATIONS.set(simId, entry);
  if (SIMULATIONS.size > 12) {
    const oldestKey = SIMULATIONS.keys().next().value;
    const old = SIMULATIONS.get(oldestKey);
    SIMULATIONS.delete(oldestKey);
    if (old?.sandboxDir) fs.rmSync(old.sandboxDir, { recursive: true, force: true });
  }

  return {
    simId,
    noChanges: changes.length === 0,
    changes: changes.map((c) => ({ relPath: c.relPath, kind: c.kind, linesChanged: c.after.split('\n').length })),
    testResult,
    summary: entry.summary,
  };
}

export function applySimulation(simId, { force = false } = {}) {
  const sim = SIMULATIONS.get(simId);
  if (!sim) throw new Error('Simulation expired or not found.');
  if (!force) {
    const conflicts = [];
    for (const c of sim.changes) {
      const { resolved } = resolveSafePath(sim.workspaceRoot, c.relPath);
      const exists = fs.existsSync(resolved);
      if (c.beforeHash === null && exists) {
        conflicts.push(c.relPath);
      } else if (c.beforeHash !== null) {
        if (!exists) {
          conflicts.push(c.relPath);
        } else {
          const curHash = sha256(fs.readFileSync(resolved, 'utf8'));
          if (curHash !== c.beforeHash) conflicts.push(c.relPath);
        }
      }
    }
    if (conflicts.length > 0) {
      const err = new Error(`Workspace changed after simulation (${conflicts.join(', ')}). Re-run /simulate before applying.`);
      err.conflicts = conflicts;
      throw err;
    }
  }
  const appliedFiles = [];
  for (const c of sim.changes) {
    const { resolved } = resolveSafePath(sim.workspaceRoot, c.relPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, c.after, 'utf8');
    appliedFiles.push(c.relPath);
  }
  SIMULATIONS.delete(simId);
  if (sim.sandboxDir) fs.rmSync(sim.sandboxDir, { recursive: true, force: true });
  return { ok: true, appliedFiles };
}
