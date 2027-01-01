import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { classifyPromptTier, classifyTaskCategory, evaluateBotCapabilityLocal, resolveRoute, selectRoomBots } from '../src/core/router.js';
import { buildApprovalDiff, getWorkspaceSnapshot, resolveSafePath, runToolCall } from '../src/core/tools.js';
import { PROVIDERS, findModel } from '../src/core/catalog.js';
import { Engine } from '../src/core/engine.js';
import { callGemini, createProviderError, parseSseStream, verifyProvider } from '../src/core/providers.js';
import { selectCandidateModelsForTier } from '../src/core/router.js';
import { deterministicAgentSpec, generateAgentSpec, normalizeAgentSpec } from '../src/core/factory.js';
import { extractGitHubUrls, installPluginFromSource } from '../src/core/plugins.js';
import { HIGH_CALIBER_PREAMBLE, PRESET_AGENTS } from '../src/core/presets.js';
import { buildContextMessages, deterministicSummary } from '../src/core/context.js';
import { applySimulation, runSimulation } from '../src/core/simulate.js';
import {
  applyCircuitCommandLocal,
  buildPartsAndWiringGuide,
  calculateLedResistor,
  checkCircuitWiring,
  createDefaultCircuit,
  evaluateFirmwareTick,
  getCircuitTemplate,
  saveCircuitToWorkspace,
  simulateNetworkConnectivity,
} from '../src/core/circuit.js';

function makeTempDirs() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mausbot-test-'));
  const homeDir = path.join(base, 'home');
  const workspaceRoot = path.join(base, 'ws');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(workspaceRoot, { recursive: true });
  return { base, homeDir, workspaceRoot };
}

test('smart router classifies fast, balanced, and frontier prompts accurately', () => {
  assert.equal(classifyPromptTier('hello').tier, 'fast');
  assert.equal(classifyPromptTier('summarize this briefly').tier, 'fast');
  assert.equal(classifyPromptTier('fix the bug in src/server.js endpoint').tier, 'balanced');
  assert.equal(
    classifyPromptTier('design a distributed architecture with threat model and security audit').tier,
    'frontier'
  );
});

test('router resolves configured provider keys and falls back gracefully', () => {
  const { base, homeDir, workspaceRoot } = makeTempDirs();
  try {
    const store = new Store({ homeDir, workspaceRoot });
    const coder = store.getBot('coder');

    const simRoute = resolveRoute({ prompt: 'hello', bot: coder, store, thread: { messages: [] } });
    assert.equal(simRoute.simulated, true);

    store.setApiKey('openai', 'sk-test-12345678');
    const liveFast = resolveRoute({ prompt: 'hello', bot: coder, store, thread: { messages: [] } });
    assert.equal(liveFast.simulated, false);
    assert.equal(liveFast.model.provider, 'openai');
    assert.equal(liveFast.model.id, 'gpt-4.1-mini');

    store.setApiKey('gemini', 'AIza-test-12345678');
    const liveFrontier = resolveRoute({
      prompt: 'architecture security audit and distributed migration',
      bot: coder,
      store,
      thread: { messages: [] },
    });
    assert.equal(liveFrontier.simulated, false);
    assert.equal(liveFrontier.model.id, 'gemini-4-neon');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('room bot selection honors @mentions and @all', () => {
  const { base, homeDir, workspaceRoot } = makeTempDirs();
  try {
    const store = new Store({ homeDir, workspaceRoot });
    const room = store.getChannel('room-core');
    assert.deepEqual(
      selectRoomBots('@scout list files', room, store).map((b) => b.id),
      ['scout']
    );
    assert.equal(selectRoomBots('@all give status', room, store).length, 3);
    assert.deepEqual(
      selectRoomBots('architect a distributed cache with security audit', room, store).map((b) => b.id),
      ['architect']
    );
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('workspace tools enforce path containment and execute safely', async () => {
  const { base, homeDir, workspaceRoot } = makeTempDirs();
  try {
    assert.throws(() => resolveSafePath(workspaceRoot, '../escape.txt'), /escapes workspace root/);

    const writeRes = await runToolCall('write_file', { path: 'hello.txt', content: 'line1\nline2' }, { workspaceRoot });
    assert.equal(writeRes.ok, true);

    const listRes = await runToolCall('list_files', { dir: '.' }, { workspaceRoot });
    assert.equal(listRes.ok, true);
    assert.ok(listRes.entries.includes('hello.txt'));

    const readRes = await runToolCall('read_file', { path: 'hello.txt', startLine: 2, endLine: 2 }, { workspaceRoot });
    assert.equal(readRes.ok, true);
    assert.equal(readRes.content, 'line2');

    const shellRes = await runToolCall('run_shell', { command: 'echo mausbot-ok' }, { workspaceRoot });
    assert.equal(shellRes.ok, true);
    assert.match(shellRes.stdout, /mausbot-ok/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
    void homeDir;
  }
});

test('engine records messages, logs routing, and compacts threads', async () => {
  const { base, homeDir, workspaceRoot } = makeTempDirs();
  try {
    const store = new Store({ homeDir, workspaceRoot });
    const engine = new Engine(store);

    for (let i = 0; i < 4; i += 1) {
      await engine.sendMessage({
        channelId: 'thread-coder',
        prompt: `turn ${i}: inspect workspace`,
      });
    }

    const before = store.getThread('thread-coder');
    assert.equal(before.messages.length, 8);
    assert.equal(store.state.routerLogs.length, 4);

    const compacted = await engine.compactChannel('thread-coder', { keepRecent: 2 });
    assert.equal(compacted.compacted, true);
    assert.equal(compacted.removedCount, 6);
    assert.equal(store.getThread('thread-coder').messages.length, 2);
    assert.ok(store.getThread('thread-coder').summary.length > 0);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('agent factory builds least-privilege specs and normalizes invalid fields', async () => {
  const { base, homeDir, workspaceRoot } = makeTempDirs();
  try {
    const store = new Store({ homeDir, workspaceRoot });
    const secSpec = deterministicAgentSpec('security threat model and vulnerability audit');
    assert.equal(secSpec.preferredTier, 'frontier');
    assert.ok(!secSpec.tools.includes('write_file'));

    const qaSpec = deterministicAgentSpec('build pytest integration tests and run shell checks');
    assert.ok(qaSpec.tools.includes('write_file'));
    assert.ok(qaSpec.tools.includes('run_shell'));

    const normalized = normalizeAgentSpec({
      name: 'SQL Helper',
      preferredTier: 'invalid-tier',
      tools: ['read_file', 'rm_rf_everything'],
    });
    assert.equal(normalized.preferredTier, 'balanced');
    assert.deepEqual(normalized.tools, ['read_file']);

    const gen = await generateAgentSpec('fast release notes summarizer', store);
    assert.equal(gen.generatedBy, 'heuristic');
    assert.equal(gen.spec.preferredTier, 'fast');
    assert.ok(PRESET_AGENTS.length >= 6);
    assert.match(HIGH_CALIBER_PREAMBLE, /Never fabricate/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('store deduplicates handles, clones/deletes bots, and validates workspace paths', () => {
  const { base, homeDir, workspaceRoot } = makeTempDirs();
  const secondDir = path.join(base, 'ws2');
  fs.mkdirSync(secondDir, { recursive: true });

  try {
    const store = new Store({ homeDir, workspaceRoot });
    const preset = PRESET_AGENTS.find((p) => p.id === 'reviewer');
    const first = store.createBot(preset);
    const second = store.createBot(preset);
    assert.equal(first.handle, 'reviewer');
    assert.equal(second.handle, 'reviewer-2');

    const cloned = store.duplicateBot('reviewer');
    assert.equal(cloned.handle, 'reviewer-copy');

    store.deleteBot(cloned.id);
    assert.equal(store.getBot(cloned.id), null);

    // Cannot delete last remaining bot
    for (const b of [...store.state.bots].slice(1)) {
      store.deleteBot(b.id);
    }
    assert.throws(() => store.deleteBot(store.state.bots[0].id), /Cannot delete the last remaining agent/);

    assert.throws(() => store.setWorkspaceRoot(path.join(base, 'missing-dir')), /Not a valid directory/);
    assert.equal(store.setWorkspaceRoot(secondDir), secondDir);
    assert.equal(store.state.recentWorkspaces[0], secondDir);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('room handoffs delegate tasks across agents and inject high-caliber accuracy rules', async () => {
  const { base, homeDir, workspaceRoot } = makeTempDirs();
  let callCount = 0;
  const seenSystemPrompts = [];

  const mockLlm = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      callCount += 1;
      const parsed = JSON.parse(body || '{}');
      const sys = parsed.messages?.find((m) => m.role === 'system')?.content || '';
      seenSystemPrompts.push(sys);

      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const sendChunk = (delta) =>
        res.write(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);

      if (callCount === 1) {
        sendChunk({
          tool_calls: [
            {
              index: 0,
              id: 'tc_handoff_1',
              function: {
                name: 'delegate_to_agent',
                arguments: JSON.stringify({ botHandle: 'coder', task: 'check workspace files' }),
              },
            },
          ],
        });
      } else if (callCount === 2) {
        sendChunk({ content: 'Planned architecture and handed off to @coder.' });
      } else {
        sendChunk({ content: 'Completed delegated verification.' });
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  await new Promise((resolve) => mockLlm.listen(0, '127.0.0.1', resolve));
  const llmPort = mockLlm.address().port;

  try {
    const store = new Store({ homeDir, workspaceRoot });
    store.setApiKey('ollama', `http://127.0.0.1:${llmPort}`);
    store.setDiscoveredModels('ollama', [
      {
        id: 'ollama:qwen2.5-coder:7b',
        rawId: 'qwen2.5-coder:7b',
        provider: 'ollama',
        tier: 'balanced',
        label: 'Ollama · qwen2.5-coder:7b',
        inputPer1M: 0,
        outputPer1M: 0,
        contextWindow: 65536,
      },
    ]);

    const engine = new Engine(store);
    const events = [];
    const msgs = await engine.sendMessage({
      channelId: 'room-core',
      prompt: '@architect design the fix and delegate implementation',
      onEvent: (e) => events.push(e.type),
    });

    assert.equal(msgs.length, 2);
    assert.equal(msgs[0].botId, 'architect');
    assert.equal(msgs[1].botId, 'coder');
    assert.equal(msgs[1].delegatedBy, 'architect');
    assert.ok(events.includes('handoff'));
    assert.ok(seenSystemPrompts.every((s) => s.includes('Autonomous agentic workflow & verification standards')));
  } finally {
    await new Promise((resolve) => mockLlm.close(resolve));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('ollama supports both cloud API keys (masked) and local URLs', () => {
  const { base, homeDir, workspaceRoot } = makeTempDirs();
  try {
    const store = new Store({ homeDir, workspaceRoot });
    store.setApiKey('ollama', '975e25385a434c7693d604681ea9e94f.DkdSplojMj-ByAWsuBH0l-4D');
    const targetCloud = store.getOllamaTarget();
    assert.equal(targetCloud.mode, 'cloud');
    assert.equal(targetCloud.baseUrl, 'https://ollama.com');
    assert.ok(targetCloud.apiKey.startsWith('975e'));

    const provCloud = store.getConfiguredProviders().ollama;
    assert.equal(provCloud.configured, true);
    assert.match(provCloud.masked, /^975e\.\.\.l-4D \(cloud\)$/);

    store.setApiKey('ollama', 'http://127.0.0.1:11434');
    const targetLocal = store.getOllamaTarget();
    assert.equal(targetLocal.mode, 'local');
    assert.equal(targetLocal.baseUrl, 'http://127.0.0.1:11434');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('debate mode runs 3-round group deliberation with strict turn alternation', async () => {
  const { base, homeDir, workspaceRoot } = makeTempDirs();
  const capturedCalls = [];

  const mockLlm = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      capturedCalls.push(parsed.messages || []);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const idx = capturedCalls.length;
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `Debate turn ${idx}` } }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  await new Promise((resolve) => mockLlm.listen(0, '127.0.0.1', resolve));
  const llmPort = mockLlm.address().port;

  try {
    const store = new Store({ homeDir, workspaceRoot });
    store.setApiKey('ollama', `http://127.0.0.1:${llmPort}`);
    store.setDiscoveredModels('ollama', [
      {
        id: 'ollama:qwen2.5-coder:7b',
        rawId: 'qwen2.5-coder:7b',
        provider: 'ollama',
        tier: 'balanced',
        label: 'Ollama · qwen2.5-coder:7b',
        inputPer1M: 0,
        outputPer1M: 0,
        contextWindow: 65536,
      },
    ]);

    const engine = new Engine(store);
    const phases = [];
    const msgs = await engine.sendMessage({
      channelId: 'room-core',
      mode: 'debate',
      prompt: 'SQLite vs JSON file persistence for local state?',
      onEvent: (e) => {
        if (e.type === 'debate_phase') phases.push(e.round);
      },
    });

    assert.deepEqual(phases, [1, 2, 3]);
    assert.equal(msgs.length, 7); // 3 opening + 3 rebuttal + 1 moderator verdict
    assert.equal(msgs[0].debateMeta.round, 1);
    assert.equal(msgs[3].debateMeta.round, 2);
    assert.equal(msgs[6].debateMeta.round, 3);
    assert.equal(msgs[6].botId, 'architect');

    // Every LLM payload must end with a user turn and alternate cleanly after system
    for (const callMsgs of capturedCalls) {
      const nonSys = callMsgs.filter((m) => m.role !== 'system');
      assert.equal(nonSys[nonSys.length - 1].role, 'user');
      for (let i = 1; i < nonSys.length; i += 1) {
        assert.notEqual(nonSys[i].role, nonSys[i - 1].role);
      }
    }
  } finally {
    await new Promise((resolve) => mockLlm.close(resolve));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('Gemini SSE handles CRLF delimiters split across chunks, filters thoughts, and preserves thoughtSignature', async () => {
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(enc.encode('data: {"a":1}\r'));
      controller.enqueue(enc.encode('\n\r\ndata: {"b":2}\r\n\r\ndata: {"c":3}'));
      controller.close();
    },
  });

  const events = [];
  for await (const evt of parseSseStream(stream)) {
    events.push(JSON.parse(evt.data));
  }
  assert.deepEqual(events, [{ a: 1 }, { b: 2 }, { c: 3 }]);

  let seenBodies = [];
  const mockGemini = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      seenBodies.push(JSON.parse(body));
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const chunk1 = JSON.stringify({
        candidates: [{ content: { parts: [{ thought: true, text: 'internal reasoning', thoughtSignature: 'sig_xyz' }] } }],
      });
      const chunk2 = JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'Digital twin idea: ', thoughtSignature: 'sig_xyz' }] } }],
      });
      const chunk3 = JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'Kubernetes cluster twin.' }], finishReason: 'STOP' } }],
        usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 18, thoughtsTokenCount: 40 },
      });
      res.write(`data: ${chunk1}\r\n\r\n`);
      res.write(`data: ${chunk2}\r\n\r\n`);
      res.write(`data: ${chunk3}\r\n\r\n`);
      res.end();
    });
  });

  await new Promise((resolve) => mockGemini.listen(0, '127.0.0.1', resolve));
  const port = mockGemini.address().port;

  try {
    const streamed = [];
    const res1 = await callGemini({
      apiKey: 'AQ.testkey',
      baseUrl: `http://127.0.0.1:${port}`,
      modelId: 'gemini-4-hydrogen',
      system: 'Be concise.',
      messages: [{ role: 'user', content: 'Give me digital twin project ideas' }],
      tools: [],
      onToken: (t) => streamed.push(t),
    });

    assert.equal(res1.content, 'Digital twin idea: Kubernetes cluster twin.');
    assert.equal(streamed.join(''), res1.content);
    assert.equal(res1.usage.inputTokens, 120);
    assert.equal(res1.usage.outputTokens, 58);
    assert.equal(res1.rawParts[0].thoughtSignature, 'sig_xyz');

    await callGemini({
      apiKey: 'AQ.testkey',
      baseUrl: `http://127.0.0.1:${port}`,
      modelId: 'gemini-4-hydrogen',
      system: 'Be concise.',
      messages: [
        { role: 'user', content: 'Give me digital twin project ideas' },
        { role: 'assistant', content: res1.content, rawParts: res1.rawParts },
        { role: 'user', content: 'Expand on it' },
      ],
      tools: [],
    });

    const echoedModelParts = seenBodies[1].contents[1].parts;
    assert.equal(echoedModelParts[0].thoughtSignature, 'sig_xyz');
  } finally {
    await new Promise((resolve) => mockGemini.close(resolve));
  }
});

test('engine automatically fails over and cools down models returning transient 503 errors', async () => {
  const { base, homeDir, workspaceRoot } = makeTempDirs();
  const attemptedModels = [];

  const mockLlm = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      attemptedModels.push(parsed.model);
      if (parsed.model === 'primary-overloaded') {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 503, message: 'high demand', status: 'UNAVAILABLE' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Recovered via backup model.' } }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  await new Promise((resolve) => mockLlm.listen(0, '127.0.0.1', resolve));
  const port = mockLlm.address().port;

  try {
    const store = new Store({ homeDir, workspaceRoot });
    store.setApiKey('ollama', `http://127.0.0.1:${port}`);
    store.setDiscoveredModels('ollama', [
      { id: 'ollama:primary-overloaded', rawId: 'primary-overloaded', provider: 'ollama', tier: 'balanced', label: 'Primary', inputPer1M: 0, outputPer1M: 0, contextWindow: 65536 },
      { id: 'ollama:backup-healthy', rawId: 'backup-healthy', provider: 'ollama', tier: 'balanced', label: 'Backup', inputPer1M: 0, outputPer1M: 0, contextWindow: 65536 },
    ]);

    const engine = new Engine(store);
    const events = [];
    const msgs1 = await engine.sendMessage({
      channelId: 'thread-coder',
      prompt: 'fix endpoint bug',
      onEvent: (e) => events.push(e),
    });

    assert.equal(msgs1[0].content, 'Recovered via backup model.');
    assert.equal(msgs1[0].route.modelId, 'ollama:backup-healthy');
    assert.ok(events.some((e) => e.type === 'route_failover'));

    // Next turn skips the cooled-down primary model immediately
    attemptedModels.length = 0;
    const msgs2 = await engine.sendMessage({
      channelId: 'thread-coder',
      prompt: 'fix another bug',
    });
    assert.deepEqual(attemptedModels, ['backup-healthy']);
    assert.equal(msgs2[0].content, 'Recovered via backup model.');
  } finally {
    await new Promise((resolve) => mockLlm.close(resolve));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('billing/auth errors trigger provider-wide failover and saved keys rank ahead of ambient env keys', () => {
  const { base, homeDir, workspaceRoot } = makeTempDirs();
  const prevAnthropic = process.env.ANTHROPIC_API_KEY;
  try {
    const billErr = createProviderError('Anthropic API 400: credit balance is too low', 400, 'credit balance');
    assert.equal(billErr.transient, true);
    assert.equal(billErr.providerWide, true);

    const openaiErr = createProviderError('OpenAI API 429: credit_balance_exhausted', 429, 'credit_balance_exhausted');
    assert.equal(openaiErr.transient, true);
    assert.equal(openaiErr.providerWide, true);

    const geminiQuota429 = createProviderError(
      'Gemini API 429: You exceeded your current quota, please check your plan and billing details.',
      429,
      'RESOURCE_EXHAUSTED plan and billing details'
    );
    assert.equal(geminiQuota429.transient, true);
    assert.equal(geminiQuota429.providerWide, false);

    process.env.ANTHROPIC_API_KEY = 'sk-ant-env-test';
    const store = new Store({ homeDir, workspaceRoot });
    store.setApiKey('gemini', 'AQ.saved-local-key');

    const cands = selectCandidateModelsForTier('frontier', store);
    assert.equal(cands[0].model.provider, 'gemini');
    const lastLocalIdx = cands.map((c) => c.model.provider).lastIndexOf('gemini');
    const firstEnvIdx = cands.findIndex((c) => c.model.provider === 'anthropic');
    assert.ok(lastLocalIdx < firstEnvIdx);
  } finally {
    if (prevAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevAnthropic;
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('agentic tools (find_files, grep_search, edit_file, fetch_url SSRF block) and autonomous plan-edit-verify loop', async () => {
  const { base, homeDir, workspaceRoot } = makeTempDirs();
  fs.mkdirSync(path.join(workspaceRoot, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(workspaceRoot, 'src/math.js'),
    'export function add(a, b) {\n  return a - b;\n}\n',
    'utf8'
  );

  try {
    const found = await runToolCall('find_files', { pattern: '*.js' }, { workspaceRoot });
    assert.equal(found.ok, true);
    assert.deepEqual(found.files, ['src/math.js']);

    const grepped = await runToolCall('grep_search', { query: 'return a - b' }, { workspaceRoot });
    assert.equal(grepped.ok, true);
    assert.equal(grepped.matches[0].path, 'src/math.js');
    assert.equal(grepped.matches[0].line, 2);

    const ssrfBlocked = await runToolCall('fetch_url', { url: 'http://127.0.0.1:4173/api/state' }, { workspaceRoot });
    assert.equal(ssrfBlocked.ok, false);
    assert.match(ssrfBlocked.error, /blocked/i);

    const diff = buildApprovalDiff(
      { name: 'edit_file', args: { path: 'src/math.js', target: 'return a - b;', replacement: 'return a + b;' } },
      workspaceRoot
    );
    assert.match(diff, /- return a - b;/);
    assert.match(diff, /\+ return a \+ b;/);

    // Autonomous multi-step engine loop: update_plan -> edit_file (approved) -> run_shell -> final message
    let turnStep = 0;
    const mockLlm = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => {
        body += c;
      });
      req.on('end', () => {
        turnStep += 1;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const emitTc = (id, name, args) =>
          res.write(
            `data: ${JSON.stringify({
              choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] } }],
            })}\n\n`
          );

        if (turnStep === 1) {
          emitTc('tc_plan', 'update_plan', {
            goal: 'Fix add() and verify',
            steps: [
              { label: 'Patch src/math.js', status: 'in_progress' },
              { label: 'Run node assertion', status: 'pending' },
            ],
          });
        } else if (turnStep === 2) {
          emitTc('tc_edit', 'edit_file', {
            path: 'src/math.js',
            target: 'return a - b;',
            replacement: 'return a + b;',
          });
        } else if (turnStep === 3) {
          emitTc('tc_test', 'run_shell', {
            command: 'node -e "import(\'./src/math.js\').then(m => { if (m.add(2,3) !== 5) process.exit(1); })"',
          });
        } else if (turnStep === 4) {
          emitTc('tc_plan_done', 'update_plan', {
            goal: 'Fix add() and verify',
            steps: [
              { label: 'Patch src/math.js', status: 'done' },
              { label: 'Run node assertion', status: 'done' },
            ],
          });
        } else {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Fixed add() and verified 2+3=5.' } }] })}\n\n`);
        }
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });

    await new Promise((resolve) => mockLlm.listen(0, '127.0.0.1', resolve));
    const llmPort = mockLlm.address().port;

    try {
      const store = new Store({ homeDir, workspaceRoot });
      store.setApiKey('ollama', `http://127.0.0.1:${llmPort}`);
      store.setDiscoveredModels('ollama', [
        { id: 'ollama:agent-test', rawId: 'agent-test', provider: 'ollama', tier: 'balanced', label: 'Agent', inputPer1M: 0, outputPer1M: 0, contextWindow: 65536 },
      ]);

      const engine = new Engine(store);
      const events = [];
      const approvalDiffs = [];
      const msgs = await engine.sendMessage({
        channelId: 'thread-coder',
        prompt: 'Fix add() in src/math.js and test it',
        onEvent: (e) => events.push(e.type),
        requestApproval: async ({ previewDiff }) => {
          approvalDiffs.push(previewDiff);
          return 'once';
        },
      });

      assert.equal(msgs[0].content, 'Fixed add() and verified 2+3=5.');
      assert.equal(msgs[0].plan.steps.every((s) => s.status === 'done'), true);
      assert.ok(events.includes('plan_update'));
      assert.match(approvalDiffs[0], /\+ return a \+ b;/);
      assert.match(fs.readFileSync(path.join(workspaceRoot, 'src/math.js'), 'utf8'), /return a \+ b;/);
    } finally {
      await new Promise((resolve) => mockLlm.close(resolve));
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('GitHub .git plugin installs dedicated specialist worker and @all triages capable vs ignored + collaborate/ensemble debate', async () => {
  const { base, homeDir, workspaceRoot } = makeTempDirs();
  try {
    const store = new Store({ homeDir, workspaceRoot });

    // Simulated GitHub plugin repo clone containing plugin.json + SKILL.md
    const { plugin, bot } = await installPluginFromSource(
      'https://github.com/example/game-developer-plugin.git',
      store,
      {
        cloneFn: async (cloneUrl, targetDir) => {
          assert.equal(cloneUrl, 'https://github.com/example/game-developer-plugin.git');
          fs.mkdirSync(path.join(targetDir, '.claude-plugin'), { recursive: true });
          fs.writeFileSync(
            path.join(targetDir, '.claude-plugin/plugin.json'),
            JSON.stringify({
              name: 'game-developer',
              description: 'Godot 4, Unity, GLSL shaders, gameplay loops, and collision physics specialist.',
            }),
            'utf8'
          );
          fs.writeFileSync(
            path.join(targetDir, 'SKILL.md'),
            '---\nname: Game Developer\n---\nBuild responsive gameplay mechanics, shaders, collision physics, and game loops.',
            'utf8'
          );
        },
      }
    );

    assert.equal(plugin.name, 'Game Developer');
    assert.equal(plugin.domain, 'Game Development');
    assert.equal(bot.handle, 'game-developer');
    assert.equal(bot.domainOnly, true);
    assert.ok(bot.capabilities.includes('godot'));
    assert.ok(store.getChannel('room-core').botIds.includes('game-developer'));

    const engine = new Engine(store);

    // 1. Solo capable domain prompt: only Game Developer responds; Coder/Architect/Scout ignore
    const triageEvents = [];
    const soloMsgs = await engine.sendMessage({
      channelId: 'room-core',
      prompt: '@all explain Godot shader uniform binding',
      onEvent: (e) => {
        if (e.type === 'capability_triage') triageEvents.push(e);
      },
    });
    assert.deepEqual(triageEvents[0].capableBotIds, ['game-developer']);
    assert.ok(triageEvents[0].skippedBotIds.includes('scout'));
    assert.ok(triageEvents[0].skippedBotIds.includes('coder'));
    assert.equal(soloMsgs.length, 1);
    assert.equal(soloMsgs[0].botId, 'game-developer');
    assert.ok(soloMsgs[0].triage);

    // 2. Multi-capable build prompt: Game Developer + Coder debate Work Together vs Ensemble, Architect & Scout ignore
    const phases = [];
    const multiMsgs = await engine.sendMessage({
      channelId: 'room-core',
      prompt: '@all build a 2D Godot platformer player movement controller',
      onEvent: (e) => {
        if (e.type === 'capability_triage') triageEvents.push(e);
        if (e.type === 'debate_phase') phases.push(e.title);
      },
    });
    const lastTriage = triageEvents[triageEvents.length - 1];
    assert.deepEqual(lastTriage.capableBotIds.sort(), ['coder', 'game-developer']);
    assert.deepEqual(lastTriage.skippedBotIds.sort(), ['architect', 'scout']);
    assert.equal(phases.length, 3);
    assert.match(phases[1], /Work Together vs\. Ensemble/);
    assert.equal(multiMsgs.length, 5); // 2 Round 1 + 2 Round 2 + 1 Round 3 verdict (non-capable ignored!)
    assert.equal(multiMsgs[4].botId, 'game-developer');

    // Removing plugin cleans up plugin record and its dedicated worker
    store.removePlugin(plugin.id);
    assert.equal(store.getBot('game-developer'), null);
    assert.equal(store.state.plugins.length, 0);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('caption GitHub extraction and multimodal video/screenshot reel analysis install plugin workers cleanly', async () => {
  const { base, homeDir, workspaceRoot } = makeTempDirs();
  const origGeminiBase = PROVIDERS.gemini.baseUrl;
  let capturedGeminiBody = null;

  const mockGemini = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
    });
    req.on('end', () => {
      capturedGeminiBody = JSON.parse(raw);
      const userTxt = capturedGeminiBody?.contents?.[0]?.parts?.[0]?.text || '';
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const jsonReply = JSON.stringify(
        /search via reel|youtube-reel/i.test(userTxt)
          ? {
              pluginName: 'Game Developer',
              domain: 'Game Development',
              summary: 'Godot physics & spatial shaders observed in uploaded reel.',
              githubUrls: [],
              searchQueries: ['godot physics shaders'],
              extractedInstructions: 'Use Godot PhysicsDirectSpaceState3D and custom shaders.',
              capabilities: ['game-development', 'godot', 'physics', 'shaders'],
            }
          : {
              pluginName: 'Game Developer',
              domain: 'Game Development',
              summary: 'Unity shader graph & Godot physics reel workflow.',
              githubUrls: ['https://github.com/example/reel-unity-shaders'],
              extractedInstructions: 'Inspect Unity URP shaders and profile frame timings.',
              capabilities: ['game-development', 'unity', 'shaders', 'urp'],
            }
      );
      res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: jsonReply }] }, finishReason: 'STOP' }] })}\r\n\r\n`);
      res.write('data: [DONE]\r\n\r\n');
      res.end();
    });
  });

  await new Promise((resolve) => mockGemini.listen(0, '127.0.0.1', resolve));
  const gemPort = mockGemini.address().port;

  try {
    // 1. URL extraction utility filters GitHub system pages & extracts repo URLs
    assert.deepEqual(
      extractGitHubUrls('Follow github.com/pricing and grab https://github.com/example/unity-shader-kit!'),
      ['https://github.com/example/unity-shader-kit']
    );

    // 2. Pasted caption with GitHub URL auto-clones the referenced repo
    const store = new Store({ homeDir, workspaceRoot });
    let clonedCaptionUrl = '';
    const fromCaption = await installPluginFromSource(
      'Crazy reel workflow! Grab it at https://github.com/example/unity-shader-kit right now.',
      store,
      {
        cloneFn: async (cloneUrl, targetDir) => {
          clonedCaptionUrl = cloneUrl;
          fs.writeFileSync(
            path.join(targetDir, 'SKILL.md'),
            '---\nname: Unity Shader Kit\n---\nBuild HLSL and URP shaders for Unity.',
            'utf8'
          );
        },
      }
    );
    assert.equal(clonedCaptionUrl, 'https://github.com/example/unity-shader-kit.git');
    assert.equal(fromCaption.bot.handle, 'unity-shader-kit');
    store.removePlugin(fromCaption.plugin.id);

    // 3. Video .mp4 path or upload requires Gemini when no video key exists
    const fakeMp4 = path.join(base, 'demo-reel.mp4');
    fs.writeFileSync(fakeMp4, Buffer.from('FAKE_MP4_HEADER'));
    await assert.rejects(() => installPluginFromSource(fakeMp4, store), /Gemini API key/i);

    // 4. With Gemini key, video .mp4 triggers inlineData multimodal call -> discovers GitHub URL -> clones repo
    PROVIDERS.gemini.baseUrl = `http://127.0.0.1:${gemPort}`;
    store.setApiKey('gemini', 'AIza-test-multimodal');
    let clonedFromReelUrl = '';
    const fromVideo = await installPluginFromSource(fakeMp4, store, {
      cloneFn: async (cloneUrl, targetDir) => {
        clonedFromReelUrl = cloneUrl;
        fs.writeFileSync(
          path.join(targetDir, 'README.md'),
          '# Reel Unity Shaders\nUnity URP shader debugging and GPU frame profiling.',
          'utf8'
        );
      },
    });

    const sentParts = capturedGeminiBody.contents[0].parts;
    assert.ok(sentParts.some((p) => p.inlineData?.mimeType === 'video/mp4'));
    assert.equal(clonedFromReelUrl, 'https://github.com/example/reel-unity-shaders.git');
    assert.equal(fromVideo.plugin.domain, 'Game Development');
    assert.equal(fromVideo.bot.handle, 'game-developer');
    assert.match(fromVideo.plugin.sourceLabel, /from reel/);
    store.removePlugin(fromVideo.plugin.id);

    // 5. Reel without explicit URL triggers internet/GitHub search via Gemini searchQueries inside dedicated Plugin Importer chat
    const engine = new Engine(store);
    const importerPlanEvents = [];
    const importChatMsgs = await engine.sendMessage({
      channelId: 'channel-plugin-importer',
      prompt: 'Search via reel',
      attachments: [{ name: 'godot-reel.mp4', mimeType: 'video/mp4', data: Buffer.from('mp4-reel').toString('base64') }],
      pluginDeps: {
        searchFn: async (q) => {
          assert.match(q, /godot physics shaders/i);
          return [
            {
              cloneUrl: 'https://github.com/example/godot-physics-shaders.git',
              htmlUrl: 'https://github.com/example/godot-physics-shaders',
              fullName: 'example/godot-physics-shaders',
              stars: 420,
            },
          ];
        },
        cloneFn: async (cloneUrl, targetDir) => {
          assert.equal(cloneUrl, 'https://github.com/example/godot-physics-shaders.git');
          fs.writeFileSync(
            path.join(targetDir, 'SKILL.md'),
            '---\nname: Godot Physics Shaders\n---\nBuild Godot physics and custom spatial shaders.',
            'utf8'
          );
        },
      },
      onEvent: (e) => {
        if (e.type === 'plan_update') importerPlanEvents.push(e);
      },
    });
    assert.ok(importerPlanEvents.length >= 2);
    assert.equal(importChatMsgs[0].importedBot.handle, 'game-developer');
    assert.match(importChatMsgs[0].content, /Imported Plugin/i);
    assert.match(importChatMsgs[0].content, /godot-physics-shaders/);
    const importerUserMsg = store.getThread('channel-plugin-importer').messages[0];
    assert.equal(importerUserMsg.attachmentsMeta[0].name, 'godot-reel.mp4');
    assert.equal(importerUserMsg.attachments, undefined);

    const listReply = await engine.sendMessage({
      channelId: 'channel-plugin-importer',
      prompt: 'list',
    });
    assert.match(listReply[0].content, /Installed Plugins \(1\)/i);

    // 6. YouTube Shorts reel link sends fileData.fileUri directly to Gemini -> search -> clone -> worker
    store.removePlugin(importChatMsgs[0].importedBot.id);
    const ytMsgs = await engine.sendMessage({
      channelId: 'channel-plugin-importer',
      prompt: 'https://youtube.com/shorts/abc123XYZ',
      pluginDeps: {
        fetchFn: async () => ({ ok: true, content: 'Short video title', meta: {}, mediaUrls: {} }),
        searchFn: async () => [
          {
            cloneUrl: 'https://github.com/example/godot-physics-shaders.git',
            htmlUrl: 'https://github.com/example/godot-physics-shaders',
            fullName: 'example/godot-physics-shaders',
            stars: 420,
          },
        ],
        cloneFn: async (cloneUrl, targetDir) => {
          fs.writeFileSync(
            path.join(targetDir, 'SKILL.md'),
            '---\nname: Godot Physics Shaders\n---\nBuild Godot physics and spatial shaders.',
            'utf8'
          );
        },
      },
    });
    assert.ok(capturedGeminiBody.contents[0].parts.some((p) => p.fileData?.fileUri === 'https://youtube.com/shorts/abc123XYZ'));
    assert.equal(ytMsgs[0].importedBot.handle, 'game-developer');

    // 7. Instagram reel link with no public metadata surfaces openExternalUrl instead of silent failure
    const gatedIgMsgs = await engine.sendMessage({
      channelId: 'channel-plugin-importer',
      prompt: 'https://www.instagram.com/reel/Dg1gVqCh281/',
      pluginDeps: {
        fetchFn: async () => ({ ok: true, content: 'Title: Instagram\n', meta: { title: 'Instagram' }, mediaUrls: {} }),
        ytDlpFn: async () => null,
        searchFn: async () => [],
      },
    });
    assert.equal(gatedIgMsgs[0].openExternalUrl, 'https://www.instagram.com/reel/Dg1gVqCh281/');
    assert.match(gatedIgMsgs[0].content, /Import could not complete/i);
  } finally {
    PROVIDERS.gemini.baseUrl = origGeminiBase;
    await new Promise((resolve) => mockGemini.close(resolve));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('multiline Instagram reel URL with filler fails fast while meaningful notes search GitHub and support abort', async () => {
  const { base, homeDir, workspaceRoot } = makeTempDirs();
  try {
    const store = new Store({ homeDir, workspaceRoot });
    const engine = new Engine(store);

    // 1. Multiline reel URL + generic "Install this plugin" runs reel loader and fails fast without inventing a bogus plugin
    let fetchCalledWith = '';
    let searchCalledWith = [];
    const gatedMsgs = await engine.sendMessage({
      channelId: 'channel-plugin-importer',
      prompt: 'https://www.instagram.com/reel/Dg1gVqCh281/?dmpr=MWZuMmVmcm4xbzRzbQ==\n\nInstall this plugin',
      pluginDeps: {
        fetchFn: async (url) => {
          fetchCalledWith = url;
          return { ok: true, content: 'Title: Instagram\n', meta: { title: 'Instagram' }, mediaUrls: {} };
        },
        ytDlpFn: async () => null,
        searchFn: async (q) => {
          searchCalledWith.push(q);
          return [];
        },
      },
    });
    assert.equal(fetchCalledWith, 'https://www.instagram.com/reel/Dg1gVqCh281/?dmpr=MWZuMmVmcm4xbzRzbQ==');
    assert.ok(searchCalledWith.length >= 1);
    assert.equal(gatedMsgs[0].openExternalUrl, 'https://www.instagram.com/reel/Dg1gVqCh281/?dmpr=MWZuMmVmcm4xbzRzbQ==');
    assert.match(gatedMsgs[0].content, /Import could not complete/i);
    assert.equal(store.state.plugins.length, 0);

    // 2. Multiline reel URL + meaningful tool notes searches GitHub using those notes, clones repo, and installs @game-developer
    let searchedNotesQuery = '';
    const notesMsgs = await engine.sendMessage({
      channelId: 'channel-plugin-importer',
      prompt: 'https://www.instagram.com/reel/Dg1gVqCh281/\n\nGodot physics shaders',
      pluginDeps: {
        fetchFn: async () => ({ ok: true, content: 'Title: Instagram\n', meta: { title: 'Instagram' }, mediaUrls: {} }),
        ytDlpFn: async () => null,
        searchFn: async (q) => {
          if (!searchedNotesQuery) searchedNotesQuery = q;
          return [
            {
              cloneUrl: 'https://github.com/example/godot-physics-shaders.git',
              htmlUrl: 'https://github.com/example/godot-physics-shaders',
              fullName: 'example/godot-physics-shaders',
              stars: 500,
            },
          ];
        },
        cloneFn: async (cloneUrl, targetDir) => {
          fs.writeFileSync(
            path.join(targetDir, 'SKILL.md'),
            '---\nname: Godot Physics Shaders\n---\nBuild Godot physics and spatial shaders.',
            'utf8'
          );
        },
      },
    });
    assert.equal(searchedNotesQuery, 'Godot physics shaders');
    assert.equal(notesMsgs[0].importedBot.handle, 'godot-physics-shaders');
    assert.equal(store.state.plugins.length, 1);
    assert.equal(store.state.plugins[0].domain, 'Game Development');

    // 3. Aborting an in-flight plugin import resolves cleanly as stopped
    const abortCtrl = new AbortController();
    abortCtrl.abort();
    const abortedMsgs = await engine.sendMessage({
      channelId: 'channel-plugin-importer',
      prompt: 'https://github.com/example/godot-physics-shaders.git',
      signal: abortCtrl.signal,
    });
    assert.match(abortedMsgs[0].content, /Import stopped/i);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('plugin importer refuses to install bogus Unknown or Unverified agents from LLM fallback', async () => {
  const { base, homeDir, workspaceRoot } = makeTempDirs();
  const origGeminiBase = PROVIDERS.gemini.baseUrl;
  const mockGemini = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const payload = {
        pluginName: 'Unverified Instagram Reel',
        domain: 'Unknown (Source Content Unavailable)',
        summary: 'Unable to determine the plugin domain without caption or media.',
        capabilities: [],
      };
      res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10 } })}\n\n`);
      res.end();
    });
  });

  try {
    await new Promise((resolve) => mockGemini.listen(0, '127.0.0.1', resolve));
    const port = mockGemini.address().port;
    PROVIDERS.gemini.baseUrl = `http://127.0.0.1:${port}`;

    const store = new Store({ homeDir, workspaceRoot });
    store.setApiKey('gemini', 'AIzaMockTestKey12345');
    const engine = new Engine(store);

    const msgs = await engine.sendMessage({
      channelId: 'channel-plugin-importer',
      prompt: 'Some vague unresolvable plugin text without real instructions',
    });
    assert.match(msgs[0].content, /Import could not complete/i);
    assert.equal(store.state.plugins.length, 0);
  } finally {
    PROVIDERS.gemini.baseUrl = origGeminiBase;
    await new Promise((resolve) => mockGemini.close(resolve));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('projects, normal conversations, automatic peer-aware triage, independent Round 1 ensemble, and plan label normalization', async () => {
  const { base, homeDir, workspaceRoot } = makeTempDirs();
  const projectTwoDir = path.join(base, 'proj-alpha');
  fs.mkdirSync(projectTwoDir, { recursive: true });
  fs.writeFileSync(path.join(projectTwoDir, 'ALPHA_MARKER.txt'), 'alpha-project-file\n', 'utf8');

  const capturedPayloads = [];
  let r1Count = 0;

  const mockLlm = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
    });
    req.on('end', () => {
      const parsed = JSON.parse(raw || '{}');
      capturedPayloads.push(parsed);
      const sys = parsed.messages?.find((m) => m.role === 'system')?.content || '';
      const lastUser = [...(parsed.messages || [])].reverse().find((m) => m.role === 'user')?.content || '';
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });

      if (sys.includes('Other agents also seeing this task:')) {
        // Verify each bot sees peer roster and can decide caliber relative to peers
        const isCoderOrArch = /Evaluate whether YOU \(@(?:coder|architect)\b/i.test(sys);
        const reply = JSON.stringify({
          capable: isCoderOrArch,
          confidence: isCoderOrArch ? 0.91 : 0.15,
          reason: isCoderOrArch ? 'Strong fit compared to peers' : 'Peers cover this better',
        });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\n`);
      } else if (lastUser.includes('Round 1 Independent Proposal')) {
        r1Count += 1;
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `R1_INDEPENDENT_TOKEN_${r1Count}` } }] })}\n\n`);
      } else if (lastUser.includes('Round 2 — Work Together vs. Ensemble Learning')) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Ensemble score: 9/10 for @coder vs @architect' } }] })}\n\n`);
      } else if (lastUser.includes('Round 3 — Ensemble Judge')) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ENSEMBLE BEST-AGENT WINNER: @coder (9.1/10).' } }] })}\n\n`);
      } else if (sys.includes('You are Coder') && lastUser.includes('plan step test')) {
        // Return alternative step field names (`title`, string item, `task`) plus `completed` status
        const tc = {
          index: 0,
          id: 'tc_alt_plan',
          function: {
            name: 'update_plan',
            arguments: JSON.stringify({
              goal: 'Verify plan fallback keys',
              steps: [
                { title: 'Inspect ALPHA_MARKER.txt', status: 'completed' },
                { task: 'Confirm workspace path', status: 'in_progress' },
                'Plain string step',
              ],
            }),
          },
        };
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [tc] } }] })}\n\n`);
      } else {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Plan normalized & verified.' } }] })}\n\n`);
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  await new Promise((resolve) => mockLlm.listen(0, '127.0.0.1', resolve));
  const llmPort = mockLlm.address().port;

  try {
    const store = new Store({ homeDir, workspaceRoot });
    store.setApiKey('ollama', `http://127.0.0.1:${llmPort}`);
    store.setDiscoveredModels('ollama', [
      { id: 'ollama:fast-triage', rawId: 'fast-triage', provider: 'ollama', tier: 'fast', label: 'Fast', inputPer1M: 0, outputPer1M: 0, contextWindow: 32768 },
      { id: 'ollama:bal-model', rawId: 'bal-model', provider: 'ollama', tier: 'balanced', label: 'Bal', inputPer1M: 0, outputPer1M: 0, contextWindow: 32768 },
      { id: 'ollama:front-model', rawId: 'front-model', provider: 'ollama', tier: 'frontier', label: 'Front', inputPer1M: 0, outputPer1M: 0, contextWindow: 32768 },
    ]);

    // 1. Default workspace auto-seeded as first Project + create second Project + Project Chat + Normal Conversation
    assert.ok(store.state.projects.length >= 1);
    const { project, channel: projChat } = store.createProject({ name: 'Alpha', path: projectTwoDir });
    assert.equal(project.name, 'Alpha');
    assert.equal(store.getChannelWorkspaceRoot(projChat), path.resolve(projectTwoDir));

    const normalChat = store.createConversation({ name: 'New chat', projectId: null });
    assert.equal(normalChat.kind, 'chat');
    assert.equal(normalChat.projectId, null);

    const engine = new Engine(store);

    // 2. Direct mode without @all uses 1 responder (no triage/debate noise), while @all runs peer-aware triage & Round 1 ensemble
    const directTriageEvents = [];
    const directMsgs = await engine.sendMessage({
      channelId: projChat.id,
      prompt: 'How is this project structured?',
      onEvent: (e) => {
        if (e.type === 'capability_triage') directTriageEvents.push(e);
      },
    });
    assert.equal(directTriageEvents.length, 0);
    assert.equal(directMsgs.length, 1);

    const triageEvents = [];
    const msgs = await engine.sendMessage({
      channelId: projChat.id,
      prompt: '@all Design and implement a high-throughput sensor buffer',
      onEvent: (e) => {
        if (e.type === 'capability_triage') triageEvents.push(e);
      },
    });
    assert.equal(triageEvents.length, 1);
    assert.deepEqual(triageEvents[0].capableBotIds.sort(), ['architect', 'coder']);
    assert.deepEqual(triageEvents[0].skippedBotIds, ['scout']);
    assert.equal(msgs.length, 5);
    assert.match(projChat.name, /^How is this project structured\?/); // Auto-titled from first message!

    // Peer roster was shown during triage
    const triageCalls = capturedPayloads.filter((p) =>
      p.messages.some((m) => m.role === 'system' && m.content.includes('Other agents also seeing this task:'))
    );
    assert.equal(triageCalls.length, 3);
    assert.ok(triageCalls.every((c) => c.messages[0].content.includes('@coder') || c.messages[0].content.includes('@architect')));

    // Round 1 second speaker must NOT see R1_INDEPENDENT_TOKEN_1 (true ensemble independence)
    const r1SecondCall = capturedPayloads.find((p) =>
      p.messages.some((m) => m.content.includes('Round 1 Independent Proposal for @coder'))
    );
    assert.ok(r1SecondCall);
    assert.equal(
      r1SecondCall.messages.some((m) => String(m.content).includes('R1_INDEPENDENT_TOKEN_1')),
      false
    );

    // 3. Direct @coder plan step fallback normalization (`title`, `task`, string step) works on Project workspace
    const planMsgs = await engine.sendMessage({
      channelId: projChat.id,
      prompt: '@coder plan step test',
    });
    assert.deepEqual(planMsgs[0].plan.steps, [
      { label: 'Inspect ALPHA_MARKER.txt', status: 'done' },
      { label: 'Confirm workspace path', status: 'in_progress' },
      { label: 'Plain string step', status: 'pending' },
    ]);

    // Normal conversation delete works cleanly
    store.deleteConversation(normalChat.id);
    assert.equal(store.state.channels.some((c) => c.id === normalChat.id), false);
  } finally {
    await new Promise((resolve) => mockLlm.close(resolve));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('workspace-aware capability triage sees game specs and RL UCB1 bandit + lesson memory adapt from rewards and feedback', async () => {
  const { base, homeDir, workspaceRoot } = makeTempDirs();
  const gameDir = path.join(base, 'wayfarer-quest');
  fs.mkdirSync(path.join(gameDir, 'docs/superpowers/specs'), { recursive: true });
  fs.writeFileSync(
    path.join(gameDir, 'docs/superpowers/specs/2026-12-08-wayfarer-quest-design.md'),
    '# Wayfarer Quest\nAction RPG game with dungeon exploration, combat mechanics, inventory, and quest progression.\n',
    'utf8'
  );

  const seenTriagePrompts = [];
  const seenTurnSystemPrompts = [];
  const mockLlm = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
    });
    req.on('end', () => {
      const parsed = JSON.parse(raw || '{}');
      const sys = parsed.messages?.find((m) => m.role === 'system')?.content || '';
      if (sys.includes('Project & Workspace Snapshot')) {
        seenTriagePrompts.push(sys);
      } else {
        seenTurnSystemPrompts.push(sys);
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (sys.includes('Project & Workspace Snapshot')) {
        const isGameDev = /Evaluate whether YOU \(@game-developer\b/i.test(sys);
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  content: JSON.stringify({
                    capable: isGameDev,
                    confidence: isGameDev ? 0.94 : 0.25,
                    reason: isGameDev ? 'Workspace contains Wayfarer Quest RPG game design spec' : 'Game specialist owns this',
                  }),
                },
              },
            ],
          })}\n\n`
        );
      } else {
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: 'Wayfarer Quest RPG core loop: implement dungeon combat state machine first.' } }],
          })}\n\n`
        );
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  await new Promise((resolve) => mockLlm.listen(0, '127.0.0.1', resolve));
  const llmPort = mockLlm.address().port;

  try {
    // 1. Recursive snapshot sees nested game spec file + heading preview
    const snap = getWorkspaceSnapshot(gameDir);
    assert.match(snap, /2026-12-08-wayfarer-quest-design\.md/);
    assert.match(snap, /Wayfarer Quest/);
    assert.equal(classifyTaskCategory('Understand this project and tell me how to complete it', snap), 'game');

    const store = new Store({ homeDir, workspaceRoot });
    const { bot: gameBot } = await installPluginFromSource(
      '# Game Developer Plugin\nSpecialist in game design, mechanics, RPG combat, shaders, Godot, and Unity.',
      store,
      { joinRooms: true }
    );
    const localMatch = evaluateBotCapabilityLocal(gameBot, 'Understand what is in this repo', [], snap);
    assert.equal(localMatch.capable, true);

    store.setApiKey('ollama', `http://127.0.0.1:${llmPort}`);
    store.setDiscoveredModels('ollama', [
      { id: 'ollama:fast-triage', rawId: 'fast-triage', provider: 'ollama', tier: 'fast', label: 'Fast', inputPer1M: 0, outputPer1M: 0, contextWindow: 32768 },
      { id: 'ollama:model-alpha', rawId: 'model-alpha', provider: 'ollama', tier: 'balanced', label: 'Alpha', inputPer1M: 0, outputPer1M: 0, contextWindow: 32768 },
      { id: 'ollama:model-beta', rawId: 'model-beta', provider: 'ollama', tier: 'balanced', label: 'Beta', inputPer1M: 0, outputPer1M: 0, contextWindow: 32768 },
    ]);

    const { channel: gameChat } = store.createProject({ name: 'wayfarer-quest', path: gameDir });
    const engine = new Engine(store);

    // 2. Triage receives Project & Workspace Snapshot -> @game-developer recognizes game and answers!
    const msgs = await engine.sendMessage({
      channelId: gameChat.id,
      prompt: '@all Understand the concept of this via seeing what is in it and tell me how to complete this',
    });
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].botId, gameBot.id);
    assert.ok(seenTriagePrompts.some((p) => p.includes('2026-12-08-wayfarer-quest-design.md')));

    // 3. RL Contextual Bandit (UCB1) shifts model preference after negative rewards on model-alpha + positive on model-beta
    store.recordLearningOutcome({ taskType: 'game', modelId: 'ollama:model-alpha', botId: gameBot.id, reward: 0.0 });
    store.recordLearningOutcome({ taskType: 'game', modelId: 'ollama:model-alpha', botId: gameBot.id, reward: 0.1 });
    store.recordLearningOutcome({ taskType: 'game', modelId: 'ollama:model-beta', botId: gameBot.id, reward: 1.0 });
    store.recordLearningOutcome({ taskType: 'game', modelId: 'ollama:model-beta', botId: gameBot.id, reward: 0.95 });

    const rlPick = resolveRoute({
      prompt: 'Build combat mechanics for this game',
      bot: gameBot,
      store,
      thread: { messages: [] },
      taskType: 'game',
    });
    assert.equal(rlPick.model.id, 'ollama:model-beta');
    assert.ok(rlPick.reasons.some((r) => r.includes('RL UCB1 (game)')));

    // 4. Positive 👍 feedback stores a workspace lesson that is injected into future turns
    const fb = store.recordMessageFeedback(msgs[0].id, 1);
    assert.equal(fb.message.userFeedback, 1);
    assert.ok(store.getLearningSummary().lessonsCount >= 1);

    seenTurnSystemPrompts.length = 0;
    await engine.sendMessage({
      channelId: gameChat.id,
      prompt: `@${gameBot.handle} implement the next combat step`,
    });
    assert.ok(seenTurnSystemPrompts.some((s) => s.includes('Learned Workspace Memory')));
    assert.ok(seenTurnSystemPrompts.some((s) => s.includes('Wayfarer Quest RPG core loop')));

    // 5. "@all do it" must stay at balanced (not downgrade to fast flash-lite), and duplicate tool calls halt cleanly
    assert.equal(classifyPromptTier('@all do it').tier, 'balanced');
  } finally {
    await new Promise((resolve) => mockLlm.close(resolve));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('duplicate identical tool calls stop looping and emit bot_status progress events', async () => {
  const { base, homeDir, workspaceRoot } = makeTempDirs();
  fs.writeFileSync(path.join(workspaceRoot, 'README.md'), '# Demo', 'utf8');
  let llmCalls = 0;
  const mockLlm = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      llmCalls += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const tc = {
        index: 0,
        id: `tc_${llmCalls}`,
        function: { name: 'list_files', arguments: JSON.stringify({ dir: '.' }) },
      };
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [tc] } }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  await new Promise((resolve) => mockLlm.listen(0, '127.0.0.1', resolve));
  const llmPort = mockLlm.address().port;
  try {
    const store = new Store({ homeDir, workspaceRoot });
    store.setApiKey('ollama', `http://127.0.0.1:${llmPort}`);
    store.setDiscoveredModels('ollama', [
      { id: 'ollama:loop-test', rawId: 'loop-test', provider: 'ollama', tier: 'balanced', label: 'Loop', inputPer1M: 0, outputPer1M: 0, contextWindow: 32768 },
    ]);
    const engine = new Engine(store);
    const statuses = [];
    const msgs = await engine.sendMessage({
      channelId: 'thread-coder',
      prompt: 'Inspect the repository files',
      onEvent: (e) => {
        if (e.type === 'bot_status') statuses.push(e.status);
      },
    });
    assert.equal(llmCalls, 3); // 1 real execution + 2 cached duplicate repeats -> stops cleanly instead of 20 rounds
    assert.ok(statuses.length >= 3);
    assert.match(msgs[0].content, /Completed workspace inspection/);
  } finally {
    await new Promise((resolve) => mockLlm.close(resolve));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('stalled model stream auto-switches to next healthy model after timeout and emits failover trail', async () => {
  const { base, homeDir, workspaceRoot } = makeTempDirs();
  const origGeminiBase = PROVIDERS.gemini.baseUrl;
  const hitModels = [];

  const mockGemini = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      const m = decodeURIComponent((req.url || '').split('/models/')[1]?.split(':')[0] || '');
      hitModels.push(m);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (hitModels.length === 1) {
        // First model emits one thought chunk then hangs forever
        res.write('data: {"candidates":[{"content":{"parts":[{"thought":true,"text":"thinking silently"}]}}]}\n\n');
        return;
      }
      if (hitModels.length === 2) {
        // Second model never sends any bytes at all (hard hang)
        return;
      }
      // Third model responds cleanly
      res.write('data: {"candidates":[{"content":{"parts":[{"text":"Recovered automatically on backup model."}]}}]}\n\n');
      res.end();
    });
  });

  await new Promise((resolve) => mockGemini.listen(0, '127.0.0.1', resolve));
  const gemPort = mockGemini.address().port;
  PROVIDERS.gemini.baseUrl = `http://127.0.0.1:${gemPort}`;

  try {
    const store = new Store({ homeDir, workspaceRoot });
    store.setApiKey('gemini', 'AIza-timeout-test');
    const engine = new Engine(store);
    engine.requestTimeoutMsOverride = 550;

    const failovers = [];
    const statuses = [];
    const msgs = await engine.sendMessage({
      channelId: 'thread-coder',
      prompt: 'Fix the timeout handling bug in server.js',
      onEvent: (e) => {
        if (e.type === 'route_failover') failovers.push(e);
        if (e.type === 'bot_status') statuses.push(e.status);
      },
    });

    assert.equal(hitModels.length, 3);
    assert.equal(new Set(hitModels).size, 3);
    assert.equal(failovers.length, 2);
    assert.ok(statuses.some((s) => /reasoning/i.test(s)));
    assert.ok(statuses.some((s) => /Failover/i.test(s)));
    assert.equal(msgs[0].content, 'Recovered automatically on backup model.');
  } finally {
    PROVIDERS.gemini.baseUrl = origGeminiBase;
    mockGemini.closeAllConnections?.();
    await new Promise((resolve) => mockGemini.close(resolve));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('open-source providers (Groq, Cerebras, OpenRouter :free) discover models and route into failover pool', async () => {
  const { base, homeDir, workspaceRoot } = makeTempDirs();
  const origGroqBase = PROVIDERS.groq.baseUrl;
  const mockGroq = http.createServer((req, res) => {
    if (req.url === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            { id: 'llama-3.3-70b-versatile', context_window: 131072 },
            { id: 'qwen-qwq-32b', context_window: 131072 },
            { id: 'whisper-large-v3' },
            { id: 'canopylabs/orpheus-v1-english' },
          ],
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => mockGroq.listen(0, '127.0.0.1', resolve));
  PROVIDERS.groq.baseUrl = `http://127.0.0.1:${mockGroq.address().port}`;

  try {
    assert.equal(findModel('openrouter/free')?.provider, 'openrouter');
    assert.equal(findModel('groq:llama-3.3-70b-versatile')?.provider, 'groq');
    assert.equal(findModel('nvidia:meta/llama-3.3-70b-instruct')?.provider, 'nvidia');
    assert.equal(findModel('mistral:mistral-small-latest')?.provider, 'mistral');
    assert.equal(findModel('cerebras:gpt-oss-120b')?.provider, 'cerebras');

    const store = new Store({ homeDir, workspaceRoot });
    store.setApiKey('groq', 'gsk_test_free_key');
    const verified = await verifyProvider('groq', store);
    assert.equal(verified.ok, true);
    assert.equal(verified.models.length, 2); // whisper & orpheus TTS filtered out
    assert.equal(verified.models.some((m) => /orpheus/i.test(m.id)), false);

    // Even if an old cached discovered list contained an audio/TTS model, router skips it
    store.setDiscoveredModels('groq', [
      ...verified.models,
      { id: 'groq:canopylabs/orpheus-v1-english', rawId: 'canopylabs/orpheus-v1-english', provider: 'groq', tier: 'balanced', label: 'Groq TTS', inputPer1M: 0, outputPer1M: 0, contextWindow: 8192 },
    ]);
    const candidates = selectCandidateModelsForTier('balanced', store);
    assert.ok(candidates.some((c) => c.model.id === 'groq:qwen-qwq-32b'));
    assert.ok(candidates.some((c) => c.model.id === 'groq:llama-3.3-70b-versatile'));
    assert.equal(candidates.some((c) => /orpheus/i.test(c.model.id)), false);

    // HTTP 413 TPM rate-limit error is treated as transient per-model failover (not providerWide)
    const err413 = createProviderError(
      'Groq API 413: Request too large for model on tokens per minute (TPM): Limit 8000, Requested 13377',
      413,
      'tokens per minute (TPM)'
    );
    assert.equal(err413.transient, true);
    assert.equal(err413.providerWide, false);

    // NVIDIA NIM HTTP 400 DEGRADED endpoint error is treated as transient per-model failover with long cooldown
    const errDegraded = createProviderError(
      'NVIDIA NIM API 400: {"status":400,"title":"Bad Request","detail":"Function id \'abc\': DEGRADED function cannot be invoked"}',
      400,
      'DEGRADED function cannot be invoked'
    );
    assert.equal(errDegraded.transient, true);
    assert.equal(errDegraded.providerWide, false);
    assert.equal(errDegraded.longCooldown, true);

    // NVIDIA NIM HTTP 410 Gone (end-of-life model) triggers per-model failover + 1h cooldown
    const err410 = createProviderError(
      'NVIDIA NIM API 410: {"title":"Gone","status":410,"detail":"The model \'qwen/qwen2.5-coder-32b-instruct\' has reached its end of life and is no longer available."}',
      410,
      'Gone end of life no longer available'
    );
    assert.equal(err410.transient, true);
    assert.equal(err410.providerWide, false);
    assert.equal(err410.longCooldown, true);

    // Groq HTTP 400 model_terms_required fails over per-model with longCooldown
    const errTerms = createProviderError(
      'Groq API 400: {"error":{"message":"The model \'canopylabs/orpheus-v1-english\' requires terms acceptance","code":"model_terms_required"}}',
      400,
      'requires terms acceptance model_terms_required'
    );
    assert.equal(errTerms.transient, true);
    assert.equal(errTerms.providerWide, false);
    assert.equal(errTerms.longCooldown, true);

    // Generic plugin domain words ("design", "model") must not falsely trigger LookML Architect on a game workspace
    const lookmlBot = {
      id: 'lookml-architect',
      handle: 'lookml-architect',
      name: 'LookML Architect',
      role: 'LookML modeling and design specialist',
      capabilities: ['lookml', 'looker', 'explores', 'design', 'model'],
      domainOnly: true,
    };
    const unrelated = evaluateBotCapabilityLocal(
      lookmlBot,
      'Understand the concept of this project',
      [],
      'docs/superpowers/specs/2026-12-08-wayfarer-quest-design.md — Wayfarer Quest Action RPG'
    );
    assert.equal(unrelated.capable, false);
  } finally {
    PROVIDERS.groq.baseUrl = origGroqBase;
    mockGroq.closeAllConnections?.();
    await new Promise((resolve) => mockGroq.close(resolve));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('runSingleBotTurn executes clean tools-disabled synthesis when tool rounds leave empty content', async () => {
  const { base, homeDir, workspaceRoot } = makeTempDirs();
  fs.writeFileSync(path.join(workspaceRoot, 'README.md'), '# Wayfarer Quest\nTurn-based RPG.\n', 'utf8');

  let chatCallIndex = 0;
  let sawSynthPrompt = false;
  const mockOllama = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString('utf8');

    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'test-coder:latest' }] }));
      return;
    }

    if (req.url === '/v1/chat/completions') {
      const payload = JSON.parse(bodyText);
      chatCallIndex += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const sendSse = (delta, usage = { prompt_tokens: 10, completion_tokens: 5 }) => {
        res.write(`data: ${JSON.stringify({ choices: [{ delta }], usage })}\n\n`);
        res.end('data: [DONE]\n\n');
      };
      if (chatCallIndex === 1) {
        // Round 1: invokes list_files tool
        sendSse({
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              index: 0,
              id: 'tc_1',
              type: 'function',
              function: { name: 'list_files', arguments: '{}' },
            },
          ],
        });
        return;
      }
      if (chatCallIndex === 2) {
        // Round 2 (Final capped step): returns empty content unexpectedly
        sendSse({ role: 'assistant', content: '' }, { prompt_tokens: 12, completion_tokens: 0 });
        return;
      }
      // Call 3: Forced synthesis turn with tools disabled and explicit trailing user instruction
      const lastMsg = payload.messages?.[payload.messages.length - 1];
      sawSynthPrompt = lastMsg?.role === 'user' && /Summarize your concrete answer in 2–5 crisp lines/i.test(lastMsg?.content || '');
      assert.equal(payload.tools, undefined);
      sendSse({ role: 'assistant', content: 'Synthesized Wayfarer Quest RPG overview.' }, { prompt_tokens: 15, completion_tokens: 8 });
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => mockOllama.listen(0, '127.0.0.1', resolve));
  const mockPort = mockOllama.address().port;

  try {
    const store = new Store({ homeDir, workspaceRoot });
    store.setApiKey('ollama', `http://127.0.0.1:${mockPort}`);
    store.setDiscoveredModels('ollama', [
      { id: 'ollama:test-coder:latest', rawId: 'test-coder:latest', provider: 'ollama', tier: 'balanced', label: 'Test Coder', inputPer1M: 0, outputPer1M: 0, contextWindow: 32768 },
    ]);
    const engine = new Engine(store);
    const coder = store.getBot('coder');
    const channel = store.getChannel('thread-coder');
    const thread = store.getThread('thread-coder');

    const { message: msg } = await engine.runSingleBotTurn({
      channel,
      thread,
      bot: coder,
      prompt: 'Inspect the codebase architecture',
      maxToolRounds: 2,
    });

    assert.equal(sawSynthPrompt, true);
    assert.equal(msg.content, 'Synthesized Wayfarer Quest RPG overview.');
    assert.equal(msg.toolTrace.length, 1);
  } finally {
    mockOllama.closeAllConnections?.();
    await new Promise((resolve) => mockOllama.close(resolve));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('invokeWithFailover aborts repetitive </read_file> token loop and fails over to healthy model', async () => {
  const { base, homeDir, workspaceRoot } = makeTempDirs();
  const attemptedModels = [];

  const mockOllama = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString('utf8');

    if (req.url === '/v1/chat/completions') {
      const payload = JSON.parse(bodyText);
      attemptedModels.push(payload.model);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });

      if (attemptedModels.length === 1) {
        for (let i = 0; i < 15; i += 1) {
          if (res.writableEnded || res.destroyed) break;
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { role: 'assistant', content: '</read_file>\n' } }] })}\n\n`);
        }
        if (!res.writableEnded) res.end('data: [DONE]\n\n');
        return;
      }

      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { role: 'assistant', content: 'Clean answer from fallback model.' } }], usage: { prompt_tokens: 10, completion_tokens: 6 } })}\n\n`
      );
      res.end('data: [DONE]\n\n');
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => mockOllama.listen(0, '127.0.0.1', resolve));
  const mockPort = mockOllama.address().port;

  try {
    const store = new Store({ homeDir, workspaceRoot });
    store.setApiKey('ollama', `http://127.0.0.1:${mockPort}`);
    store.setDiscoveredModels('ollama', [
      { id: 'ollama:looping-model:latest', rawId: 'looping-model:latest', provider: 'ollama', tier: 'balanced', label: 'Loop', inputPer1M: 0, outputPer1M: 0, contextWindow: 32768 },
      { id: 'ollama:healthy-model:latest', rawId: 'healthy-model:latest', provider: 'ollama', tier: 'balanced', label: 'Healthy', inputPer1M: 0, outputPer1M: 0, contextWindow: 32768 },
    ]);
    const engine = new Engine(store);
    const coder = store.getBot('coder');
    const channel = store.getChannel('thread-coder');
    const thread = store.getThread('thread-coder');

    const failovers = [];
    const { message: msg } = await engine.runSingleBotTurn({
      channel,
      thread,
      bot: coder,
      turnPrompt: 'Fix the architecture bug in src/server.js',
      maxToolRounds: 0,
      onEvent: (evt) => {
        if (evt.type === 'route_failover') failovers.push(evt);
      },
    });

    assert.equal(attemptedModels.length, 2);
    assert.notEqual(attemptedModels[0], attemptedModels[1]);
    assert.equal(failovers.length >= 1, true);
    assert.equal(msg.content, 'Clean answer from fallback model.');
    assert.equal(msg.route.modelId, `ollama:${attemptedModels[1]}`);
  } finally {
    mockOllama.closeAllConnections?.();
    await new Promise((resolve) => mockOllama.close(resolve));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('plugin importer installs every .git link when given a batch of repository URLs', async () => {
  const { base, homeDir, workspaceRoot } = makeTempDirs();
  const clonedUrls = [];
  const repoFixtures = {
    'https://github.com/example/unity-shader-kit.git': '# Unity Shader Kit\nHLSL compute shaders, URP render features, and custom VFX pipelines for Unity.\n',
    'https://github.com/example/blender-rig-tools.git': '# Blender Rig Tools\nPython addon for armature rigging, FBX game export, and skeletal animations in Blender.\n',
    'https://github.com/example/postgres-perf-audit.git': '# Postgres Perf Audit\nPostgreSQL query planner analysis, index tuning, and EXPLAIN BUFFERS diagnostics.\n',
  };

  try {
    const store = new Store({ homeDir, workspaceRoot });
    const engine = new Engine(store);
    const msgs = await engine.sendMessage({
      channelId: 'channel-plugin-importer',
      prompt: [
        'Please install all of these:',
        'https://github.com/example/unity-shader-kit.git',
        'https://github.com/example/blender-rig-tools.git',
        'https://github.com/example/postgres-perf-audit.git',
      ].join('\n'),
      pluginDeps: {
        cloneFn: async (cloneUrl, targetDir) => {
          clonedUrls.push(cloneUrl);
          fs.writeFileSync(path.join(targetDir, 'README.md'), repoFixtures[cloneUrl] || '', 'utf8');
        },
      },
    });

    assert.equal(clonedUrls.length, 3);
    assert.equal(store.state.plugins.length, 3);
    assert.match(msgs[0].content, /Imported 3 Plugins/);
    assert.equal(store.state.channels.some((c) => c.id.startsWith('thread-') && c.name.includes('Unity')), true);
    assert.equal(store.state.channels.some((c) => c.id.startsWith('thread-') && c.name.includes('Blender')), true);
    assert.equal(store.state.channels.some((c) => c.id.startsWith('thread-') && c.name.includes('Postgres')), true);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('plugin importer installs mixed .git and named non-.git plugin bundles with behavior/agent classification', async () => {
  const { base, homeDir, workspaceRoot } = makeTempDirs();
  const repoFixtures = {
    'https://github.com/Graphify-Labs/graphify.git': '# Graphify\nKnowledge graph and project mind map architecture builder.\n',
    'https://github.com/DietrichGebert/ponytail.git': '# Ponytail\nLazy senior dev mode to reduce token usage and enforce smallest complete change.\n',
  };

  try {
    const store = new Store({ homeDir, workspaceRoot });
    const engine = new Engine(store);
    const msgs = await engine.sendMessage({
      channelId: 'channel-plugin-importer',
      prompt: [
        'graphify (0.9.121) - https://github.com/Graphify-Labs/graphify.git',
        'ponytail (1.0.0) - https://github.com/DietrichGebert/ponytail.git',
        'design-combo (1.0.0) - Composite 5-skill design bundle (no .git URL in bundle)',
        'gcalendar (0.0.10) - Google Workspace prebuilt binary (no .git URL in bundle)',
        'unslop (1.0.0) - https://github.com/heydamir/unslop.git',
      ].join('\n'),
      pluginDeps: {
        cloneFn: async (cloneUrl, targetDir) => {
          if (cloneUrl.includes('unslop')) {
            throw new Error('offline mirror');
          }
          fs.writeFileSync(path.join(targetDir, 'README.md'), repoFixtures[cloneUrl] || '', 'utf8');
        },
      },
    });

    assert.equal(store.state.plugins.length, 5);
    assert.match(msgs[0].content, /Imported 5 Plugins/);
    const ponytailPlugin = store.state.plugins.find((p) => /ponytail/i.test(p.name));
    const unslopPlugin = store.state.plugins.find((p) => /unslop/i.test(p.name));
    const graphifyPlugin = store.state.plugins.find((p) => /graphify/i.test(p.name));
    const gcalPlugin = store.state.plugins.find((p) => /gcalendar/i.test(p.name));
    assert.equal(ponytailPlugin?.pluginType, 'behavior');
    assert.equal(unslopPlugin?.pluginType, 'behavior');
    assert.equal(graphifyPlugin?.pluginType, 'agent');
    assert.equal(Boolean(gcalPlugin), true);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('debate mode automatically executes consensus edits via write-capable agent instead of only pasting code', async () => {
  const { base, homeDir, workspaceRoot } = makeTempDirs();
  let writeDone = false;

  const mockOllama = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');

    if (req.url === '/v1/chat/completions') {
      const sys = body.messages?.find((m) => m.role === 'system')?.content || '';
      const last = body.messages?.[body.messages.length - 1];
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });

      if (sys.includes('Apply the Round 3 consensus') || (!sys.includes('Round 1') && !sys.includes('Round 2') && last?.role === 'user' && /Apply the Round 3 consensus/i.test(last?.content || ''))) {
        if (!writeDone && Array.isArray(body.tools) && body.tools.some((t) => t.function?.name === 'write_file')) {
          writeDone = true;
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    role: 'assistant',
                    content: '',
                    tool_calls: [
                      {
                        index: 0,
                        id: 'tc_write_1',
                        type: 'function',
                        function: {
                          name: 'write_file',
                          arguments: JSON.stringify({ path: 'hello.txt', content: 'applied directly\n' }),
                        },
                      },
                    ],
                  },
                },
              ],
            })}\n\n`
          );
          res.end('data: [DONE]\n\n');
          return;
        }
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { role: 'assistant', content: 'Applied hello.txt directly.' } }] })}\n\n`
        );
        res.end('data: [DONE]\n\n');
        return;
      }

      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { role: 'assistant', content: 'Consensus position reached.' } }] })}\n\n`
      );
      res.end('data: [DONE]\n\n');
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => mockOllama.listen(0, '127.0.0.1', resolve));
  const port = mockOllama.address().port;

  try {
    const store = new Store({ homeDir, workspaceRoot });
    store.setApiKey('ollama', `http://127.0.0.1:${port}`);
    store.setDiscoveredModels('ollama', [
      { id: 'ollama:test-exec:latest', rawId: 'test-exec:latest', provider: 'ollama', tier: 'balanced', label: 'Exec', inputPer1M: 0, outputPer1M: 0, contextWindow: 32768 },
    ]);
    const engine = new Engine(store);
    const msgs = await engine.sendMessage({
      channelId: 'room-core',
      prompt: 'Complete this project by creating hello.txt',
      mode: 'debate',
      requestApproval: async () => 'always',
    });

    assert.equal(writeDone, true);
    assert.equal(fs.readFileSync(path.join(workspaceRoot, 'hello.txt'), 'utf8'), 'applied directly\n');
    assert.ok(msgs.some((m) => m.botId === 'coder' && m.delegatedBy === 'architect'));
  } finally {
    mockOllama.closeAllConnections?.();
    await new Promise((resolve) => mockOllama.close(resolve));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('normal conversations use 1 best-performing model without co-working and behavior plugins like ponytail apply rules without creating an agent', async () => {
  const { base, homeDir, workspaceRoot } = makeTempDirs();
  try {
    const store = new Store({ homeDir, workspaceRoot });
    const initialBotCount = store.state.bots.length;

    const behaviorRes = await installPluginFromSource(
      'Name: Ponytail\nDescription: Token-saving lazy senior dev mode that minimizes code and skips unrequested abstractions.\nRule: Write minimum code, skip boilerplate, end reply with 1-2 lines on what was skipped.',
      store,
      { joinRooms: true }
    );
    assert.equal(behaviorRes.plugin.pluginType, 'behavior');
    assert.equal(behaviorRes.bot, null);
    assert.equal(store.state.bots.length, initialBotCount);
    assert.ok(behaviorRes.plugin.behaviorRules.length > 0);

    const normalChat = store.createConversation({ name: 'Research Q&A', projectId: null });
    const engine = new Engine(store);
    const events = [];
    const msgs = await engine.sendMessage({
      channelId: normalChat.id,
      prompt: 'Research and compare consensus algorithms for distributed KV stores',
      onEvent: (e) => events.push(e.type),
    });

    assert.equal(msgs.length, 1);
    assert.equal(events.includes('capability_triage'), false);
    assert.equal(events.includes('debate_phase'), false);

    // Removing behavior plugin cleans up without deleting any built-in agent
    store.removePlugin(behaviorRes.plugin.id);
    assert.equal(store.state.plugins.length, 0);
    assert.equal(store.state.bots.length, initialBotCount);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('Claude Code features: project memory (/init, CLAUDE.md), slash commands, permission modes, hooks, MCP, and checkpoints', async () => {
  const { base, homeDir, workspaceRoot } = makeTempDirs();
  try {
    const store = new Store({ homeDir, workspaceRoot });
    const engine = new Engine(store);
    const chId = 'thread-coder';

    const initMsgs = await engine.sendMessage({ channelId: chId, prompt: '/init' });
    assert.match(initMsgs[0].content, /Created `KESTREL\.md`/);
    assert.ok(fs.existsSync(path.join(workspaceRoot, 'KESTREL.md')));

    const permMsgs = await engine.sendMessage({ channelId: chId, prompt: '/permissions plan_only' });
    assert.match(permMsgs[0].content, /plan_only/);
    assert.equal(engine.permissionMode, 'plan_only');

    const effortMsgs = await engine.sendMessage({ channelId: chId, prompt: '/effort high' });
    assert.match(effortMsgs[0].content, /high/);
    assert.equal(engine.effort, 'high');

    const costMsgs = await engine.sendMessage({ channelId: chId, prompt: '/cost' });
    assert.match(costMsgs[0].content, /tokens/);

    const mcpMsgs = await engine.sendMessage({ channelId: chId, prompt: '/mcp' });
    assert.match(mcpMsgs[0].content, /MCP servers/);

    const { runLifecycleHooks } = await import('../src/core/claude_features.js');
    fs.mkdirSync(path.join(workspaceRoot, '.kestrel'), { recursive: true });
    fs.writeFileSync(
      path.join(workspaceRoot, '.kestrel', 'hooks.json'),
      JSON.stringify({ PreToolUse: [{ matcher: 'write_file', command: 'echo blocked >&2 && exit 2' }] }),
      'utf8'
    );
    const hookRes = await runLifecycleHooks('PreToolUse', { workspaceRoot, toolName: 'write_file', trusted: true });
    assert.equal(hookRes.blocked, true);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('TOOL_DEFINITIONS array schemas always define items for Gemini function_declarations', async () => {
  const { TOOL_DEFINITIONS } = await import('../src/core/tools.js');
  const checkSchema = (schema, pathLabel) => {
    if (!schema || typeof schema !== 'object') return;
    if (schema.type === 'array') {
      assert.ok(schema.items && typeof schema.items === 'object', `Missing items on ${pathLabel}`);
      checkSchema(schema.items, `${pathLabel}.items`);
    }
    if (schema.properties && typeof schema.properties === 'object') {
      for (const [k, v] of Object.entries(schema.properties)) {
        checkSchema(v, `${pathLabel}.${k}`);
      }
    }
  };
  for (const tool of TOOL_DEFINITIONS) {
    checkSchema(tool.parameters, tool.name);
  }
});

test('text-only OpenAI-compatible models flatten image attachments to string and 400 content-string errors fail over', async () => {
  const { createProviderError, invokeModel } = await import('../src/core/providers.js');
  const err = createProviderError(
    'Groq API 400: {"error":{"message":"messages[4].content must be a string","type":"invalid_request_error"}}',
    400,
    '{"error":{"message":"messages[4].content must be a string"}}'
  );
  assert.equal(err.transient, true);
  assert.equal(err.longCooldown, true);

  const { base, homeDir, workspaceRoot } = makeTempDirs();
  const originalFetch = globalThis.fetch;
  let capturedBody = null;
  try {
    globalThis.fetch = async (_url, opts) => {
      capturedBody = JSON.parse(opts.body);
      return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    };
    const store = new Store({ homeDir, workspaceRoot });
    store.setApiKey('groq', 'gsk_test_1234567890');
    const res = await invokeModel({
      store,
      bot: { name: 'Coder' },
      route: {
        mode: 'tier',
        tier: 'frontier',
        model: { id: 'groq:openai/gpt-oss-120b', provider: 'groq', tier: 'frontier' },
        simulated: false,
        reasons: [],
      },
      systemPrompt: 'sys',
      summary: '',
      messages: [
        {
          role: 'user',
          content: 'Check this screenshot',
          attachments: [{ name: 'image.png', mimeType: 'image/png', data: 'AAAA' }],
        },
      ],
      tools: [],
    });
    assert.equal(res.content, 'ok');
    const userMsg = capturedBody.messages.find((m) => m.role === 'user');
    assert.equal(typeof userMsg.content, 'string');
    assert.match(userMsg.content, /\[Attached image: image\.png\]/);
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('chat-driven temporary agent (/temp or natural phrase) executes task and auto-deletes afterward', async () => {
  const { base, homeDir, workspaceRoot } = makeTempDirs();
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      if (String(url).includes('/chat/completions')) {
        return new Response(
          'data: ' + JSON.stringify({ choices: [{ delta: { content: 'Temporary task completed.' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n',
          { status: 200, headers: { 'content-type': 'text/event-stream' } }
        );
      }
      return new Response('{}', { status: 404 });
    };

    const store = new Store({ homeDir, workspaceRoot });
    store.setApiKey('groq', 'gsk_temp_agent_test_123456');
    const initialBotCount = store.state.bots.length;
    const engine = new Engine(store);
    const statuses = [];

    const msgs = await engine.sendMessage({
      channelId: 'thread-coder',
      prompt: 'use a temporary agent to audit README.md',
      onEvent: (e) => {
        if (e.type === 'bot_status') statuses.push(e.status);
      },
    });

    assert.equal(msgs[0].content, 'Temporary task completed.');
    assert.ok(statuses.some((s) => /Spawned temporary agent @temp-/.test(s)));
    assert.equal(store.state.bots.length, initialBotCount);
    assert.equal(store.state.bots.some((b) => String(b.handle || '').startsWith('temp-')), false);
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('context budget caps oversized newest message and deterministicSummary preserves decisions and paths', () => {
  const oversized = 'A'.repeat(50000);
  const ctx = buildContextMessages({ messages: [{ role: 'user', content: oversized }], summary: '' }, { maxChars: 24000 });
  assert.equal(ctx.messages.length, 1);
  assert.ok(ctx.messages[0].content.length <= 24000, `Expected <=24000, got ${ctx.messages[0].content.length}`);
  assert.match(ctx.messages[0].content, /\[truncated\]$/);

  const summary = deterministicSummary([
    { role: 'user', content: 'We decided to keep SQLite mirror in src/core/store.js. Still need to fix src/web/app.js.' },
  ]);
  assert.match(summary, /Decisions & Constraints:/);
  assert.match(summary, /Files Referenced:.*src\/core\/store\.js/);
  assert.match(summary, /Open Tasks:/);
});

test('multi-select domains persist and sandbox simulation isolates edits until 1-click apply', async () => {
  const { base, homeDir, workspaceRoot } = makeTempDirs();
  try {
    fs.writeFileSync(path.join(workspaceRoot, 'package.json'), JSON.stringify({ name: 'sim-app', scripts: { test: 'node -e "process.exit(0)"' } }), 'utf8');
    fs.writeFileSync(path.join(workspaceRoot, 'hello.txt'), 'before', 'utf8');
    const store = new Store({ homeDir, workspaceRoot });
    assert.equal(store.state.domainsSelected, false);
    const saved = store.setDomains(['coding', 'electronics', 'unknown']);
    assert.deepEqual(saved, ['coding', 'electronics']);
    assert.equal(store.state.domainsSelected, true);

    const fakeEngine = {
      constructor: class {
        constructor(simStore) {
          this.simStore = simStore;
        }
        async sendMessage() {
          fs.writeFileSync(path.join(this.simStore.getChannelWorkspaceRoot(), 'hello.txt'), 'after-sim', 'utf8');
          return [{ content: 'Updated hello.txt in sandbox.' }];
        }
      },
    };
    const sim = await runSimulation({ store, engine: fakeEngine, channelId: 'thread-coder', prompt: 'update hello.txt' });
    assert.equal(sim.testResult.ok, true);
    assert.equal(sim.changes.length, 1);
    assert.equal(sim.changes[0].relPath, 'hello.txt');
    // Real workspace is untouched before applySimulation
    assert.equal(fs.readFileSync(path.join(workspaceRoot, 'hello.txt'), 'utf8'), 'before');

    // Editing after simulation must block Apply to protect newer work
    fs.writeFileSync(path.join(workspaceRoot, 'hello.txt'), 'newer-user-edit', 'utf8');
    assert.throws(() => applySimulation(sim.simId), /Workspace changed after simulation/);
    assert.equal(fs.readFileSync(path.join(workspaceRoot, 'hello.txt'), 'utf8'), 'newer-user-edit');

    const applied = applySimulation(sim.simId, { force: true });
    assert.deepEqual(applied.appliedFiles, ['hello.txt']);
    assert.equal(fs.readFileSync(path.join(workspaceRoot, 'hello.txt'), 'utf8'), 'after-sim');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('circuit lab applies real-time commands and saves circuit.json + sketch.ino safely', () => {
  const { base, workspaceRoot } = makeTempDirs();
  try {
    const initial = createDefaultCircuit();
    const { circuit, summary } = applyCircuitCommandLocal(initial, 'Add a push button and buzzer and blink green LED when temp > 32C');
    assert.ok(circuit.parts.some((p) => p.type === 'button'));
    assert.ok(circuit.parts.some((p) => p.type === 'buzzer'));
    const led = circuit.parts.find((p) => p.type === 'led');
    assert.equal(led.color, '#7fb069');
    assert.ok(circuit.rules.some((r) => r.threshold === 32));
    assert.ok(circuit.firmware.includes('pinMode(') && circuit.firmware.includes('digitalWrite('));
    assert.ok(summary.length > 0);

    const belowRes = applyCircuitCommandLocal(initial, 'Blink LED when temp is below 20C');
    assert.ok(belowRes.circuit.rules.some((r) => r.op === '<' && r.threshold === 20));
    const afterUnknownRemove = applyCircuitCommandLocal(belowRes.circuit, 'Remove the resistor');
    assert.equal(afterUnknownRemove.circuit.parts.length, belowRes.circuit.parts.length);

    const saved = saveCircuitToWorkspace(workspaceRoot, circuit);
    assert.deepEqual(saved.files, ['circuit.json', 'sketch.ino']);
    assert.equal(fs.existsSync(path.join(workspaceRoot, 'circuit.json')), true);
    assert.equal(fs.existsSync(path.join(workspaceRoot, 'sketch.ino')), true);

    const secondSave = saveCircuitToWorkspace(workspaceRoot, circuit);
    assert.equal(secondSave.needsConfirm, true);
    const forcedSave = saveCircuitToWorkspace(workspaceRoot, circuit, { overwrite: true });
    assert.equal(forcedSave.ok, true);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('firmware interpreter runs sketch.ino, wiring checker detects conflicts, and templates build BOM', () => {
  const tpl = getCircuitTemplate('temperature-alarm');
  assert.equal(tpl.board, 'Arduino Uno');
  const temp = tpl.parts.find((p) => p.type === 'temp');
  const led = tpl.parts.find((p) => p.type === 'led');
  assert.ok(temp && led);

  temp.value = 35;
  const tickHigh = evaluateFirmwareTick(tpl, { blinkPhase: true });
  assert.equal(tickHigh.mode, 'firmware');
  assert.equal(led.active, true);

  temp.value = 22;
  evaluateFirmwareTick(tpl, { blinkPhase: true });
  assert.equal(led.active, false);

  const guide = buildPartsAndWiringGuide(tpl);
  assert.ok(guide.bom.length >= 3 && guide.steps.length >= 2);

  // Templates start clean with 0 errors and 0 warnings
  const cleanCheck = checkCircuitWiring(tpl);
  assert.equal(cleanCheck.ok, true);
  assert.equal(cleanCheck.warnings.length, 0);

  // Pin conflict + missing resistor detection
  led.pin = temp.pin;
  led.resistor = 'None';
  const check = checkCircuitWiring(tpl);
  assert.equal(check.ok, false);
  assert.ok(check.errors.some((e) => /Pin conflict/i.test(e.message)));
  assert.ok(check.warnings.some((w) => /resistor/i.test(w.message)));
  assert.ok(check.estimatedMa >= 45);
});

test('LED resistor calculator and Network Lab connectivity simulator work accurately', () => {
  const res5v = calculateLedResistor(5, 2.0, 15);
  assert.equal(res5v.exactOhms, 200);
  assert.equal(res5v.standardOhms, 220);

  const lan = getCircuitTemplate('office-lan');
  assert.ok(lan.parts.some((p) => p.type === 'router'));
  assert.ok(lan.parts.some((p) => p.type === 'switch'));
  const okPing = simulateNetworkConnectivity(lan);
  assert.equal(okPing.ok, true);
  assert.ok(okPing.hops.length >= 2);
  assert.ok(okPing.logs.some((l) => /PING/i.test(l)));

  // Duplicate IP conflict should fail connectivity check
  lan.parts.find((p) => p.type === 'pc').ip = '192.168.10.10';
  const badPing = simulateNetworkConnectivity(lan);
  assert.equal(badPing.ok, false);
  assert.ok(badPing.logs.some((l) => /IP CONFLICT/i.test(l)));
});
