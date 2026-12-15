import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const IGNORE_DIRS = new Set(['.git', 'node_modules', 'target', 'dist', 'build', '.venv', '__pycache__', '.next']);
const ALLOWED_EXTS = new Set([
  '.md', '.txt', '.json', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
  '.py', '.dart', '.yaml', '.yml', '.sql', '.csv', '.html', '.toml', '.sh',
  '.rs', '.go', '.java', '.c', '.cpp', '.h',
]);
const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'were',
  'have', 'has', 'had', 'not', 'but', 'you', 'your', 'can', 'will', 'into',
  'when', 'what', 'which', 'where', 'how', 'use', 'using', 'used', 'all', 'any',
]);

const MAX_FILE_BYTES = 256 * 1024;

export function tokenizeText(text) {
  const tokens = [];
  for (const raw of String(text || '').toLowerCase().split(/[^a-z0-9_+#.-]+/)) {
    const t = raw.replace(/^[.-]+|[.-]+$/g, '');
    if (t.length >= 2 && !STOP_WORDS.has(t)) {
      tokens.push(t);
    }
  }
  return tokens;
}

function collectApprovedFiles(rootDir, maxFiles) {
  const resolved = path.resolve(rootDir);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) return [];

  const results = [];
  const stack = [resolved];
  while (stack.length && results.length < maxFiles) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORE_DIRS.has(entry.name) && !entry.name.startsWith('.')) {
          stack.push(fullPath);
        }
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!ALLOWED_EXTS.has(ext)) continue;
      try {
        const stat = fs.statSync(fullPath);
        if (stat.size === 0 || stat.size > MAX_FILE_BYTES) continue;
        results.push({
          fullPath,
          relPath: (path.relative(resolved, fullPath) || entry.name).replace(/\\/g, '/'),
          sourceRoot: resolved,
        });
      } catch {
        // skip unreadable files
      }
    }
  }
  return results;
}

export function chunkFileText(text, relPath, sourceRoot, { chunkLines = 36, overlapLines = 8 } = {}) {
  const lines = String(text || '').split(/\r?\n/);
  const step = Math.max(1, chunkLines - overlapLines);
  const chunks = [];

  for (let start = 0; start < lines.length; start += step) {
    const slice = lines.slice(start, start + chunkLines);
    const body = slice.join('\n').trim();
    if (!body) continue;
    const startLine = start + 1;
    const endLine = start + slice.length;
    const tokens = tokenizeText(`${relPath} ${body}`);
    const tf = {};
    for (const tok of tokens) {
      tf[tok] = (tf[tok] || 0) + 1;
    }
    chunks.push({
      id: crypto.createHash('sha1').update(`${sourceRoot}:${relPath}:${startLine}`).digest('hex').slice(0, 12),
      path: relPath,
      sourceRoot,
      startLine,
      endLine,
      len: tokens.length,
      tf,
      text: body.slice(0, 1800),
    });
    if (start + chunkLines >= lines.length) break;
  }
  return chunks;
}

export function buildRagIndex(approvedDirs = [], { maxFilesPerRoot = 300 } = {}) {
  const uniqueRoots = [...new Set((approvedDirs || []).map((d) => path.resolve(String(d || ''))).filter(Boolean))];
  const chunks = [];
  const df = {};
  let docCount = 0;

  for (const root of uniqueRoots) {
    const files = collectApprovedFiles(root, maxFilesPerRoot);
    for (const f of files) {
      let content = '';
      try {
        content = fs.readFileSync(f.fullPath, 'utf8');
      } catch {
        continue;
      }
      if (content.includes('\u0000')) continue;
      docCount += 1;
      const fileChunks = chunkFileText(content, f.relPath, f.sourceRoot);
      for (const ch of fileChunks) {
        chunks.push(ch);
        for (const term of Object.keys(ch.tf)) {
          df[term] = (df[term] || 0) + 1;
        }
      }
    }
  }

  const totalLen = chunks.reduce((acc, ch) => acc + (ch.len || 0), 0);
  const avgDocLen = chunks.length ? totalLen / chunks.length : 1;

  return {
    version: 1,
    roots: uniqueRoots,
    indexedAt: new Date().toISOString(),
    docCount,
    chunkCount: chunks.length,
    avgDocLen,
    df,
    chunks,
  };
}

export function queryRagIndex(index, query, { topK = 5, pathPrefix = '' } = {}) {
  const cleanQuery = String(query || '').trim();
  if (!cleanQuery || !index?.chunks?.length) {
    return {
      ok: true,
      query: cleanQuery,
      totalChunks: index?.chunkCount || 0,
      docCount: index?.docCount || 0,
      results: [],
    };
  }

  const qTerms = [...new Set(tokenizeText(cleanQuery))];
  const N = index.chunks.length;
  const avgdl = index.avgDocLen || 1;
  const k1 = 1.5;
  const b = 0.75;
  const lowerQuery = cleanQuery.toLowerCase();
  const prefixNorm = String(pathPrefix || '').trim().toLowerCase();

  const scored = [];
  for (const ch of index.chunks) {
    if (prefixNorm && !ch.path.toLowerCase().startsWith(prefixNorm)) continue;

    let score = 0;
    for (const term of qTerms) {
      const tf = ch.tf?.[term] || 0;
      if (!tf) continue;
      const nq = index.df?.[term] || 0;
      const idf = Math.log(1 + (N - nq + 0.5) / (nq + 0.5));
      const denom = tf + k1 * (1 - b + b * ((ch.len || 1) / avgdl));
      score += idf * ((tf * (k1 + 1)) / denom);
    }

    if (score > 0 || (qTerms.length === 0 && ch.text.toLowerCase().includes(lowerQuery))) {
      if (ch.text.toLowerCase().includes(lowerQuery)) score += 1.5;
      if (ch.path.toLowerCase().includes(lowerQuery)) score += 0.75;
      scored.push({
        id: ch.id,
        path: ch.path,
        sourceRoot: ch.sourceRoot,
        startLine: ch.startLine,
        endLine: ch.endLine,
        citation: `${ch.path}:${ch.startLine}-${ch.endLine}`,
        score: Number(score.toFixed(4)),
        excerpt: ch.text,
      });
    }
  }

  scored.sort((a, bItem) => bItem.score - aItem.score);
  return {
    ok: true,
    query: cleanQuery,
    totalChunks: N,
    docCount: index.docCount || 0,
    results: scored.slice(0, Math.max(1, Math.min(20, Number(topK) || 5))),
  };
}
