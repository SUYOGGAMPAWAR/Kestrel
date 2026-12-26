import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { deterministicAgentSpec, normalizeAgentSpec, sanitizeHandle } from './factory.js';
import { invokeModel } from './providers.js';
import { selectCandidateModelsForTier } from './router.js';
import { TOOL_DEFINITIONS, fetchPublicMedia, fetchPublicUrl, isPrivateOrLocalHost } from './tools.js';

const MAX_PLUGIN_BYTES = 24000;
const MAX_MEDIA_BYTES = 20 * 1024 * 1024;
const VALID_TOOLS = new Set(TOOL_DEFINITIONS.map((t) => t.name));
const MEDIA_MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.m4v': 'video/mp4',
};
const IGNORED_GH_OWNERS = new Set(['features', 'pricing', 'about', 'login', 'signup', 'marketplace', 'topics', 'explore', 'orgs', 'settings']);

export function extractGitHubUrls(text) {
  const found = [];
  const seen = new Set();
  for (const m of String(text || '').matchAll(/https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:\/tree\/[^\s"'<>)]+)?(?:\.git)?/gi)) {
    const owner = (m[1] || '').toLowerCase();
    if (IGNORED_GH_OWNERS.has(owner)) continue;
    const clean = m[0].replace(/[),.;!?]+$/, '');
    if (!seen.has(clean)) {
      seen.add(clean);
      found.push(clean);
    }
  }
  return found;
}

export function extractSearchQueriesFromText(text) {
  const queries = [];
  const raw = String(text || '').trim();
  const reelMatch = raw.match(/instagram\.com\/(?:reel|p)\/([A-Za-z0-9_-]+)/i);
  if (reelMatch?.[1]) {
    queries.push(`"${reelMatch[1]}" github`, `${reelMatch[1]} plugin github`);
  }

  // Extract clean text without URLs or boilerplate ask verbs
  const withoutUrls = raw
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/\b(find|search|clone|import|install|add|check out|from|this|the|that|reel|video|github|plugin|plugins|link in bio|please|for me|and|mentioned|observe)\b/gi, ' ')
    .replace(/[^\w+#.\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (withoutUrls.length >= 3) {
    queries.unshift(withoutUrls.slice(0, 80));
  }
  return [...new Set(queries)].filter(Boolean).slice(0, 3);
}

function createTimeoutSignal(parentSignal, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  const onParentAbort = () => controller.abort(parentSignal.reason);
  if (parentSignal) {
    if (parentSignal.aborted) controller.abort(parentSignal.reason);
    else parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onParentAbort);
    },
  };
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    const err = new Error('Plugin import aborted.');
    err.name = 'AbortError';
    throw err;
  }
}

export async function searchGitHubAndWeb(queries, { searchFn, signal } = {}) {
  const list = (Array.isArray(queries) ? queries : [queries]).map((q) => String(q || '').trim()).filter(Boolean);
  if (!list.length) return [];

  if (searchFn) {
    const out = [];
    for (const q of list.slice(0, 3)) {
      throwIfAborted(signal);
      const hits = await searchFn(q);
      if (Array.isArray(hits)) out.push(...hits);
      if (out.length) break;
    }
    return out;
  }

  const hits = [];
  for (const q of list.slice(0, 2)) {
    throwIfAborted(signal);
    const ghTimeout = createTimeoutSignal(signal, 4500);
    try {
      const apiRes = await fetch(
        `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=stars&order=desc&per_page=3`,
        {
          headers: {
            Accept: 'application/vnd.github+json',
            'User-Agent': 'Kestrel-Plugin-Importer',
          },
          signal: ghTimeout.signal,
        }
      );
      if (apiRes.ok) {
        const json = await apiRes.json();
        for (const item of json.items || []) {
          if (item?.clone_url) {
            hits.push({
              cloneUrl: item.clone_url,
              htmlUrl: item.html_url || item.clone_url,
              fullName: item.full_name || '',
              description: item.description || '',
              stars: item.stargazers_count || 0,
              source: 'github-api',
            });
          }
        }
      }
    } catch (err) {
      if (signal?.aborted) throwIfAborted(signal);
      // Fall through to DuckDuckGo web search
    } finally {
      ghTimeout.cleanup();
    }

    if (hits.length) break;
    throwIfAborted(signal);

    const ddgTimeout = createTimeoutSignal(signal, 4500);
    try {
      const webQ = /\bgithub\b/i.test(q) ? q : `site:github.com ${q}`;
      const webRes = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(webQ)}`, {
        headers: { 'User-Agent': 'Kestrel-Plugin-Importer' },
        signal: ddgTimeout.signal,
      });
      if (webRes.ok) {
        const html = await webRes.text();
        for (const ghUrl of extractGitHubUrls(html).slice(0, 3)) {
          hits.push({
            cloneUrl: parseGitHubOrGitSource(ghUrl)?.cloneUrl || `${ghUrl.replace(/\/$/, '')}.git`,
            htmlUrl: ghUrl,
            fullName: ghUrl.replace(/^https?:\/\/github\.com\//i, ''),
            description: '',
            stars: 0,
            source: 'web-search',
          });
        }
      }
    } catch (err) {
      if (signal?.aborted) throwIfAborted(signal);
      // network unavailable or blocked
    } finally {
      ddgTimeout.cleanup();
    }

    if (hits.length) break;
  }
  return hits;
}

const DOMAIN_PROFILES = [
  {
    domain: 'Game Development',
    defaultName: 'Game Developer',
    pattern: /\b(game|unity|godot|unreal|ue5|pygame|phaser|shader|glsl|hlsl|gameplay|physics|tilemap|sprite|npc|level design|ecs|ragdoll|collision|raycast)\b/i,
    capabilities: ['game-development', 'gameplay', 'godot', 'unity', 'unreal', 'physics', 'rendering', 'shaders', 'collision'],
    preferredTier: 'balanced',
    readOnly: false,
  },
  {
    domain: 'Security & AppSec',
    defaultName: 'Security Specialist',
    pattern: /\b(security|pentest|owasp|vulnerability|threat model|xss|sqli|ssrf|cve|audit|secrets)\b/i,
    capabilities: ['security', 'threat-modeling', 'vulnerabilities', 'appsec', 'auditing', 'auth'],
    preferredTier: 'frontier',
    readOnly: true,
  },
  {
    domain: 'DevOps & Infrastructure',
    defaultName: 'DevOps Engineer',
    pattern: /\b(devops|kubernetes|k8s|docker|terraform|helm|ci\/cd|github actions|argocd|prometheus|grafana|nginx|systemd)\b/i,
    capabilities: ['devops', 'kubernetes', 'docker', 'terraform', 'ci-cd', 'deployment', 'observability'],
    preferredTier: 'balanced',
    readOnly: false,
  },
  {
    domain: 'AI / ML Engineering',
    defaultName: 'ML Engineer',
    pattern: /\b(pytorch|tensorflow|machine learning|deep learning|neural|rag|embedding|llm|fine-tun|mlops|scikit|onnx|triton)\b/i,
    capabilities: ['machine-learning', 'ai', 'pytorch', 'training', 'inference', 'evals', 'mlops'],
    preferredTier: 'frontier',
    readOnly: false,
  },
  {
    domain: 'Frontend & UI Design',
    defaultName: 'Frontend & UI Specialist',
    pattern: /\b(frontend|react|vue|svelte|angular|css|tailwind|a11y|wcag|typography|ui design|component library)\b/i,
    capabilities: ['frontend', 'ui-design', 'css', 'accessibility', 'components', 'responsive-layout'],
    preferredTier: 'balanced',
    readOnly: false,
  },
  {
    domain: 'Mobile App Development',
    defaultName: 'Mobile Developer',
    pattern: /\b(flutter|dart|swiftui|xcode|kotlin|jetpack|android|ios|react native|mobile app)\b/i,
    capabilities: ['mobile', 'flutter', 'ios', 'android', 'swift', 'kotlin'],
    preferredTier: 'balanced',
    readOnly: false,
  },
  {
    domain: 'Database & Data Engineering',
    defaultName: 'Data Engineer',
    pattern: /\b(postgres|postgresql|sqlite|mysql|sql|migration|etl|data pipeline|warehouse|clickhouse|timescale)\b/i,
    capabilities: ['sql', 'databases', 'migrations', 'schemas', 'pipelines', 'etl'],
    preferredTier: 'balanced',
    readOnly: false,
  },
  {
    domain: 'QA & Test Automation',
    defaultName: 'QA Automation Specialist',
    pattern: /\b(playwright|cypress|selenium|pytest|e2e|test automation|regression|fuzzing|vitest|jest)\b/i,
    capabilities: ['testing', 'qa', 'e2e', 'automation', 'assertions', 'regression'],
    preferredTier: 'balanced',
    readOnly: false,
  },
];

function expandUserPath(rawPath) {
  const s = String(rawPath || '').trim();
  if (s === '~') return os.homedir();
  if (s.startsWith('~/')) return path.join(os.homedir(), s.slice(2));
  return s;
}

function collectPluginDirectoryText(dirPath) {
  const chunks = [];
  let total = 0;

  const tryRead = (filePath) => {
    if (total >= MAX_PLUGIN_BYTES || !fs.existsSync(filePath)) return;
    try {
      if (fs.lstatSync(filePath).isSymbolicLink()) return;
      if (!fs.statSync(filePath).isFile()) return;
      const content = fs.readFileSync(filePath, 'utf8');
      if (content.includes('\u0000')) return;
      const rel = path.relative(dirPath, filePath) || path.basename(filePath);
      const piece = `=== ${rel} ===\n${content.slice(0, MAX_PLUGIN_BYTES - total)}`;
      chunks.push(piece);
      total += piece.length;
    } catch {
      // skip unreadable files
    }
  };

  for (const name of ['.claude-plugin/plugin.json', 'plugin.json', 'package.json', 'SKILL.md', 'AGENTS.md', 'README.md']) {
    tryRead(path.join(dirPath, name));
  }
  for (const sub of ['agents', 'skills', 'commands', '.claude/agents']) {
    const subDir = path.join(dirPath, sub);
    if (!fs.existsSync(subDir) || !fs.statSync(subDir).isDirectory()) continue;
    for (const entry of fs.readdirSync(subDir, { withFileTypes: true }).slice(0, 8)) {
      if (entry.isFile() && /\.(md|txt|json)$/i.test(entry.name)) {
        tryRead(path.join(subDir, entry.name));
      } else if (entry.isDirectory()) {
        tryRead(path.join(subDir, entry.name, 'SKILL.md'));
      }
    }
  }
  return chunks.join('\n\n');
}

function parseFrontmatterOrMeta(rawText) {
  const trimmed = String(rawText || '').trim();
  const meta = { name: '', description: '', role: '', capabilities: [], tools: [], body: trimmed };

  const applyJsonObj = (obj) => {
    if (!obj || typeof obj !== 'object') return false;
    if (!meta.name && (obj.name || obj.title || obj.id)) meta.name = String(obj.name || obj.title || obj.id).trim();
    if (!meta.description && (obj.description || obj.summary)) meta.description = String(obj.description || obj.summary).trim();
    if (!meta.role && obj.role) meta.role = String(obj.role).trim();
    if (Array.isArray(obj.capabilities)) meta.capabilities.push(...obj.capabilities.map(String));
    if (Array.isArray(obj.keywords)) meta.capabilities.push(...obj.keywords.map(String));
    if (Array.isArray(obj.tools)) meta.tools.push(...obj.tools.filter((t) => VALID_TOOLS.has(t)));
    return true;
  };

  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed);
      applyJsonObj(obj);
      meta.body = String(obj.systemPrompt || obj.instructions || obj.prompt || obj.description || trimmed).trim();
      return meta;
    } catch {
      // treat as plain text
    }
  }

  // Extract metadata from plugin.json / package.json section when cloning/loading a directory
  const jsonSection = trimmed.match(/===\s*[^=\n]*(?:plugin|package)\.json\s*===\s*\r?\n(\{[\s\S]*?\n\})/);
  if (jsonSection) {
    try {
      applyJsonObj(JSON.parse(jsonSection[1]));
    } catch {
      // ignore invalid JSON section
    }
  }

  const fmMatch = trimmed.match(/(?:^|\n)---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (fmMatch) {
    const fm = fmMatch[1];
    if (trimmed.startsWith('---')) meta.body = fmMatch[2].trim() || trimmed;
    const nameMatch = fm.match(/^name:\s*(.+)$/im);
    const descMatch = fm.match(/^description:\s*(.+)$/im);
    if (!meta.name && nameMatch) meta.name = nameMatch[1].replace(/^["']|["']$/g, '').trim();
    if (!meta.description && descMatch) meta.description = descMatch[1].replace(/^["']|["']$/g, '').trim();
  }

  if (!meta.name) {
    const h1 = meta.body.match(/^#\s+(.+)$/m);
    if (h1) meta.name = h1[1].trim();
  }

  return meta;
}

function parseGitHubOrGitSource(raw) {
  const s = String(raw || '').trim();
  if (!s || s.includes('\n')) return null;

  // Match GitHub repo URLs including /tree/<branch>/<subpath> and optional .git
  const ghTree = s.match(/^https?:\/\/github\.com\/([^/\s]+\/[^/\s]+?)(?:\.git)?\/tree\/([^/\s]+)(?:\/(.*))?$/i);
  if (ghTree) {
    return {
      cloneUrl: `https://github.com/${ghTree[1]}.git`,
      branch: ghTree[2],
      subpath: ghTree[3] || '',
      label: s,
    };
  }

  const ghRoot = s.match(/^https?:\/\/github\.com\/([^/\s]+\/[^/\s#?]+?)(?:\.git)?\/?$/i);
  if (ghRoot) {
    return {
      cloneUrl: `https://github.com/${ghRoot[1]}.git`,
      branch: '',
      subpath: '',
      label: s,
    };
  }

  // Generic https://.../*.git or git@host:owner/repo.git
  if (/^https?:\/\/\S+\.git$/i.test(s) || /^git@[\w.-]+:[\w./-]+\.git$/i.test(s)) {
    return { cloneUrl: s, branch: '', subpath: '', label: s };
  }
  return null;
}

export function extractGitSources(text) {
  const found = [];
  const seen = new Set();
  for (const m of String(text || '').matchAll(/(?:https?:\/\/[^\s"'<>`]+|git@[\w.-]+:[\w./-]+\.git)/gi)) {
    const clean = m[0].replace(/^[`"'(\[]+|[`"'),.;!?\]>]+$/g, '');
    const parsed = parseGitHubOrGitSource(clean);
    if (!parsed) continue;
    const key = `${parsed.cloneUrl}|${parsed.branch}|${parsed.subpath}`.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      found.push(parsed);
    }
  }
  return found;
}

export function extractBatchPluginEntries(text) {
  const entries = [];
  const seen = new Set();
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  for (const line of lines) {
    const gitSources = extractGitSources(line);
    if (gitSources.length) {
      const prefixMatch = line.match(/^([a-zA-Z0-9][a-zA-Z0-9._-]{1,63})\s*(?:\(([^)]+)\))?\s*[-–—:]\s*/);
      const displayName = prefixMatch ? prefixMatch[1].trim() : '';
      const version = prefixMatch?.[2]?.trim() || '';
      for (const parsed of gitSources) {
        const key = `${parsed.cloneUrl}|${parsed.branch}|${parsed.subpath}`.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          entries.push({ kind: 'git', label: parsed.label, git: parsed, displayName, version, lineText: line });
        }
      }
      continue;
    }

    const namedMatch = line.match(/^([a-zA-Z0-9][a-zA-Z0-9._-]{1,63})\s*(?:\(([^)]+)\))?\s*[-–—:]\s*(.+)$/);
    if (namedMatch) {
      const displayName = namedMatch[1].trim();
      const version = (namedMatch[2] || '').trim();
      const description = (namedMatch[3] || '').trim();
      if (description.length >= 3 || version.length >= 1) {
        const key = `named:${displayName.toLowerCase()}`;
        if (!seen.has(key)) {
          seen.add(key);
          entries.push({ kind: 'named', label: displayName, displayName, version, description, lineText: line });
        }
      }
    }
  }
  return entries;
}

function runShallowClone(cloneUrl, targetDir, branch = '') {
  if (/^https?:\/\//i.test(cloneUrl)) {
    const u = new URL(cloneUrl);
    if (isPrivateOrLocalHost(u.hostname)) {
      return Promise.reject(new Error('Refusing to clone from local or private network host.'));
    }
  }
  return new Promise((resolve, reject) => {
    const args = ['clone', '--depth', '1', '--single-branch'];
    if (branch) args.push('--branch', branch);
    args.push('--', cloneUrl, targetDir);

    const child = spawn('git', args, {
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
    });
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`git clone timed out for ${cloneUrl}`));
    }, 25000);

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 4000) stderr = stderr.slice(-4000);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`git clone failed: ${err.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`git clone exited ${code}: ${stderr.trim() || cloneUrl}`));
    });
  });
}

function isYouTubeUrl(raw) {
  return /^https?:\/\/(?:www\.|m\.)?(?:youtube\.com\/(?:watch|shorts\/)|youtu\.be\/)\S+$/i.test(String(raw || '').trim());
}

function isSocialReelUrl(raw) {
  return /^https?:\/\/(?:www\.|m\.)?(?:instagram\.com\/(?:reel|p|tv)\/|tiktok\.com\/|x\.com\/|twitter\.com\/|facebook\.com\/reel\/)\S+$/i.test(
    String(raw || '').trim()
  );
}

function isGenericLoginWallText(text) {
  const s = String(text || '').trim();
  if (!s) return true;
  if (s.length < 40 && /\b(instagram|login|sign in|log in|tiktok)\b/i.test(s)) return true;
  return /^(see instagram photos and videos|login\s*•\s*instagram|instagram\s*$)/i.test(s);
}

async function tryYtDlpPublic(url) {
  const runCmd = (args, timeoutMs = 15000) =>
    new Promise((resolve) => {
      const child = spawn('yt-dlp', args, { env: { ...process.env } });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        child.kill('SIGTERM');
        resolve({ ok: false, stdout, stderr: 'timeout' });
      }, timeoutMs);
      child.stdout.on('data', (c) => {
        stdout += c.toString();
        if (stdout.length > 500000) stdout = stdout.slice(0, 500000);
      });
      child.stderr.on('data', (c) => {
        stderr += c.toString();
        if (stderr.length > 4000) stderr = stderr.slice(-4000);
      });
      child.on('error', () => {
        clearTimeout(timer);
        resolve({ ok: false, stdout: '', stderr: 'not installed' });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ ok: code === 0, stdout, stderr });
      });
    });

  const infoRes = await runCmd(['--dump-single-json', '--no-warnings', '--no-playlist', '--', url]);
  if (!infoRes.ok || !infoRes.stdout.trim()) return null;

  let metaJson = null;
  try {
    metaJson = JSON.parse(infoRes.stdout);
  } catch {
    return null;
  }

  const captionText = [metaJson.title, metaJson.uploader, metaJson.description].filter(Boolean).join('\n');
  let media = null;

  // Download clip only when no GitHub URL already sits in the caption
  if (!extractGitHubUrls(captionText).length) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kestrel-ytdlp-'));
    try {
      const outTpl = path.join(tmpDir, 'reel.%(ext)s');
      const dl = await runCmd(
        ['-f', 'best[ext=mp4][filesize<20M]/worst[ext=mp4]', '--max-filesize', '20M', '--no-playlist', '-o', outTpl, '--', url],
        25000
      );
      if (dl.ok) {
        const files = fs.readdirSync(tmpDir);
        const mp4 = files.find((f) => /\.(mp4|webm|mov|m4v)$/i.test(f));
        if (mp4) {
          const full = path.join(tmpDir, mp4);
          const stat = fs.statSync(full);
          if (stat.size <= MAX_MEDIA_BYTES) {
            media = {
              name: mp4,
              mimeType: MEDIA_MIME_BY_EXT[path.extname(mp4).toLowerCase()] || 'video/mp4',
              data: fs.readFileSync(full).toString('base64'),
            };
          }
        }
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  return { captionText, media };
}

function extractMeaningfulNotes(remainingText) {
  const clean = String(remainingText || '').trim();
  if (!clean) return '';
  const stripped = clean
    .replace(
      /\b(please|can|could|you|find|search|clone|import|install|add|check|load|use|run|get|try|analyze|observe|this|that|the|it|for|me|a|an|plugin|plugins|skill|skills|repo|repository|reel|link|url|video|bot|agent)\b/gi,
      ' '
    )
    .replace(/[^\w+#.-]/g, ' ')
    .trim();
  return stripped.length >= 2 ? clean : '';
}

export async function loadPluginSource(
  sourceInput,
  { cloneFn = runShallowClone, fetchFn = fetchPublicUrl, fetchMediaFn = fetchPublicMedia, ytDlpFn = tryYtDlpPublic, searchFn, media = null, onStage, signal } = {}
) {
  throwIfAborted(signal);
  const raw = String(sourceInput || '').trim();
  if (!raw && !media?.data && !media?.fileUri) {
    throw new Error('Provide a Reel URL, GitHub .git link, local path, screenshot/.mp4 video, reel caption, or plugin name.');
  }

  let attachedMedia = media?.data || media?.fileUri ? media : null;
  let searchQueryUsed = '';

  const urlMatch = raw ? raw.match(/https?:\/\/[^\s"'<>]+/i) : null;
  const firstUrl = urlMatch ? urlMatch[0].replace(/[),.;!?]+$/, '') : '';
  const remainingText = urlMatch ? `${raw.slice(0, urlMatch.index)} ${raw.slice(urlMatch.index + urlMatch[0].length)}`.trim() : '';
  const meaningfulNotes = extractMeaningfulNotes(remainingText);

  const gitSources = raw && !isSocialReelUrl(firstUrl) && !isYouTubeUrl(firstUrl) ? extractGitSources(raw) : [];
  const gitInfo = raw
    ? parseGitHubOrGitSource(raw) ||
      (!meaningfulNotes && firstUrl ? parseGitHubOrGitSource(firstUrl) : null) ||
      (gitSources.length === 1 && !attachedMedia ? gitSources[0] : null)
    : null;
  if (gitInfo) {
    onStage?.('clone', { target: gitInfo.cloneUrl });
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kestrel-plugin-'));
    try {
      await cloneFn(gitInfo.cloneUrl, tmpDir, gitInfo.branch);
      const scanRoot = gitInfo.subpath ? path.resolve(tmpDir, gitInfo.subpath) : tmpDir;
      const relCheck = path.relative(tmpDir, scanRoot);
      if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
        throw new Error(`Invalid repository subpath: ${gitInfo.subpath}`);
      }
      if (!fs.existsSync(scanRoot)) {
        throw new Error(`Subpath not found inside repository: ${gitInfo.subpath}`);
      }
      const text = fs.statSync(scanRoot).isDirectory()
        ? collectPluginDirectoryText(scanRoot)
        : fs.readFileSync(scanRoot, 'utf8').slice(0, MAX_PLUGIN_BYTES);
      if (!text.trim()) {
        // Fallback: read top-level code/manifest files if repo lacks README/SKILL.md/plugin.json
        const fallbackFiles = fs
          .readdirSync(scanRoot, { withFileTypes: true })
          .filter((e) => e.isFile() && /\.(md|txt|json|toml|yaml|yml)$/i.test(e.name))
          .slice(0, 6)
          .map((e) => `=== ${e.name} ===\n${fs.readFileSync(path.join(scanRoot, e.name), 'utf8').slice(0, 3000)}`);
        const joined = fallbackFiles.join('\n\n').slice(0, MAX_PLUGIN_BYTES);
        if (!joined.trim()) {
          throw new Error(`Cloned ${gitInfo.label} but found no readable README, SKILL.md, or plugin manifest.`);
        }
        return { sourceLabel: gitInfo.label, rawText: joined, media: attachedMedia, searchQueryUsed };
      }
      return { sourceLabel: gitInfo.label, rawText: text, media: attachedMedia, searchQueryUsed };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  let sourceLabel = attachedMedia ? `Media: ${attachedMedia.name || attachedMedia.mimeType}` : 'Inline plugin';
  let rawText = raw.slice(0, MAX_PLUGIN_BYTES);
  const containsInstagramUrl = /instagram\.com\/(?:reel|p)\/[A-Za-z0-9_-]+/i.test(raw);
  const urlOnlyOrWithFiller = Boolean(firstUrl) && !meaningfulNotes && !raw.includes('\n');

  if (firstUrl && (isYouTubeUrl(firstUrl) || isSocialReelUrl(firstUrl) || !meaningfulNotes || urlOnlyOrWithFiller)) {
    const targetUrl = firstUrl;
    if (isYouTubeUrl(targetUrl)) {
      sourceLabel = targetUrl;
      const fetched = await fetchFn(targetUrl, { raw: false }).catch(() => null);
      throwIfAborted(signal);
      rawText = [fetched?.ok ? fetched.content : '', meaningfulNotes].filter(Boolean).join('\n\n').slice(0, MAX_PLUGIN_BYTES);
      if (!attachedMedia && !extractGitHubUrls(rawText).length) {
        attachedMedia = { name: 'youtube-reel', mimeType: 'video/mp4', fileUri: targetUrl };
      }
    } else if (isSocialReelUrl(targetUrl)) {
      sourceLabel = targetUrl;
      const pieces = [];
      const fetched = await fetchFn(targetUrl, { raw: false }).catch(() => null);
      throwIfAborted(signal);
      if (fetched?.ok) {
        const ogDesc = fetched.meta?.['og:description'] || fetched.meta?.description || '';
        const ogTitle = fetched.meta?.['og:title'] || fetched.meta?.title || '';
        if (!isGenericLoginWallText(`${ogTitle} ${ogDesc}`)) {
          pieces.push(fetched.content);
        }
        const mediaCandidate = fetched.mediaUrls?.videoUrl || fetched.mediaUrls?.imageUrl || '';
        if (!attachedMedia && mediaCandidate && !extractGitHubUrls(fetched.content).length) {
          const mediaRes = await fetchMediaFn(mediaCandidate).catch(() => null);
          throwIfAborted(signal);
          if (mediaRes?.ok) {
            attachedMedia = { name: mediaRes.name, mimeType: mediaRes.mimeType, data: mediaRes.data };
          }
        }
      }

      if (!extractGitHubUrls(pieces.join('\n')).length && !attachedMedia) {
        const ytRes = await ytDlpFn(targetUrl).catch(() => null);
        throwIfAborted(signal);
        if (ytRes) {
          if (ytRes.captionText) pieces.push(ytRes.captionText);
          if (ytRes.media) attachedMedia = ytRes.media;
        }
      }

      if (meaningfulNotes) pieces.push(meaningfulNotes);
      rawText = pieces.join('\n\n').slice(0, MAX_PLUGIN_BYTES);

      if (!rawText.trim() && !attachedMedia) {
        onStage?.('search', { query: targetUrl });
        const hits = await searchGitHubAndWeb(extractSearchQueriesFromText(targetUrl), { searchFn, signal });
        if (!hits.length) {
          const err = new Error(
            'That reel URL is gated behind a login/anti-bot page and returned no public OpenGraph metadata or GitHub listing. Open the link to save the .mp4/screenshot or copy the caption/tool name, then paste or attach it here.'
          );
          err.sourceUrl = targetUrl;
          throw err;
        }
        const winner = hits[0];
        const cloned = await loadPluginSource(winner.cloneUrl, { cloneFn, fetchFn, onStage, signal });
        return {
          sourceLabel: `${winner.htmlUrl} (found via web search)`,
          rawText: cloned.rawText,
          media: attachedMedia,
          searchQueryUsed: winner.fullName || targetUrl,
        };
      }
    } else {
      const fetched = await fetchFn(targetUrl, { raw: false });
      throwIfAborted(signal);
      if (!fetched.ok) throw new Error(`Failed to fetch plugin URL: ${fetched.error}`);
      sourceLabel = targetUrl;
      rawText = [fetched.content, meaningfulNotes].filter(Boolean).join('\n\n').slice(0, MAX_PLUGIN_BYTES);
    }
  } else if (raw && !raw.includes('\n') && raw.length < 512) {
    const candidatePath = path.resolve(expandUserPath(raw));
    if (fs.existsSync(candidatePath)) {
      const stat = fs.statSync(candidatePath);
      if (stat.isDirectory()) {
        const text = collectPluginDirectoryText(candidatePath);
        if (!text.trim()) throw new Error(`No readable plugin manifests or markdown found in ${raw}`);
        sourceLabel = raw;
        rawText = text;
      } else if (stat.isFile()) {
        const ext = path.extname(candidatePath).toLowerCase();
        const mediaMime = MEDIA_MIME_BY_EXT[ext];
        if (mediaMime) {
          if (stat.size > MAX_MEDIA_BYTES) {
            throw new Error(`Media file too large (${Math.round(stat.size / 1024 / 1024)}MB). Max supported inline clip/image size is 20MB.`);
          }
          attachedMedia = {
            name: path.basename(candidatePath),
            mimeType: mediaMime,
            data: fs.readFileSync(candidatePath).toString('base64'),
          };
          sourceLabel = `Media: ${path.basename(candidatePath)}`;
          rawText = '';
        } else {
          sourceLabel = raw;
          rawText = fs.readFileSync(candidatePath, 'utf8').slice(0, MAX_PLUGIN_BYTES);
        }
      }
    }
  }

  // Option 2: if a pasted caption or public page references a GitHub repo URL, clone it automatically
  if (rawText) {
    const discoveredGh = extractGitHubUrls(rawText);
    for (const ghUrl of discoveredGh.slice(0, 2)) {
      throwIfAborted(signal);
      try {
        const cloned = await loadPluginSource(ghUrl, { cloneFn, fetchFn, onStage, signal });
        if (cloned.rawText?.trim()) {
          sourceLabel = `${cloned.sourceLabel} (discovered from ${sourceLabel})`;
          rawText = `${cloned.rawText}\n\n=== Original Caption / Page Context ===\n${rawText}`.slice(0, MAX_PLUGIN_BYTES);
          return { sourceLabel, rawText, media: attachedMedia, searchQueryUsed };
        }
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        // Keep caption/page text if referenced GitHub URL cannot be cloned
      }
    }

    // If user mentioned a tool/reel/plugin by name without an explicit full spec or GitHub link, search web/GitHub
    const isExplicitSpec = /^(?:#|---|\{)/.test(rawText.trim()) || rawText.length > 420;
    const looksLikeLookup =
      containsInstagramUrl ||
      /\b(find|search|clone|import|install|mentioned|from (?:the |that )?reel|github)\b/i.test(rawText);
    if (!attachedMedia && !isExplicitSpec && looksLikeLookup) {
      const queries = extractSearchQueriesFromText(rawText);
      if (queries.length) {
        onStage?.('search', { query: queries[0] });
        const hits = await searchGitHubAndWeb(queries, { searchFn, signal });
        for (const hit of hits.slice(0, 2)) {
          throwIfAborted(signal);
          try {
            const cloned = await loadPluginSource(hit.cloneUrl, { cloneFn, fetchFn, onStage, signal });
            if (cloned.rawText?.trim()) {
              sourceLabel = `${hit.htmlUrl} (found via search "${queries[0]}")`;
              rawText = `${cloned.rawText}\n\n=== Request / Mention Context ===\n${rawText}`.slice(0, MAX_PLUGIN_BYTES);
              searchQueryUsed = queries[0];
              break;
            }
          } catch (err) {
            if (err?.name === 'AbortError') throw err;
            // Try next search hit
          }
        }
      }
    }
  }

  return {
    sourceLabel,
    rawText,
    media: attachedMedia,
    searchQueryUsed,
  };
}

function cleanPluginDisplayName(rawName, fallbackName) {
  const stripped = String(rawName || '')
    .replace(/\b(plugin|skill|extension|module|pack)\b/gi, '')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!stripped) return fallbackName;
  return stripped
    .split(' ')
    .slice(0, 4)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

function extractExtraKeywords(text, limit = 8) {
  const stop = new Set([
    'about', 'after', 'agent', 'agents', 'always', 'before', 'build', 'code', 'create', 'custom',
    'default', 'design', 'every', 'files', 'focus', 'follow', 'handle', 'helper', 'inside', 'only',
    'plugin', 'plugins', 'purpose', 'should', 'skill', 'skills', 'specialist', 'system', 'tasks',
    'their', 'there', 'these', 'those', 'tools', 'using', 'verify', 'which', 'with', 'work', 'workspace',
  ]);
  const counts = new Map();
  for (const match of String(text || '').toLowerCase().matchAll(/\b[a-z][a-z0-9+#.-]{2,20}\b/g)) {
    const tok = match[0];
    if (stop.has(tok)) continue;
    counts.set(tok, (counts.get(tok) || 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([k]) => k);
}

function isBehaviorPluginSource(rawText, sourceLabel = '', meta = {}, matchedProfile = null) {
  const combined = `${sourceLabel}\n${meta.name || ''}\n${meta.description || ''}\n${meta.role || ''}\n${rawText || ''}`;
  const strongBehaviorRe = /\b(ponytail|caveman|karpathy|unslop|token[- ]?(?:saving|reduction|efficiency|budget|compress)|minimal[- ]?(?:code|diff|change)|no[- ]?overbuild|lazy[- ]?senior|rule[- ]?pack|coding[- ]?(?:guideline|standard|rule)|behavior[- ]?rule|prompt[- ]?compress)\b/i;
  if (strongBehaviorRe.test(combined)) return true;
  if (!matchedProfile && /\b(?:rules\/AGENTS\.md|CLAUDE\.md|AGENTS\.md)\b/i.test(combined)) {
    return /\b(minimum|never|skip|concise|end your reply|smallest complete|no abstraction)\b/i.test(combined);
  }
  return false;
}

function extractConciseBehaviorRules(rawText, meta = {}) {
  const src = String(meta.body || rawText || '')
    .replace(/^===.*?===$/gm, '')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/[#>*_`]+/g, ' ')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length >= 18 && !/^https?:\/\//i.test(l));
  const picked = [];
  let total = 0;
  for (const line of src) {
    if (picked.length >= 5 || total + line.length > 380) break;
    picked.push(line);
    total += line.length;
  }
  return picked.join(' · ') || String(meta.description || '').trim().slice(0, 320);
}

export function recognizePluginDeterministically(rawText, sourceLabel = 'Inline plugin') {
  const meta = parseFrontmatterOrMeta(rawText);
  const combined = `${meta.name}\n${meta.description}\n${meta.role}\n${meta.body}`;
  const matchedProfile = DOMAIN_PROFILES.find((p) => p.pattern.test(combined));
  const isBehavior = isBehaviorPluginSource(rawText, sourceLabel, meta, matchedProfile);

  if (isBehavior) {
    const fallbackName = String(sourceLabel || '').split('/').pop()?.replace(/\.git$/i, '') || 'Behavior Rules';
    const pluginName = cleanPluginDisplayName(meta.name, fallbackName);
    const domain = 'Behavior & Efficiency Rules';
    const behaviorRules = extractConciseBehaviorRules(rawText, meta);
    const summary =
      meta.description ||
      `Global behavior/efficiency rules from ${pluginName} (applied to existing agents; no separate agent created).`;
    const capabilities = [
      ...new Set([
        ...(meta.capabilities || []).map((c) => c.trim().toLowerCase()),
        ...extractExtraKeywords(combined, 8),
        sanitizeHandle(pluginName),
      ]),
    ]
      .filter(Boolean)
      .slice(0, 16);

    return {
      id: sanitizeHandle(pluginName),
      name: pluginName,
      pluginType: 'behavior',
      domain,
      summary: summary.slice(0, 220),
      capabilities,
      behaviorRules,
      sourceLabel,
      sourcePreview: String(rawText || '').trim().slice(0, 500),
      agentSpec: null,
    };
  }

  const baseAgent = deterministicAgentSpec(meta.role || meta.name || meta.description || combined.slice(0, 240));

  const pluginName = cleanPluginDisplayName(
    meta.name,
    matchedProfile?.defaultName || baseAgent.name
  );
  const domain = matchedProfile?.domain || meta.role || `${pluginName} Domain`;
  const summary =
    meta.description ||
    `Dedicated specialist agent for ${domain}, created strictly from ${sourceLabel}.`;

  const patternHits = matchedProfile
    ? [...combined.toLowerCase().matchAll(new RegExp(matchedProfile.pattern.source, 'gi'))].map((m) => m[0].toLowerCase())
    : [];
  const caps = new Set([
    ...patternHits,
    ...(matchedProfile?.capabilities || []),
    ...(meta.capabilities || []).map((c) => c.trim().toLowerCase()),
    ...extractExtraKeywords(combined, 10),
    sanitizeHandle(pluginName),
  ]);
  const capabilities = [...caps].filter(Boolean).slice(0, 24);

  const tools = meta.tools?.length
    ? meta.tools
    : matchedProfile?.readOnly
      ? ['list_files', 'find_files', 'grep_search', 'read_file', 'fetch_url']
      : ['list_files', 'find_files', 'grep_search', 'read_file', 'edit_file', 'write_file', 'fetch_url'];

  const excerpt = meta.body.replace(/\s+/g, ' ').trim().slice(0, 1400);
  const systemPrompt = [
    `You are ${pluginName}, a separate single-purpose agent built exclusively from the "${pluginName}" plugin.`,
    `Domain: ${domain}. Capabilities: ${capabilities.join(', ')}.`,
    'Scope discipline (mandatory): respond only when the task requires your plugin domain and capabilities; ignore or explicitly pass on unrelated tasks.',
    'Inspect relevant workspace files directly with find_files, grep_search, and read_file before editing or making claims, apply edits cleanly, and verify your work.',
    excerpt ? `Plugin specification:\n${excerpt}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  const agentSpec = normalizeAgentSpec(
    {
      name: pluginName,
      handle: sanitizeHandle(pluginName),
      role: `${domain} (Plugin)`,
      preferredTier: matchedProfile?.preferredTier || baseAgent.preferredTier,
      routingMode: matchedProfile?.preferredTier === 'frontier' ? 'tier' : 'auto',
      tools,
      capabilities,
      domainOnly: true,
      systemPrompt,
    },
    combined
  );

  return {
    id: sanitizeHandle(pluginName),
    name: pluginName,
    pluginType: 'agent',
    domain,
    summary: summary.slice(0, 220),
    capabilities,
    behaviorRules: '',
    sourceLabel,
    sourcePreview: String(rawText || '').trim().slice(0, 500),
    agentSpec,
  };
}

function getRecognitionPrompt(hasMedia = false) {
  return [
    hasMedia
      ? 'Analyze the uploaded reel video or screenshot AND any accompanying caption text. Transcribe visible/spoken plugin names, authors, tools, CLI commands, and exact GitHub repo URLs (github.com/owner/repo). If no explicit github.com URL appears on screen, generate 1-3 short GitHub search queries (tool name, repo slug, author) in searchQueries.'
      : 'Analyze the provided plugin specification and recognize what it is used for.',
    'Classify "pluginType" carefully:',
    '- "behavior": if the plugin defines coding/behavior/style/token-efficiency rules (e.g., token reduction like ponytail/caveman, concise replies, minimal-diff discipline, lint/design guidelines) that should govern EXISTING agents without creating a new agent.',
    '- "agent": if the plugin provides a distinct domain specialist workflow (e.g., Game Dev, Godot, SEO, Security, Data Engineering) that merits a dedicated specialist worker.',
    'Allowed tools for "agent" plugins: ["list_files", "find_files", "grep_search", "read_file", "edit_file", "write_file", "run_shell", "fetch_url"].',
    'Return strict JSON only (no markdown fences) with exact keys:',
    '{',
    '  "pluginName": "Short title, e.g. Ponytail or Game Developer",',
    '  "pluginType": "agent|behavior",',
    '  "domain": "Clear domain or rule category name",',
    '  "summary": "1 sentence summary of what this plugin does",',
    '  "behaviorRules": "If pluginType is behavior, 2-4 crisp rule sentences (<=350 chars); otherwise empty string",',
    '  "githubUrls": ["https://github.com/owner/repo"],',
    '  "searchQueries": ["tool-or-repo-name author"],',
    '  "extractedInstructions": "Concrete workflow, commands, and rules extracted from the source/reel",',
    '  "capabilities": ["lowercase-keyword-tags"],',
    '  "agent": {',
    '    "name": "Agent Name",',
    '    "handle": "kebab-handle",',
    '    "role": "Concise single-purpose role",',
    '    "preferredTier": "fast|balanced|frontier",',
    '    "routingMode": "auto|tier",',
    '    "tools": ["..."],',
    '    "systemPrompt": "Dedicated instructions enforcing domain scope and tool-verified accuracy"',
    '  }',
    '}',
  ].join('\n');
}

function selectPluginModelCandidates(media, store) {
  const all = selectCandidateModelsForTier('balanced', store);
  if (!media?.data && !media?.fileUri) return all.slice(0, 4);

  const isVideo = Boolean(media.fileUri) || /^video\//i.test(media.mimeType || '');
  const filtered = all.filter((c) =>
    isVideo
      ? c.model.provider === 'gemini'
      : ['gemini', 'openai', 'anthropic', 'openrouter'].includes(c.model.provider)
  );
  if (!filtered.length) {
    throw new Error(
      isVideo
        ? 'Video reel link/clip analysis requires a configured Gemini API key.'
        : 'Screenshot/image analysis requires a configured Gemini, OpenAI, Anthropic, or OpenRouter API key.'
    );
  }
  return filtered.slice(0, 4);
}

export async function installPluginFromSource(
  sourceInput,
  store,
  { joinRooms = true, media = null, cloneFn, fetchFn, fetchMediaFn, ytDlpFn, searchFn, onStage, signal, fastBatch = false } = {}
) {
  throwIfAborted(signal);
  onStage?.('load', { source: sourceInput });
  const loaded = await loadPluginSource(sourceInput, { cloneFn, fetchFn, fetchMediaFn, ytDlpFn, searchFn, media, onStage, signal });
  let { sourceLabel, rawText, searchQueryUsed } = loaded;
  let fallback = recognizePluginDeterministically(rawText, sourceLabel);
  let recognizedBy = 'heuristic';
  let pluginData = fallback;
  let discoveredRepoUrl = '';

  const candidates = fastBatch && !loaded.media ? [] : selectPluginModelCandidates(loaded.media, store);
  if (candidates.length) {
    const prompt = getRecognitionPrompt(Boolean(loaded.media));
    const userContent = loaded.media
      ? [
          `Analyze this attached ${loaded.media.mimeType} (${loaded.media.name || 'reel/screenshot'}) to install its plugin and dedicated worker agent.`,
          rawText ? `Caption / notes:\n${rawText.slice(0, 8000)}` : 'Extract the plugin workflow, tools, GitHub repository URLs, or searchable project/author names shown.',
        ].join('\n\n')
      : `Plugin source (${sourceLabel}):\n\n${rawText.slice(0, 12000)}`;

    let parsed = null;
    let usedModelId = '';
    const cooledProviders = new Set();
    for (const cand of candidates) {
      throwIfAborted(signal);
      if (cooledProviders.has(cand.model.provider)) continue;
      onStage?.('recognize', { hasMedia: Boolean(loaded.media), model: cand.model.id });
      try {
        const res = await invokeModel({
          store,
          bot: { name: 'PluginRecognizer' },
          route: { mode: 'tier', tier: cand.model.tier, model: cand.model, simulated: false, reasons: ['plugin recognition'] },
          systemPrompt: prompt,
          summary: '',
          messages: [
            {
              role: 'user',
              content: userContent,
              ...(loaded.media ? { attachments: [loaded.media] } : {}),
            },
          ],
          tools: [],
          signal,
        });
        const match = String(res.content || '').match(/\{[\s\S]*\}/);
        if (match) {
          parsed = JSON.parse(match[0]);
          usedModelId = cand.model.id;
          break;
        }
      } catch (err) {
        if (err?.name === 'AbortError' || signal?.aborted) {
          throw err;
        }
        if (err.providerWide) {
          cooledProviders.add(cand.model.provider);
        }
        if (!err.transient && !err.providerWide && loaded.media) {
          throw err;
        }
      }
    }

    if (parsed) {
      // Option 1 + Option 2 + Web Search: clone explicit GitHub URLs, OR search GitHub/web from observed reel queries
      const foundUrls = [
        ...(Array.isArray(parsed.githubUrls) ? parsed.githubUrls : []),
        ...extractGitHubUrls(`${parsed.extractedInstructions || ''}\n${parsed.summary || ''}`),
      ];
      if (loaded.media && foundUrls.length) {
        for (const ghUrl of [...new Set(foundUrls)].slice(0, 2)) {
          throwIfAborted(signal);
          try {
            const cloned = await loadPluginSource(ghUrl, { cloneFn, fetchFn, onStage, signal });
            if (cloned.rawText?.trim()) {
              discoveredRepoUrl = ghUrl;
              sourceLabel = `${cloned.sourceLabel} (from reel)`;
              rawText = `${cloned.rawText}\n\n=== Extracted Reel Context ===\n${parsed.extractedInstructions || ''}`.slice(0, MAX_PLUGIN_BYTES);
              fallback = recognizePluginDeterministically(rawText, sourceLabel);
              break;
            }
          } catch (err) {
            if (err?.name === 'AbortError') throw err;
            // Try next URL or search fallback
          }
        }
      }

      if (loaded.media && !discoveredRepoUrl) {
        const queries = [
          ...(Array.isArray(parsed.searchQueries) ? parsed.searchQueries : []),
          ...extractSearchQueriesFromText(`${parsed.pluginName || ''} ${parsed.extractedInstructions || ''}`),
        ].filter(Boolean);
        if (queries.length) {
          onStage?.('search', { query: queries[0] });
          const hits = await searchGitHubAndWeb(queries, { searchFn, signal });
          for (const hit of hits.slice(0, 2)) {
            throwIfAborted(signal);
            try {
              const cloned = await loadPluginSource(hit.cloneUrl, { cloneFn, fetchFn, onStage, signal });
              if (cloned.rawText?.trim()) {
                discoveredRepoUrl = hit.htmlUrl || hit.cloneUrl;
                searchQueryUsed = queries[0];
                sourceLabel = `${hit.htmlUrl} (reel observation + search "${queries[0]}")`;
                rawText = `${cloned.rawText}\n\n=== Extracted Reel Context ===\n${parsed.extractedInstructions || ''}`.slice(0, MAX_PLUGIN_BYTES);
                fallback = recognizePluginDeterministically(rawText, sourceLabel);
                break;
              }
            } catch (err) {
              if (err?.name === 'AbortError') throw err;
              // Keep extracted reel context if search hit clone fails
            }
          }
        }
      }

      if (loaded.media && !discoveredRepoUrl && parsed.extractedInstructions && !rawText) {
        rawText = String(parsed.extractedInstructions).slice(0, MAX_PLUGIN_BYTES);
        fallback = recognizePluginDeterministically(rawText, sourceLabel);
      }

      if (
        !discoveredRepoUrl &&
        /\b(unknown|unverified|unavailable|insufficient|cannot determine|unable to determine)\b/i.test(
          `${parsed.domain || ''} ${parsed.pluginName || ''} ${parsed.agent?.name || ''}`
        )
      ) {
        const err = new Error(
          parsed.summary ||
            'Could not determine the plugin domain from the provided source. Paste a GitHub .git link, the reel caption/tool name, or attach a short .mp4/screenshot.'
        );
        const urlInInput = String(sourceInput || '').match(/https?:\/\/[^\s"'<>]+/i)?.[0]?.replace(/[),.;!?]+$/, '');
        if (urlInInput) err.sourceUrl = urlInInput;
        throw err;
      }

      const name = cleanPluginDisplayName(parsed.pluginName || parsed.agent?.name, fallback.name);
      const isGraphifySkill = /\b(graphify|mind.?map|knowledge.?graph)\b/i.test(`${name} ${sourceLabel} ${rawText.slice(0, 600)}`);
      const pluginType =
        isGraphifySkill
          ? 'agent'
          : parsed.pluginType === 'behavior' || fallback.pluginType === 'behavior'
            ? 'behavior'
            : 'agent';
      const domain = String(parsed.domain || fallback.domain).trim().slice(0, 80) || fallback.domain;
      const capabilities = Array.isArray(parsed.capabilities) && parsed.capabilities.length
        ? [...new Set([...parsed.capabilities.map((c) => String(c).trim().toLowerCase()), ...fallback.capabilities])].slice(0, 24)
        : fallback.capabilities;

      const behaviorRules =
        pluginType === 'behavior'
          ? String(parsed.behaviorRules || fallback.behaviorRules || parsed.extractedInstructions || parsed.summary || '')
              .replace(/\s+/g, ' ')
              .trim()
              .slice(0, 400)
          : '';

      const agentSpec =
        pluginType === 'behavior'
          ? null
          : normalizeAgentSpec(
              {
                ...(parsed.agent || {}),
                name: parsed.agent?.name || name,
                handle: parsed.agent?.handle || sanitizeHandle(name),
                systemPrompt: parsed.agent?.systemPrompt || fallback.agentSpec?.systemPrompt || '',
                capabilities,
                domainOnly: true,
              },
              `${domain} ${capabilities.join(' ')}`
            );

      pluginData = {
        id: sanitizeHandle(name),
        name,
        pluginType,
        domain,
        summary: String(parsed.summary || fallback.summary).trim().slice(0, 220),
        capabilities,
        behaviorRules,
        sourceLabel,
        sourcePreview: fallback.sourcePreview || String(parsed.extractedInstructions || parsed.summary || '').slice(0, 500),
        agentSpec,
      };
      recognizedBy = usedModelId || 'heuristic';
    } else if (loaded.media) {
      throw new Error('Model could not extract plugin details from the uploaded image/video.');
    }
  }

  onStage?.('install', {
    name: pluginData.name,
    pluginType: pluginData.pluginType || 'agent',
    handle: pluginData.agentSpec?.handle || '',
  });
  const installed = store.installPlugin(pluginData, { joinRooms });
  if (/\b(graphify|mind.?map|knowledge.?graph)\b/i.test(`${pluginData.name} ${pluginData.sourceLabel || ''}`)) {
    const activeCh = store.getActiveChannel?.();
    const activeWs = store.getChannelWorkspaceRoot?.(activeCh) || store.state?.workspaceRoot;
    if (activeWs) store.refreshProjectMindMap?.(activeWs);
  }
  return {
    ...installed,
    recognizedBy,
    searchQueryUsed,
    discoveredRepoUrl,
  };
}

export async function installPluginsFromSource(sourceInput, store, opts = {}) {
  const { signal, media = null, onStage, joinRooms = true } = opts;
  throwIfAborted(signal);

  const raw = String(sourceInput || '').trim();
  const entries = !media && raw ? extractBatchPluginEntries(raw) : [];
  if (entries.length < 2) {
    const single = await installPluginFromSource(sourceInput, store, opts);
    return { results: [single], errors: [], batch: false };
  }

  const orderedResults = new Array(entries.length);
  const errors = [];
  const installNamedEntry = (entry) => {
    const inlineSpec = [
      `# ${entry.displayName}`,
      entry.version ? `Version: ${entry.version}` : '',
      entry.description || entry.lineText,
    ]
      .filter(Boolean)
      .join('\n');
    const pluginData = recognizePluginDeterministically(inlineSpec, entry.displayName);
    onStage?.('install', {
      name: pluginData.name,
      pluginType: pluginData.pluginType || 'agent',
      handle: pluginData.agentSpec?.handle || '',
    });
    const installed = store.installPlugin(pluginData, { joinRooms });
    return { ...installed, recognizedBy: 'batch-manifest', sourceLabel: entry.displayName };
  };

  let nextIndex = 0;
  const concurrency = Math.min(4, entries.length);
  const workers = Array.from({ length: concurrency }, async () => {
    while (true) {
      throwIfAborted(signal);
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= entries.length) return;
      const entry = entries[idx];
      onStage?.('batch_item', { index: idx + 1, total: entries.length, source: entry.label });
      try {
        if (entry.kind === 'named') {
          orderedResults[idx] = installNamedEntry(entry);
        } else {
          orderedResults[idx] = await installPluginFromSource(entry.label, store, { ...opts, fastBatch: true });
        }
      } catch (err) {
        if (err?.name === 'AbortError' || signal?.aborted) {
          throw err;
        }
        if (entry.kind === 'git' && entry.displayName) {
          orderedResults[idx] = installNamedEntry({
            ...entry,
            description: `Plugin ${entry.displayName} (${entry.label})`,
          });
        } else {
          errors.push({ source: entry.label, error: err.message });
        }
      }
    }
  });
  await Promise.all(workers);

  const results = orderedResults.filter(Boolean);
  if (!results.length && errors.length) {
    throw new Error(errors.map((e) => `${e.source}: ${e.error}`).join('\n'));
  }
  return { results, errors, batch: true };
}
