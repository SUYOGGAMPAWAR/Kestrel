import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MODEL_CATALOG, PROVIDERS } from './core/catalog.js';
import { Engine } from './core/engine.js';
import { runEvaluationSuite } from './core/eval.js';
import { generateAgentSpec } from './core/factory.js';
import { verifyApiRequestAuth } from './core/governance.js';
import { PRESET_AGENTS } from './core/presets.js';
import { installPluginFromSource, installPluginsFromSource } from './core/plugins.js';
import { detectAndSaveApiKey, detectLocalModels, verifyProvider } from './core/providers.js';
import { buildRagIndex, queryRagIndex } from './core/rag.js';
import {
  buildPartsAndWiringGuide,
  checkCircuitWiring,
  createDefaultCircuit,
  evaluateFirmwareTick,
  getCircuitTemplate,
  runCircuitCommandWithAgent,
  saveCircuitToWorkspace,
  simulateNetworkConnectivity,
} from './core/circuit.js';
import { applySimulation, runSimulation } from './core/simulate.js';
import { Store } from './core/store.js';
import { buildOtpAuthUri, generateTotpSecret, parseCookies, verifyTotpCode } from './core/auth.js';
import { executeShellCommand, getEditHistoryStatus, redoLastFileEdit, resolveSafePath, undoLastFileEdit, walkWorkspaceFiles } from './core/tools.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.join(__dirname, 'web');
const ASSETS_DIR = path.resolve(__dirname, '..', 'assets');
const APP_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf8')).version || '1.0.12';
  } catch {
    return '1.0.12';
  }
})();

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      if (tooLarge) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        tooLarge = true;
        const err = new Error('Request body too large');
        err.status = 413;
        reject(err);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) return;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        const err = new Error('Invalid JSON payload');
        err.status = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendCompressed(req, res, status, headers, rawBody) {
  const buf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), 'utf8');
  const acceptEnc = String(req?.headers?.['accept-encoding'] || '');
  let out = buf;
  const outHeaders = { ...headers };

  if (buf.length >= 1024) {
    if (/\bbr\b/i.test(acceptEnc)) {
      out = zlib.brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } });
      outHeaders['Content-Encoding'] = 'br';
      outHeaders.Vary = 'Accept-Encoding';
    } else if (/\bgzip\b/i.test(acceptEnc)) {
      out = zlib.gzipSync(buf);
      outHeaders['Content-Encoding'] = 'gzip';
      outHeaders.Vary = 'Accept-Encoding';
    }
  }
  outHeaders['Content-Length'] = out.length;
  res.writeHead(status, outHeaders);
  res.end(out);
}

function sendJson(res, status, data, req = res._req || null) {
  const body = JSON.stringify(data);
  if (req && req._idempotencyKey && req._idempotencyCache && status >= 200 && status < 500) {
    if (req._idempotencyCache.size >= 200) {
      const oldest = req._idempotencyCache.keys().next().value;
      if (oldest) req._idempotencyCache.delete(oldest);
    }
    req._idempotencyCache.set(req._idempotencyKey, { status, data, expiresAt: Date.now() + 5 * 60_000 });
  }
  sendCompressed(req, res, status, { 'Content-Type': 'application/json; charset=utf-8' }, body);
}

function writeSse(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function runPickerCmd(cmd, args, timeoutMs = 120000) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { env: { ...process.env } });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      resolve({ status: 'error', error: 'Folder picker timed out.' });
    }, timeoutMs);
    child.stdout.on('data', (c) => {
      stdout += c.toString();
    });
    child.stderr.on('data', (c) => {
      stderr += c.toString();
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ status: err.code === 'ENOENT' ? 'missing' : 'error', error: err.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const picked = stdout.trim();
      if (code === 0 && picked) return resolve({ status: 'ok', path: picked });
      if (code === 1 || code === 5) return resolve({ status: 'cancelled' });
      resolve({ status: 'error', error: stderr.trim() || `Picker exited ${code}` });
    });
  });
}

async function pickNativeFolder(_startDir) {
  const initial = os.homedir();
  const withSlash = initial.endsWith(path.sep) ? initial : `${initial}${path.sep}`;
  const candidates =
    process.platform === 'darwin'
      ? [
          [
            'osascript',
            ['-e', `POSIX path of (choose folder with prompt "Select Project Folder" default location POSIX file "${initial.replace(/"/g, '\\"')}")`],
          ],
        ]
      : process.platform === 'win32'
        ? [
            [
              'powershell',
              [
                '-NoProfile',
                '-Command',
                `Add-Type -AssemblyName System.Windows.Forms; $f = New-Object System.Windows.Forms.FolderBrowserDialog; $f.RootFolder = [System.Environment+SpecialFolder]::MyComputer; if ($f.ShowDialog() -eq 'OK') { Write-Output $f.SelectedPath }`,
              ],
            ],
          ]
        : [
            ['zenity', ['--file-selection', '--directory', '--title=Select Project Folder', `--filename=${withSlash}`]],
            ['kdialog', ['--getexistingdirectory', initial, '--title', 'Select Project Folder']],
            [
              'python3',
              [
                '-c',
                [
                  'import sys, gi',
                  'gi.require_version("Gtk","4.0")',
                  'from gi.repository import Gtk, Gio, GLib',
                  'loop = GLib.MainLoop()',
                  'res = [None, 1]',
                  'app = Gtk.Application(application_id="dev.kestrel.folderpicker")',
                  'def on_act(a):',
                  '  d = Gtk.FileDialog(title="Select Project Folder")',
                  '  d.set_initial_folder(Gio.File.new_for_path(sys.argv[1]))',
                  '  def done(obj, r):',
                  '    try:',
                  '      f = obj.select_folder_finish(r)',
                  '      if f: res[0], res[1] = f.get_path(), 0',
                  '    except Exception: pass',
                  '    loop.quit()',
                  '  d.select_folder(None, None, done)',
                  'app.connect("activate", on_act)',
                  'app.register(None)',
                  'app.activate()',
                  'loop.run()',
                  'if res[0]: print(res[0])',
                  'sys.exit(res[1])',
                ].join('\n'),
                initial,
              ],
            ],
          ];

  for (const [cmd, args] of candidates) {
    const r = await runPickerCmd(cmd, args);
    if (r.status === 'missing') continue;
    return r;
  }
  return { status: 'error', error: 'No native folder picker available on this system.' };
}

export function createAppServer({ store, engine, webEdition = false } = {}) {
  const appStore = store || new Store();
  const appEngine = engine || new Engine(appStore);
  const isWebEdition = Boolean(webEdition || process.env.KESTRYN_WEB_MODE === '1');
  const webDailyLimit = Math.max(1, Number(process.env.KESTRYN_WEB_DAILY_LIMIT || 15));
  const pendingApprovals = new Map();
  const pendingTotpChallenges = new Map();
  const pendingOAuthStates = new Map();
  const rateLimiter = new Map();
  const idempotencyCache = new Map();
  const latencySamples = [];
  let totalRequests = 0;
  let terminalCwd = appStore.state.workspaceRoot || process.cwd();

  function recordLatency(durationMs, meta = {}) {
    totalRequests += 1;
    latencySamples.push(durationMs);
    if (latencySamples.length > 500) latencySamples.shift();
    if (process.env.KESTREL_STRUCTURED_LOGS === '1') {
      process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), level: 'info', ...meta, durationMs: Number(durationMs.toFixed(2)) })}\n`);
    }
  }

  function getLatencyStats() {
    if (!latencySamples.length) return { count: 0, p50: 0, p95: 0, p99: 0 };
    const sorted = [...latencySamples].sort((a, b) => a - b);
    const pick = (p) => Number((sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] || 0).toFixed(2));
    return { count: totalRequests, p50: pick(0.5), p95: pick(0.95), p99: pick(0.99) };
  }

  function getRequestUser(req) {
    const cookies = parseCookies(req.headers.cookie || '');
    return appStore.getSessionUser(cookies.kestrel_session || '');
  }

  function getGoogleConfig() {
    const authCfg = appStore.ensureAuthState();
    const clientId = String(process.env.GOOGLE_CLIENT_ID || authCfg.googleClientId || '').trim();
    const clientSecret = String(process.env.GOOGLE_CLIENT_SECRET || authCfg.googleClientSecret || '').trim();
    return { clientId, clientSecret, configured: Boolean(clientId && clientSecret) };
  }

  function getOidcConfig() {
    const authCfg = appStore.ensureAuthState();
    const saved = authCfg.oidcConfig || {};
    const issuer = String(process.env.OIDC_ISSUER || saved.issuer || '').trim().replace(/\/+$/, '');
    const clientId = String(process.env.OIDC_CLIENT_ID || saved.clientId || '').trim();
    const clientSecret = String(process.env.OIDC_CLIENT_SECRET || saved.clientSecret || '').trim();
    return { issuer, clientId, clientSecret, configured: Boolean(issuer && clientId && clientSecret) };
  }

  function getFirebaseConfig() {
    const authCfg = appStore.ensureAuthState();
    const saved = authCfg.firebaseConfig || {};
    const apiKey = String(process.env.FIREBASE_API_KEY || saved.apiKey || 'AIzaSyCj3jD5spQFVNGaBSpXWuZ5kkIEr3iQM_U').trim();
    const authDomain = String(process.env.FIREBASE_AUTH_DOMAIN || saved.authDomain || 'kestryn-34dbd.firebaseapp.com').trim();
    const projectId = String(process.env.FIREBASE_PROJECT_ID || saved.projectId || 'kestryn-34dbd').trim();
    return { apiKey, authDomain, projectId, configured: Boolean(apiKey && authDomain && projectId) };
  }

  function setSessionCookie(res, token) {
    res.setHeader(
      'Set-Cookie',
      `kestrel_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 24 * 60 * 60}`
    );
  }

  function clearSessionCookie(res) {
    res.setHeader('Set-Cookie', 'kestrel_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  }

  // Sequential background job queue so startup discovery doesn't spike outbound requests
  const jobQueue = [];
  let jobRunning = false;
  function enqueueBackgroundJob(name, fn) {
    jobQueue.push({ name, fn });
    if (jobRunning) return;
    jobRunning = true;
    (async () => {
      while (jobQueue.length) {
        const job = jobQueue.shift();
        try {
          await job.fn();
        } catch {
          // background job errors are non-fatal
        }
      }
      jobRunning = false;
    })();
  }

  function requireOwner(req, res) {
    const reqUser = getRequestUser(req);
    const totalUsers = appStore.state.auth?.users?.length || 0;
    if (reqUser && totalUsers > 1 && reqUser.role !== 'owner' && reqUser.role !== 'admin') {
      sendJson(res, 403, { error: 'Forbidden: admin or owner role required for this action.' });
      return false;
    }
    return true;
  }

  function requireDeveloper(req, res) {
    const reqUser = getRequestUser(req);
    if (reqUser && reqUser.role === 'viewer') {
      sendJson(res, 403, { error: 'Forbidden: viewer role is read-only.' });
      return false;
    }
    return true;
  }

  // Auto-discover Ollama / OpenRouter / Groq / Cerebras models in background when configured without models yet
  for (const autoProv of ['ollama', 'openrouter', 'groq', 'nvidia', 'mistral', 'cerebras']) {
    if (appStore.getApiKey(autoProv) && !(appStore.state.discoveredModels || []).some((m) => m.provider === autoProv)) {
      enqueueBackgroundJob(`discover:${autoProv}`, () => verifyProvider(autoProv, appStore));
    }
  }

  function getClientIp(req) {
    if (process.env.KESTRYN_TRUST_PROXY === '1') {
      const xff = String(req?.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
      if (xff) return xff;
    }
    return req?.socket?.remoteAddress || 'anon';
  }

  function getWebQuota(req) {
    const u = getRequestUser(req);
    const day = new Date().toISOString().slice(0, 10);
    const ip = getClientIp(req);
    const used = appStore.getWebQuotaUsage(day, u?.id || '', ip);
    return { used, limit: webDailyLimit, remaining: Math.max(0, webDailyLimit - used) };
  }

  function consumeWebQuota(req) {
    const u = getRequestUser(req);
    const day = new Date().toISOString().slice(0, 10);
    const ip = getClientIp(req);
    appStore.consumeWebQuota(day, u?.id || '', ip);
  }

  function getClientState(reqUser = null, req = null) {
    const extraModels = appStore.getAllModels();
    const seenIds = new Set(MODEL_CATALOG.map((m) => m.id));
    const catalog = [...MODEL_CATALOG, ...extraModels.filter((m) => !seenIds.has(m.id))];
    const scoped = reqUser ? appStore.getUserScopedView(reqUser.id, { webEdition: isWebEdition }) : null;
    const providers = appStore.getConfiguredProviders();
    if (isWebEdition && providers.gemini) {
      providers.gemini = { configured: false, masked: '', source: 'web-disabled' };
    }
    const quota = isWebEdition && req ? getWebQuota(req) : null;
    return {
      appVersion: APP_VERSION,
      webEdition: isWebEdition,
      domains: appStore.state.domains || [],
      domainsSelected: Boolean(appStore.state.domainsSelected),
      activeDivision: appStore.state.activeDivision || 'coding',
      releaseChannel: appStore.state.releaseChannel || 'stable',
      ...(quota ? { webDailyLimit: quota.limit, webQuotaUsed: quota.used } : {}),
      workspaceRoot: appStore.state.workspaceRoot,
      recentWorkspaces: appStore.state.recentWorkspaces || [appStore.state.workspaceRoot],
      projects: scoped ? scoped.projects : appStore.state.projects || [],
      terminalCwd,
      activeChannelId: scoped ? scoped.activeChannelId : appStore.state.activeChannelId,
      bots: appStore.state.bots,
      channels: scoped ? scoped.channels : appStore.state.channels,
      threads: scoped ? scoped.threads : appStore.state.threads,
      plugins: appStore.state.plugins || [],
      failoverTimeoutSec: appStore.state.failoverTimeoutSec || 15,
      learningSummary: appStore.getLearningSummary(),
      governance: appStore.getPublicGovernance(),
      evalReport: appStore.state.evalReport || null,
      routerLogs: appStore.state.routerLogs,
      providers,
      providerMeta: PROVIDERS,
      catalog,
      presets: PRESET_AGENTS,
      sessionAllowedTools: [...appEngine.sessionAllowedTools],
    };
  }

  const server = http.createServer(async (req, res) => {
    res._req = req;
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = url.pathname;
    const traceId = String(req.headers['x-request-id'] || '').trim().slice(0, 64) || crypto.randomBytes(6).toString('hex');
    res.setHeader('X-Request-Id', traceId);
    const reqStart = performance.now();
    res.on('finish', () => {
      if (pathname.startsWith('/api/') || pathname === '/health') {
        recordLatency(performance.now() - reqStart, { traceId, method: req.method, path: pathname, status: res.statusCode });
      }
    });

    try {
      if (req.method === 'GET' && pathname === '/health') {
        const provs = appStore.getConfiguredProviders();
        const readyProviders = Object.entries(provs)
          .filter(([, v]) => v.configured)
          .map(([k]) => k);
        const ragIdx = appStore.getRagIndex();
        return sendJson(res, 200, {
          status: 'ok',
          uptimeSec: Math.round(process.uptime()),
          workspaceRoot: appStore.state.workspaceRoot,
          configuredProviders: readyProviders,
          rag: {
            docCount: ragIdx?.docCount || 0,
            chunkCount: ragIdx?.chunkCount || 0,
            indexedAt: ragIdx?.indexedAt || null,
          },
          evalPassRate: appStore.state.evalReport?.passRate ?? null,
          latencyMs: getLatencyStats(),
          jobs: { queued: jobQueue.length, running: jobRunning },
          memoryMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
        }, req);
      }

      if (req.method === 'GET' && pathname === '/metrics') {
        const threads = Object.values(appStore.state.threads || {});
        const totalMessages = threads.reduce((acc, t) => acc + (t.messages?.length || 0), 0);
        const totalIn = threads.reduce((acc, t) => acc + (t.stats?.inputTokens || 0), 0);
        const totalOut = threads.reduce((acc, t) => acc + (t.stats?.outputTokens || 0), 0);
        const totalCost = threads.reduce((acc, t) => acc + (t.stats?.costUsd || 0), 0);
        const m = appStore.state.metrics || {};
        const ragIdx = appStore.getRagIndex();
        const lines = [
          '# HELP kestrel_messages_total Total messages stored across threads',
          '# TYPE kestrel_messages_total counter',
          `kestrel_messages_total ${totalMessages}`,
          '# HELP kestrel_input_tokens_total Total input tokens processed',
          '# TYPE kestrel_input_tokens_total counter',
          `kestrel_input_tokens_total ${totalIn}`,
          '# HELP kestrel_output_tokens_total Total output tokens generated',
          '# TYPE kestrel_output_tokens_total counter',
          `kestrel_output_tokens_total ${totalOut}`,
          '# HELP kestrel_cost_usd_total Total tracked LLM spend in USD',
          '# TYPE kestrel_cost_usd_total counter',
          `kestrel_cost_usd_total ${Number(totalCost.toFixed(6))}`,
          '# HELP kestrel_pii_redactions_total Total PII/secret redactions performed before cloud requests',
          '# TYPE kestrel_pii_redactions_total counter',
          `kestrel_pii_redactions_total ${Number(m.piiRedactionsTotal) || 0}`,
          '# HELP kestrel_model_failovers_total Total automatic model failovers',
          '# TYPE kestrel_model_failovers_total counter',
          `kestrel_model_failovers_total ${Number(m.failoversTotal) || 0}`,
          '# HELP kestrel_escalations_total Total tool escalation denials',
          '# TYPE kestrel_escalations_total counter',
          `kestrel_escalations_total ${Number(m.escalationsTotal) || 0}`,
          '# HELP kestrel_rag_chunks_total Total indexed RAG knowledge chunks',
          '# TYPE kestrel_rag_chunks_total gauge',
          `kestrel_rag_chunks_total ${ragIdx?.chunkCount || 0}`,
          '# HELP kestrel_eval_pass_ratio Latest automated evaluation suite pass ratio',
          '# TYPE kestrel_eval_pass_ratio gauge',
          `kestrel_eval_pass_ratio ${appStore.state.evalReport?.passRate ?? 0}`,
          '# HELP kestrel_http_requests_total Total tracked API/health requests',
          '# TYPE kestrel_http_requests_total counter',
          `kestrel_http_requests_total ${totalRequests}`,
          '# HELP kestrel_http_request_duration_ms_p95 95th percentile API latency in milliseconds',
          '# TYPE kestrel_http_request_duration_ms_p95 gauge',
          `kestrel_http_request_duration_ms_p95 ${getLatencyStats().p95}`,
        ];
        res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' });
        res.end(`${lines.join('\n')}\n`);
        return;
      }

      if (pathname.startsWith('/api/')) {
        const ip = getClientIp(req);
        const now = Date.now();
        if (rateLimiter.size > 500) {
          for (const [k, v] of rateLimiter.entries()) {
            if (now - v.windowStart > 60_000) rateLimiter.delete(k);
          }
        }
        let rl = rateLimiter.get(ip);
        if (!rl || now - rl.windowStart > 60_000) {
          rl = { windowStart: now, count: 0 };
          rateLimiter.set(ip, rl);
        }
        rl.count += 1;
        if (rl.count > 240) {
          return sendJson(res, 429, { error: 'Too many requests. Please slow down.' });
        }
        const idemKey = req.method === 'POST' ? String(req.headers['idempotency-key'] || '').trim() : '';
        if (idemKey && pathname !== '/api/chat/stream' && pathname !== '/api/terminal/exec') {
          const fullKey = `${pathname}:${idemKey}`;
          const cached = idempotencyCache.get(fullKey);
          if (cached && cached.expiresAt > Date.now()) {
            res.setHeader('X-Idempotent-Replay', 'true');
            return sendJson(res, cached.status, cached.data, req);
          }
          req._idempotencyKey = fullKey;
          req._idempotencyCache = idempotencyCache;
        }
        const WEB_ALLOWED = [
          /^\/api\/auth\/(status|register|login|logout|firebase|(google|oidc)\/(start|callback)|totp\/[\w-]+)$/,
          /^\/api\/state$/,
          /^\/api\/chat\/stream$/,
          /^\/api\/chats(\/[^/]+)?$/,
          /^\/api\/channels\/(active|[^/]+\/clear)$/,
          /^\/api\/threads\/[^/]+\/messages$/,
          /^\/api\/messages\/[^/]+\/feedback$/,
        ];
        if (isWebEdition && !WEB_ALLOWED.some((r) => r.test(pathname))) {
          return sendJson(res, 403, { error: 'Desktop-only feature.', desktopOnly: true });
        }
      }

      const PUBLIC_AUTH_ROUTES = new Set([
        '/api/auth/status',
        '/api/auth/register',
        '/api/auth/login',
        '/api/auth/totp/verify-login',
        '/api/auth/logout',
        '/api/auth/firebase',
        '/api/auth/google/start',
        '/api/auth/google/callback',
        '/api/auth/oidc/start',
        '/api/auth/oidc/callback',
      ]);

      if (
        pathname.startsWith('/api/') &&
        !PUBLIC_AUTH_ROUTES.has(pathname) &&
        !verifyApiRequestAuth(req, appStore.getGovernance()) &&
        !getRequestUser(req)
      ) {
        return sendJson(res, 401, { error: 'Unauthorized: valid API token or login required.' });
      }

      if (pathname.startsWith('/api/') && (req.method === 'POST' || req.method === 'PATCH' || req.method === 'DELETE')) {
        const origin = req.headers.origin;
        if (origin) {
          let originHost = '';
          try {
            originHost = new URL(origin).host.toLowerCase();
          } catch {
            return sendJson(res, 403, { error: 'Forbidden: invalid Origin header.' });
          }
          const reqHost = String(req.headers.host || '').toLowerCase();
          if (originHost !== reqHost) {
            return sendJson(res, 403, { error: 'Forbidden: cross-origin API mutation blocked.' });
          }
        }
        const contentLen = Number(req.headers['content-length'] || 0);
        const ct = String(req.headers['content-type'] || '').toLowerCase();
        if (contentLen > 0 && !ct.includes('application/json')) {
          return sendJson(res, 415, { error: 'Unsupported Media Type: application/json required.' });
        }
      }

      if (req.method === 'GET' && pathname === '/api/auth/status') {
        let user = getRequestUser(req);
        const isDesktopReq = url.searchParams.get('desktop') === '1';
        const authCfg = appStore.ensureAuthState();
        if (!user && isDesktopReq && authCfg.desktopActiveUserId) {
          const remembered = appStore.getUserById(authCfg.desktopActiveUserId);
          if (remembered) {
            const token = appStore.createSession(remembered.id);
            setSessionCookie(res, token);
            user = appStore.sanitizeUser(remembered);
          }
        }
        const google = getGoogleConfig();
        const fb = getFirebaseConfig();
        return sendJson(res, 200, {
          authenticated: Boolean(user),
          hasUsers: appStore.hasAnyUser(),
          googleConfigured: google.configured,
          oidcConfigured: getOidcConfig().configured,
          firebaseConfigured: fb.configured,
          firebaseConfig: fb.configured ? { apiKey: fb.apiKey, authDomain: fb.authDomain, projectId: fb.projectId } : null,
          user,
          apiToken: user ? appStore.getGovernance().apiAuthToken || '' : '',
        });
      }

      if (req.method === 'POST' && pathname === '/api/auth/register') {
        const body = await readJsonBody(req);
        try {
          if (body.confirmPassword !== undefined && body.password !== body.confirmPassword) {
            throw new Error('Passwords do not match.');
          }
          const user = appStore.createUser({
            email: body.email,
            password: body.password,
            name: body.name,
            firstName: body.firstName,
            lastName: body.lastName,
            age: body.age,
            provider: 'local',
          });
          appStore.ensureAuthState().desktopActiveUserId = user.id;
          const token = appStore.createSession(user.id);
          setSessionCookie(res, token);
          return sendJson(res, 200, { ok: true, user });
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }

      if (req.method === 'POST' && pathname === '/api/auth/login') {
        const body = await readJsonBody(req);
        try {
          const user = appStore.authenticateUser(body.email, body.password);
          if (!user) {
            return sendJson(res, 401, { error: 'Invalid email or password.' });
          }
          if (user.totpEnabled && user.totpSecret) {
            const challengeToken = crypto.randomBytes(20).toString('hex');
            pendingTotpChallenges.set(challengeToken, { userId: user.id, expiresAt: Date.now() + 5 * 60_000 });
            return sendJson(res, 200, { requiresTotp: true, challengeToken, email: user.email });
          }
          appStore.ensureAuthState().desktopActiveUserId = user.id;
          const token = appStore.createSession(user.id);
          setSessionCookie(res, token);
          return sendJson(res, 200, { ok: true, user: appStore.sanitizeUser(user) });
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }

      if (req.method === 'POST' && pathname === '/api/auth/totp/verify-login') {
        const body = await readJsonBody(req);
        const entry = pendingTotpChallenges.get(String(body.challengeToken || ''));
        if (!entry || entry.expiresAt < Date.now()) {
          pendingTotpChallenges.delete(String(body.challengeToken || ''));
          return sendJson(res, 401, { error: '2FA session expired. Please sign in again.' });
        }
        const user = appStore.getUserById(entry.userId);
        if (!user || !verifyTotpCode(user.totpSecret, body.code)) {
          return sendJson(res, 401, { error: 'Invalid 6-digit Google Authenticator code.' });
        }
        pendingTotpChallenges.delete(String(body.challengeToken || ''));
        appStore.ensureAuthState().desktopActiveUserId = user.id;
        const token = appStore.createSession(user.id);
        setSessionCookie(res, token);
        return sendJson(res, 200, { ok: true, user: appStore.sanitizeUser(user) });
      }

      if (req.method === 'POST' && pathname === '/api/auth/logout') {
        const cookies = parseCookies(req.headers.cookie || '');
        appStore.ensureAuthState().desktopActiveUserId = '';
        appStore.deleteSession(cookies.kestrel_session || '');
        clearSessionCookie(res);
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/api/auth/totp/setup') {
        const user = getRequestUser(req);
        if (!user) return sendJson(res, 401, { error: 'Sign in required to configure 2FA.' });
        const secret = generateTotpSecret();
        appStore.setPendingTotpSecret(user.id, secret);
        const otpauthUri = buildOtpAuthUri({ secret, email: user.email, issuer: 'Kestrel' });
        return sendJson(res, 200, { secret, otpauthUri });
      }

      if (req.method === 'POST' && pathname === '/api/auth/totp/enable') {
        const user = getRequestUser(req);
        if (!user) return sendJson(res, 401, { error: 'Sign in required.' });
        const body = await readJsonBody(req);
        try {
          const updated = appStore.enableUserTotp(user.id, body.code);
          return sendJson(res, 200, { ok: true, user: updated });
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }

      if (req.method === 'POST' && pathname === '/api/auth/totp/disable') {
        const user = getRequestUser(req);
        if (!user) return sendJson(res, 401, { error: 'Sign in required.' });
        const body = await readJsonBody(req);
        try {
          const updated = appStore.disableUserTotp(user.id, body.code);
          return sendJson(res, 200, { ok: true, user: updated });
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }

      if (req.method === 'POST' && pathname === '/api/auth/google/config') {
        if (!requireOwner(req, res)) return;
        const body = await readJsonBody(req);
        const authCfg = appStore.ensureAuthState();
        authCfg.googleClientId = String(body.clientId || '').trim();
        authCfg.googleClientSecret = String(body.clientSecret || '').trim();
        appStore.saveState();
        return sendJson(res, 200, { ok: true, googleConfigured: getGoogleConfig().configured });
      }

      if (req.method === 'POST' && pathname === '/api/auth/firebase/config') {
        if (!requireOwner(req, res)) return;
        const body = await readJsonBody(req);
        const authCfg = appStore.ensureAuthState();
        authCfg.firebaseConfig = {
          apiKey: String(body.apiKey || '').trim(),
          authDomain: String(body.authDomain || '').trim(),
          projectId: String(body.projectId || '').trim(),
        };
        appStore.saveState();
        const fb = getFirebaseConfig();
        return sendJson(res, 200, {
          ok: true,
          firebaseConfigured: fb.configured,
          firebaseConfig: fb.configured ? { apiKey: fb.apiKey, authDomain: fb.authDomain, projectId: fb.projectId } : null,
        });
      }

      if (req.method === 'POST' && pathname === '/api/auth/firebase') {
        const fb = getFirebaseConfig();
        if (!fb.configured) {
          return sendJson(res, 400, { error: 'Firebase Google Auth is not configured yet.' });
        }
        const body = await readJsonBody(req);
        const idToken = String(body.idToken || '').trim();
        if (!idToken) return sendJson(res, 400, { error: 'Firebase idToken is required.' });
        try {
          const verifyRes = await fetch(
            `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(fb.apiKey)}`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ idToken }),
            }
          );
          const verifyJson = await verifyRes.json();
          const fbUser = verifyJson?.users?.[0];
          if (!verifyRes.ok || !fbUser?.email) {
            throw new Error(verifyJson?.error?.message || 'Invalid Firebase ID token.');
          }
          const user = appStore.upsertGoogleUser({
            email: fbUser.email,
            name: fbUser.displayName || '',
            googleId: fbUser.localId || '',
          });
          if (user.totpEnabled && user.totpSecret) {
            const challengeToken = crypto.randomBytes(20).toString('hex');
            pendingTotpChallenges.set(challengeToken, { userId: user.id, expiresAt: Date.now() + 5 * 60_000 });
            return sendJson(res, 200, { requiresTotp: true, challengeToken, email: user.email });
          }
          appStore.ensureAuthState().desktopActiveUserId = user.id;
          const sessionToken = appStore.createSession(user.id);
          setSessionCookie(res, sessionToken);
          return sendJson(res, 200, { ok: true, user: appStore.sanitizeUser(user) });
        } catch (err) {
          return sendJson(res, 401, { error: err.message });
        }
      }

      if (req.method === 'GET' && pathname === '/api/auth/oidc/start') {
        const oidc = getOidcConfig();
        if (!oidc.configured) {
          res.writeHead(302, { Location: '/?authError=oidc_not_configured' });
          res.end();
          return;
        }
        try {
          const discRes = await fetch(`${oidc.issuer}/.well-known/openid-configuration`);
          if (!discRes.ok) throw new Error('OIDC discovery failed');
          const disc = await discRes.json();
          const origin = `http://${req.headers.host || '127.0.0.1'}`;
          const redirectUri = `${origin}/api/auth/oidc/callback`;
          const oauthState = crypto.randomBytes(16).toString('hex');
          pendingOAuthStates.set(oauthState, { redirectUri, oidc: disc, expiresAt: Date.now() + 10 * 60_000 });
          const authUrl = new URL(disc.authorization_endpoint);
          authUrl.searchParams.set('client_id', oidc.clientId);
          authUrl.searchParams.set('redirect_uri', redirectUri);
          authUrl.searchParams.set('response_type', 'code');
          authUrl.searchParams.set('scope', 'openid email profile');
          authUrl.searchParams.set('state', oauthState);
          res.writeHead(302, { Location: authUrl.toString() });
          res.end();
        } catch {
          res.writeHead(302, { Location: '/?authError=oidc_failed' });
          res.end();
        }
        return;
      }

      if (req.method === 'GET' && pathname === '/api/auth/oidc/callback') {
        const oidc = getOidcConfig();
        const code = url.searchParams.get('code') || '';
        const oauthState = url.searchParams.get('state') || '';
        const stateEntry = pendingOAuthStates.get(oauthState);
        pendingOAuthStates.delete(oauthState);
        if (!oidc.configured || !code || !stateEntry || stateEntry.expiresAt < Date.now() || !stateEntry.oidc) {
          res.writeHead(302, { Location: '/?authError=oidc_failed' });
          res.end();
          return;
        }
        try {
          const tokenRes = await fetch(stateEntry.oidc.token_endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              code,
              client_id: oidc.clientId,
              client_secret: oidc.clientSecret,
              redirect_uri: stateEntry.redirectUri,
              grant_type: 'authorization_code',
            }),
          });
          const tokenData = await tokenRes.json();
          if (!tokenRes.ok || !tokenData.access_token) throw new Error('OIDC token exchange failed');
          const profileRes = await fetch(stateEntry.oidc.userinfo_endpoint, {
            headers: { Authorization: `Bearer ${tokenData.access_token}` },
          });
          const profile = await profileRes.json();
          if (!profileRes.ok || !profile.email) throw new Error('OIDC userinfo missing email');
          const user = appStore.upsertGoogleUser({
            email: profile.email,
            name: profile.name || '',
            googleId: profile.sub || '',
          });
          if (user.totpEnabled && user.totpSecret) {
            const challengeToken = crypto.randomBytes(20).toString('hex');
            pendingTotpChallenges.set(challengeToken, { userId: user.id, expiresAt: Date.now() + 5 * 60_000 });
            res.writeHead(302, { Location: `/?totpChallenge=${encodeURIComponent(challengeToken)}&email=${encodeURIComponent(user.email)}` });
            res.end();
            return;
          }
          appStore.ensureAuthState().desktopActiveUserId = user.id;
          const sessionToken = appStore.createSession(user.id);
          setSessionCookie(res, sessionToken);
          res.writeHead(302, { Location: '/' });
          res.end();
        } catch {
          res.writeHead(302, { Location: '/?authError=oidc_failed' });
          res.end();
        }
        return;
      }

      if (req.method === 'GET' && pathname === '/api/auth/google/start') {
        const google = getGoogleConfig();
        if (!google.configured) {
          res.writeHead(302, { Location: '/?authError=google_not_configured' });
          res.end();
          return;
        }
        const origin = `http://${req.headers.host || '127.0.0.1'}`;
        const redirectUri = `${origin}/api/auth/google/callback`;
        const oauthState = crypto.randomBytes(16).toString('hex');
        pendingOAuthStates.set(oauthState, { redirectUri, expiresAt: Date.now() + 10 * 60_000 });
        const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
        authUrl.searchParams.set('client_id', google.clientId);
        authUrl.searchParams.set('redirect_uri', redirectUri);
        authUrl.searchParams.set('response_type', 'code');
        authUrl.searchParams.set('scope', 'openid email profile');
        authUrl.searchParams.set('state', oauthState);
        authUrl.searchParams.set('prompt', 'select_account');
        res.writeHead(302, { Location: authUrl.toString() });
        res.end();
        return;
      }

      if (req.method === 'GET' && pathname === '/api/auth/google/callback') {
        const google = getGoogleConfig();
        const code = url.searchParams.get('code') || '';
        const oauthState = url.searchParams.get('state') || '';
        const stateEntry = pendingOAuthStates.get(oauthState);
        pendingOAuthStates.delete(oauthState);
        if (!google.configured || !code || !stateEntry || stateEntry.expiresAt < Date.now()) {
          res.writeHead(302, { Location: '/?authError=google_oauth_failed' });
          res.end();
          return;
        }
        try {
          const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              code,
              client_id: google.clientId,
              client_secret: google.clientSecret,
              redirect_uri: stateEntry.redirectUri,
              grant_type: 'authorization_code',
            }).toString(),
          });
          const tokenJson = await tokenRes.json();
          if (!tokenRes.ok || !tokenJson.access_token) {
            throw new Error(tokenJson.error_description || 'Token exchange failed');
          }
          const profileRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
            headers: { Authorization: `Bearer ${tokenJson.access_token}` },
          });
          const profile = await profileRes.json();
          if (!profileRes.ok || !profile.email) {
            throw new Error('Google profile missing email');
          }
          const user = appStore.upsertGoogleUser({
            email: profile.email,
            name: profile.name || '',
            googleId: profile.id || '',
          });
          if (user.totpEnabled && user.totpSecret) {
            const challengeToken = crypto.randomBytes(20).toString('hex');
            pendingTotpChallenges.set(challengeToken, { userId: user.id, expiresAt: Date.now() + 5 * 60_000 });
            res.writeHead(302, { Location: `/?totpChallenge=${encodeURIComponent(challengeToken)}&email=${encodeURIComponent(user.email)}` });
            res.end();
            return;
          }
          const sessionToken = appStore.createSession(user.id);
          setSessionCookie(res, sessionToken);
          res.writeHead(302, { Location: '/' });
          res.end();
          return;
        } catch {
          res.writeHead(302, { Location: '/?authError=google_oauth_failed' });
          res.end();
          return;
        }
      }

      if (req.method === 'GET' && pathname === '/api/state') {
        const reqUser = getRequestUser(req);
        return sendJson(res, 200, { ...getClientState(reqUser, req), editHistory: getEditHistoryStatus(appStore.state.workspaceRoot) }, req);
      }

      const threadPageMatch = pathname.match(/^\/api\/threads\/([^/]+)\/messages$/);
      if (req.method === 'GET' && threadPageMatch) {
        const channelId = decodeURIComponent(threadPageMatch[1]);
        const reqUser = getRequestUser(req);
        if (reqUser && !appStore.canUserAccessChannel(reqUser.id, channelId)) {
          return sendJson(res, 403, { error: 'Forbidden: conversation belongs to another user.' });
        }
        const thread = appStore.getThread(channelId);
        const all = thread?.messages || [];
        const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit') || 50)));
        const offset = Math.max(0, Number(url.searchParams.get('offset') || 0));
        const end = Math.max(0, all.length - offset);
        const start = Math.max(0, end - limit);
        return sendJson(res, 200, {
          channelId,
          total: all.length,
          limit,
          offset,
          hasMore: start > 0,
          items: all.slice(start, end),
        }, req);
      }

      if (req.method === 'POST' && pathname === '/api/edits/undo') {
        if (!requireDeveloper(req, res)) return;
        const out = undoLastFileEdit(appStore.state.workspaceRoot);
        return sendJson(res, out.ok ? 200 : 400, { ...out, state: getClientState(getRequestUser(req), req) });
      }

      if (req.method === 'POST' && pathname === '/api/edits/redo') {
        if (!requireDeveloper(req, res)) return;
        const out = redoLastFileEdit(appStore.state.workspaceRoot);
        return sendJson(res, out.ok ? 200 : 400, { ...out, state: getClientState(getRequestUser(req), req) });
      }

      if (req.method === 'POST' && pathname === '/api/domains') {
        if (!requireDeveloper(req, res)) return;
        const body = await readJsonBody(req);
        const domains = appStore.setDomains(body.domains);
        return sendJson(res, 200, { ok: true, domains, state: getClientState(getRequestUser(req), req) });
      }

      if (req.method === 'POST' && pathname === '/api/division') {
        if (!requireDeveloper(req, res)) return;
        const body = await readJsonBody(req);
        try {
          const activeDivision = appStore.setActiveDivision(body.division);
          return sendJson(res, 200, { ok: true, activeDivision, state: getClientState(getRequestUser(req), req) });
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }

      if (req.method === 'POST' && pathname === '/api/release-channel') {
        if (!requireDeveloper(req, res)) return;
        const body = await readJsonBody(req);
        try {
          const releaseChannel = appStore.setReleaseChannel(body.channel);
          return sendJson(res, 200, { ok: true, releaseChannel, state: getClientState(getRequestUser(req), req) });
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }

      if (req.method === 'POST' && pathname === '/api/simulate') {
        if (!requireDeveloper(req, res)) return;
        const body = await readJsonBody(req);
        const prompt = String(body.prompt || '').trim();
        if (!prompt) return sendJson(res, 400, { error: 'Simulation prompt is required.' });
        try {
          const simulation = await runSimulation({
            store: appStore,
            engine,
            channelId: body.channelId || appStore.state.activeChannelId,
            prompt,
            testCmd: body.testCmd || '',
          });
          return sendJson(res, 200, { ok: true, simulation });
        } catch (err) {
          return sendJson(res, 500, { error: err.message || 'Simulation failed.' });
        }
      }

      if (req.method === 'POST' && pathname === '/api/simulate/apply') {
        if (!requireDeveloper(req, res)) return;
        const body = await readJsonBody(req);
        try {
          const out = applySimulation(String(body.simId || '').trim(), { force: Boolean(body.force) });
          return sendJson(res, 200, { ...out, state: getClientState(getRequestUser(req), req) });
        } catch (err) {
          return sendJson(res, err.conflicts ? 409 : 400, {
            error: err.message,
            ...(err.conflicts ? { conflict: true, conflicts: err.conflicts } : {}),
          });
        }
      }

      if (req.method === 'GET' && pathname === '/api/circuit') {
        return sendJson(res, 200, { circuit: createDefaultCircuit() });
      }

      if (req.method === 'POST' && pathname === '/api/circuit/command') {
        if (!requireDeveloper(req, res)) return;
        const body = await readJsonBody(req);
        const command = String(body.command || '').trim();
        if (!command) return sendJson(res, 400, { error: 'Command is required.' });
        const result = await runCircuitCommandWithAgent({
          store: appStore,
          circuit: body.circuit || createDefaultCircuit(),
          command,
        });
        return sendJson(res, 200, { ok: true, ...result });
      }

      if (req.method === 'POST' && pathname === '/api/circuit/save') {
        if (!requireDeveloper(req, res)) return;
        const body = await readJsonBody(req);
        try {
          const activeCh = appStore.getChannel(appStore.state.activeChannelId);
          const reqUser = getRequestUser(req);
          if (reqUser && activeCh && !appStore.canUserAccessChannel(reqUser.id, activeCh.id)) {
            return sendJson(res, 403, { error: 'Forbidden' });
          }
          const ws = appStore.getChannelWorkspaceRoot(activeCh);
          const out = saveCircuitToWorkspace(ws, body.circuit || createDefaultCircuit(), {
            overwrite: Boolean(body.overwrite),
          });
          return sendJson(res, 200, out);
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }

      if (req.method === 'POST' && pathname === '/api/circuit/tick') {
        const body = await readJsonBody(req);
        const circuit = body.circuit || createDefaultCircuit();
        const tick = evaluateFirmwareTick(circuit, { blinkPhase: Boolean(body.blinkPhase) });
        const wiring = checkCircuitWiring(circuit);
        const guide = buildPartsAndWiringGuide(circuit);
        return sendJson(res, 200, { circuit, tick, wiring, guide });
      }

      if (req.method === 'GET' && pathname === '/api/circuit/template') {
        const name = url.searchParams.get('name') || '';
        const circuit = getCircuitTemplate(name);
        return sendJson(res, 200, {
          circuit,
          wiring: checkCircuitWiring(circuit),
          guide: buildPartsAndWiringGuide(circuit),
        });
      }

      if (req.method === 'POST' && pathname === '/api/circuit/ping') {
        const body = await readJsonBody(req);
        const result = simulateNetworkConnectivity(body.circuit || createDefaultCircuit());
        return sendJson(res, 200, result);
      }

      if (req.method === 'GET' && pathname === '/api/files/list') {
        const activeCh = appStore.getChannel(appStore.state.activeChannelId);
        const ws = appStore.getChannelWorkspaceRoot(activeCh);
        const files = walkWorkspaceFiles(ws, ws, [], 250);
        return sendJson(res, 200, { workspaceRoot: ws, files });
      }

      if (req.method === 'GET' && pathname === '/api/files/read') {
        const rel = url.searchParams.get('path') || '';
        if (!rel) return sendJson(res, 400, { error: 'path is required' });
        try {
          const activeCh = appStore.getChannel(appStore.state.activeChannelId);
          const ws = appStore.getChannelWorkspaceRoot(activeCh);
          const { resolved, rel: safeRel } = resolveSafePath(ws, rel);
          if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
            return sendJson(res, 404, { error: 'File not found' });
          }
          const content = fs.readFileSync(resolved, 'utf8');
          return sendJson(res, 200, { path: safeRel, content });
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }

      if (req.method === 'POST' && pathname === '/api/files/write') {
        if (!requireDeveloper(req, res)) return;
        const body = await readJsonBody(req);
        try {
          const activeCh = appStore.getChannel(appStore.state.activeChannelId);
          const reqUser = getRequestUser(req);
          if (reqUser && activeCh && !appStore.canUserAccessChannel(reqUser.id, activeCh.id)) {
            return sendJson(res, 403, { error: 'Forbidden' });
          }
          const ws = appStore.getChannelWorkspaceRoot(activeCh);
          const { resolved, rel: safeRel } = resolveSafePath(ws, String(body.path || ''));
          fs.mkdirSync(path.dirname(resolved), { recursive: true });
          fs.writeFileSync(resolved, String(body.content ?? ''), 'utf8');
          return sendJson(res, 200, { ok: true, path: safeRel });
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }

      if (req.method === 'POST' && pathname === '/api/workspace/run') {
        if (!requireDeveloper(req, res)) return;
        const activeCh = appStore.getChannel(appStore.state.activeChannelId);
        const ws = appStore.getChannelWorkspaceRoot(activeCh);
        const gov = appStore.getGovernance();
        let cmd = '';
        const pkgPath = path.join(ws, 'package.json');
        if (fs.existsSync(pkgPath)) {
          try {
            const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
            if (pkg.scripts?.test && !/no test specified/i.test(pkg.scripts.test)) cmd = 'npm test';
          } catch {
            // ignore
          }
        }
        if (!cmd && fs.existsSync(path.join(ws, 'pyproject.toml'))) cmd = 'pytest';
        if (!cmd) return sendJson(res, 400, { error: 'No test script detected in package.json or pyproject.toml.' });
        const result = await executeShellCommand(cmd, {
          cwd: ws,
          timeoutMs: 45_000,
          sandboxMode: gov.sandboxMode || 'off',
          requireSandbox: Boolean(gov.requireSandbox),
        });
        return sendJson(res, 200, {
          ok: result.exitCode === 0,
          command: cmd,
          exitCode: result.exitCode,
          output: `${result.stdout || ''}\n${result.stderr || ''}`.trim().slice(-4000),
        });
      }

      if (req.method === 'GET' && pathname === '/api/mindmap') {
        const activeCh = appStore.getChannel(appStore.state.activeChannelId);
        const ws = url.searchParams.get('path') || appStore.getChannelWorkspaceRoot(activeCh);
        return sendJson(res, 200, { mindmap: appStore.getProjectMindMap(ws) });
      }

      if (req.method === 'POST' && pathname === '/api/mindmap/rebuild') {
        const body = await readJsonBody(req);
        const activeCh = appStore.getChannel(appStore.state.activeChannelId);
        const ws = body.path || appStore.getChannelWorkspaceRoot(activeCh);
        return sendJson(res, 200, { mindmap: appStore.refreshProjectMindMap(ws) });
      }

      if (req.method === 'GET' && pathname === '/api/git/status') {
        const resGit = await executeShellCommand('git status --short -b', { cwd: appStore.state.workspaceRoot, timeoutMs: 8000 });
        return sendJson(res, 200, { ok: resGit.exitCode === 0, output: resGit.stdout || resGit.stderr });
      }

      if (req.method === 'GET' && pathname === '/api/git/diff') {
        const resDiff = await executeShellCommand('git diff --no-color', { cwd: appStore.state.workspaceRoot, timeoutMs: 8000 });
        return sendJson(res, 200, { ok: resDiff.exitCode === 0, diff: (resDiff.stdout || '').slice(0, 48000) });
      }

      if (req.method === 'GET' && pathname === '/api/rag/status') {
        const idx = appStore.getRagIndex();
        return sendJson(res, 200, {
          approvedDataDirs: appStore.getApprovedDataDirs(),
          docCount: idx?.docCount || 0,
          chunkCount: idx?.chunkCount || 0,
          indexedAt: idx?.indexedAt || null,
          roots: idx?.roots || [],
        });
      }

      if (req.method === 'POST' && pathname === '/api/rag/index') {
        const body = await readJsonBody(req);
        const dirs = Array.isArray(body.dirs) && body.dirs.length ? body.dirs : appStore.getApprovedDataDirs();
        const idx = buildRagIndex(dirs);
        appStore.saveRagIndex(idx);
        appStore.recordAudit({ type: 'rag_indexed', details: { roots: idx.roots.length, docCount: idx.docCount, chunkCount: idx.chunkCount } });
        return sendJson(res, 200, {
          ok: true,
          docCount: idx.docCount,
          chunkCount: idx.chunkCount,
          indexedAt: idx.indexedAt,
          roots: idx.roots,
        });
      }

      if (req.method === 'POST' && pathname === '/api/rag/search') {
        const body = await readJsonBody(req);
        const query = String(body.query || '').trim();
        if (!query) return sendJson(res, 400, { error: 'query is required' });
        let idx = appStore.getRagIndex();
        if (!idx) {
          idx = buildRagIndex(appStore.getApprovedDataDirs());
          appStore.saveRagIndex(idx);
        }
        const out = queryRagIndex(idx, query, { topK: body.topK, pathPrefix: body.pathPrefix });
        appStore.recordAudit({ type: 'rag_search', details: { query: query.slice(0, 120), hits: out.results.length } });
        return sendJson(res, 200, out);
      }

      if (req.method === 'GET' && pathname === '/api/governance') {
        const limit = Number(url.searchParams.get('limit') || 50);
        return sendJson(res, 200, {
          governance: appStore.getPublicGovernance(),
          metrics: appStore.state.metrics || {},
          audit: appStore.getAuditLog(limit),
        });
      }

      if (req.method === 'POST' && pathname === '/api/governance') {
        if (!requireOwner(req, res)) return;
        const body = await readJsonBody(req);
        const updated = appStore.setGovernance(body);
        return sendJson(res, 200, { governance: updated, state: getClientState() });
      }

      if (req.method === 'GET' && pathname === '/api/audit/export') {
        const limit = Number(url.searchParams.get('limit') || 500);
        return sendJson(res, 200, {
          exportedAt: new Date().toISOString(),
          integrity: appStore.verifyAuditLog(),
          records: appStore.getAuditLog(limit),
        });
      }

      if (req.method === 'GET' && pathname === '/api/audit/verify') {
        return sendJson(res, 200, appStore.verifyAuditLog());
      }

      if (req.method === 'GET' && pathname === '/api/admin/users') {
        if (!requireOwner(req, res)) return;
        return sendJson(res, 200, { users: appStore.listUsers() });
      }

      const roleMatch = pathname.match(/^\/api\/admin\/users\/([^/]+)\/role$/);
      if (req.method === 'PATCH' && roleMatch) {
        if (!requireOwner(req, res)) return;
        const body = await readJsonBody(req);
        try {
          const user = appStore.setUserRole(decodeURIComponent(roleMatch[1]), body.role);
          return sendJson(res, 200, { user, users: appStore.listUsers() });
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }

      if (req.method === 'GET' && pathname === '/api/eval/latest') {
        return sendJson(res, 200, { evalReport: appStore.state.evalReport || null });
      }

      if (req.method === 'POST' && pathname === '/api/eval/run') {
        const body = await readJsonBody(req);
        const report = await runEvaluationSuite({
          store: appStore,
          engine: appEngine,
          includeLiveLlm: Boolean(body.includeLiveLlm),
        });
        return sendJson(res, 200, { report, state: getClientState() });
      }

      if (req.method === 'GET' && pathname === '/api/fs/dirs') {
        const rawPath = url.searchParams.get('path') || appStore.state.workspaceRoot || os.homedir();
        const expanded = rawPath.startsWith('~/') ? path.join(os.homedir(), rawPath.slice(2)) : rawPath === '~' ? os.homedir() : rawPath;
        const resolved = path.resolve(expanded);
        const current = fs.existsSync(resolved) && fs.statSync(resolved).isDirectory() ? resolved : os.homedir();
        const parent = path.dirname(current);
        let dirs = [];
        try {
          dirs = fs
            .readdirSync(current, { withFileTypes: true })
            .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
            .sort((a, b) => a.name.localeCompare(b.name))
            .slice(0, 80)
            .map((e) => ({ name: e.name, path: path.join(current, e.name) }));
        } catch {
          dirs = [];
        }
        return sendJson(res, 200, { current, parent: parent !== current ? parent : '', dirs });
      }

      if (req.method === 'POST' && pathname === '/api/fs/pick-folder') {
        const body = await readJsonBody(req);
        const picked = await pickNativeFolder(body.startDir || appStore.state.workspaceRoot || os.homedir());
        if (picked.status === 'ok') return sendJson(res, 200, { ok: true, path: picked.path });
        if (picked.status === 'cancelled') return sendJson(res, 200, { ok: false, cancelled: true });
        return sendJson(res, 400, { error: picked.error || 'Could not open folder picker.' });
      }

      if (req.method === 'POST' && pathname === '/api/fs/mkdir') {
        const body = await readJsonBody(req);
        const parentRaw = String(body.parentDir || appStore.state.workspaceRoot || os.homedir()).trim();
        const expandedParent = parentRaw.startsWith('~/')
          ? path.join(os.homedir(), parentRaw.slice(2))
          : parentRaw === '~'
            ? os.homedir()
            : parentRaw;
        const folderName = String(body.name || '').trim().replace(/[\\/]+/g, '-');
        if (!folderName || folderName === '.' || folderName === '..') {
          return sendJson(res, 400, { error: 'Valid folder name is required.' });
        }
        const target = path.resolve(expandedParent, folderName);
        try {
          fs.mkdirSync(target, { recursive: true });
          return sendJson(res, 200, { ok: true, path: target, name: folderName });
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }

      if (req.method === 'POST' && pathname === '/api/settings') {
        const body = await readJsonBody(req);
        try {
          if (body.failoverTimeoutSec !== undefined) {
            appStore.setFailoverTimeoutSec(body.failoverTimeoutSec);
          }
          return sendJson(res, 200, { failoverTimeoutSec: appStore.state.failoverTimeoutSec, state: getClientState() });
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }

      if (req.method === 'POST' && pathname === '/api/workspace') {
        const body = await readJsonBody(req);
        try {
          const nextRoot = appStore.setWorkspaceRoot(body.workspaceRoot);
          terminalCwd = nextRoot;
          return sendJson(res, 200, getClientState());
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }

      if (req.method === 'POST' && pathname === '/api/channels/active') {
        const body = await readJsonBody(req);
        const reqUser = getRequestUser(req);
        if (reqUser && body.channelId && !appStore.canUserAccessChannel(reqUser.id, body.channelId, { webEdition: isWebEdition })) {
          return sendJson(res, 403, { error: 'Forbidden: conversation belongs to another user.' });
        }
        const ch = appStore.setActiveChannel(body.channelId);
        if (ch) {
          terminalCwd = appStore.getChannelWorkspaceRoot(ch);
        }
        return sendJson(res, 200, { activeChannelId: appStore.state.activeChannelId, state: getClientState(reqUser, req) });
      }

      if (req.method === 'POST' && pathname === '/api/projects') {
        const body = await readJsonBody(req);
        const reqUser = getRequestUser(req);
        try {
          const created = appStore.createProject({
            name: body.name,
            path: body.path,
            createIfMissing: Boolean(body.createIfMissing),
            openInitialChat: body.openInitialChat !== false,
            ownerId: reqUser?.id || '',
          });
          terminalCwd = created.project.path;
          return sendJson(res, 200, { ...created, state: getClientState(reqUser) });
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }

      const projMatch = pathname.match(/^\/api\/projects\/([^/]+)$/);
      if (projMatch && req.method === 'PATCH') {
        const projectId = decodeURIComponent(projMatch[1]);
        const reqUser = getRequestUser(req);
        if (reqUser && !appStore.canUserAccessProject(reqUser.id, projectId)) {
          return sendJson(res, 403, { error: 'Forbidden: project belongs to another user.' });
        }
        const body = await readJsonBody(req);
        const project = appStore.updateProject(projectId, body);
        return sendJson(res, 200, { project, state: getClientState(reqUser) });
      }
      if (projMatch && req.method === 'DELETE') {
        const projectId = decodeURIComponent(projMatch[1]);
        const reqUser = getRequestUser(req);
        if (reqUser && !appStore.canUserAccessProject(reqUser.id, projectId)) {
          return sendJson(res, 403, { error: 'Forbidden: project belongs to another user.' });
        }
        appStore.deleteProject(projectId);
        return sendJson(res, 200, { ok: true, state: getClientState(reqUser) });
      }

      if (req.method === 'POST' && pathname === '/api/chats') {
        const body = await readJsonBody(req);
        const reqUser = getRequestUser(req);
        try {
          const channel = appStore.createConversation({
            name: body.name || 'New chat',
            projectId: body.projectId || null,
            botIds: body.botIds || null,
            ownerId: reqUser?.id || '',
          });
          terminalCwd = appStore.getChannelWorkspaceRoot(channel);
          return sendJson(res, 200, { channel, state: getClientState(reqUser) });
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }

      const chatMatch = pathname.match(/^\/api\/chats\/([^/]+)$/);
      if (chatMatch && req.method === 'DELETE') {
        const channelId = decodeURIComponent(chatMatch[1]);
        const reqUser = getRequestUser(req);
        if (reqUser && !appStore.canUserAccessChannel(reqUser.id, channelId)) {
          return sendJson(res, 403, { error: 'Forbidden: conversation belongs to another user.' });
        }
        appStore.deleteConversation(channelId);
        return sendJson(res, 200, { ok: true, state: getClientState(reqUser) });
      }

      if (req.method === 'POST' && pathname === '/api/bots') {
        const body = await readJsonBody(req);
        const bot = body.id ? appStore.upsertBot(body) : appStore.createBot(body);
        return sendJson(res, 200, { bot, state: getClientState() });
      }

      if (req.method === 'POST' && pathname === '/api/bots/generate') {
        const body = await readJsonBody(req);
        const { spec, generatedBy } = await generateAgentSpec(body.brief, appStore);
        const bot = body.create === false ? spec : appStore.createBot(spec);
        if (body.create !== false) {
          appStore.state.activeChannelId = `thread-${bot.id}`;
          appStore.saveState();
        }
        return sendJson(res, 200, { bot, generatedBy, state: getClientState() });
      }

      if (req.method === 'POST' && pathname === '/api/bots/preset') {
        const body = await readJsonBody(req);
        const preset = PRESET_AGENTS.find((p) => p.id === body.presetId);
        if (!preset) return sendJson(res, 404, { error: `Preset not found: ${body.presetId}` });
        const bot = appStore.createBot(preset);
        appStore.state.activeChannelId = `thread-${bot.id}`;
        appStore.saveState();
        return sendJson(res, 200, { bot, state: getClientState() });
      }

      const dupBotMatch = pathname.match(/^\/api\/bots\/([^/]+)\/duplicate$/);
      if (req.method === 'POST' && dupBotMatch) {
        const botId = decodeURIComponent(dupBotMatch[1]);
        const bot = appStore.duplicateBot(botId);
        appStore.state.activeChannelId = `thread-${bot.id}`;
        appStore.saveState();
        return sendJson(res, 200, { bot, state: getClientState() });
      }

      const delBotMatch = pathname.match(/^\/api\/bots\/([^/]+)$/);
      if (req.method === 'DELETE' && delBotMatch) {
        const botId = decodeURIComponent(delBotMatch[1]);
        try {
          appStore.deleteBot(botId);
          return sendJson(res, 200, { ok: true, state: getClientState() });
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }

      if (req.method === 'POST' && pathname === '/api/plugins') {
        if (!requireOwner(req, res)) return;
        const body = await readJsonBody(req, 36 * 1024 * 1024);
        try {
          const media =
            body.media && typeof body.media === 'object' && body.media.data && body.media.mimeType
              ? {
                  name: String(body.media.name || 'reel-media').slice(0, 120),
                  mimeType: String(body.media.mimeType).slice(0, 80),
                  data: String(body.media.data),
                }
              : null;
          const out = await installPluginsFromSource(body.source, appStore, {
            joinRooms: body.joinRooms !== false,
            media,
          });
          const first = out.results[0];
          return sendJson(res, 200, {
            plugin: first?.plugin || null,
            bot: first?.bot || null,
            recognizedBy: first?.recognizedBy || '',
            results: out.results.map((r) => ({ plugin: r.plugin, bot: r.bot, recognizedBy: r.recognizedBy })),
            errors: out.errors,
            batch: out.batch,
            state: getClientState(),
          });
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }

      const delPluginMatch = pathname.match(/^\/api\/plugins\/([^/]+)$/);
      if (req.method === 'DELETE' && delPluginMatch) {
        const pluginId = decodeURIComponent(delPluginMatch[1]);
        try {
          appStore.removePlugin(pluginId);
          return sendJson(res, 200, { ok: true, state: getClientState() });
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }

      if (req.method === 'POST' && pathname === '/api/rooms') {
        const body = await readJsonBody(req);
        const room = appStore.createRoom(body);
        return sendJson(res, 200, { room, state: getClientState() });
      }

      const roomMatch = pathname.match(/^\/api\/rooms\/([^/]+)$/);
      if (roomMatch && req.method === 'PATCH') {
        const roomId = decodeURIComponent(roomMatch[1]);
        const body = await readJsonBody(req);
        const room = appStore.updateRoom(roomId, body);
        return sendJson(res, 200, { room, state: getClientState() });
      }
      if (roomMatch && req.method === 'DELETE') {
        const roomId = decodeURIComponent(roomMatch[1]);
        appStore.deleteRoom(roomId);
        return sendJson(res, 200, { ok: true, state: getClientState() });
      }

      if (req.method === 'POST' && pathname === '/api/keys/detect') {
        if (!requireOwner(req, res)) return;
        const body = await readJsonBody(req);
        const out = await detectAndSaveApiKey(body.apiKey, appStore);
        return sendJson(res, out.ok ? 200 : 400, {
          ...out,
          providers: appStore.getConfiguredProviders(),
          state: getClientState(),
        });
      }

      if (req.method === 'POST' && pathname === '/api/keys/local') {
        if (!requireOwner(req, res)) return;
        const out = await detectLocalModels(appStore);
        return sendJson(res, out.ok ? 200 : 404, {
          ...out,
          providers: appStore.getConfiguredProviders(),
          state: getClientState(),
        });
      }

      if (req.method === 'POST' && pathname === '/api/keys') {
        const body = await readJsonBody(req);
        appStore.setApiKey(body.providerId, body.apiKey);
        if (!String(body.apiKey || '').trim()) {
          appStore.setDiscoveredModels(body.providerId, []);
        } else if (['ollama', 'openrouter', 'groq', 'nvidia', 'mistral', 'cerebras'].includes(body.providerId)) {
          await verifyProvider(body.providerId, appStore).catch(() => null);
        }
        return sendJson(res, 200, { providers: appStore.getConfiguredProviders(), state: getClientState() });
      }

      const verifyMatch = pathname.match(/^\/api\/providers\/([^/]+)\/verify$/);
      if (req.method === 'POST' && verifyMatch) {
        const providerId = decodeURIComponent(verifyMatch[1]);
        const result = await verifyProvider(providerId, appStore);
        return sendJson(res, 200, { ...result, state: getClientState() });
      }

      const compactMatch = pathname.match(/^\/api\/channels\/([^/]+)\/compact$/);
      if (req.method === 'POST' && compactMatch) {
        const channelId = decodeURIComponent(compactMatch[1]);
        const reqUser = getRequestUser(req);
        if (reqUser && !appStore.canUserAccessChannel(reqUser.id, channelId)) {
          return sendJson(res, 403, { error: 'Forbidden: conversation belongs to another user.' });
        }
        const result = await appEngine.compactChannel(channelId);
        return sendJson(res, 200, { ...result, state: getClientState(reqUser, req) });
      }

      const clearMatch = pathname.match(/^\/api\/channels\/([^/]+)\/clear$/);
      if (req.method === 'POST' && clearMatch) {
        const channelId = decodeURIComponent(clearMatch[1]);
        const reqUser = getRequestUser(req);
        if (reqUser && !appStore.canUserAccessChannel(reqUser.id, channelId, { webEdition: isWebEdition })) {
          return sendJson(res, 403, { error: 'Forbidden: conversation belongs to another user.' });
        }
        appStore.clearThread(channelId);
        return sendJson(res, 200, { ok: true, state: getClientState(reqUser, req) });
      }

      const feedbackMatch = pathname.match(/^\/api\/messages\/([^/]+)\/feedback$/);
      if (req.method === 'POST' && feedbackMatch) {
        const messageId = decodeURIComponent(feedbackMatch[1]);
        const body = await readJsonBody(req);
        try {
          const result = appStore.recordMessageFeedback(messageId, Number(body.vote || 0));
          return sendJson(res, 200, { ...result, state: getClientState(getRequestUser(req), req) });
        } catch (err) {
          return sendJson(res, 404, { error: err.message });
        }
      }

      const approvalMatch = pathname.match(/^\/api\/approvals\/([^/]+)$/);
      if (req.method === 'POST' && approvalMatch) {
        const approvalId = decodeURIComponent(approvalMatch[1]);
        const body = await readJsonBody(req);
        const resolver = pendingApprovals.get(approvalId);
        if (!resolver) {
          return sendJson(res, 404, { error: 'Approval request expired or not found' });
        }
        pendingApprovals.delete(approvalId);
        resolver(body.decision || 'deny');
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/api/chat/stream') {
        const body = await readJsonBody(req, 36 * 1024 * 1024);
        const reqUser = getRequestUser(req);
        const targetChannelId = body.channelId || appStore.state.activeChannelId;
        if (reqUser && targetChannelId && !appStore.canUserAccessChannel(reqUser.id, targetChannelId, { webEdition: isWebEdition })) {
          return sendJson(res, 403, { error: 'Forbidden: conversation belongs to another user.' });
        }
        const prompt = String(body.prompt || '').trim();
        const attachments = Array.isArray(body.attachments)
          ? body.attachments.filter((a) => a && a.data && a.mimeType).slice(0, 3)
          : [];
        if (!prompt && !attachments.length) return sendJson(res, 400, { error: 'Prompt or attachment is required' });

        const byok =
          isWebEdition && body.byok && body.byok.providerId && body.byok.apiKey
            ? { providerId: String(body.byok.providerId), apiKey: String(body.byok.apiKey).trim() }
            : null;
        if (isWebEdition && !byok) {
          const q = getWebQuota(req);
          if (q.remaining <= 0) {
            return sendJson(res, 429, {
              error: `Daily Web Edition limit reached (${q.limit}/${q.limit}). Paste your own key in API Keys or download Kestryn Desktop for unlimited local use.`,
              desktopOnly: true,
            });
          }
          consumeWebQuota(req);
        }

        let turnEngine = appEngine;
        if (isWebEdition) {
          const reqStore = Object.create(appStore);
          reqStore.keys = {
            ...appStore.keys,
            gemini: '',
            ...(byok ? { [byok.providerId]: byok.apiKey } : {}),
          };
          reqStore.getApiKey = (pid) => {
            if (byok && pid === byok.providerId) return byok.apiKey;
            if (pid === 'gemini') return '';
            return appStore.getApiKey(pid);
          };
          turnEngine = new Engine(reqStore);
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        req.setTimeout(0);
        res.setTimeout(0);

        const abortController = new AbortController();
        res.on('close', () => {
          if (!res.writableEnded) abortController.abort();
        });
        const heartbeatTimer = setInterval(() => {
          if (!res.writableEnded && !abortController.signal.aborted) {
            writeSse(res, 'ping', { ts: Date.now() });
          }
        }, 10_000);

        try {
          await turnEngine.sendMessage({
            channelId: body.channelId || appStore.state.activeChannelId,
            prompt,
            attachments,
            mode: body.mode || 'direct',
            overrideMode: body.overrideMode,
            overrideModel: body.overrideModel,
            ...(isWebEdition ? { maxToolRounds: 0 } : {}),
            signal: abortController.signal,
            onEvent: (evt) => writeSse(res, evt.type, evt),
            requestApproval: ({ id, bot, toolCall, previewDiff, risk }) =>
              new Promise((resolve) => {
                const onAbort = () => {
                  pendingApprovals.delete(id);
                  resolve('deny');
                };
                abortController.signal.addEventListener('abort', onAbort, { once: true });
                pendingApprovals.set(id, (decision) => {
                  abortController.signal.removeEventListener('abort', onAbort);
                  resolve(decision);
                });
                writeSse(res, 'approval_request', { id, bot, toolCall, previewDiff, risk });
              }),
          });
          writeSse(res, 'done', { state: { ...getClientState(getRequestUser(req), req), editHistory: getEditHistoryStatus(appStore.state.workspaceRoot) } });
        } catch (err) {
          if (!abortController.signal.aborted) {
            writeSse(res, 'error', { message: err.message });
          }
        } finally {
          clearInterval(heartbeatTimer);
          res.end();
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/api/terminal/exec') {
        if (!requireDeveloper(req, res)) return;
        const body = await readJsonBody(req);
        const command = String(body.command || '').trim();
        if (!command) return sendJson(res, 400, { error: 'Command is required' });
        appStore.recordAudit({ type: 'terminal_exec', actor: 'user', details: { command: command.slice(0, 200), cwd: terminalCwd } });

        if (/^cd(?:\s+.*)?$/.test(command)) {
          const arg = command.replace(/^cd\s*/, '').trim() || appStore.state.workspaceRoot;
          const nextDir = path.resolve(terminalCwd, arg);
          if (!fs.existsSync(nextDir) || !fs.statSync(nextDir).isDirectory()) {
            return sendJson(res, 400, { error: `cd: no such directory: ${arg}`, cwd: terminalCwd });
          }
          terminalCwd = nextDir;
          return sendJson(res, 200, { exitCode: 0, stdout: '', stderr: '', cwd: terminalCwd, durationMs: 0 });
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });

        writeSse(res, 'start', { command, cwd: terminalCwd });
        const result = await executeShellCommand(command, {
          cwd: terminalCwd,
          onData: (stream, chunk) => writeSse(res, 'data', { stream, chunk }),
        });
        writeSse(res, 'exit', { ...result, cwd: terminalCwd });
        res.end();
        return;
      }

      if (req.method === 'GET' && pathname.startsWith('/assets/')) {
        const assetRel = pathname.replace(/^\/assets\/+/, '');
        const assetPath = path.resolve(ASSETS_DIR, assetRel);
        if (!(assetPath === ASSETS_DIR || assetPath.startsWith(ASSETS_DIR + path.sep)) || !fs.existsSync(assetPath) || fs.statSync(assetPath).isDirectory()) {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        const ext = path.extname(assetPath);
        res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
        fs.createReadStream(assetPath).pipe(res);
        return;
      }

      if (req.method === 'GET') {
        const safeRel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const filePath = path.resolve(WEB_DIR, safeRel);
        if (!(filePath === WEB_DIR || filePath.startsWith(WEB_DIR + path.sep)) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        const ext = path.extname(filePath);
        if (safeRel === 'index.html') {
          const token = !appStore.hasAnyUser() || getRequestUser(req) ? appStore.getGovernance().apiAuthToken || '' : '';
          let html = fs.readFileSync(filePath, 'utf8');
          if (token) {
            html = html.replace('</head>', `  <meta name="kestrel-token" content="${token}" />\n</head>`);
          }
          sendCompressed(req, res, 200, { 'Content-Type': MIME_TYPES[ext] || 'text/html; charset=utf-8' }, html);
          return;
        }
        const mime = MIME_TYPES[ext] || 'application/octet-stream';
        if (/\.(html|css|js|json|svg)$/i.test(filePath)) {
          sendCompressed(req, res, 200, { 'Content-Type': mime }, fs.readFileSync(filePath));
          return;
        }
        res.writeHead(200, { 'Content-Type': mime });
        fs.createReadStream(filePath).pipe(res);
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, Number(err.status) || 500, { error: err.message });
      } else {
        res.end();
      }
    }
  });

  server.requestTimeout = 0;
  return { server, store: appStore, engine: appEngine };
}

export function startServer({ port = 4173, host = '127.0.0.1', store } = {}) {
  const { server, store: appStore, engine } = createAppServer({ store });
  if (!appStore.getGovernance().apiAuthToken) {
    const sessionToken = crypto.randomBytes(24).toString('hex');
    appStore.setGovernance({ apiAuthToken: sessionToken });
  }
  return new Promise((resolve) => {
    server.listen(port, host, () => {
      const addr = server.address();
      resolve({
        server,
        store: appStore,
        engine,
        port: typeof addr === 'object' && addr ? addr.port : port,
        url: `http://${host}:${typeof addr === 'object' && addr ? addr.port : port}`,
      });
    });
  });
}
