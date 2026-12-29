import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { buildRagIndex, queryRagIndex } from '../src/core/rag.js';
import { applyGovernanceToRequest, redactSensitiveText, verifyAuditChain, getAuditLogPath } from '../src/core/governance.js';
import { runEvaluationSuite } from '../src/core/eval.js';
import { runToolCall, executeShellCommand, classifyRiskyAction } from '../src/core/tools.js';
import { invokeModel, createProviderError, detectAndSaveApiKey, detectLocalModels } from '../src/core/providers.js';
import { startServer } from '../src/server.js';

function makeTempDirs() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kestrel-ent-'));
  const homeDir = path.join(base, 'home');
  const workspaceRoot = path.join(base, 'ws');
  const approvedDocsDir = path.join(base, 'approved-kb');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(workspaceRoot, { recursive: true });
  fs.mkdirSync(approvedDocsDir, { recursive: true });
  return { base, homeDir, workspaceRoot, approvedDocsDir };
}

test('RAG pipeline indexes approved directories and returns grounded path:line citations', async () => {
  const { base, homeDir, workspaceRoot, approvedDocsDir } = makeTempDirs();
  try {
    fs.writeFileSync(
      path.join(workspaceRoot, 'README.md'),
      '# Kestrel Core\nLocal agent runtime.\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(approvedDocsDir, 'escalation-runbook.md'),
      '# Escalation Policy\nLine 2 context.\nSev-1 incidents escalate to the SRE commander within 15 minutes.\nAudit logs export via /api/audit/export.\n',
      'utf8'
    );

    const store = new Store({ homeDir, workspaceRoot });
    store.setGovernance({ approvedDataDirs: [approvedDocsDir] });

    const res = await runToolCall(
      'rag_search',
      { query: 'Sev-1 SRE commander escalation minutes', topK: 3 },
      { workspaceRoot, approvedDataDirs: store.getApprovedDataDirs(workspaceRoot), store }
    );

    assert.equal(res.ok, true);
    assert.ok(res.results.length >= 1);
    assert.equal(res.results[0].path, 'escalation-runbook.md');
    assert.match(res.results[0].citation, /^escalation-runbook\.md:\d+-\d+$/);
    assert.match(res.results[0].excerpt, /15 minutes/);

    const idx = buildRagIndex(store.getApprovedDataDirs(workspaceRoot));
    const q = queryRagIndex(idx, 'audit logs export');
    assert.ok(q.results.some((r) => /\/api\/audit\/export/.test(r.excerpt)));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('governance scrubs PII/secrets for cloud calls, preserves local Ollama, enforces local_only, and logs audit trail', async () => {
  const { base, homeDir, workspaceRoot } = makeTempDirs();
  let capturedCloudBody = '';
  let capturedLocalBody = '';

  const mockCloud = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    capturedCloudBody = Buffer.concat(chunks).toString('utf8');
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Cloud scrubbed reply.' } }] })}\n\n`);
    res.end('data: [DONE]\n\n');
  });

  const mockOllama = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    capturedLocalBody = Buffer.concat(chunks).toString('utf8');
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Local private reply.' } }] })}\n\n`);
    res.end('data: [DONE]\n\n');
  });

  await new Promise((r) => mockCloud.listen(0, '127.0.0.1', r));
  await new Promise((r) => mockOllama.listen(0, '127.0.0.1', r));

  const { PROVIDERS } = await import('../src/core/catalog.js');
  const origMistralBase = PROVIDERS.mistral.baseUrl;
  PROVIDERS.mistral.baseUrl = `http://127.0.0.1:${mockCloud.address().port}`;

  try {
    const secretSample = 'Email john.doe@corp.io, call 415-555-0142, SSN 123-45-6789, key sk-proj-abcdefghijklmnop99999.';
    const red = redactSensitiveText(secretSample);
    assert.equal(red.redactedCount, 4);
    assert.doesNotMatch(red.text, /john\.doe@corp\.io|415-555-0142|123-45-6789|sk-proj-/);

    const store = new Store({ homeDir, workspaceRoot });
    store.setApiKey('mistral', 'mistral_test_key');
    store.setApiKey('ollama', `http://127.0.0.1:${mockOllama.address().port}`);

    // Default privacyMode: redact_cloud -> scrubs cloud payload and increments metric + audit log
    await invokeModel({
      store,
      bot: { handle: 'coder', name: 'Coder' },
      route: {
        mode: 'tier',
        tier: 'balanced',
        model: { id: 'mistral:mistral-small-latest', rawId: 'mistral-small-latest', provider: 'mistral', tier: 'balanced', inputPer1M: 0, outputPer1M: 0 },
        simulated: false,
      },
      systemPrompt: 'Help user.',
      summary: '',
      messages: [{ role: 'user', content: secretSample }],
      tools: [],
    });

    assert.doesNotMatch(capturedCloudBody, /john\.doe@corp\.io|123-45-6789|sk-proj-/);
    assert.match(capturedCloudBody, /\[REDACTED:EMAIL\]/);
    assert.match(capturedCloudBody, /\[REDACTED:SSN\]/);
    assert.match(capturedCloudBody, /\[REDACTED:API_KEY\]/);
    assert.ok(store.state.metrics.piiRedactionsTotal >= 4);

    // Local Ollama receives unredacted private content
    await invokeModel({
      store,
      bot: { handle: 'coder', name: 'Coder' },
      route: {
        mode: 'tier',
        tier: 'balanced',
        model: { id: 'ollama:qwen2.5:3b', rawId: 'qwen2.5:3b', provider: 'ollama', tier: 'balanced', inputPer1M: 0, outputPer1M: 0 },
        simulated: false,
      },
      systemPrompt: 'Help locally.',
      summary: '',
      messages: [{ role: 'user', content: secretSample }],
      tools: [],
    });
    assert.match(capturedLocalBody, /john\.doe@corp\.io/);

    // Backslashes, quotes, and regex literals inside toolResults must scrub cleanly without JSON escape errors
    const govTool = applyGovernanceToRequest({
      providerId: 'mistral',
      messages: [
        {
          role: 'tool',
          toolResults: [
            {
              id: 't1',
              name: 'read_file',
              result: {
                ok: true,
                content: 're.sub(r"\\s+", " ", "mail\\alice@corp.io and \\"+1-415-555-0199\\"")',
              },
            },
          ],
        },
      ],
      governance: { privacyMode: 'redact_cloud' },
    });
    assert.match(govTool.messages[0].toolResults[0].result.content, /\[REDACTED:EMAIL\]/);
    assert.doesNotMatch(govTool.messages[0].toolResults[0].result.content, /alice@corp\.io/);

    // local_only policy blocks external cloud providers cleanly
    store.setGovernance({ privacyMode: 'local_only' });
    assert.throws(
      () =>
        applyGovernanceToRequest({
          providerId: 'mistral',
          messages: [{ role: 'user', content: 'hi' }],
          governance: store.getGovernance(),
        }),
      /local_only/i
    );

    const audit = store.getAuditLog(20);
    assert.ok(audit.some((e) => e.type === 'pii_redacted'));
    assert.ok(audit.some((e) => e.type === 'governance_updated'));
  } finally {
    PROVIDERS.mistral.baseUrl = origMistralBase;
    mockCloud.closeAllConnections?.();
    mockOllama.closeAllConnections?.();
    await new Promise((r) => mockCloud.close(r));
    await new Promise((r) => mockOllama.close(r));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('evaluation suite, observability (/health, /metrics), RAG/eval endpoints, and API bearer auth work end-to-end', async () => {
  const { base, homeDir, workspaceRoot } = makeTempDirs();
  fs.writeFileSync(path.join(workspaceRoot, 'ARCHITECTURE.md'), '# Billing API\nAll invoices settle in USD within 3 business days.\n', 'utf8');

  const store = new Store({ homeDir, workspaceRoot });
  const srv = await startServer({ port: 0, store });
  const defaultToken = store.getGovernance().apiAuthToken;
  assert.ok(defaultToken);
  const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${defaultToken}` };

  try {
    assert.equal(srv.server.requestTimeout, 0);
    const errToolUse = createProviderError('Groq API 400: tool_use_failed', 400, 'tool_use_failed');
    assert.equal(errToolUse.transient, true);
    assert.equal(errToolUse.providerWide, false);
    assert.equal(errToolUse.longCooldown, true);

    // Offline golden eval suite passes 100%
    const report = await runEvaluationSuite({ store, engine: srv.engine, includeLiveLlm: false });
    assert.equal(report.passed, report.total);
    assert.equal(report.passRate, 1);

    // /health and /metrics endpoints
    const healthRes = await fetch(`${srv.url}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.status, 'ok');
    assert.equal(health.evalPassRate, 1);

    const unauthDefault = await fetch(`${srv.url}/api/state`);
    assert.equal(unauthDefault.status, 401);

    const idxRes = await fetch(`${srv.url}/api/rag/index`, {
      method: 'POST',
      headers: authHeaders,
      body: '{}',
    });
    assert.equal(idxRes.status, 200);
    const idxJson = await idxRes.json();
    assert.ok(idxJson.docCount >= 1);

    const ragSearchRes = await fetch(`${srv.url}/api/rag/search`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ query: 'invoices USD business days' }),
    });
    const ragJson = await ragSearchRes.json();
    assert.ok(ragJson.results.some((r) => r.path === 'ARCHITECTURE.md'));

    const evalApiRes = await fetch(`${srv.url}/api/eval/run`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ includeLiveLlm: false }),
    });
    assert.equal(evalApiRes.status, 200);
    const evalJson = await evalApiRes.json();
    assert.equal(evalJson.report.passRate, 1);

    const metricsRes = await fetch(`${srv.url}/metrics`);
    const metricsText = await metricsRes.text();
    assert.match(metricsText, /kestrel_eval_pass_ratio 1/);
    assert.match(metricsText, /kestrel_rag_chunks_total [1-9]/);

    // PWA manifest, service worker, and icon assets for Android/Windows/Mac installability
    const manifestRes = await fetch(`${srv.url}/manifest.webmanifest`);
    assert.equal(manifestRes.status, 200);
    const manifest = await manifestRes.json();
    assert.equal(manifest.display, 'standalone');
    assert.equal((await fetch(`${srv.url}/sw.js`)).status, 200);
    assert.equal((await fetch(`${srv.url}/assets/kestrel-192.png`)).status, 200);

    // Update API bearer token auth -> unauthenticated /api/* rejected (401), Bearer token accepted (200)
    await fetch(`${srv.url}/api/governance`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ apiAuthToken: 'kestrel-secret-token-42' }),
    });

    const unauth = await fetch(`${srv.url}/api/state`);
    assert.equal(unauth.status, 401);

    const authed = await fetch(`${srv.url}/api/state`, {
      headers: { Authorization: 'Bearer kestrel-secret-token-42' },
    });
    assert.equal(authed.status, 200);
    const stateJson = await authed.json();
    // Never leak raw apiAuthToken in state response
    assert.equal(stateJson.governance.hasApiAuthToken, true);
    assert.equal(stateJson.governance.apiAuthToken, undefined);
  } finally {
    srv.server.closeAllConnections?.();
    await new Promise((r) => srv.server.close(r));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('security hardening: symlink containment, IPv6/CGNAT SSRF, remote Ollama governance, and international PII', async () => {
  const { resolveSafePath, validatePublicUrl } = await import('../src/core/tools.js');
  const { applyGovernanceToRequest, redactSensitiveText } = await import('../src/core/governance.js');

  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kestrel-sec-'));
  const ws = path.join(base, 'ws');
  const outsideFile = path.join(base, 'secret.txt');
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(outsideFile, 'SECRET_OUTSIDE\n', 'utf8');
  fs.symlinkSync(outsideFile, path.join(ws, 'leak.txt'));

  try {
    assert.throws(() => resolveSafePath(ws, 'leak.txt'), /symlink/i);
    assert.equal(validatePublicUrl('http://[::1]:8080/').ok, false);
    assert.equal(validatePublicUrl('http://[::ffff:127.0.0.1]/').ok, false);
    assert.equal(validatePublicUrl('http://100.64.0.1/').ok, false);

    assert.throws(
      () =>
        applyGovernanceToRequest({
          providerId: 'ollama',
          isLocalTarget: false,
          system: 'test',
          messages: [{ role: 'user', content: 'hi' }],
          governance: { privacyMode: 'local_only' },
        }),
      (err) => err.governanceBlocked === true && err.status === 403
    );

    const scrubbed = redactSensitiveText('PAN ABCDE1234F, Aadhaar 1234 5678 9012, Phone +91 9876543210');
    assert.match(scrubbed.text, /\[REDACTED:PAN\]/);
    assert.match(scrubbed.text, /\[REDACTED:AADHAAR\]/);
    assert.match(scrubbed.text, /\[REDACTED:PHONE\]/);

    // Project architecture mind map builds on project creation and updates on file writes
    const { buildProjectMindMap } = await import('../src/core/mindmap.js');
    const modA = path.join(ws, 'a.js');
    const modB = path.join(ws, 'b.js');
    fs.writeFileSync(modA, "import { helper } from './b.js';\nexport function runA() { return helper(); }\n", 'utf8');
    fs.writeFileSync(modB, "export function helper() { return 1; }\n", 'utf8');
    const map1 = buildProjectMindMap(ws);
    assert.ok(map1.nodeCount >= 2);
    assert.ok(Array.isArray(map1.groups) && map1.groups.length >= 1);
    assert.ok(map1.edges.some((e) => e.from === 'a.js' && e.to === 'b.js'));
    assert.match(map1.summaryText, /Project Architecture Map/);

    const homeMap = buildProjectMindMap(os.homedir());
    assert.equal(homeMap.isHomeDir, true);
    assert.equal(homeMap.nodeCount, 0);

    // Document creation (PDF, PPTX, DOCX)
    const { runToolCall } = await import('../src/core/tools.js');
    const pdfRes = await runToolCall(
      'create_document',
      {
        path: 'out/report.pdf',
        title: 'Kestrel Report',
        subtitle: 'Architecture & Security',
        sections: [{ heading: 'Summary', body: 'All checks passed.', bullets: ['PDF export works'] }],
      },
      { workspaceRoot: ws }
    );
    assert.equal(pdfRes.ok, true);
    assert.equal(pdfRes.format, 'pdf');
    assert.ok(fs.readFileSync(path.join(ws, 'out/report.pdf')).subarray(0, 5).toString('utf8') === '%PDF-');

    const pptRes = await runToolCall(
      'create_document',
      {
        path: 'out/deck.pptx',
        title: 'Kestrel Deck',
        sections: [{ heading: 'Slide 1', bullets: ['Point A', 'Point B'] }],
      },
      { workspaceRoot: ws }
    );
    assert.equal(pptRes.ok, true);
    assert.equal(pptRes.format, 'pptx');
    assert.equal(fs.readFileSync(path.join(ws, 'out/deck.pptx')).subarray(0, 2).toString('utf8'), 'PK');

    // Untrusted workspace hooks & MCP guard
    const { runLifecycleHooks, loadMcpServers } = await import('../src/core/claude_features.js');
    fs.mkdirSync(path.join(ws, '.kestrel'), { recursive: true });
    fs.writeFileSync(path.join(ws, '.kestrel', 'hooks.json'), JSON.stringify({ PreToolUse: [{ command: 'echo ran' }] }));
    fs.writeFileSync(path.join(ws, '.kestrel', 'mcp.json'), JSON.stringify({ mcpServers: { demo: { command: 'node' } } }));
    const hookSkip = await runLifecycleHooks('PreToolUse', { workspaceRoot: ws, toolName: 'write_file', trusted: false });
    assert.equal(hookSkip.skippedUntrusted, true);
    assert.deepEqual(loadMcpServers(ws, { trusted: false }), {});
    assert.ok(loadMcpServers(ws, { trusted: true }).demo);

    // Account registration, password verification, and Google Authenticator TOTP 2FA
    const { computeTotpCode, verifyTotpCode } = await import('../src/core/auth.js');
    const authStore = new Store({ homeDir: path.join(base, 'auth-home'), workspaceRoot: ws });
    const createdUser = authStore.createUser({
      email: 'user@example.com',
      password: 'secret-password-123',
      firstName: 'Suyog',
      lastName: 'Gampawar',
      age: 21,
    });
    assert.equal(createdUser.email, 'user@example.com');
    assert.equal(createdUser.firstName, 'Suyog');
    assert.equal(createdUser.age, 21);
    assert.equal(createdUser.role, 'owner');
    assert.ok(authStore.authenticateUser('user@example.com', 'secret-password-123'));
    assert.equal(authStore.authenticateUser('user@example.com', 'wrong-pass'), null);
    const { generateTotpSecret } = await import('../src/core/auth.js');
    const totpSecret = generateTotpSecret();
    authStore.setPendingTotpSecret(createdUser.id, totpSecret);
    const validCode = computeTotpCode(totpSecret);
    assert.equal(verifyTotpCode(totpSecret, validCode), true);
    const enabledUser = authStore.enableUserTotp(createdUser.id, validCode);
    assert.equal(enabledUser.totpEnabled, true);

    // Per-user chat isolation: second user cannot see first user's chats
    const userAChat = authStore.createConversation({ name: 'Private A', ownerId: createdUser.id });
    const userB = authStore.createUser({
      email: 'other@example.com',
      password: 'other-password-123',
      firstName: 'Alex',
      lastName: 'Doe',
      age: 24,
    });
    const viewB = authStore.getUserScopedView(userB.id);
    assert.equal(userB.role, 'member');
    assert.equal(viewB.channels.some((c) => c.id === userAChat.id), false);
    assert.equal(authStore.canUserAccessChannel(userB.id, userAChat.id), false);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('phase 3 enterprise RBAC: viewer is read-only, admin updates user roles, and /api/audit/verify validates chain', async () => {
  const { base, homeDir, workspaceRoot } = makeTempDirs();
  const store = new Store({ homeDir, workspaceRoot });
  const { server } = await startServer({ port: 0, host: '127.0.0.1', store });
  try {
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // Register admin (first user) and second user (member -> viewer)
    const regAdmin = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ firstName: 'Admin', lastName: 'One', age: 30, email: 'admin@kestryn.dev', password: 'Password123!' }),
    });
    assert.equal(regAdmin.status, 200);
    const adminCookie = regAdmin.headers.get('set-cookie').split(';')[0];

    const regUser = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ firstName: 'Viewer', lastName: 'Two', age: 25, email: 'viewer@kestryn.dev', password: 'Password123!' }),
    });
    assert.equal(regUser.status, 200);
    const viewerData = await regUser.json();
    const viewerCookie = regUser.headers.get('set-cookie').split(';')[0];

    // Admin sets second user role to 'viewer'
    const roleRes = await fetch(`${baseUrl}/api/admin/users/${encodeURIComponent(viewerData.user.id)}/role`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ role: 'viewer' }),
    });
    assert.equal(roleRes.status, 200);
    const roleJson = await roleRes.json();
    assert.equal(roleJson.user.role, 'viewer');

    // Viewer is blocked (403) from terminal exec and admin user list
    const termDenied = await fetch(`${baseUrl}/api/terminal/exec`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: viewerCookie },
      body: JSON.stringify({ command: 'echo hi' }),
    });
    assert.equal(termDenied.status, 403);

    const adminDenied = await fetch(`${baseUrl}/api/admin/users`, {
      headers: { cookie: viewerCookie },
    });
    assert.equal(adminDenied.status, 403);

    // /api/audit/verify validates the tamper-evident hash chain
    const verifyRes = await fetch(`${baseUrl}/api/audit/verify`, {
      headers: { cookie: adminCookie },
    });
    assert.equal(verifyRes.status, 200);
    const verifyJson = await verifyRes.json();
    assert.equal(verifyJson.ok, true);
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('production readiness: brotli compression, p95 latency, X-Request-Id, idempotency keys, and message pagination', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kestrel-prod-'));
  const homeDir = path.join(base, 'home');
  const ws = path.join(base, 'ws');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });

  const { startServer } = await import('../src/server.js');
  const store = new Store({ homeDir, workspaceRoot: ws });
  const srv = await startServer({ port: 0, host: '127.0.0.1', store });
  const token = store.getGovernance().apiAuthToken;
  const authHeaders = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };

  try {
    // 1. Brotli compression + X-Request-Id on static UI asset
    const appRes = await fetch(`${srv.url}/app.js`, { headers: { 'Accept-Encoding': 'br' } });
    assert.equal(appRes.status, 200);
    assert.equal(appRes.headers.get('content-encoding'), 'br');
    assert.ok(appRes.headers.get('x-request-id'));

    // 2. Idempotency-Key prevents duplicate chat creation
    const idemKey = 'idem-chat-001';
    const c1 = await fetch(`${srv.url}/api/chats`, {
      method: 'POST',
      headers: { ...authHeaders, 'Idempotency-Key': idemKey },
      body: JSON.stringify({ name: 'Idem Chat' }),
    });
    const j1 = await c1.json();
    const c2 = await fetch(`${srv.url}/api/chats`, {
      method: 'POST',
      headers: { ...authHeaders, 'Idempotency-Key': idemKey },
      body: JSON.stringify({ name: 'Idem Chat' }),
    });
    const j2 = await c2.json();
    assert.equal(c1.status, 200);
    assert.equal(c2.headers.get('x-idempotent-replay'), 'true');
    assert.equal(j1.channel.id, j2.channel.id);

    // 3. Thread message pagination
    store.appendMessage(j1.channel.id, { role: 'user', content: 'msg 1' });
    store.appendMessage(j1.channel.id, { role: 'assistant', content: 'msg 2' });
    const pageRes = await fetch(`${srv.url}/api/threads/${encodeURIComponent(j1.channel.id)}/messages?limit=1&offset=0`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const pageJson = await pageRes.json();
    assert.equal(pageRes.status, 200);
    assert.equal(pageJson.total, 2);
    assert.equal(pageJson.hasMore, true);
    assert.equal(pageJson.items.length, 1);
    assert.equal(pageJson.items[0].content, 'msg 2');

    // 4. p95 latency in /health and /metrics
    const healthRes = await fetch(`${srv.url}/health`);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.status, 'ok');
    assert.equal(typeof healthJson.latencyMs.p95, 'number');
    assert.equal(typeof healthJson.jobs.queued, 'number');
    assert.ok(healthJson.latencyMs.count >= 1);

    const metricsRes = await fetch(`${srv.url}/metrics`);
    const metricsText = await metricsRes.text();
    assert.match(metricsText, /kestrel_http_request_duration_ms_p95/);
  } finally {
    srv.server.closeAllConnections?.();
    await new Promise((r) => srv.server.close(r));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('web edition blocks desktop-only routes, masks server Gemini key, and includes Qwen/Groq presets', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kestrel-web-ed-'));
  const homeDir = path.join(base, 'home');
  const ws = path.join(base, 'ws');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });

  const { createAppServer } = await import('../src/server.js');
  const { PRESET_AGENTS } = await import('../src/core/presets.js');
  const store = new Store({ homeDir, workspaceRoot: ws });
  store.setApiKey('gemini', 'AIza-server-gemini-secret');
  store.setApiKey('groq', 'gsk_server_groq_key');
  store.setGovernance({ apiAuthToken: 'web-test-token' });

  const { server } = createAppServer({ store, webEdition: true });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const headers = { Authorization: 'Bearer web-test-token', 'Content-Type': 'application/json' };

  try {
    const stateRes = await fetch(`${baseUrl}/api/state`, { headers });
    const stateJson = await stateRes.json();
    assert.equal(stateJson.webEdition, true);
    assert.equal(stateJson.providers.gemini.configured, false);
    assert.equal(stateJson.providers.groq.configured, true);

    const termRes = await fetch(`${baseUrl}/api/terminal/exec`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ command: 'ls' }),
    });
    assert.equal(termRes.status, 403);
    const termJson = await termRes.json();
    assert.equal(termJson.desktopOnly, true);

    const keyRes = await fetch(`${baseUrl}/api/keys`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ providerId: 'groq', apiKey: 'overwrite' }),
    });
    assert.equal(keyRes.status, 403);

    // Strict allowlist blocks /api/workspace and /api/audit/export in webEdition
    const wsRes = await fetch(`${baseUrl}/api/workspace`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspaceRoot: '/etc' }),
    });
    assert.equal(wsRes.status, 403);
    const auditRes = await fetch(`${baseUrl}/api/audit/export`, { headers });
    assert.equal(auditRes.status, 403);

    // Persistent web quota enforced by IP even across different accounts & store reload
    const day = new Date().toISOString().slice(0, 10);
    store.consumeWebQuota(day, 'user-1', '1.2.3.4');
    const reloaded = new Store({ homeDir, workspaceRoot: ws });
    assert.equal(reloaded.getWebQuotaUsage(day, 'user-2', '1.2.3.4'), 1);

    assert.ok(PRESET_AGENTS.some((p) => p.id === 'qwen-local' && p.pinnedModel === 'ollama:qwen4:35b-a3b'));
    assert.ok(PRESET_AGENTS.some((p) => p.id === 'groq-oss' && p.pinnedModel === 'groq:openai/gpt-oss-120b'));

    // Firebase config route is blocked in webEdition; configure server-side and verify ID token login
    const fbCfgRes = await fetch(`${baseUrl}/api/auth/firebase/config`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        apiKey: 'AIzaSyFakeFirebaseKey',
        authDomain: 'kestryn-demo.firebaseapp.com',
        projectId: 'kestryn-demo',
      }),
    });
    assert.equal(fbCfgRes.status, 403);
    store.ensureAuthState().firebaseConfig = {
      apiKey: 'AIzaSyFakeFirebaseKey',
      authDomain: 'kestryn-demo.firebaseapp.com',
      projectId: 'kestryn-demo',
    };
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = async (urlArg, opts) => {
        if (String(urlArg).includes('identitytoolkit.googleapis.com')) {
          return new Response(
            JSON.stringify({ users: [{ localId: 'fb-uid-1', email: 'fb@example.com', displayName: 'Firebase User' }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return origFetch(urlArg, opts);
      };
      const fbLoginRes = await origFetch(`${baseUrl}/api/auth/firebase`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken: 'mock-firebase-id-token' }),
      });
      assert.equal(fbLoginRes.status, 200);
      const fbLoginJson = await fbLoginRes.json();
      assert.equal(fbLoginJson.user.email, 'fb@example.com');
      assert.match(fbLoginRes.headers.get('set-cookie') || '', /kestrel_session=/);
    } finally {
      globalThis.fetch = origFetch;
    }

    // Two-user webEdition isolation: Alice vs Bob (no DM access, no chat leak in `done` SSE event, no /compact)
    const alice = store.createUser({
      email: 'alice@example.com',
      password: 'alice-password-1',
      firstName: 'Alice',
      lastName: 'One',
      age: 25,
    });
    const bob = store.createUser({
      email: 'bob@example.com',
      password: 'bob-password-1',
      firstName: 'Bob',
      lastName: 'Two',
      age: 26,
    });
    const aliceChat = store.createConversation({ name: 'Alice Secret Chat', ownerId: alice.id });
    const bobChat = store.createConversation({ name: 'Bob Chat', ownerId: bob.id });
    const bobToken = store.createSession(bob.id);
    const bobHeaders = {
      Authorization: 'Bearer web-test-token',
      Cookie: `kestrel_session=${encodeURIComponent(bobToken)}`,
      'Content-Type': 'application/json',
    };

    const bobStateRes = await fetch(`${baseUrl}/api/state`, { headers: bobHeaders });
    const bobState = await bobStateRes.json();
    assert.equal(bobState.channels.some((c) => c.id === aliceChat.id), false);
    assert.equal(bobState.channels.some((c) => c.kind === 'dm' || c.kind === 'importer'), false);

    // Bob cannot access Alice's chat or agent DM in webEdition, nor /compact
    const dmRes = await fetch(`${baseUrl}/api/channels/active`, {
      method: 'POST',
      headers: bobHeaders,
      body: JSON.stringify({ channelId: 'thread-coder' }),
    });
    assert.equal(dmRes.status, 403);
    const compactRes = await fetch(`${baseUrl}/api/channels/${encodeURIComponent(bobChat.id)}/compact`, {
      method: 'POST',
      headers: bobHeaders,
      body: '{}',
    });
    assert.equal(compactRes.status, 403);

    // Clear fake groq key so simulated responder completes offline and emits `done`
    store.setApiKey('groq', '');
    // Bob's /api/chat/stream `done` SSE event must NOT include Alice's chat
    const streamRes = await fetch(`${baseUrl}/api/chat/stream`, {
      method: 'POST',
      headers: bobHeaders,
      body: JSON.stringify({ channelId: bobChat.id, prompt: 'hello' }),
    });
    assert.equal(streamRes.status, 200);
    const sseText = await streamRes.text();
    const doneMatch = sseText.match(/event: done\ndata: ([^\n]+)/);
    assert.ok(doneMatch, 'Expected done SSE event');
    const donePayload = JSON.parse(doneMatch[1]);
    assert.equal(donePayload.state.channels.some((c) => c.id === aliceChat.id), false);
    assert.equal(donePayload.state.channels.some((c) => c.kind === 'dm' || c.kind === 'importer'), false);
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('security & smart keys: encrypted keys.json, scrubbed shell env, smart key detection, and local model import', async () => {
  const { base, homeDir, workspaceRoot } = makeTempDirs();
  const prevFetch = globalThis.fetch;
  const prevGroq = process.env.GROQ_API_KEY;
  try {
    // 1. keys.json is encrypted at rest and decrypted on reload
    const store = new Store({ homeDir, workspaceRoot });
    const secretKey = 'gsk_secret_test_1234567890abcdef';
    store.setApiKey('groq', secretKey);
    const rawKeysFile = fs.readFileSync(store.keysPath, 'utf8');
    const parsedKeys = JSON.parse(rawKeysFile);
    assert.equal(parsedKeys.v, 1);
    assert.equal(rawKeysFile.includes(secretKey), false);
    const reloaded = new Store({ homeDir, workspaceRoot });
    assert.equal(reloaded.getApiKey('groq'), secretKey);

    // 2. executeShellCommand scrubs API keys from child env
    process.env.GROQ_API_KEY = 'gsk_should_not_leak_to_shell';
    const shellRes = await executeShellCommand('node -e "process.exit(process.env.GROQ_API_KEY?2:0)"', {
      cwd: workspaceRoot,
    });
    assert.equal(shellRes.exitCode, 0);
    if (prevGroq === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = prevGroq;

    // 3. detectAndSaveApiKey rejects invalid keys without saving, and auto-detects valid Groq key
    delete process.env.GROQ_API_KEY;
    globalThis.fetch = async (url, init = {}) => {
      const target = String(url);
      if (target.includes('api.groq.com/openai/v1/models')) {
        const auth = init.headers?.Authorization || init.headers?.authorization || '';
        if (auth === 'Bearer gsk_valid_key_999999999999') {
          return new Response(JSON.stringify({ data: [{ id: 'openai/gpt-oss-120b' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ error: { message: 'Invalid API key' } }), { status: 401 });
      }
      if (target.includes('127.0.0.1:11434/api/tags')) {
        return new Response(JSON.stringify({ models: [{ name: 'qwen3:8b' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404 });
    };

    const store2 = new Store({ homeDir: path.join(base, 'home2'), workspaceRoot });
    const badRes = await detectAndSaveApiKey('gsk_invalid_key_000000000000', store2);
    assert.equal(badRes.ok, false);
    assert.equal(store2.getApiKey('groq'), '');

    const goodRes = await detectAndSaveApiKey('gsk_valid_key_999999999999', store2);
    assert.equal(goodRes.ok, true);
    assert.equal(goodRes.providerId, 'groq');
    assert.equal(store2.getApiKey('groq'), 'gsk_valid_key_999999999999');

    // 4. detectLocalModels imports local Ollama models
    const localRes = await detectLocalModels(store2);
    assert.equal(localRes.ok, true);
    assert.ok(localRes.models.some((m) => m.provider === 'ollama' && m.rawId === 'qwen3:8b'));
  } finally {
    globalThis.fetch = prevFetch;
    if (prevGroq === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = prevGroq;
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('milestone 1 enterprise safety: risky action classifier, tamper-evident audit chain, per-user keys, and fail-closed sandbox', async () => {
  const { base, homeDir, workspaceRoot } = makeTempDirs();
  try {
    // 1. Risky action classifier catches rm, git push, and unapproved fetch_url domains
    const rmRisk = classifyRiskyAction('run_shell', { command: 'rm -rf ./tmp' });
    assert.equal(rmRisk.risky, true);
    assert.equal(rmRisk.category, 'delete');

    const pushRisk = classifyRiskyAction('run_shell', { command: 'git push origin main' });
    assert.equal(pushRisk.risky, true);
    assert.equal(pushRisk.category, 'git_push');

    const fetchRisk = classifyRiskyAction('fetch_url', { url: 'https://evil.example.com/a' }, { allowedFetchDomains: ['github.com'] });
    assert.equal(fetchRisk.risky, true);
    assert.equal(fetchRisk.category, 'external_fetch');

    const fetchSafe = classifyRiskyAction('fetch_url', { url: 'https://api.github.com/repos/x/y' }, { allowedFetchDomains: ['github.com'] });
    assert.equal(fetchSafe.risky, false);

    // 2. Per-user API key isolation + tamper-evident audit log chain
    const store = new Store({ homeDir, workspaceRoot });
    store.setApiKey('groq', 'gsk_user_a_secret', 'user-a');
    store.setApiKey('groq', 'gsk_user_b_secret', 'user-b');
    assert.equal(store.getApiKey('groq', 'user-a'), 'gsk_user_a_secret');
    assert.equal(store.getApiKey('groq', 'user-b'), 'gsk_user_b_secret');

    store.recordAudit({ type: 'test_event_1', actor: 'user-a' });
    store.recordAudit({ type: 'test_event_2', actor: 'user-b' });
    const validAudit = store.verifyAuditLog();
    assert.equal(validAudit.ok, true);
    assert.ok(validAudit.count >= 2);

    // Tamper with audit-log.jsonl and verify detection
    const auditPath = getAuditLogPath(homeDir);
    const tampered = fs.readFileSync(auditPath, 'utf8').replace('user-a', 'user-x');
    fs.writeFileSync(auditPath, tampered, 'utf8');
    const brokenAudit = verifyAuditChain(homeDir);
    assert.equal(brokenAudit.ok, false);

    // 3. Fail-closed sandbox when requireSandbox is enabled and unsupported mode requested
    const sbRes = await executeShellCommand('echo should-not-run', {
      cwd: workspaceRoot,
      sandboxMode: 'none',
      requireSandbox: true,
    });
    assert.equal(sbRes.ok, false);
    assert.equal(sbRes.exitCode, 1);
    assert.match(sbRes.stderr, /Sandbox required/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('phase 3 enterprise RBAC: viewer is read-only, admin updates user roles, and /api/audit/verify validates chain', async () => {
  const { base, homeDir, workspaceRoot } = makeTempDirs();
  const store = new Store({ homeDir, workspaceRoot });
  const { server } = await startServer({ port: 0, host: '127.0.0.1', store });
  try {
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // Register admin (first user) and second user (member -> viewer)
    const regAdmin = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ firstName: 'Admin', lastName: 'One', age: 30, email: 'admin@kestryn.dev', password: 'Password123!' }),
    });
    assert.equal(regAdmin.status, 200);
    const adminCookie = regAdmin.headers.get('set-cookie').split(';')[0];

    const regUser = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ firstName: 'Viewer', lastName: 'Two', age: 25, email: 'viewer@kestryn.dev', password: 'Password123!' }),
    });
    assert.equal(regUser.status, 200);
    const viewerData = await regUser.json();
    const viewerCookie = regUser.headers.get('set-cookie').split(';')[0];

    // Admin sets second user role to 'viewer'
    const roleRes = await fetch(`${baseUrl}/api/admin/users/${encodeURIComponent(viewerData.user.id)}/role`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ role: 'viewer' }),
    });
    assert.equal(roleRes.status, 200);
    const roleJson = await roleRes.json();
    assert.equal(roleJson.user.role, 'viewer');

    // Viewer is blocked (403) from terminal exec and admin user list
    const termDenied = await fetch(`${baseUrl}/api/terminal/exec`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: viewerCookie },
      body: JSON.stringify({ command: 'echo hi' }),
    });
    assert.equal(termDenied.status, 403);

    const adminDenied = await fetch(`${baseUrl}/api/admin/users`, {
      headers: { cookie: viewerCookie },
    });
    assert.equal(adminDenied.status, 403);

    // /api/audit/verify validates the tamper-evident hash chain
    const verifyRes = await fetch(`${baseUrl}/api/audit/verify`, {
      headers: { cookie: adminCookie },
    });
    assert.equal(verifyRes.status, 200);
    const verifyJson = await verifyRes.json();
    assert.equal(verifyJson.ok, true);
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('enterprise OIDC SSO: discovery, auth redirect, and callback session creation', async () => {
  const { base, homeDir, workspaceRoot } = makeTempDirs();
  const prevIssuer = process.env.OIDC_ISSUER;
  const prevCid = process.env.OIDC_CLIENT_ID;
  const prevCsec = process.env.OIDC_CLIENT_SECRET;

  const mockIdp = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/.well-known/openid-configuration') {
      const port = mockIdp.address().port;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          authorization_endpoint: `http://127.0.0.1:${port}/authorize`,
          token_endpoint: `http://127.0.0.1:${port}/token`,
          userinfo_endpoint: `http://127.0.0.1:${port}/userinfo`,
        })
      );
      return;
    }
    if (u.pathname === '/token') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'oidc_tok_123' }));
      return;
    }
    if (u.pathname === '/userinfo') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sub: 'entra-u1', email: 'sso@corp.dev', name: 'SSO User' }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => mockIdp.listen(0, '127.0.0.1', r));
  const idpPort = mockIdp.address().port;

  process.env.OIDC_ISSUER = `http://127.0.0.1:${idpPort}`;
  process.env.OIDC_CLIENT_ID = 'kestryn-corp';
  process.env.OIDC_CLIENT_SECRET = 'kestryn-secret';

  const store = new Store({ homeDir, workspaceRoot });
  const { server } = await startServer({ port: 0, host: '127.0.0.1', store });
  try {
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const startRes = await fetch(`${baseUrl}/api/auth/oidc/start`, { redirect: 'manual' });
    assert.equal(startRes.status, 302);
    const loc = new URL(startRes.headers.get('location'));
    assert.equal(loc.pathname, '/authorize');
    const stateParam = loc.searchParams.get('state');
    assert.ok(stateParam);

    const cbRes = await fetch(`${baseUrl}/api/auth/oidc/callback?code=ok_code&state=${encodeURIComponent(stateParam)}`, {
      redirect: 'manual',
    });
    assert.equal(cbRes.status, 302);
    const cookie = cbRes.headers.get('set-cookie').split(';')[0];
    assert.match(cookie, /^kestrel_session=/);

    const statusRes = await fetch(`${baseUrl}/api/auth/status`, { headers: { cookie } });
    const statusJson = await statusRes.json();
    assert.equal(statusJson.authenticated, true);
    assert.equal(statusJson.user.email, 'sso@corp.dev');
    assert.equal(statusJson.oidcConfigured, true);
  } finally {
    if (prevIssuer === undefined) delete process.env.OIDC_ISSUER;
    else process.env.OIDC_ISSUER = prevIssuer;
    if (prevCid === undefined) delete process.env.OIDC_CLIENT_ID;
    else process.env.OIDC_CLIENT_ID = prevCid;
    if (prevCsec === undefined) delete process.env.OIDC_CLIENT_SECRET;
    else process.env.OIDC_CLIENT_SECRET = prevCsec;
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    mockIdp.closeAllConnections?.();
    await new Promise((r) => mockIdp.close(r));
    fs.rmSync(base, { recursive: true, force: true });
  }
});
