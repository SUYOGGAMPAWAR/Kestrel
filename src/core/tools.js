import fs from 'node:fs';
import dns from 'node:dns/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { buildRagIndex, queryRagIndex } from './rag.js';
import { createDocumentFile } from './docgen.js';

const IGNORE_DIRS = new Set(['.git', 'node_modules', 'target', 'dist', 'build', '.venv', '__pycache__']);
const editHistoryByRoot = new Map();

function getRootHistory(workspaceRoot) {
  const key = path.resolve(workspaceRoot || process.cwd());
  if (!editHistoryByRoot.has(key)) {
    editHistoryByRoot.set(key, { undo: [], redo: [] });
  }
  return editHistoryByRoot.get(key);
}

export function getEditHistoryStatus(workspaceRoot) {
  if (!workspaceRoot) {
    let undoCount = 0;
    let redoCount = 0;
    for (const h of editHistoryByRoot.values()) {
      undoCount += h.undo.length;
      redoCount += h.redo.length;
    }
    return { canUndo: undoCount > 0, canRedo: redoCount > 0, undoCount, redoCount };
  }
  const h = getRootHistory(workspaceRoot);
  return {
    canUndo: h.undo.length > 0,
    canRedo: h.redo.length > 0,
    undoCount: h.undo.length,
    redoCount: h.redo.length,
  };
}

function recordFileEdit(entry) {
  const h = getRootHistory(entry.workspaceRoot);
  h.undo.push(entry);
  if (h.undo.length > 50) h.undo.shift();
  h.redo.length = 0;
}

export function undoLastFileEdit(workspaceRoot) {
  const targetKey = workspaceRoot
    ? path.resolve(workspaceRoot)
    : [...editHistoryByRoot.keys()].reverse().find((k) => editHistoryByRoot.get(k).undo.length > 0);
  if (!targetKey) return { ok: false, error: 'Nothing to undo' };
  const h = getRootHistory(targetKey);
  const entry = h.undo.pop();
  if (!entry) return { ok: false, error: 'Nothing to undo' };
  const { resolved, rel } = resolveSafePath(entry.workspaceRoot, entry.path);
  if (fs.existsSync(resolved)) {
    const current = fs.readFileSync(resolved, 'utf8');
    if (current !== entry.afterContent) {
      h.undo.push(entry);
      return { ok: false, error: `Conflict: ${rel} was modified externally since last agent edit.` };
    }
  }
  if (entry.existedBefore) {
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, entry.beforeContent, 'utf8');
  } else if (fs.existsSync(resolved)) {
    fs.unlinkSync(resolved);
  }
  h.redo.push(entry);
  return { ok: true, path: rel, ...getEditHistoryStatus(targetKey) };
}

export function redoLastFileEdit(workspaceRoot) {
  const targetKey = workspaceRoot
    ? path.resolve(workspaceRoot)
    : [...editHistoryByRoot.keys()].reverse().find((k) => editHistoryByRoot.get(k).redo.length > 0);
  if (!targetKey) return { ok: false, error: 'Nothing to redo' };
  const h = getRootHistory(targetKey);
  const entry = h.redo.pop();
  if (!entry) return { ok: false, error: 'Nothing to redo' };
  const { resolved, rel } = resolveSafePath(entry.workspaceRoot, entry.path);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, entry.afterContent, 'utf8');
  h.undo.push(entry);
  return { ok: true, path: rel, ...getEditHistoryStatus(targetKey) };
}

export const TOOL_DEFINITIONS = [
  {
    name: 'list_files',
    description: 'List immediate files and directories inside a workspace-relative path.',
    requiresApproval: false,
    parameters: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: 'Relative directory path (defaults to ".")' },
      },
    },
  },
  {
    name: 'find_files',
    description: 'Recursively find workspace files matching an optional substring or glob-like pattern.',
    requiresApproval: false,
    parameters: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: 'Relative starting directory (defaults to ".")' },
        pattern: { type: 'string', description: 'Optional filename/path substring or *.ext filter' },
      },
    },
  },
  {
    name: 'grep_search',
    description: 'Search text or regex across workspace files, returning path:line matches.',
    requiresApproval: false,
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search text or regex pattern' },
        dir: { type: 'string', description: 'Relative directory to search (defaults to ".")' },
        isRegex: { type: 'boolean', description: 'Treat query as regular expression (default false)' },
        caseSensitive: { type: 'boolean', description: 'Case-sensitive search (default false)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'read_file',
    description: 'Read a text file from the workspace with optional 1-based line range.',
    requiresApproval: false,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workspace-relative file path' },
        startLine: { type: 'integer', description: '1-based start line (optional)' },
        endLine: { type: 'integer', description: '1-based end line (optional)' },
      },
      required: ['path'],
    },
  },
  {
    name: 'edit_file',
    description: 'Surgically replace an exact target text block inside an existing workspace file. Prefer over write_file for edits. Requires approval.',
    requiresApproval: true,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workspace-relative file path' },
        target: { type: 'string', description: 'Exact existing substring to replace' },
        replacement: { type: 'string', description: 'New content to substitute in place of target' },
        replaceAll: { type: 'boolean', description: 'Replace all occurrences if true (default false)' },
      },
      required: ['path', 'target', 'replacement'],
    },
  },
  {
    name: 'write_file',
    description: 'Create a new file or completely overwrite an existing file in the workspace. Requires approval.',
    requiresApproval: true,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workspace-relative file path' },
        content: { type: 'string', description: 'Full file content to write' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'create_document',
    description: 'Create a formatted PDF, PowerPoint (.pptx), Word (.docx), CSV, HTML, or Markdown document in the workspace. Requires approval.',
    requiresApproval: true,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workspace-relative output path (e.g. docs/report.pdf or deck.pptx)' },
        format: { type: 'string', description: 'pdf, pptx, docx, csv, html, or md (inferred from extension if omitted)' },
        title: { type: 'string', description: 'Document or presentation title' },
        subtitle: { type: 'string', description: 'Optional subtitle or author/date line' },
        sections: {
          type: 'array',
          description: 'Array of sections or slides: [{ heading, body, bullets, table }]',
          items: {
            type: 'object',
            properties: {
              heading: { type: 'string' },
              body: { type: 'string' },
              bullets: { type: 'array', items: { type: 'string' } },
              table: { type: 'array', items: { type: 'array', items: { type: 'string' } } },
            },
          },
        },
      },
      required: ['path', 'title', 'sections'],
    },
  },
  {
    name: 'run_shell',
    description: 'Execute a shell command inside the workspace root (tests, builds, git, scripts). Requires approval.',
    requiresApproval: true,
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to execute' },
      },
      required: ['command'],
    },
  },
  {
    name: 'rag_search',
    description: 'Search indexed knowledge across approved data directories and workspace docs, returning ranked passages with exact path:line citations.',
    requiresApproval: false,
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Natural language question or keywords to retrieve grounded excerpts for' },
        topK: { type: 'integer', description: 'Number of passages to return (1-10, default 5)' },
        pathPrefix: { type: 'string', description: 'Optional relative path prefix filter' },
      },
      required: ['query'],
    },
  },
  {
    name: 'fetch_url',
    description: 'Fetch a public HTTPS/HTTP documentation page and return readable text (blocks private/local hosts).',
    requiresApproval: false,
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Public http(s) URL to read' },
      },
      required: ['url'],
    },
  },
];

function isInsideRoot(rootDir, targetDir) {
  const rel = path.relative(rootDir, targetDir);
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function resolveSafePath(workspaceRoot, targetPath = '.') {
  const root = path.resolve(workspaceRoot || process.cwd());
  const resolved = path.resolve(root, targetPath || '.');
  if (!isInsideRoot(root, resolved)) {
    throw new Error(`Path escapes workspace root: ${targetPath}`);
  }

  const realRoot = fs.existsSync(root) ? fs.realpathSync(root) : root;
  if (fs.existsSync(resolved)) {
    const realTarget = fs.realpathSync(resolved);
    if (!isInsideRoot(realRoot, realTarget)) {
      throw new Error(`Path escapes workspace root via symlink: ${targetPath}`);
    }
  } else {
    let ancestor = path.dirname(resolved);
    while (ancestor && ancestor !== path.dirname(ancestor) && !fs.existsSync(ancestor)) {
      ancestor = path.dirname(ancestor);
    }
    if (ancestor && fs.existsSync(ancestor)) {
      const realAncestor = fs.realpathSync(ancestor);
      if (!isInsideRoot(realRoot, realAncestor)) {
        throw new Error(`Path escapes workspace root via symlink: ${targetPath}`);
      }
    }
  }

  const rel = path.relative(root, resolved);
  return { root, resolved, rel: (rel || '.').replace(/\\/g, '/') };
}

export function getToolsForBot(bot) {
  const allowed = new Set(bot?.tools || []);
  return TOOL_DEFINITIONS.filter((t) => allowed.has(t.name));
}

export function walkWorkspaceFiles(rootDir, currentDir, out = [], limit = 400) {
  if (out.length >= limit || !fs.existsSync(currentDir)) return out;
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    if (out.length >= limit) break;
    if (IGNORE_DIRS.has(entry.name)) continue;
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      walkWorkspaceFiles(rootDir, full, out, limit);
    } else if (entry.isFile()) {
      out.push(path.relative(rootDir, full).replace(/\\/g, '/'));
    }
  }
  return out;
}

export function getWorkspaceSnapshot(workspaceRoot) {
  try {
    const root = path.resolve(workspaceRoot || process.cwd());
    if (!fs.existsSync(root)) return '';
    const top = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((e) => !IGNORE_DIRS.has(e.name))
      .slice(0, 35)
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
    const manifests = ['package.json', 'Cargo.toml', 'pyproject.toml', 'go.mod', 'Makefile', 'project.godot'].filter((f) =>
      fs.existsSync(path.join(root, f))
    );
    const files = walkWorkspaceFiles(root, root, [], 35);
    let docHint = '';
    const sampleDoc = files.find((f) => /(?:readme|design|spec|concept).*\.md$/i.test(f)) || files.find((f) => /\.md$/i.test(f));
    if (sampleDoc) {
      try {
        const lines = fs
          .readFileSync(path.join(root, sampleDoc), 'utf8')
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean)
          .slice(0, 4)
          .join(' | ')
          .slice(0, 240);
        if (lines) docHint = `\nKey doc (${sampleDoc}): ${lines}`;
      } catch {
        // ignore doc preview error
      }
    }
    return [
      `Workspace root: ${root}`,
      `Top entries: ${top.join(', ') || '(empty)'}`,
      files.length ? `Files (${files.length}${files.length >= 35 ? '+' : ''}): ${files.join(', ')}` : '',
      manifests.length ? `Manifests: ${manifests.join(', ')}` : '',
    ]
      .filter(Boolean)
      .join('\n') + docHint;
  } catch {
    return '';
  }
}

export function buildApprovalDiff(toolCall, workspaceRoot) {
  if (!toolCall) return '';
  if (toolCall.name === 'edit_file') {
    const oldLines = String(toolCall.args?.target || '')
      .split('\n')
      .slice(0, 20)
      .map((l) => `- ${l}`);
    const newLines = String(toolCall.args?.replacement || '')
      .split('\n')
      .slice(0, 20)
      .map((l) => `+ ${l}`);
    return `--- ${toolCall.args?.path || ''}\n+++ ${toolCall.args?.path || ''}\n${[...oldLines, ...newLines].join('\n')}`;
  }
  if (toolCall.name === 'write_file') {
    let existed = false;
    try {
      const { resolved } = resolveSafePath(workspaceRoot, toolCall.args?.path);
      existed = fs.existsSync(resolved);
    } catch {
      existed = false;
    }
    const preview = String(toolCall.args?.content || '')
      .split('\n')
      .slice(0, 24)
      .map((l) => `+ ${l}`)
      .join('\n');
    return `${existed ? 'OVERWRITE' : 'CREATE'} ${toolCall.args?.path || ''}\n${preview}`;
  }
  return '';
}

export function isPrivateOrLocalHost(hostname) {
  let host = String(hostname || '').trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return true;

  // Handle IPv4-mapped IPv6 addresses (e.g. ::ffff:127.0.0.1 or URL-normalized ::ffff:7f00:1)
  if (host.startsWith('::ffff:')) {
    const mapped = host.slice(7);
    if (/^\d+\.\d+\.\d+\.\d+$/.test(mapped)) {
      return isPrivateOrLocalHost(mapped);
    }
    const hexParts = mapped.split(':');
    if (hexParts.length === 2) {
      const hi = parseInt(hexParts[0], 16);
      const lo = parseInt(hexParts[1], 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
        return isPrivateOrLocalHost(ipv4);
      }
    }
  }

  // IPv4 private, loopback, link-local, CGNAT (100.64.0.0/10), unspecified, multicast/reserved
  if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)) return true;
  if (/^(22[4-9]|23\d|24\d|25[0-5])\./.test(host)) return true;

  // IPv6 loopback, unspecified, ULA (fc00::/7), link-local (fe80::/10)
  if (
    host === '::1' ||
    host === '::' ||
    (host.includes(':') && (host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80:') || host.startsWith('ff')))
  ) {
    return true;
  }
  return false;
}

function extractHtmlMetaAndLinks(html) {
  const decode = (s) =>
    String(s || '')
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .trim();

  const headerLines = [];
  const meta = {};
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (titleMatch?.[1]) {
    meta.title = decode(titleMatch[1]);
    headerLines.push(`Title: ${meta.title}`);
  }

  for (const attr of ['og:title', 'og:description', 'twitter:description', 'description', 'og:video', 'og:video:secure_url', 'og:image', 'twitter:image']) {
    const re = new RegExp(
      `<meta[^>]+(?:property|name)=["']${attr}["'][^>]+content=["']([\\s\\S]*?)["']|<meta[^>]+content=["']([\\s\\S]*?)["'][^>]+(?:property|name)=["']${attr}["']`,
      'i'
    );
    const m = html.match(re);
    const val = decode(m?.[1] || m?.[2] || '');
    if (val) {
      meta[attr] = val;
      if (!attr.includes('video') && !attr.includes('image')) {
        headerLines.push(`${attr}: ${val}`);
      }
    }
  }

  const ghUrls = [
    ...new Set(
      [...html.matchAll(/https?:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/tree\/[^\s"'<>)]+)?/gi)].map((m) =>
        m[0].replace(/[),.;]+$/, '')
      )
    ),
  ].slice(0, 8);
  if (ghUrls.length) headerLines.push(`GitHub links: ${ghUrls.join(', ')}`);

  return {
    prefix: headerLines.length ? `${headerLines.join('\n')}\n\n` : '',
    meta,
    mediaUrls: {
      videoUrl: meta['og:video:secure_url'] || meta['og:video'] || '',
      imageUrl: meta['og:image'] || meta['twitter:image'] || '',
    },
  };
}

export function validatePublicUrl(url) {
  let parsedUrl;
  try {
    parsedUrl = new URL(String(url || ''));
  } catch {
    return { ok: false, error: 'Invalid URL' };
  }
  if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
    return { ok: false, error: 'Only http and https URLs are supported' };
  }
  if (isPrivateOrLocalHost(parsedUrl.hostname)) {
    return { ok: false, error: 'Access to local or private network addresses is blocked' };
  }
  return { ok: true, parsedUrl };
}

async function validatePublicUrlWithDns(url) {
  const check = validatePublicUrl(url);
  if (!check.ok) return check;
  const host = check.parsedUrl.hostname.replace(/^\[|\]$/g, '');
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':')) {
    return check;
  }
  try {
    const records = await dns.lookup(host, { all: true });
    for (const rec of records) {
      if (isPrivateOrLocalHost(rec.address)) {
        return { ok: false, error: 'Resolved IP address is private or local' };
      }
    }
  } catch {
    // Allow fetch() to surface DNS resolution errors if lookup fails
  }
  return check;
}

async function safePublicFetch(url, { signal, maxRedirects = 5 } = {}) {
  let currentUrl = String(url || '');
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const check = await validatePublicUrlWithDns(currentUrl);
    if (!check.ok) return check;
    const res = await fetch(check.parsedUrl.toString(), { signal, redirect: 'manual' });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) return { ok: false, error: `HTTP ${res.status} redirect without Location` };
      currentUrl = new URL(loc, check.parsedUrl).toString();
      continue;
    }
    return { ok: true, res, finalUrl: res.url || check.parsedUrl.toString() };
  }
  return { ok: false, error: 'Too many redirects' };
}

export async function fetchPublicUrl(url, { raw = false } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const fetched = await safePublicFetch(url, { signal: controller.signal });
    if (!fetched.ok) return fetched;
    const { res, finalUrl } = fetched;
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const text = await res.text();
    const isHtml = !raw && /<(?:html|head|meta|title)\b/i.test(text);
    const extracted = isHtml ? extractHtmlMetaAndLinks(text) : { prefix: '', meta: {}, mediaUrls: {} };
    const cleaned = text
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const content = raw ? text.slice(0, 24000) : `${extracted.prefix}${cleaned}`.slice(0, 16000);
    return {
      ok: true,
      url: finalUrl,
      content,
      meta: extracted.meta,
      mediaUrls: extracted.mediaUrls,
    };
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchPublicMedia(url, { maxBytes = 20 * 1024 * 1024 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const fetched = await safePublicFetch(url, { signal: controller.signal });
    if (!fetched.ok) return fetched;
    const { res } = fetched;
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const contentLen = Number(res.headers.get('content-length') || 0);
    if (contentLen > maxBytes) {
      return { ok: false, error: 'Media exceeds 20MB limit' };
    }
    const mimeType = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!/^(image|video)\//i.test(mimeType)) {
      return { ok: false, error: `Unsupported media content-type: ${mimeType || 'unknown'}` };
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) {
      return { ok: false, error: 'Media exceeds 20MB limit' };
    }
    return {
      ok: true,
      mimeType,
      name: path.basename(new URL(fetched.finalUrl).pathname) || 'reel-media',
      data: buf.toString('base64'),
    };
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    clearTimeout(timer);
  }
}

export function classifyRiskyAction(toolName, args = {}, governance = {}) {
  if (toolName === 'run_shell') {
    const cmd = String(args?.command || '');
    if (/(?:^|[;&|\s])(?:rm\s+-[rf]*|rmdir|del\s+\/[fq]|unlink)\b/i.test(cmd)) {
      return { risky: true, category: 'delete', reason: 'Command deletes files or directories' };
    }
    if (/\bgit\s+(?:push|reset\s+--hard|clean\s+-[fd]+)/i.test(cmd)) {
      return { risky: true, category: 'git_push', reason: 'Command pushes or destructively resets Git history' };
    }
  }
  if (toolName === 'fetch_url') {
    const allowed = Array.isArray(governance?.allowedFetchDomains) ? governance.allowedFetchDomains : [];
    if (allowed.length) {
      try {
        const host = new URL(String(args?.url || '')).hostname.toLowerCase();
        const isAllowed = allowed.some((d) => host === d || host.endsWith(`.${d}`));
        if (!isAllowed) {
          return { risky: true, category: 'external_fetch', reason: `External domain "${host}" is not in admin allowlist` };
        }
      } catch {
        return { risky: true, category: 'external_fetch', reason: 'Invalid external URL' };
      }
    }
  }
  return { risky: false, category: '', reason: '' };
}

export function executeShellCommand(command, { cwd, timeoutMs = 60000, onData, signal, sandboxMode = 'none', requireSandbox = false } = {}) {
  return new Promise((resolve) => {
    const start = Date.now();
    const isWin = process.platform === 'win32';
    const workDir = cwd || process.cwd();
    const safeEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (/(_API_KEY|_SECRET|_TOKEN|^FIREBASE_|^GOOGLE_CLIENT_|^KESTREL_|^KESTRYN_)/i.test(k)) continue;
      safeEnv[k] = v;
    }

    let spawnCmd;
    let spawnArgs;
    if (sandboxMode === 'docker') {
      spawnCmd = 'docker';
      spawnArgs = [
        'run', '--rm', '--network=none', '--cap-drop=ALL', '--read-only',
        '-v', `${workDir}:/workspace:rw`, '-w', '/workspace',
        'alpine:3.20', 'sh', '-lc', command,
      ];
    } else if (sandboxMode === 'bwrap' && !isWin) {
      spawnCmd = 'bwrap';
      spawnArgs = [
        '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc',
        '--bind', workDir, workDir, '--unshare-net', '--chdir', workDir,
        '/bin/sh', '-lc', command,
      ];
    } else if (requireSandbox) {
      resolve({
        ok: false,
        exitCode: 1,
        stdout: '',
        stderr: `Sandbox required (${sandboxMode}) but unavailable on this platform.`,
        durationMs: Date.now() - start,
        timedOut: false,
      });
      return;
    } else {
      const unixShell = !isWin && fs.existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';
      spawnCmd = isWin ? (process.env.COMSPEC || 'cmd.exe') : unixShell;
      spawnArgs = isWin ? ['/d', '/s', '/c', command] : [unixShell.endsWith('bash') ? '-lc' : '-c', command];
    }

    const child = spawn(spawnCmd, spawnArgs, {
      cwd: workDir,
      env: safeEnv,
      ...(isWin ? { windowsHide: true } : sandboxMode === 'none' ? { detached: true } : {}),
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const killTree = () => {
      if (process.platform === 'win32' && child.pid) {
        spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true });
      } else if (child.pid) {
        try {
          process.kill(-child.pid, 'SIGTERM');
        } catch {
          child.kill('SIGTERM');
        }
      } else {
        child.kill('SIGTERM');
      }
    };

    const onAbort = () => killTree();
    if (signal?.aborted) killTree();
    else signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      stdout += text;
      if (stdout.length > 64000) stdout = `${stdout.slice(0, 64000)}\n...[truncated]`;
      onData?.('stdout', text);
    });

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      stderr += text;
      if (stderr.length > 32000) stderr = `${stderr.slice(0, 32000)}\n...[truncated]`;
      onData?.('stderr', text);
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({
        exitCode: 1,
        stdout,
        stderr: `${stderr}\n${err.message}`.trim(),
        durationMs: Date.now() - start,
        timedOut,
      });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        exitCode: code ?? (timedOut ? 124 : 1),
        stdout,
        stderr,
        durationMs: Date.now() - start,
        timedOut,
      });
    });
  });
}

export async function runToolCall(name, args = {}, { workspaceRoot, onShellData, approvedDataDirs, store, signal } = {}) {
  switch (name) {
    case 'list_files': {
      const { resolved, rel } = resolveSafePath(workspaceRoot, args.dir || '.');
      if (!fs.existsSync(resolved)) {
        return { ok: false, error: `Directory not found: ${rel}` };
      }
      const entries = fs
        .readdirSync(resolved, { withFileTypes: true })
        .filter((e) => !IGNORE_DIRS.has(e.name))
        .slice(0, 200)
        .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
      return { ok: true, dir: rel, entries };
    }

    case 'find_files': {
      const { root, resolved, rel } = resolveSafePath(workspaceRoot, args.dir || '.');
      if (!fs.existsSync(resolved)) {
        return { ok: false, error: `Directory not found: ${rel}` };
      }
      let files = walkWorkspaceFiles(root, resolved, [], 400);
      const pattern = String(args.pattern || '').trim();
      if (pattern) {
        if (pattern.includes('*')) {
          const re = new RegExp(
            `^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`,
            'i'
          );
          files = files.filter((f) => re.test(f) || re.test(path.basename(f)));
        } else {
          const lower = pattern.toLowerCase();
          files = files.filter((f) => f.toLowerCase().includes(lower));
        }
      }
      return { ok: true, dir: rel, count: files.length, files: files.slice(0, 200) };
    }

    case 'grep_search': {
      const query = String(args.query || '');
      if (!query) return { ok: false, error: 'query is required' };
      const { root, resolved, rel } = resolveSafePath(workspaceRoot, args.dir || '.');
      if (!fs.existsSync(resolved)) {
        return { ok: false, error: `Directory not found: ${rel}` };
      }
      let matcher;
      if (args.isRegex) {
        if (query.length > 500) return { ok: false, error: 'Regex pattern too long (max 500 chars)' };
        try {
          matcher = new RegExp(query, args.caseSensitive ? '' : 'i');
        } catch (err) {
          return { ok: false, error: `Invalid regex: ${err.message}` };
        }
      }
      const needle = args.caseSensitive ? query : query.toLowerCase();
      const files = walkWorkspaceFiles(root, resolved, [], 400);
      const matches = [];

      for (const fileRel of files) {
        if (matches.length >= 80) break;
        const full = path.join(root, fileRel);
        let stat;
        try {
          stat = fs.statSync(full);
        } catch {
          continue;
        }
        if (stat.size > 512 * 1024) continue;
        let text;
        try {
          text = fs.readFileSync(full, 'utf8');
        } catch {
          continue;
        }
        if (text.includes('\u0000')) continue;
        const lines = text.split('\n');
        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i];
          const hit = matcher
            ? matcher.test(line)
            : (args.caseSensitive ? line : line.toLowerCase()).includes(needle);
          if (hit) {
            matches.push({ path: fileRel, line: i + 1, text: line.trim().slice(0, 200) });
            if (matches.length >= 80) break;
          }
        }
      }
      return { ok: true, dir: rel, count: matches.length, matches };
    }

    case 'read_file': {
      const { resolved, rel } = resolveSafePath(workspaceRoot, args.path);
      if (!fs.existsSync(resolved)) {
        return { ok: false, error: `File not found: ${rel}` };
      }
      const stat = fs.statSync(resolved);
      if (stat.isDirectory()) {
        return { ok: false, error: `${rel} is a directory` };
      }
      const raw = fs.readFileSync(resolved, 'utf8');
      const lines = raw.split('\n');
      const start = Math.max(1, Number(args.startLine || 1));
      const end = Math.min(lines.length, Number(args.endLine || Math.min(lines.length, start + 299)));
      const slice = lines.slice(start - 1, end).join('\n');
      const truncated = slice.length > 24000 ? `${slice.slice(0, 24000)}\n...[truncated]` : slice;
      return {
        ok: true,
        path: rel,
        totalLines: lines.length,
        startLine: start,
        endLine: end,
        content: truncated,
      };
    }

    case 'edit_file': {
      const { resolved, rel } = resolveSafePath(workspaceRoot, args.path);
      if (!fs.existsSync(resolved)) {
        return { ok: false, error: `File not found: ${rel}` };
      }
      const original = fs.readFileSync(resolved, 'utf8');
      const target = String(args.target ?? '');
      const replacement = String(args.replacement ?? '');
      if (!target) {
        return { ok: false, error: 'target must be a non-empty string' };
      }
      const occurrences = original.split(target).length - 1;
      if (occurrences === 0) {
        return { ok: false, error: `target not found in ${rel}` };
      }
      if (occurrences > 1 && !args.replaceAll) {
        return { ok: false, error: `target matched ${occurrences} times in ${rel}; provide more context or set replaceAll: true` };
      }
      const updated = args.replaceAll
        ? original.split(target).join(replacement)
        : original.replace(target, () => replacement);
      fs.writeFileSync(resolved, updated, 'utf8');
      recordFileEdit({
        workspaceRoot,
        path: rel,
        existedBefore: true,
        beforeContent: original,
        afterContent: updated,
      });
      return { ok: true, path: rel, replacements: args.replaceAll ? occurrences : 1 };
    }

    case 'write_file': {
      const { resolved, rel } = resolveSafePath(workspaceRoot, args.path);
      const existedBefore = fs.existsSync(resolved);
      const beforeContent = existedBefore ? fs.readFileSync(resolved, 'utf8') : '';
      const afterContent = String(args.content ?? '');
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
      fs.writeFileSync(resolved, afterContent, 'utf8');
      recordFileEdit({
        workspaceRoot,
        path: rel,
        existedBefore,
        beforeContent,
        afterContent,
      });
      return { ok: true, path: rel, bytes: Buffer.byteLength(afterContent, 'utf8') };
    }

    case 'create_document': {
      const { resolved, rel } = resolveSafePath(workspaceRoot, args.path);
      const out = createDocumentFile(resolved, args);
      return { ok: true, path: rel, ...out };
    }

    case 'run_shell': {
      const gov = store?.getGovernance?.() || {};
      const result = await executeShellCommand(String(args.command || ''), {
        cwd: workspaceRoot,
        onData: onShellData,
        signal,
        sandboxMode: gov.sandboxMode || 'none',
        requireSandbox: Boolean(gov.requireSandbox),
      });
      return { ok: result.exitCode === 0, ...result };
    }

    case 'rag_search': {
      const query = String(args.query || '').trim();
      if (!query) return { ok: false, error: 'query is required' };
      const roots =
        Array.isArray(approvedDataDirs) && approvedDataDirs.length
          ? approvedDataDirs
          : [path.resolve(workspaceRoot || process.cwd())];
      let index = store?.getRagIndex?.();
      const sameRoots =
        index?.roots?.length === roots.length && roots.every((r, idx) => path.resolve(r) === path.resolve(index.roots[idx] || ''));
      if (!index || !sameRoots) {
        index = buildRagIndex(roots);
        store?.saveRagIndex?.(index);
      }
      const res = queryRagIndex(index, query, {
        topK: args.topK,
        pathPrefix: args.pathPrefix,
      });
      store?.recordAudit?.({
        type: 'rag_search',
        details: { query: query.slice(0, 120), hits: res.results.length },
      });
      return res;
    }

    case 'fetch_url':
      return fetchPublicUrl(args.url);

    default:
      return { ok: false, error: `Unknown tool: ${name}` };
  }
}
