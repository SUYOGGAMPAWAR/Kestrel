import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { executeShellCommand } from './tools.js';

export const VALID_PERMISSION_MODES = new Set(['ask', 'auto_edit', 'plan_only']);
export const VALID_EFFORT_LEVELS = new Set(['low', 'medium', 'high']);

export const CRAFT_TRANSITIONS_SPEC = [
  '## High-Craft UI Transitions (`/craft-transitions`)',
  '- **Dark-mode wipe**: radial `clip-path` / `startViewTransition` spread from the theme toggle.',
  '- **Number odometer**: roll changing digits vertically (`tabular-nums`) instead of swapping.',
  '- **Text decode**: brief character-scramble settle into headlines.',
  '- **Drag lift**: card lifts with deeper shadow while surrounding list items part.',
  '- **Avatar fan-out**: stacked avatars/dots spread apart on hover.',
  '- **Toast stack**: notifications compress into a pile and expand on hover.',
  '- **Swipe actions**: row slides to stretch/reveal trailing action buttons.',
  '- **Checkmark draw**: SVG circle closes and tick draws via `stroke-dashoffset`.',
  '- **Carousel depth**: side cards scale down and blur while center card stays sharp.',
  '- **Delete collapse**: row folds/collapses height smoothly before removal.',
  '- **Pulse to confirm**: brief pulse ring on Save/Copy/Submit success.',
  '- **Expand same element & Mask reveal**: grow/unmask (`clip-path`) into detail views rather than hard swaps.',
  '- **Crossfade icons with blur**: icon state changes use subtle scale + blur.',
  '- **Stage the focus & Rubber-band scroll**: dim/blur background around modals/menus; `overscroll-behavior: contain`.',
  '- **Fitts, Hick, Doherty & Frequency of use**: ≥44px primary targets, fewer visible choices, <400ms feedback, and minimal motion on high-frequency controls.',
  '- Always respect `@media (prefers-reduced-motion: reduce)`.',
].join('\n');

export function applyCraftTransitionsToProject(workspaceRoot) {
  const root = path.resolve(workspaceRoot || process.cwd());
  const target = fs.existsSync(path.join(root, 'CLAUDE.md'))
    ? path.join(root, 'CLAUDE.md')
    : path.join(root, 'KESTREL.md');
  const existing = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : `# ${path.basename(root) || 'Project'}\n`;
  if (existing.includes('High-Craft UI Transitions')) {
    return { updated: false, path: path.basename(target) };
  }
  const sep = existing.endsWith('\n') ? '\n' : '\n\n';
  fs.writeFileSync(target, `${existing}${sep}${CRAFT_TRANSITIONS_SPEC}\n`, 'utf8');
  return { updated: true, path: path.basename(target) };
}

export function loadProjectMemory(workspaceRoot) {
  if (!workspaceRoot) return '';
  const root = path.resolve(workspaceRoot);
  const candidates = ['CLAUDE.md', 'KESTREL.md', path.join('.kestrel', 'CLAUDE.md'), path.join('.kestrel', 'memory.md')];
  const parts = [];
  for (const rel of candidates) {
    const full = path.join(root, rel);
    if (!fs.existsSync(full)) continue;
    try {
      const text = fs.readFileSync(full, 'utf8').trim();
      if (text) parts.push(`=== ${rel} ===\n${text.slice(0, 4000)}`);
    } catch {
      // ignore unreadable memory files
    }
  }
  return parts.join('\n\n').slice(0, 6500);
}

export function initProjectMemory(workspaceRoot) {
  const root = path.resolve(workspaceRoot || process.cwd());
  const target = path.join(root, 'KESTREL.md');
  if (fs.existsSync(target)) {
    return { created: false, path: 'KESTREL.md', content: fs.readFileSync(target, 'utf8') };
  }
  const pkgPath = path.join(root, 'package.json');
  let testCmd = 'npm test';
  let name = path.basename(root) || 'Project';
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg.name) name = pkg.name;
      if (pkg.scripts?.test) testCmd = 'npm test';
    } catch {
      // ignore
    }
  } else if (fs.existsSync(path.join(root, 'pyproject.toml'))) {
    testCmd = 'pytest';
  } else if (fs.existsSync(path.join(root, 'Cargo.toml'))) {
    testCmd = 'cargo test';
  }
  const content = [
    `# ${name}`,
    '',
    '## Commands',
    `- Test: \`${testCmd}\``,
    '',
    '## Project Rules',
    '- Inspect existing files with `find_files`, `grep_search`, and `read_file` before editing.',
    '- Keep changes minimal and run tests after edits.',
    '',
  ].join('\n');
  fs.writeFileSync(target, content, 'utf8');
  return { created: true, path: 'KESTREL.md', content };
}

export function appendProjectMemory(workspaceRoot, note) {
  const root = path.resolve(workspaceRoot || process.cwd());
  const target = fs.existsSync(path.join(root, 'CLAUDE.md'))
    ? path.join(root, 'CLAUDE.md')
    : path.join(root, 'KESTREL.md');
  const line = `- ${String(note || '').trim()}\n`;
  fs.appendFileSync(target, `\n${line}`, 'utf8');
  return path.basename(target);
}

export function loadWorkspaceHooks(workspaceRoot) {
  if (!workspaceRoot) return {};
  const root = path.resolve(workspaceRoot);
  for (const rel of [path.join('.kestrel', 'hooks.json'), path.join('.claude', 'settings.json')]) {
    const full = path.join(root, rel);
    if (!fs.existsSync(full)) continue;
    try {
      const json = JSON.parse(fs.readFileSync(full, 'utf8'));
      if (json?.hooks && typeof json.hooks === 'object') return json.hooks;
      if (json?.PreToolUse || json?.PostToolUse || json?.Stop) return json;
    } catch {
      // ignore malformed hook config
    }
  }
  return {};
}

export async function runLifecycleHooks(eventName, { workspaceRoot, toolName = '', toolArgs = {}, trusted = false } = {}) {
  if (!trusted) return { blocked: false, outputs: [], skippedUntrusted: true };
  const hooks = loadWorkspaceHooks(workspaceRoot);
  const entries = Array.isArray(hooks?.[eventName]) ? hooks[eventName] : [];
  if (!entries.length) return { blocked: false, outputs: [] };

  const outputs = [];
  for (const item of entries) {
    const matcher = item?.matcher ? new RegExp(item.matcher, 'i') : null;
    if (matcher && toolName && !matcher.test(toolName)) continue;
    const cmd = typeof item === 'string' ? item : item?.command;
    if (!cmd) continue;
    const res = await executeShellCommand(cmd, { cwd: workspaceRoot, timeoutMs: 15000 });
    outputs.push({ command: cmd, exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr });
    if (eventName === 'PreToolUse' && res.exitCode === 2) {
      return {
        blocked: true,
        reason: (res.stderr || res.stdout || `Blocked by PreToolUse hook (${cmd})`).trim(),
        outputs,
      };
    }
  }
  return { blocked: false, outputs };
}

export function loadMcpServers(workspaceRoot, { trusted = false } = {}) {
  if (!workspaceRoot || !trusted) return {};
  const root = path.resolve(workspaceRoot);
  for (const rel of [path.join('.kestrel', 'mcp.json'), path.join('.claude', 'settings.json')]) {
    const full = path.join(root, rel);
    if (!fs.existsSync(full)) continue;
    try {
      const json = JSON.parse(fs.readFileSync(full, 'utf8'));
      if (json?.mcpServers && typeof json.mcpServers === 'object') return json.mcpServers;
    } catch {
      // ignore malformed mcp config
    }
  }
  return {};
}

export function callMcpStdioServer(serverConfig, method, params = {}, timeoutMs = 10000) {
  return new Promise((resolve) => {
    if (!serverConfig?.command) {
      return resolve({ ok: false, error: 'MCP server missing command' });
    }
    const child = spawn(serverConfig.command, serverConfig.args || [], {
      env: { ...process.env, ...(serverConfig.env || {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      resolve(res);
    };
    const timer = setTimeout(() => finish({ ok: false, error: 'MCP request timed out' }), timeoutMs);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      for (const line of stdout.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
          const msg = JSON.parse(trimmed);
          if (msg.id === 1) {
            finish(msg.error ? { ok: false, error: msg.error.message || JSON.stringify(msg.error) } : { ok: true, result: msg.result });
            return;
          }
        } catch {
          // wait for complete line
        }
      }
    });
    child.stderr.on('data', (c) => {
      stderr += c.toString();
    });
    child.on('error', (err) => finish({ ok: false, error: err.message }));
    child.on('close', () => finish({ ok: false, error: stderr.trim() || 'MCP server closed without response' }));

    const initReq = JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'kestrel', version: '1.0.0' } } });
    const callReq = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
    child.stdin.write(`${initReq}\n${callReq}\n`);
  });
}
