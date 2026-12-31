import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { PROVIDERS } from './catalog.js';
import { DEFAULT_BOT_DEFS, PRESET_AGENTS } from './presets.js';
import { sanitizeHandle } from './factory.js';
import { appendAuditRecord, normalizeGovernanceConfig, readAuditRecords, verifyAuditChain } from './governance.js';
import { buildProjectMindMap } from './mindmap.js';
import { SqliteMirror } from './sqlite_store.js';
import { hashPassword, verifyPassword, verifyTotpCode } from './auth.js';

export function resolveHomeDir(customHome) {
  if (customHome) return customHome;
  if (process.env.KESTREL_HOME || process.env.MAUSBOT_HOME) {
    return process.env.KESTREL_HOME || process.env.MAUSBOT_HOME;
  }
  const kestrelDir = path.join(os.homedir(), '.kestrel');
  const legacyDir = path.join(os.homedir(), '.mausbot');
  if (!fs.existsSync(kestrelDir) && fs.existsSync(legacyDir)) {
    return legacyDir;
  }
  return kestrelDir;
}

export function createDefaultState() {
  const now = new Date().toISOString();
  const bots = DEFAULT_BOT_DEFS.map((b) => ({ ...b, tools: [...b.tools] }));

  const channels = [
    ...bots.map((b) => ({
      id: `thread-${b.id}`,
      kind: 'dm',
      name: b.name,
      botIds: [b.id],
      createdAt: now,
    })),
    {
      id: 'room-core',
      kind: 'room',
      name: 'core-team',
      botIds: ['architect', 'coder', 'scout'],
      createdAt: now,
    },
    {
      id: 'channel-plugin-importer',
      kind: 'importer',
      name: 'Plugin Importer',
      botIds: [],
      createdAt: now,
    },
  ];

  const threads = {};
  for (const ch of channels) {
    threads[ch.id] = {
      id: ch.id,
      summary: '',
      compactedCount: 0,
      messages: [],
      stats: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    };
  }

  const rootDir = path.resolve(process.cwd());
  return {
    version: 3,
    workspaceRoot: rootDir,
    recentWorkspaces: [rootDir],
    projects: [
      {
        id: 'proj-default',
        name: path.basename(rootDir) || 'Workspace',
        path: rootDir,
        domain: 'coding',
        expanded: true,
        createdAt: now,
      },
    ],
    activeChannelId: 'thread-coder',
    domains: [],
    domainsSelected: false,
    activeDivision: 'coding',
    releaseChannel: 'stable',
    bots,
    channels,
    threads,
    plugins: [],
    failoverTimeoutSec: 15,
    learning: {
      modelStats: {},
      botStats: {},
      lessons: [],
    },
    governance: normalizeGovernanceConfig({}),
    metrics: {
      piiRedactionsTotal: 0,
      failoversTotal: 0,
      escalationsTotal: 0,
    },
    evalReport: null,
    routerLogs: [],
    discoveredModels: [],
  };
}

export class Store {
  constructor({ homeDir, workspaceRoot } = {}) {
    this.homeDir = resolveHomeDir(homeDir);
    this.statePath = path.join(this.homeDir, 'state.json');
    this.keysPath = path.join(this.homeDir, 'keys.json');
    this.ragIndexPath = path.join(this.homeDir, 'rag-index.json');
    this.defaultWorkspaceRoot = workspaceRoot || process.cwd();
    this.ensureDir();
    this.sqlite = new SqliteMirror(this.homeDir);
    this.sqlite.init().catch(() => {});
    this.state = this.loadState();
    if (workspaceRoot) {
      this.recordWorkspace(workspaceRoot);
    }
    this.keys = this.loadKeys();
  }

  ensureDir() {
    fs.mkdirSync(this.homeDir, { recursive: true, mode: 0o700 });
  }

  loadState() {
    if (!fs.existsSync(this.statePath)) {
      const initial = createDefaultState();
      const ws = path.resolve(this.defaultWorkspaceRoot);
      initial.workspaceRoot = ws;
      initial.recentWorkspaces = [ws];
      initial.projects = [
        {
          id: 'proj-default',
          name: path.basename(ws) || 'Workspace',
          path: ws,
          expanded: true,
          createdAt: new Date().toISOString(),
        },
      ];
      this.writeJson(this.statePath, initial);
      return initial;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
      const fallback = createDefaultState();
      const loadedBots = Array.isArray(parsed.bots) && parsed.bots.length ? parsed.bots : fallback.bots;
      // Upgrade existing bots cleanly with read/search/edit tools without overriding user customizations
      const upgradedBots = loadedBots.map((b) => {
        const tools = new Set(Array.isArray(b.tools) ? b.tools : ['read_file', 'list_files']);
        if (tools.has('read_file')) {
          tools.add('find_files');
          tools.add('grep_search');
          tools.add('rag_search');
          tools.add('fetch_url');
        }
        if (tools.has('write_file')) {
          tools.add('edit_file');
        }
        const builtinDef =
          DEFAULT_BOT_DEFS.find((d) => d.id === b.id) ||
          PRESET_AGENTS.find((p) => p.id === b.id);
        const capabilities =
          Array.isArray(b.capabilities) && b.capabilities.length
            ? b.capabilities
            : [...(builtinDef?.capabilities || [])];
        return { ...b, capabilities, tools: [...tools] };
      });
      const channels = Array.isArray(parsed.channels) && parsed.channels.length ? [...parsed.channels] : [...fallback.channels];
      if (!channels.some((c) => c.id === 'channel-plugin-importer')) {
        channels.push({
          id: 'channel-plugin-importer',
          kind: 'importer',
          name: 'Plugin Importer',
          botIds: [],
          createdAt: new Date().toISOString(),
        });
      }
      const threads = { ...fallback.threads, ...(parsed.threads || {}) };
      if (!threads['channel-plugin-importer']) {
        threads['channel-plugin-importer'] = {
          id: 'channel-plugin-importer',
          summary: '',
          compactedCount: 0,
          messages: [],
          stats: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
        };
      }
      const activeWs = path.resolve(parsed.workspaceRoot || this.defaultWorkspaceRoot);
      const loadedProjects =
        Array.isArray(parsed.projects) && parsed.projects.length
          ? parsed.projects
          : [
              {
                id: 'proj-default',
                name: path.basename(activeWs) || 'Workspace',
                path: activeWs,
                expanded: true,
                createdAt: new Date().toISOString(),
              },
            ];
      return {
        ...fallback,
        ...parsed,
        bots: upgradedBots,
        plugins: Array.isArray(parsed.plugins) ? parsed.plugins : [],
        projects: loadedProjects,
        failoverTimeoutSec: Math.max(5, Math.min(120, Number(parsed.failoverTimeoutSec) || 15)),
        learning: {
          modelStats: parsed.learning?.modelStats && typeof parsed.learning.modelStats === 'object' ? parsed.learning.modelStats : {},
          botStats: parsed.learning?.botStats && typeof parsed.learning.botStats === 'object' ? parsed.learning.botStats : {},
          lessons: Array.isArray(parsed.learning?.lessons) ? parsed.learning.lessons : [],
        },
        governance: normalizeGovernanceConfig(parsed.governance || {}),
        metrics: {
          piiRedactionsTotal: Number(parsed.metrics?.piiRedactionsTotal) || 0,
          failoversTotal: Number(parsed.metrics?.failoversTotal) || 0,
          escalationsTotal: Number(parsed.metrics?.escalationsTotal) || 0,
        },
        evalReport: parsed.evalReport || null,
        channels,
        threads,
        routerLogs: Array.isArray(parsed.routerLogs) ? parsed.routerLogs : [],
        recentWorkspaces: Array.isArray(parsed.recentWorkspaces) && parsed.recentWorkspaces.length
          ? parsed.recentWorkspaces
          : [parsed.workspaceRoot || this.defaultWorkspaceRoot],
        discoveredModels: Array.isArray(parsed.discoveredModels) ? parsed.discoveredModels : [],
      };
    } catch {
      try {
        fs.copyFileSync(this.statePath, `${this.statePath}.corrupt-${Date.now()}.bak`);
      } catch {
        // ignore backup error
      }
      const initial = createDefaultState();
      initial.workspaceRoot = this.defaultWorkspaceRoot;
      initial.recentWorkspaces = [this.defaultWorkspaceRoot];
      return initial;
    }
  }

  getKeystoreSecret() {
    const envHex = String(process.env.KESTRYN_KEYSTORE_SECRET || '').trim();
    if (/^[0-9a-f]{64}$/i.test(envHex)) {
      return Buffer.from(envHex, 'hex');
    }
    const keyFile = path.join(this.homeDir, '.keystore.key');
    if (fs.existsSync(keyFile)) {
      try {
        const hex = fs.readFileSync(keyFile, 'utf8').trim();
        if (/^[0-9a-f]{64}$/i.test(hex)) return Buffer.from(hex, 'hex');
      } catch {
        // regenerate below if unreadable
      }
    }
    const secret = crypto.randomBytes(32);
    fs.writeFileSync(keyFile, secret.toString('hex'), { mode: 0o600 });
    return secret;
  }

  loadKeys() {
    if (!fs.existsSync(this.keysPath)) {
      return {};
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.keysPath, 'utf8')) || {};
      if (parsed && parsed.v === 1 && parsed.iv && parsed.tag && parsed.data) {
        const secret = this.getKeystoreSecret();
        const decipher = crypto.createDecipheriv('aes-256-gcm', secret, Buffer.from(parsed.iv, 'hex'));
        decipher.setAuthTag(Buffer.from(parsed.tag, 'hex'));
        const plain = Buffer.concat([decipher.update(Buffer.from(parsed.data, 'hex')), decipher.final()]).toString('utf8');
        return JSON.parse(plain) || {};
      }
      return parsed;
    } catch {
      try {
        fs.copyFileSync(this.keysPath, `${this.keysPath}.corrupt-${Date.now()}.bak`);
      } catch {
        // ignore backup error
      }
      return {};
    }
  }

  saveKeysEncrypted() {
    const secret = this.getKeystoreSecret();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', secret, iv);
    const enc = Buffer.concat([cipher.update(JSON.stringify(this.keys), 'utf8'), cipher.final()]);
    const payload = {
      v: 1,
      iv: iv.toString('hex'),
      tag: cipher.getAuthTag().toString('hex'),
      data: enc.toString('hex'),
    };
    this.writeJson(this.keysPath, payload, 0o600);
  }

  writeJson(filePath, data, mode = 0o600) {
    this.ensureDir();
    const tmpPath = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), { mode });
    fs.renameSync(tmpPath, filePath);
  }

  saveState() {
    this.writeJson(this.statePath, this.state, 0o600);
    this.sqlite?.saveStateSnapshot?.(this.state);
  }

  getProjectMindMap(workspaceRoot) {
    const key = path.resolve(workspaceRoot || this.state.workspaceRoot || process.cwd());
    if (!this.state.mindmaps) this.state.mindmaps = {};
    if (!this.state.mindmaps[key] && fs.existsSync(key)) {
      return this.refreshProjectMindMap(key);
    }
    return this.state.mindmaps[key] || null;
  }

  refreshProjectMindMap(workspaceRoot) {
    const key = path.resolve(workspaceRoot || this.state.workspaceRoot || process.cwd());
    if (!fs.existsSync(key)) return null;
    if (!this.state.mindmaps) this.state.mindmaps = {};
    const mapData = buildProjectMindMap(key);
    this.state.mindmaps[key] = mapData;
    this.sqlite?.saveMindMap?.(key, mapData);
    this.saveState();
    return mapData;
  }

  saveKeys() {
    this.saveKeysEncrypted();
  }

  recordWorkspace(dirPath) {
    const resolved = path.resolve(dirPath);
    this.state.workspaceRoot = resolved;
    const list = [resolved, ...(this.state.recentWorkspaces || []).filter((p) => p !== resolved)];
    this.state.recentWorkspaces = list.slice(0, 8);
  }

  setWorkspaceRoot(dirPath) {
    const resolved = path.resolve(String(dirPath || '').trim());
    if (!resolved || !fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error(`Not a valid directory: ${dirPath}`);
    }
    this.recordWorkspace(resolved);
    this.saveState();
    return resolved;
  }

  setFailoverTimeoutSec(sec) {
    const num = Number(sec);
    if (!Number.isFinite(num)) throw new Error('Timeout must be a number of seconds.');
    const clamped = Math.max(5, Math.min(120, Math.round(num)));
    this.state.failoverTimeoutSec = clamped;
    this.saveState();
    return clamped;
  }

  getApiKey(providerId, userId = '') {
    const provider = PROVIDERS[providerId];
    if (!provider) return '';
    if (userId) {
      const userKey = this.keys?._users?.[userId]?.[providerId];
      if (userKey) return userKey;
    }
    if (providerId === 'ollama') {
      return this.keys.ollama || process.env.OLLAMA_API_KEY || process.env.OLLAMA_HOST || '';
    }
    return this.keys[providerId] || process.env[provider.envKey] || '';
  }

  getOllamaTarget() {
    const raw = this.getApiKey('ollama').trim();
    if (!raw) {
      return { mode: 'local', baseUrl: PROVIDERS.ollama.baseUrl.replace(/\/$/, ''), apiKey: '' };
    }
    if (/^https?:\/\//i.test(raw)) {
      return { mode: 'local', baseUrl: raw.replace(/\/$/, ''), apiKey: '' };
    }
    if (/^[a-z0-9.-]+:\d{2,5}$/i.test(raw)) {
      return { mode: 'local', baseUrl: `http://${raw.replace(/\/$/, '')}`, apiKey: '' };
    }
    return { mode: 'cloud', baseUrl: PROVIDERS.ollama.cloudUrl, apiKey: raw };
  }

  getCustomTarget(providerId = 'custom') {
    const raw = this.getApiKey(providerId).trim();
    const defaultBase = PROVIDERS[providerId]?.baseUrl || PROVIDERS.custom.baseUrl;
    if (!raw) return { baseUrl: defaultBase, apiKey: '', modelId: '' };
    const parts = raw.split('|').map((s) => s.trim());
    if (parts.length >= 2 && /^https?:\/\//i.test(parts[0])) {
      return {
        baseUrl: parts[0].replace(/\/+$/, ''),
        apiKey: parts[1] || '',
        modelId: parts[2] || '',
      };
    }
    if (/^https?:\/\//i.test(raw)) {
      return { baseUrl: raw.replace(/\/+$/, ''), apiKey: 'unsloth', modelId: '' };
    }
    return { baseUrl: defaultBase, apiKey: raw, modelId: '' };
  }

  setApiKey(providerId, value, userId = '') {
    if (!PROVIDERS[providerId]) {
      throw new Error(`Unknown provider: ${providerId}`);
    }
    const trimmed = String(value || '').trim();
    if (userId) {
      if (!this.keys._users || typeof this.keys._users !== 'object') this.keys._users = {};
      if (!this.keys._users[userId] || typeof this.keys._users[userId] !== 'object') this.keys._users[userId] = {};
      if (!trimmed) delete this.keys._users[userId][providerId];
      else this.keys._users[userId][providerId] = trimmed;
      this.saveKeys();
      return;
    }
    if (!trimmed) {
      delete this.keys[providerId];
    } else {
      this.keys[providerId] = trimmed;
    }
    this.saveKeys();
  }

  getConfiguredProviders() {
    const result = {};
    for (const id of Object.keys(PROVIDERS)) {
      const key = this.getApiKey(id);
      const isOllama = id === 'ollama';
      const hasDiscoveredOllama = isOllama && (this.state.discoveredModels || []).some((m) => m.provider === 'ollama');
      const isOllamaUrl = isOllama && /^https?:\/\//i.test(key);
      result[id] = {
        configured: isOllama ? Boolean(key || hasDiscoveredOllama) : Boolean(key),
        source: this.keys[id]
          ? 'local'
          : isOllama && process.env.OLLAMA_API_KEY
            ? 'env'
            : process.env[PROVIDERS[id].envKey]
              ? 'env'
              : hasDiscoveredOllama
                ? 'auto'
                : 'none',
        masked: isOllama
          ? isOllamaUrl
            ? key
            : key
              ? `${key.slice(0, 4)}...${key.slice(-4)} (cloud)`
              : PROVIDERS.ollama.baseUrl
          : key
            ? `${key.slice(0, 4)}...${key.slice(-4)}`
            : '',
      };
    }
    return result;
  }

  setDiscoveredModels(providerId, models) {
    const others = (this.state.discoveredModels || []).filter((m) => m.provider !== providerId);
    this.state.discoveredModels = [...others, ...models];
    this.saveState();
  }

  getAllModels() {
    return this.state.discoveredModels || [];
  }

  getBot(botId) {
    return this.state.bots.find((b) => b.id === botId || b.handle === botId) || null;
  }

  uniqueHandle(baseHandle) {
    const base = sanitizeHandle(baseHandle);
    if (!this.state.bots.some((b) => b.id === base || b.handle === base)) {
      return base;
    }
    let idx = 2;
    while (this.state.bots.some((b) => b.id === `${base}-${idx}` || b.handle === `${base}-${idx}`)) {
      idx += 1;
    }
    return `${base}-${idx}`;
  }

  createBot(botInput) {
    const handle = this.uniqueHandle(botInput.handle || botInput.name || 'agent');
    return this.upsertBot({
      ...botInput,
      id: handle,
      handle,
    });
  }

  upsertBot(botInput) {
    const handle = sanitizeHandle(botInput.handle || botInput.name || 'agent');
    const id = botInput.id || handle;
    const existingIdx = this.state.bots.findIndex((b) => b.id === id);
    const bot = {
      id,
      name: String(botInput.name || id).trim() || id,
      handle,
      role: String(botInput.role || 'Specialist Agent').trim() || 'Specialist Agent',
      accent: botInput.accent || '#D4A359',
      routingMode: botInput.routingMode || 'auto',
      preferredTier: botInput.preferredTier || 'balanced',
      pinnedModel: botInput.pinnedModel || '',
      capabilities: Array.isArray(botInput.capabilities)
        ? [...new Set(botInput.capabilities.map((c) => String(c || '').trim().toLowerCase()).filter(Boolean))]
        : [],
      ...(botInput.pluginId ? { pluginId: String(botInput.pluginId) } : {}),
      ...(botInput.domainOnly ? { domainOnly: true } : {}),
      tools: Array.isArray(botInput.tools) ? botInput.tools : ['read_file', 'list_files'],
      systemPrompt: botInput.systemPrompt || 'You are a helpful, accuracy-focused AI assistant.',
    };

    if (existingIdx >= 0) {
      this.state.bots[existingIdx] = { ...this.state.bots[existingIdx], ...bot };
      const dm = this.state.channels.find((c) => c.id === `thread-${id}`);
      if (dm) dm.name = bot.name;
    } else {
      this.state.bots.push(bot);
      const dmId = `thread-${id}`;
      this.state.channels.push({
        id: dmId,
        kind: 'dm',
        name: bot.name,
        botIds: [id],
        createdAt: new Date().toISOString(),
      });
      this.state.threads[dmId] = {
        id: dmId,
        summary: '',
        compactedCount: 0,
        messages: [],
        stats: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
      };
    }
    this.saveState();
    return bot;
  }

  duplicateBot(botId) {
    const source = this.getBot(botId);
    if (!source) throw new Error(`Agent not found: ${botId}`);
    const handle = this.uniqueHandle(`${source.handle}-copy`);
    const { pluginId: _dropPlugin, ...rest } = source;
    return this.upsertBot({
      ...rest,
      id: handle,
      handle,
      name: `${source.name} Copy`,
      capabilities: [...(source.capabilities || [])],
      tools: [...(source.tools || [])],
    });
  }

  installPlugin(pluginData, { joinRooms = true } = {}) {
    if (!Array.isArray(this.state.plugins)) {
      this.state.plugins = [];
    }
    const basePluginId = sanitizeHandle(pluginData.id || pluginData.name || 'plugin');
    let pluginId = basePluginId;
    let idx = 2;
    while (this.state.plugins.some((p) => p.id === pluginId)) {
      pluginId = `${basePluginId}-${idx}`;
      idx += 1;
    }

    if (pluginData.pluginType === 'behavior' || !pluginData.agentSpec) {
      const plugin = {
        id: pluginId,
        name: pluginData.name || pluginId,
        pluginType: 'behavior',
        domain: pluginData.domain || 'Behavior & Efficiency Rules',
        summary: pluginData.summary || '',
        capabilities: [...(pluginData.capabilities || [])],
        behaviorRules: String(pluginData.behaviorRules || '').trim(),
        enabled: true,
        botId: '',
        botHandle: '',
        sourceLabel: pluginData.sourceLabel || 'Inline plugin',
        sourcePreview: pluginData.sourcePreview || '',
        installedAt: new Date().toISOString(),
      };
      this.state.plugins.push(plugin);
      this.saveState();
      return { plugin, bot: null };
    }

    const bot = this.createBot({
      ...(pluginData.agentSpec || {}),
      name: pluginData.agentSpec?.name || pluginData.name,
      handle: pluginData.agentSpec?.handle || pluginId,
      pluginId,
      domainOnly: true,
      capabilities: pluginData.capabilities || pluginData.agentSpec?.capabilities || [],
    });

    if (joinRooms) {
      for (const ch of this.state.channels) {
        if ((ch.kind === 'room' || ch.kind === 'chat') && !ch.botIds.includes(bot.id)) {
          ch.botIds.push(bot.id);
        }
      }
    }

    const plugin = {
      id: pluginId,
      name: pluginData.name || bot.name,
      pluginType: 'agent',
      domain: pluginData.domain || bot.role,
      summary: pluginData.summary || '',
      capabilities: [...(bot.capabilities || [])],
      behaviorRules: '',
      botId: bot.id,
      botHandle: bot.handle,
      sourceLabel: pluginData.sourceLabel || 'Inline plugin',
      sourcePreview: pluginData.sourcePreview || '',
      installedAt: new Date().toISOString(),
    };
    this.state.plugins.push(plugin);
    this.saveState();
    return { plugin, bot };
  }

  removePlugin(pluginId) {
    const idx = (this.state.plugins || []).findIndex((p) => p.id === pluginId || p.botId === pluginId);
    if (idx < 0) throw new Error(`Plugin not found: ${pluginId}`);
    const [removed] = this.state.plugins.splice(idx, 1);
    if (removed.botId && this.getBot(removed.botId) && this.state.bots.length > 1) {
      this.deleteBot(removed.botId);
    } else {
      this.saveState();
    }
    return removed;
  }

  deleteBot(botId) {
    if (this.state.bots.length <= 1) {
      throw new Error('Cannot delete the last remaining agent.');
    }
    const idx = this.state.bots.findIndex((b) => b.id === botId || b.handle === botId);
    if (idx < 0) throw new Error(`Agent not found: ${botId}`);
    const targetId = this.state.bots[idx].id;

    this.state.bots.splice(idx, 1);
    if (Array.isArray(this.state.plugins)) {
      this.state.plugins = this.state.plugins.filter((p) => p.botId !== targetId);
    }
    const dmId = `thread-${targetId}`;
    this.state.channels = this.state.channels.filter((c) => c.id !== dmId);
    delete this.state.threads[dmId];

    for (const ch of this.state.channels) {
      if (ch.kind === 'room' || ch.kind === 'chat') {
        ch.botIds = (ch.botIds || []).filter((id) => id !== targetId);
      }
    }

    if (this.state.activeChannelId === dmId || !this.getChannel(this.state.activeChannelId)) {
      this.state.activeChannelId = this.state.channels[0]?.id || '';
    }
    this.saveState();
    return targetId;
  }

  getProject(projectId) {
    return (this.state.projects || []).find((p) => p.id === projectId) || null;
  }

  createProject({ name = '', path: dirPath, createIfMissing = false, openInitialChat = true, ownerId = '', domain = '' } = {}) {
    const raw = String(dirPath || '').trim();
    if (!raw) throw new Error('Project directory path is required.');
    const expanded = raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw === '~' ? os.homedir() : raw;
    let resolved = path.resolve(expanded);
    const cleanLabel = String(name || '').trim();
    if (resolved === path.resolve(os.homedir()) && cleanLabel) {
      resolved = path.join(resolved, cleanLabel.replace(/[\\/]+/g, '-'));
    }
    if (!fs.existsSync(resolved)) {
      if (createIfMissing) {
        fs.mkdirSync(resolved, { recursive: true });
      } else {
        throw new Error(`Not a valid directory: ${dirPath}`);
      }
    } else if (!fs.statSync(resolved).isDirectory()) {
      throw new Error(`Path exists but is not a directory: ${dirPath}`);
    }

    if (!Array.isArray(this.state.projects)) this.state.projects = [];
    const existing = this.state.projects.find((p) => path.resolve(p.path) === resolved);
    if (existing) {
      existing.expanded = true;
      if (name && String(name).trim()) existing.name = String(name).trim();
      this.recordWorkspace(resolved);
      let channel = this.state.channels.find((c) => c.kind === 'chat' && c.projectId === existing.id) || null;
      if (openInitialChat && !channel) {
        channel = this.createConversation({ projectId: existing.id, name: 'New chat' });
      } else if (channel) {
        this.state.activeChannelId = channel.id;
        this.saveState();
      } else {
        this.saveState();
      }
      this.refreshProjectMindMap(existing.path);
      return { project: existing, channel };
    }

    const projectName = String(name || '').trim() || path.basename(resolved) || 'Project';
    const project = {
      id: `proj-${sanitizeHandle(projectName)}-${crypto.randomBytes(2).toString('hex')}`,
      name: projectName,
      path: resolved,
      domain: domain || this.state.activeDivision || 'coding',
      ownerId: String(ownerId || ''),
      expanded: true,
      createdAt: new Date().toISOString(),
    };
    this.state.projects.push(project);
    this.recordWorkspace(resolved);

    let channel = null;
    if (openInitialChat) {
      channel = this.createConversation({ projectId: project.id, name: 'New chat', ownerId });
    } else {
      this.saveState();
    }
    this.refreshProjectMindMap(project.path);
    return { project, channel };
  }

  updateProject(projectId, { name, expanded } = {}) {
    const project = this.getProject(projectId);
    if (!project) throw new Error(`Project not found: ${projectId}`);
    if (typeof expanded === 'boolean') project.expanded = expanded;
    if (name && String(name).trim()) project.name = String(name).trim();
    this.saveState();
    return project;
  }

  deleteProject(projectId) {
    const idx = (this.state.projects || []).findIndex((p) => p.id === projectId);
    if (idx < 0) throw new Error(`Project not found: ${projectId}`);
    const removedChats = this.state.channels.filter((c) => c.kind === 'chat' && c.projectId === projectId).map((c) => c.id);
    this.state.channels = this.state.channels.filter((c) => !(c.kind === 'chat' && c.projectId === projectId));
    for (const cid of removedChats) delete this.state.threads[cid];
    this.state.projects.splice(idx, 1);
    if (!this.getChannel(this.state.activeChannelId)) {
      this.state.activeChannelId = this.state.channels[0]?.id || '';
    }
    this.saveState();
    return projectId;
  }

  createConversation({ name = 'New chat', projectId = null, botIds = null, ownerId = '' } = {}) {
    const project = projectId ? this.getProject(projectId) : null;
    if (projectId && !project) throw new Error(`Project not found: ${projectId}`);
    const id = `chat-${crypto.randomBytes(3).toString('hex')}`;
    const validBots = Array.isArray(botIds) ? botIds.filter((b) => this.getBot(b)) : [];
    const members = validBots.length ? validBots : this.state.bots.map((b) => b.id);
    const channel = {
      id,
      kind: 'chat',
      projectId: project ? project.id : null,
      domain: project?.domain || this.state.activeDivision || 'coding',
      ownerId: String(ownerId || project?.ownerId || ''),
      name: String(name || 'New chat').trim(),
      botIds: members,
      createdAt: new Date().toISOString(),
    };
    this.state.channels.push(channel);
    this.state.threads[id] = {
      id,
      summary: '',
      compactedCount: 0,
      messages: [],
      stats: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    };
    this.state.activeChannelId = id;
    if (project?.path && fs.existsSync(project.path)) {
      project.expanded = true;
      this.recordWorkspace(project.path);
    }
    this.saveState();
    return channel;
  }

  deleteConversation(channelId) {
    const idx = this.state.channels.findIndex((c) => c.id === channelId && c.kind === 'chat');
    if (idx < 0) throw new Error(`Conversation not found: ${channelId}`);
    this.state.channels.splice(idx, 1);
    delete this.state.threads[channelId];
    if (this.state.activeChannelId === channelId) {
      this.state.activeChannelId = this.state.channels[0]?.id || '';
    }
    this.saveState();
    return channelId;
  }

  setActiveChannel(channelId) {
    const ch = this.state.channels.find((c) => c.id === channelId);
    if (!ch) return null;
    this.state.activeChannelId = ch.id;
    if (ch.projectId) {
      const proj = this.getProject(ch.projectId);
      if (proj?.path && fs.existsSync(proj.path)) {
        this.recordWorkspace(proj.path);
      }
    }
    this.saveState();
    return ch;
  }

  getChannelWorkspaceRoot(channelOrId) {
    const ch = typeof channelOrId === 'string' ? this.getChannel(channelOrId) : channelOrId;
    if (ch?.projectId) {
      const proj = this.getProject(ch.projectId);
      if (proj?.path && fs.existsSync(proj.path)) {
        return path.resolve(proj.path);
      }
    }
    return this.state.workspaceRoot || this.defaultWorkspaceRoot;
  }

  createRoom({ name, botIds, ownerId = '' }) {
    const slug = sanitizeHandle(name || 'room');
    const id = `room-${slug}-${crypto.randomBytes(2).toString('hex')}`;
    const validBots = (botIds || []).filter((idItem) => this.getBot(idItem));
    const room = {
      id,
      kind: 'room',
      ownerId: String(ownerId || ''),
      name: String(name || slug || 'team-room').trim(),
      botIds: validBots.length ? validBots : this.state.bots.map((b) => b.id),
      createdAt: new Date().toISOString(),
    };
    this.state.channels.push(room);
    this.state.threads[id] = {
      id,
      summary: '',
      compactedCount: 0,
      messages: [],
      stats: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    };
    this.state.activeChannelId = id;
    this.saveState();
    return room;
  }

  updateRoom(roomId, { name, botIds }) {
    const room = this.state.channels.find((c) => c.id === roomId && (c.kind === 'room' || c.kind === 'chat'));
    if (!room) throw new Error(`Room not found: ${roomId}`);
    if (name && String(name).trim()) room.name = String(name).trim();
    if (Array.isArray(botIds)) {
      const valid = botIds.filter((id) => this.getBot(id));
      if (valid.length) room.botIds = valid;
    }
    this.saveState();
    return room;
  }

  deleteRoom(roomId) {
    const idx = this.state.channels.findIndex((c) => c.id === roomId && c.kind === 'room');
    if (idx < 0) throw new Error(`Room not found: ${roomId}`);
    this.state.channels.splice(idx, 1);
    delete this.state.threads[roomId];
    if (this.state.activeChannelId === roomId) {
      this.state.activeChannelId = this.state.channels[0]?.id || '';
    }
    this.saveState();
    return roomId;
  }

  getChannel(channelId) {
    return this.state.channels.find((c) => c.id === channelId) || this.state.channels[0];
  }

  getThread(channelId) {
    if (!this.state.threads[channelId]) {
      this.state.threads[channelId] = {
        id: channelId,
        summary: '',
        compactedCount: 0,
        messages: [],
        stats: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
      };
    }
    return this.state.threads[channelId];
  }

  appendMessage(channelId, msg) {
    const thread = this.getThread(channelId);
    const full = {
      id: msg.id || crypto.randomUUID(),
      createdAt: msg.createdAt || new Date().toISOString(),
      ...msg,
    };
    thread.messages.push(full);
    if (full.role === 'user' && full.content) {
      const ch = this.state.channels.find((c) => c.id === channelId);
      if (ch && ch.kind === 'chat' && /^new (chat|conversation)$/i.test(String(ch.name || '').trim())) {
        const snippet = String(full.content).replace(/\s+/g, ' ').trim();
        if (snippet) ch.name = snippet.length > 46 ? `${snippet.slice(0, 45).trimEnd()}…` : snippet;
      }
    }
    if (full.usage) {
      thread.stats.inputTokens += full.usage.inputTokens || 0;
      thread.stats.outputTokens += full.usage.outputTokens || 0;
      thread.stats.costUsd += full.usage.costUsd || 0;
    }
    this.saveState();
    return full;
  }

  clearThread(channelId) {
    this.state.threads[channelId] = {
      id: channelId,
      summary: '',
      compactedCount: 0,
      messages: [],
      stats: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    };
    this.saveState();
  }

  logRouterEvent(event) {
    this.state.routerLogs.unshift({
      id: crypto.randomBytes(4).toString('hex'),
      timestamp: new Date().toISOString(),
      ...event,
    });
    if (this.state.routerLogs.length > 80) {
      this.state.routerLogs.length = 80;
    }
    this.saveState();
  }

  ensureLearning() {
    if (!this.state.learning || typeof this.state.learning !== 'object') {
      this.state.learning = { modelStats: {}, botStats: {}, lessons: [] };
    }
    if (!this.state.learning.modelStats) this.state.learning.modelStats = {};
    if (!this.state.learning.botStats) this.state.learning.botStats = {};
    if (!Array.isArray(this.state.learning.lessons)) this.state.learning.lessons = [];
    return this.state.learning;
  }

  updateStatBucket(bucket, key, meta, reward, deltaOnly = false, oldReward = 0.5) {
    const clamped = Math.max(0, Math.min(1, Number(reward) || 0));
    const entry = bucket[key] || { ...meta, pulls: 0, rewardSum: 0, avgReward: 0.5, lastUpdated: '' };
    if (deltaOnly && entry.pulls > 0) {
      entry.rewardSum = Math.max(0, entry.rewardSum - oldReward + clamped);
    } else {
      entry.pulls += 1;
      entry.rewardSum += clamped;
    }
    entry.avgReward = entry.pulls > 0 ? Number((entry.rewardSum / entry.pulls).toFixed(4)) : 0.5;
    entry.lastUpdated = new Date().toISOString();
    bucket[key] = entry;
    return entry;
  }

  recordLearningOutcome({ taskType = 'general', modelId = '', botId = '', reward = 0.5, save = true } = {}) {
    const learning = this.ensureLearning();
    const cat = String(taskType || 'general');
    if (modelId) {
      this.updateStatBucket(learning.modelStats, `${cat}::${modelId}`, { taskType: cat, modelId }, reward);
    }
    if (botId) {
      this.updateStatBucket(learning.botStats, `${cat}::${botId}`, { taskType: cat, botId }, reward);
    }
    if (save) this.saveState();
  }

  recordMessageFeedback(messageId, vote) {
    const cleanVote = vote === 1 || vote === -1 ? vote : 0;
    let foundMsg = null;
    let foundChannel = null;
    for (const [cid, thread] of Object.entries(this.state.threads || {})) {
      const m = (thread.messages || []).find((item) => item.id === messageId && item.role === 'assistant');
      if (m) {
        foundMsg = m;
        foundChannel = this.getChannel(cid);
        break;
      }
    }
    if (!foundMsg) throw new Error(`Message not found: ${messageId}`);

    const prevVote = foundMsg.userFeedback || 0;
    if (prevVote === cleanVote) {
      return { message: foundMsg, changed: false };
    }

    const learning = this.ensureLearning();
    const taskType = foundMsg.route?.taskType || 'general';
    const modelId = foundMsg.route?.modelId || '';
    const botId = foundMsg.botId || '';
    const isSimulated = Boolean(foundMsg.route?.simulated);
    const toReward = (v) => (v === 1 ? 1.0 : v === -1 ? 0.0 : 0.5);
    const newReward = toReward(cleanVote);
    const hadPrevVote = prevVote === 1 || prevVote === -1;

    if (!isSimulated) {
      if (modelId) {
        this.updateStatBucket(
          learning.modelStats,
          `${taskType}::${modelId}`,
          { taskType, modelId },
          newReward,
          hadPrevVote,
          toReward(prevVote)
        );
      }
      if (botId) {
        this.updateStatBucket(
          learning.botStats,
          `${taskType}::${botId}`,
          { taskType, botId },
          newReward,
          hadPrevVote,
          toReward(prevVote)
        );
      }
    }

    foundMsg.userFeedback = cleanVote;
    if (cleanVote === 1 && foundMsg.content) {
      const ws = this.getChannelWorkspaceRoot(foundChannel);
      const snippet = String(foundMsg.content).replace(/\s+/g, ' ').trim().slice(0, 220);
      if (snippet) {
        this.recordLesson({
          workspaceRoot: ws,
          taskType,
          botHandle: foundMsg.botName || botId,
          summary: snippet,
          score: 0.95,
          save: false,
        });
      }
    }

    this.saveState();
    return { message: foundMsg, changed: true };
  }

  recordLesson({ workspaceRoot = '', taskType = 'general', botHandle = '', summary = '', score = 0.75, save = true } = {}) {
    const cleanSummary = String(summary || '').replace(/\s+/g, ' ').trim().slice(0, 260);
    if (!cleanSummary) return null;
    const learning = this.ensureLearning();
    const ws = workspaceRoot ? path.resolve(workspaceRoot) : '';
    const existing = learning.lessons.find(
      (l) => l.workspaceRoot === ws && l.summary.toLowerCase() === cleanSummary.toLowerCase()
    );
    if (existing) {
      existing.score = Math.max(existing.score || 0.7, score);
      existing.createdAt = new Date().toISOString();
      if (save) this.saveState();
      return existing;
    }
    const entry = {
      id: crypto.randomBytes(4).toString('hex'),
      workspaceRoot: ws,
      taskType: String(taskType || 'general'),
      botHandle: String(botHandle || ''),
      summary: cleanSummary,
      score: Number(score) || 0.75,
      createdAt: new Date().toISOString(),
    };
    learning.lessons.unshift(entry);
    if (learning.lessons.length > 60) {
      learning.lessons.length = 60;
    }
    if (save) this.saveState();
    return entry;
  }

  getRelevantLessons(workspaceRoot, taskType = 'general', limit = 4) {
    const learning = this.ensureLearning();
    const ws = workspaceRoot ? path.resolve(workspaceRoot) : '';
    return [...learning.lessons]
      .filter((l) => (ws && l.workspaceRoot === ws) || l.taskType === taskType)
      .sort((a, b) => {
        const aMatch = (ws && a.workspaceRoot === ws ? 2 : 0) + (a.taskType === taskType ? 1 : 0);
        const bMatch = (ws && b.workspaceRoot === ws ? 2 : 0) + (b.taskType === taskType ? 1 : 0);
        if (bMatch !== aMatch) return bMatch - aMatch;
        return (b.score || 0) - (a.score || 0);
      })
      .slice(0, limit);
  }

  getLearningSummary() {
    const learning = this.ensureLearning();
    const models = Object.values(learning.modelStats)
      .sort((a, b) => b.avgReward - a.avgReward || b.pulls - a.pulls)
      .slice(0, 12);
    const bots = Object.values(learning.botStats)
      .sort((a, b) => b.avgReward - a.avgReward || b.pulls - a.pulls)
      .slice(0, 12);
    const totalSignals = Object.values(learning.modelStats).reduce((acc, s) => acc + (s.pulls || 0), 0);
    return {
      totalSignals,
      lessonsCount: learning.lessons.length,
      models,
      bots,
      recentLessons: learning.lessons.slice(0, 8),
    };
  }

  getGovernance() {
    this.state.governance = normalizeGovernanceConfig(this.state.governance || {});
    return this.state.governance;
  }

  getPublicGovernance() {
    const g = this.getGovernance();
    return {
      privacyMode: g.privacyMode,
      sandboxMode: g.sandboxMode,
      requireSandbox: g.requireSandbox,
      lockedPolicies: g.lockedPolicies,
      allowedFetchDomains: g.allowedFetchDomains,
      approvedDataDirs: g.approvedDataDirs,
      auditEnabled: g.auditEnabled,
      hasApiAuthToken: Boolean(g.apiAuthToken),
    };
  }

  setGovernance(patch = {}) {
    const current = this.getGovernance();
    const next = normalizeGovernanceConfig({
      ...current,
      ...patch,
      apiAuthToken: patch.apiAuthToken !== undefined ? patch.apiAuthToken : current.apiAuthToken,
    });
    this.state.governance = next;
    this.saveState();
    this.recordAudit({ type: 'governance_updated', details: { privacyMode: next.privacyMode, approvedDirs: next.approvedDataDirs.length } });
    return this.getPublicGovernance();
  }

  getApprovedDataDirs(workspaceRoot = '') {
    const primary = path.resolve(workspaceRoot || this.state.workspaceRoot || this.defaultWorkspaceRoot);
    const extras = this.getGovernance().approvedDataDirs || [];
    return [...new Set([primary, ...extras])];
  }

  isWorkspaceTrusted(workspaceRoot = '') {
    const target = path.resolve(workspaceRoot || this.state.workspaceRoot || this.defaultWorkspaceRoot);
    if (target === path.resolve(this.defaultWorkspaceRoot)) return true;
    const list = Array.isArray(this.state.trustedWorkspaces) ? this.state.trustedWorkspaces : [];
    return list.some((p) => path.resolve(p) === target);
  }

  trustWorkspace(workspaceRoot = '') {
    const target = path.resolve(workspaceRoot || this.state.workspaceRoot || this.defaultWorkspaceRoot);
    if (!Array.isArray(this.state.trustedWorkspaces)) this.state.trustedWorkspaces = [];
    if (!this.state.trustedWorkspaces.some((p) => path.resolve(p) === target)) {
      this.state.trustedWorkspaces.push(target);
      this.saveState();
      this.recordAudit({ type: 'workspace_trusted', details: { path: target } });
    }
    return target;
  }

  getRagIndex() {
    if (!fs.existsSync(this.ragIndexPath)) return null;
    try {
      return JSON.parse(fs.readFileSync(this.ragIndexPath, 'utf8'));
    } catch {
      return null;
    }
  }

  saveRagIndex(index) {
    this.writeJson(this.ragIndexPath, index);
    return index;
  }

  recordAudit(event = {}) {
    const cfg = this.getGovernance();
    if (!cfg.auditEnabled) return;
    appendAuditRecord(this.homeDir, event);
  }

  getAuditLog(limit = 100) {
    return readAuditRecords(this.homeDir, limit);
  }

  verifyAuditLog() {
    return verifyAuditChain(this.homeDir);
  }

  incrementMetric(name, delta = 1) {
    if (!this.state.metrics) {
      this.state.metrics = { piiRedactionsTotal: 0, failoversTotal: 0, escalationsTotal: 0 };
    }
    this.state.metrics[name] = (Number(this.state.metrics[name]) || 0) + delta;
  }

  setEvalReport(report) {
    this.state.evalReport = report;
    this.saveState();
    this.recordAudit({
      type: 'eval_run',
      details: { passed: report?.passed, total: report?.total, passRate: report?.passRate },
    });
    return report;
  }

  ensureAuthState() {
    if (!this.state.auth || typeof this.state.auth !== 'object') {
      this.state.auth = { users: [], sessions: {} };
    }
    if (!Array.isArray(this.state.auth.users)) this.state.auth.users = [];
    if (!this.state.auth.sessions || typeof this.state.auth.sessions !== 'object') {
      this.state.auth.sessions = {};
    }
    return this.state.auth;
  }

  hasAnyUser() {
    return this.ensureAuthState().users.length > 0;
  }

  getUserByEmail(email) {
    const clean = String(email || '').trim().toLowerCase();
    return this.ensureAuthState().users.find((u) => u.email === clean) || null;
  }

  getUserById(id) {
    return this.ensureAuthState().users.find((u) => u.id === id) || null;
  }

  listUsers() {
    return this.ensureAuthState().users.map((u) => this.sanitizeUser(u));
  }

  setUserRole(userId, role) {
    const cleanRole = String(role || '').trim().toLowerCase();
    if (!new Set(['owner', 'admin', 'developer', 'viewer', 'member']).has(cleanRole)) {
      throw new Error(`Invalid role: ${role}`);
    }
    const user = this.getUserById(userId);
    if (!user) throw new Error(`User not found: ${userId}`);
    user.role = cleanRole;
    this.saveState();
    this.recordAudit({ type: 'user_role_updated', details: { userId, role: cleanRole } });
    return this.sanitizeUser(user);
  }

  sanitizeUser(u) {
    if (!u) return null;
    const first = u.firstName || (u.name ? String(u.name).split(/\s+/)[0] : u.email.split('@')[0]);
    return {
      id: u.id,
      email: u.email,
      firstName: first,
      lastName: u.lastName || '',
      age: u.age ?? null,
      name: u.name || `${first}${u.lastName ? ` ${u.lastName}` : ''}`.trim(),
      role: u.role || 'owner',
      provider: u.provider || 'local',
      totpEnabled: Boolean(u.totpEnabled),
      createdAt: u.createdAt,
    };
  }

  createUser({ email, password = '', name = '', firstName = '', lastName = '', age = null, provider = 'local', googleId = '' } = {}) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      throw new Error('Enter a valid email address.');
    }
    const cleanFirst = String(firstName || '').trim().slice(0, 40);
    const cleanLast = String(lastName || '').trim().slice(0, 40);
    let parsedAge = null;
    if (provider === 'local') {
      if (!cleanFirst || !cleanLast) {
        throw new Error('First name and last name are required.');
      }
      const numAge = Number(age);
      if (!Number.isFinite(numAge) || numAge < 13 || numAge > 120) {
        throw new Error('Enter a valid age (13–120).');
      }
      parsedAge = Math.round(numAge);
    }
    const auth = this.ensureAuthState();
    if (auth.users.some((u) => u.email === cleanEmail)) {
      throw new Error('An account with this email already exists.');
    }
    const passwordHash = provider === 'google' && !password ? '' : hashPassword(password);
    const fullName = String(name || `${cleanFirst} ${cleanLast}`.trim() || cleanEmail.split('@')[0]).trim().slice(0, 60);
    const user = {
      id: `usr-${crypto.randomBytes(6).toString('hex')}`,
      email: cleanEmail,
      firstName: cleanFirst || fullName.split(/\s+/)[0] || cleanEmail.split('@')[0],
      lastName: cleanLast,
      age: parsedAge,
      name: fullName,
      role: auth.users.length === 0 ? 'owner' : 'member',
      provider,
      googleId: String(googleId || ''),
      passwordHash,
      totpEnabled: false,
      totpSecret: '',
      pendingTotpSecret: '',
      createdAt: new Date().toISOString(),
    };
    auth.users.push(user);
    this.saveState();
    this.recordAudit({ type: 'user_registered', details: { email: cleanEmail, provider } });
    return this.sanitizeUser(user);
  }

  authenticateUser(email, password) {
    const user = this.getUserByEmail(email);
    if (!user) return null;
    if (!user.passwordHash) {
      throw new Error('This account uses Google Sign-In. Continue with Google.');
    }
    if (!verifyPassword(password, user.passwordHash)) return null;
    return user;
  }

  upsertGoogleUser({ email, name = '', googleId = '' }) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    const existing = this.getUserByEmail(cleanEmail);
    if (existing) {
      if (googleId && !existing.googleId) existing.googleId = googleId;
      if (name && !existing.name) existing.name = name;
      this.saveState();
      return existing;
    }
    const created = this.createUser({ email: cleanEmail, name, provider: 'google', googleId });
    return this.getUserById(created.id);
  }

  createSession(userId) {
    const auth = this.ensureAuthState();
    const token = crypto.randomBytes(24).toString('hex');
    auth.sessions[token] = { userId, createdAt: Date.now() };
    // Prune sessions older than 30 days
    const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
    for (const [t, s] of Object.entries(auth.sessions)) {
      if ((s?.createdAt || 0) < cutoff) delete auth.sessions[t];
    }
    this.saveState();
    return token;
  }

  getSessionUser(token) {
    if (!token) return null;
    const auth = this.ensureAuthState();
    const sess = auth.sessions[token];
    if (!sess) return null;
    const user = this.getUserById(sess.userId);
    return user ? this.sanitizeUser(user) : null;
  }

  deleteSession(token) {
    if (!token) return;
    const auth = this.ensureAuthState();
    if (auth.sessions[token]) {
      delete auth.sessions[token];
      this.saveState();
    }
  }

  setPendingTotpSecret(userId, secret) {
    const user = this.getUserById(userId);
    if (!user) throw new Error('User not found.');
    user.pendingTotpSecret = secret;
    this.saveState();
  }

  enableUserTotp(userId, code) {
    const user = this.getUserById(userId);
    if (!user) throw new Error('User not found.');
    const secret = user.pendingTotpSecret;
    if (!secret) throw new Error('Start 2FA setup first.');
    if (!verifyTotpCode(secret, code)) {
      throw new Error('Invalid 6-digit Google Authenticator code.');
    }
    user.totpSecret = secret;
    user.pendingTotpSecret = '';
    user.totpEnabled = true;
    this.saveState();
    this.recordAudit({ type: 'totp_enabled', details: { email: user.email } });
    return this.sanitizeUser(user);
  }

  getUserScopedView(userId, { webEdition = false } = {}) {
    const users = this.ensureAuthState().users;
    const firstUserId = users[0]?.id || '';
    const isWeb = Boolean(webEdition || process.env.KESTRYN_WEB_MODE === '1');
    const belongs = (item) => {
      if (!userId) return true;
      const owner = item?.ownerId || firstUserId;
      return owner === userId;
    };

    let userChats = this.state.channels.filter((c) => c.kind === 'chat' && belongs(c));
    if (userId && !userChats.length) {
      const starter = this.createConversation({ name: 'New chat', projectId: null, ownerId: userId });
      userChats = [starter];
    }

    const channels = this.state.channels.filter((c) => {
      if (c.kind === 'dm' || c.kind === 'importer') return !isWeb;
      return belongs(c);
    });
    const projects = (this.state.projects || []).filter((p) => belongs(p));
    const threads = {};
    for (const ch of channels) {
      if (this.state.threads[ch.id]) threads[ch.id] = this.state.threads[ch.id];
    }
    const activeOk = channels.some((c) => c.id === this.state.activeChannelId);
    const activeChannelId = activeOk
      ? this.state.activeChannelId
      : userChats[0]?.id || channels[0]?.id || '';
    return { channels, projects, threads, activeChannelId };
  }

  canUserAccessChannel(userId, channelId, { webEdition = false } = {}) {
    if (!userId) return true;
    const ch = this.state.channels.find((c) => c.id === channelId);
    if (!ch) return false;
    if (ch.kind === 'dm' || ch.kind === 'importer') {
      return !(webEdition || process.env.KESTRYN_WEB_MODE === '1');
    }
    const firstUserId = this.ensureAuthState().users[0]?.id || '';
    return (ch.ownerId || firstUserId) === userId;
  }

  getWebQuotaUsage(day, userId = '', ip = '') {
    const q = this.state.webQuotas && typeof this.state.webQuotas === 'object' ? this.state.webQuotas : {};
    const uCount = userId ? Number(q[`${day}:u:${userId}`] || 0) : 0;
    const ipCount = ip ? Number(q[`${day}:ip:${ip}`] || 0) : 0;
    return Math.max(uCount, ipCount);
  }

  consumeWebQuota(day, userId = '', ip = '') {
    if (!this.state.webQuotas || typeof this.state.webQuotas !== 'object') {
      this.state.webQuotas = {};
    }
    for (const k of Object.keys(this.state.webQuotas)) {
      if (!k.startsWith(`${day}:`)) delete this.state.webQuotas[k];
    }
    if (userId) {
      const uk = `${day}:u:${userId}`;
      this.state.webQuotas[uk] = Number(this.state.webQuotas[uk] || 0) + 1;
    }
    if (ip) {
      const ik = `${day}:ip:${ip}`;
      this.state.webQuotas[ik] = Number(this.state.webQuotas[ik] || 0) + 1;
    }
    this.saveState();
  }

  canUserAccessProject(userId, projectId) {
    if (!userId) return true;
    const p = this.getProject(projectId);
    if (!p) return false;
    const firstUserId = this.ensureAuthState().users[0]?.id || '';
    return (p.ownerId || firstUserId) === userId;
  }

  setDomains(domains) {
    const valid = new Set(['coding', 'electronics']);
    const list = Array.isArray(domains)
      ? [...new Set(domains.map((d) => String(d || '').trim().toLowerCase()).filter((d) => valid.has(d)))]
      : [];
    this.state.domains = list.length ? list : ['coding'];
    this.state.domainsSelected = true;
    this.state.activeDivision = this.state.domains[0];
    this.saveState();
    return this.state.domains;
  }

  setActiveDivision(division) {
    const d = String(division || '').trim().toLowerCase();
    if (d !== 'coding' && d !== 'electronics') throw new Error(`Invalid division: ${division}`);
    this.state.activeDivision = d;
    this.saveState();
    return d;
  }

  setReleaseChannel(channel) {
    const c = String(channel || '').trim().toLowerCase();
    if (!['stable', 'beta', 'alpha'].includes(c)) throw new Error(`Invalid release channel: ${channel}`);
    this.state.releaseChannel = c;
    this.saveState();
    return c;
  }

  disableUserTotp(userId, code) {
    const user = this.getUserById(userId);
    if (!user) throw new Error('User not found.');
    if (user.totpEnabled && user.totpSecret && !verifyTotpCode(user.totpSecret, code)) {
      throw new Error('Invalid 6-digit Google Authenticator code.');
    }
    user.totpEnabled = false;
    user.totpSecret = '';
    user.pendingTotpSecret = '';
    this.saveState();
    this.recordAudit({ type: 'totp_disabled', details: { email: user.email } });
    return this.sanitizeUser(user);
  }
}
