import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', 'target', '.venv', '__pycache__', '.kestrel', 'graphify-out']);
const CODE_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.go', '.rs', '.dart', '.java', '.md']);

function extractFileMetadata(fullPath, relPath) {
  let content = '';
  try {
    const stat = fs.statSync(fullPath);
    if (!stat.isFile() || stat.size > 256 * 1024) return { imports: [], exports: [] };
    content = fs.readFileSync(fullPath, 'utf8');
    if (content.includes('\u0000')) return { imports: [], exports: [] };
  } catch {
    return { imports: [], exports: [] };
  }

  const imports = [];
  for (const m of content.matchAll(/(?:import\s+[\s\S]*?from\s+|require\s*\(\s*)['"]([^'"]+)['"]/g)) {
    if (m[1]?.startsWith('.')) imports.push(m[1]);
  }
  const exports = [];
  for (const m of content.matchAll(/export\s+(?:async\s+)?(?:function|class|const|let)\s+([A-Za-z0-9_]+)/g)) {
    exports.push(m[1]);
  }
  for (const m of content.matchAll(/^(?:def|class)\s+([A-Za-z0-9_]+)/gm)) {
    exports.push(m[1]);
  }
  return {
    imports: [...new Set(imports)].slice(0, 12),
    exports: [...new Set(exports)].slice(0, 12),
  };
}

export function buildProjectMindMap(workspaceRoot, maxFiles = 220) {
  const root = path.resolve(workspaceRoot || process.cwd());
  const homeDir = path.resolve(os.homedir());
  const projectName = path.basename(root) || 'Workspace';
  if (root === homeDir || root === path.parse(root).root) {
    return {
      root,
      projectName,
      isHomeDir: true,
      updatedAt: new Date().toISOString(),
      nodeCount: 0,
      edgeCount: 0,
      groups: [],
      nodes: [],
      edges: [],
      summaryText:
        `Current workspace (${root}) is your home/root directory, not a specific project.\nSelect or create a Project folder in the sidebar to build a focused project mind map.`,
      mermaid: '',
    };
  }
  const nodes = [];
  const fileIndex = new Set();

  const walk = (dir) => {
    if (nodes.length >= maxFiles || !fs.existsSync(dir)) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (nodes.length >= maxFiles) break;
      if (
        entry.name.startsWith('.') ||
        SKIP_DIRS.has(entry.name) ||
        entry.name === 'AppData' ||
        entry.name === 'Library' ||
        entry.name === 'Caches' ||
        entry.isSymbolicLink()
      ) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!CODE_EXTS.has(ext)) continue;
        const rel = path.relative(root, full).replace(/\\/g, '/');
        const group = rel.includes('/') ? rel.split('/').slice(0, 2).join('/') : 'root';
        const meta = extractFileMetadata(full, rel);
        nodes.push({ id: rel, group, exports: meta.exports, imports: meta.imports });
        fileIndex.add(rel);
      }
    }
  };

  walk(root);

  const edges = [];
  for (const node of nodes) {
    const dir = path.posix.dirname(node.id);
    for (const imp of node.imports) {
      const targetRel = path.posix.normalize(dir === '.' ? imp : path.posix.join(dir, imp));
      const candidates = [targetRel, `${targetRel}.js`, `${targetRel}.ts`, `${targetRel}/index.js`];
      const hit = candidates.find((c) => fileIndex.has(c));
      if (hit && hit !== node.id) {
        edges.push({ from: node.id, to: hit });
      }
    }
  }

  const byGroup = new Map();
  for (const n of nodes) {
    if (!byGroup.has(n.group)) byGroup.set(n.group, []);
    byGroup.get(n.group).push(n);
  }

  const summaryLines = [`Project Architecture Map (${nodes.length} files, ${edges.length} links):`];
  for (const [grp, items] of [...byGroup.entries()].slice(0, 10)) {
    const listed = items
      .slice(0, 8)
      .map((i) => `${i.id}${i.exports.length ? `[${i.exports.slice(0, 3).join(',')}]` : ''}`)
      .join(', ');
    summaryLines.push(`- ${grp}: ${listed}${items.length > 8 ? ` (+${items.length - 8} more)` : ''}`);
  }

  const mermaidLines = ['flowchart LR', `  ROOT["${path.basename(root) || 'Workspace'}"]`];
  for (const [grp, items] of [...byGroup.entries()].slice(0, 8)) {
    const gid = grp.replace(/[^a-zA-Z0-9_]/g, '_');
    mermaidLines.push(`  ROOT --> ${gid}["${grp} (${items.length})"]`);
  }
  for (const e of edges.slice(0, 24)) {
    const fromId = e.from.replace(/[^a-zA-Z0-9_]/g, '_');
    const toId = e.to.replace(/[^a-zA-Z0-9_]/g, '_');
    mermaidLines.push(`  ${fromId}["${e.from}"] --> ${toId}["${e.to}"]`);
  }

  const groups = [...byGroup.entries()]
    .sort((a, b) => b[1].length - a[1].length)
    .slice(0, 10)
    .map(([name, items]) => ({
      name,
      count: items.length,
      files: items.slice(0, 6).map((i) => ({
        id: i.id,
        name: path.basename(i.id),
        exports: i.exports.slice(0, 3),
      })),
    }));

  return {
    root,
    projectName,
    isHomeDir: false,
    updatedAt: new Date().toISOString(),
    nodeCount: nodes.length,
    edgeCount: edges.length,
    groups,
    nodes,
    edges,
    summaryText: summaryLines.join('\n').slice(0, 2400),
    mermaid: mermaidLines.join('\n'),
  };
}
