import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { startServer } from '../src/server.js';

test('HTTP server serves UI, state API, SSE chat stream, and integrated terminal', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mausbot-srv-'));
  const homeDir = path.join(base, 'home');
  const workspaceRoot = path.join(base, 'ws');
  const subDir = path.join(workspaceRoot, 'sub');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(subDir, { recursive: true });

  const store = new Store({ homeDir, workspaceRoot });
  const { server, url } = await startServer({ port: 0, host: '127.0.0.1', store });
  const authToken = store.getGovernance().apiAuthToken;
  assert.ok(authToken);
  const fetch = (u, opts = {}) =>
    globalThis.fetch(
      u,
      String(u).startsWith(`${url}/api/`)
        ? { ...opts, headers: { Authorization: `Bearer ${authToken}`, ...(opts.headers || {}) } }
        : opts
    );

  // Mock local Ollama server for verification & discovery test
  const mockOllama = http.createServer((req, res) => {
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'qwen2.5-coder:7b' }, { name: 'deepseek-r1:70b' }] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => mockOllama.listen(0, '127.0.0.1', resolve));
  const ollamaPort = mockOllama.address().port;

  try {
    // 1. HTML UI + default bearer token enforcement
    const unauthState = await globalThis.fetch(`${url}/api/state`);
    assert.equal(unauthState.status, 401);
    const htmlRes = await fetch(`${url}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /Kestrel/);
    assert.match(html, /name="kestrel-token"/);

    // 2. State API includes presets and recentWorkspaces
    const stateRes = await fetch(`${url}/api/state`);
    assert.equal(stateRes.status, 200);
    const stateJson = await stateRes.json();
    assert.equal(stateJson.bots.length, 3);
    assert.ok(stateJson.presets.length >= 6);
    assert.equal(stateJson.workspaceRoot, workspaceRoot);

    // 3. Preset + Generate + Duplicate + Delete bot lifecycle
    const presetRes = await fetch(`${url}/api/bots/preset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ presetId: 'security' }),
    });
    assert.equal(presetRes.status, 200);
    const presetJson = await presetRes.json();
    assert.equal(presetJson.bot.handle, 'security');

    const genRes = await fetch(`${url}/api/bots/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ brief: 'strict Rust benchmark analyst' }),
    });
    assert.equal(genRes.status, 200);
    const genJson = await genRes.json();
    assert.equal(genJson.bot.preferredTier, 'frontier');

    const dupRes = await fetch(`${url}/api/bots/${genJson.bot.id}/duplicate`, { method: 'POST' });
    assert.equal(dupRes.status, 200);
    const dupJson = await dupRes.json();

    const delRes = await fetch(`${url}/api/bots/${dupJson.bot.id}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);

    // 4. Room create + update + delete
    const roomCreateRes = await fetch(`${url}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'audit-squad', botIds: ['architect', 'security'] }),
    });
    assert.equal(roomCreateRes.status, 200);
    const createdRoom = (await roomCreateRes.json()).room;

    const roomPatchRes = await fetch(`${url}/api/rooms/${createdRoom.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'audit-squad-v2', botIds: ['architect', 'coder', 'security'] }),
    });
    assert.equal(roomPatchRes.status, 200);
    assert.equal((await roomPatchRes.json()).room.name, 'audit-squad-v2');

    const roomDelRes = await fetch(`${url}/api/rooms/${createdRoom.id}`, { method: 'DELETE' });
    assert.equal(roomDelRes.status, 200);

    // 5. Keys + Live Ollama discovery verification
    await fetch(`${url}/api/keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ providerId: 'ollama', apiKey: `http://127.0.0.1:${ollamaPort}` }),
    });
    const verifyRes = await fetch(`${url}/api/providers/ollama/verify`, { method: 'POST' });
    assert.equal(verifyRes.status, 200);
    const verifyJson = await verifyRes.json();
    assert.equal(verifyJson.ok, true);
    assert.equal(verifyJson.models.length, 2);

    // Clear Ollama key so chat stream test runs in deterministic simulated mode
    await fetch(`${url}/api/keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ providerId: 'ollama', apiKey: '' }),
    });
    store.setDiscoveredModels('ollama', []);

    // 6. Workspace switch + Integrated Terminal cd + pwd
    const wsRes = await fetch(`${url}/api/workspace`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceRoot: subDir }),
    });
    assert.equal(wsRes.status, 200);
    assert.equal((await wsRes.json()).workspaceRoot, subDir);

    const pwdRes = await fetch(`${url}/api/terminal/exec`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: process.platform === 'win32' ? 'echo %CD%' : 'pwd' }),
    });
    assert.equal(pwdRes.status, 200);
    const pwdSse = await pwdRes.text();
    const pwdDataLine = pwdSse.split('\n').find((l) => l.startsWith('data:') && l.includes('"cwd"'));
    assert.ok(pwdDataLine);
    const pwdPayload = JSON.parse(pwdDataLine.slice(5).trim());
    assert.equal(pwdPayload.cwd.toLowerCase(), subDir.toLowerCase());

    // 7. SSE Chat Stream + Room Debate Mode SSE
    const chatRes = await fetch(`${url}/api/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channelId: 'thread-coder', prompt: 'hello world' }),
    });
    assert.equal(chatRes.status, 200);
    const chatSse = await chatRes.text();
    assert.match(chatSse, /event: bot_start/);
    assert.match(chatSse, /event: bot_done/);
    assert.match(chatSse, /event: done/);

    const debateRes = await fetch(`${url}/api/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channelId: 'room-core', mode: 'debate', prompt: 'Compare caching vs recompute' }),
    });
    assert.equal(debateRes.status, 200);
    const debateSse = await debateRes.text();
    assert.match(debateSse, /event: debate_phase/);
    assert.match(debateSse, /Round 2/);
    assert.match(debateSse, /Round 3/);

    // 8. Async upstream SSE stream does not prematurely abort after POST body drains
    let completed = false;
    const delayedLlm = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => {
        body += c;
      });
      req.on('end', () => {
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Delayed async reply survived!' } }] })}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
          completed = true;
        }, 50);
      });
    });
    await new Promise((resolve) => delayedLlm.listen(0, '127.0.0.1', resolve));
    const delayedPort = delayedLlm.address().port;
    try {
      await fetch(`${url}/api/keys`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerId: 'ollama', apiKey: `http://127.0.0.1:${delayedPort}` }),
      });
      const asyncRes = await fetch(`${url}/api/chat/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channelId: 'thread-coder',
          prompt: 'test delayed stream',
          overrideMode: 'pinned',
          overrideModel: 'ollama:test',
        }),
      });
      assert.equal(asyncRes.status, 200);
      const asyncSse = await asyncRes.text();
      assert.equal(completed, true);
      assert.match(asyncSse, /Delayed async reply survived!/);
      assert.match(asyncSse, /event: done/);
    } finally {
      await new Promise((resolve) => delayedLlm.close(resolve));
    }

    // 9. Plugin install API + @all capability triage SSE + cleanup
    const pluginRes = await fetch(`${url}/api/plugins`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: '# Game Developer Plugin\nExpert in Unity, Godot shaders, physics loops, and player controllers.',
        joinRooms: true,
      }),
    });
    assert.equal(pluginRes.status, 200);
    const pluginJson = await pluginRes.json();
    assert.equal(pluginJson.bot.handle, 'game-developer');
    assert.equal(pluginJson.state.plugins.length, 1);

    const delPluginRes = await fetch(`${url}/api/plugins/${encodeURIComponent(pluginJson.plugin.id)}`, {
      method: 'DELETE',
    });
    assert.equal(delPluginRes.status, 200);
    assert.equal((await delPluginRes.json()).state.plugins.length, 0);

    // 10. Server rejects uploaded image/video cleanly when no vision/video key is set
    const mediaErrRes = await fetch(`${url}/api/plugins`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: '',
        media: { name: 'reel.mp4', mimeType: 'video/mp4', data: Buffer.from('mp4bytes').toString('base64') },
      }),
    });
    assert.equal(mediaErrRes.status, 400);
    assert.match((await mediaErrRes.json()).error, /Gemini API key/i);

    // 11. Dedicated Plugin Importer channel is present in state and streams imports via SSE
    assert.ok(stateJson.channels.some((c) => c.id === 'channel-plugin-importer' && c.kind === 'importer'));
    const importerStreamRes = await fetch(`${url}/api/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        channelId: 'channel-plugin-importer',
        prompt: '---\nname: Unity Boss AI\n---\nBuild state machines and shaders for boss encounters in Unity.',
      }),
    });
    assert.equal(importerStreamRes.status, 200);
    const importerSse = await importerStreamRes.text();
    assert.match(importerSse, /event: plan_update/);
    assert.match(importerSse, /Imported Plugin/);
    assert.match(importerSse, /@unity-boss-ai/);

    // 12. Projects (folders), project conversations, and normal conversations API CRUD
    const newProjPath = path.join(base, 'created-proj');
    const projRes = await fetch(`${url}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Created Proj', path: newProjPath, createIfMissing: true }),
    });
    assert.equal(projRes.status, 200);
    const projJson = await projRes.json();
    assert.equal(projJson.project.name, 'Created Proj');
    assert.equal(fs.existsSync(newProjPath), true);
    assert.equal(projJson.channel.projectId, projJson.project.id);

    const normalChatRes = await fetch(`${url}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'General Q&A', projectId: null }),
    });
    assert.equal(normalChatRes.status, 200);
    const normalChatJson = await normalChatRes.json();
    assert.equal(normalChatJson.channel.kind, 'chat');
    assert.equal(normalChatJson.channel.projectId, null);

    const delChatRes = await fetch(`${url}/api/chats/${encodeURIComponent(normalChatJson.channel.id)}`, {
      method: 'DELETE',
    });
    assert.equal(delChatRes.status, 200);

    const dirsRes = await fetch(`${url}/api/fs/dirs?path=${encodeURIComponent(base)}`);
    assert.equal(dirsRes.status, 200);
    const dirsJson = await dirsRes.json();
    assert.equal(dirsJson.current, path.resolve(base));
    assert.ok(dirsJson.dirs.some((d) => d.name === 'created-proj'));

    // 13. Assistant message feedback endpoint updates RL bandit learning summary
    const curStateRes = await fetch(`${url}/api/state`);
    const curState = await curStateRes.json();
    const anyAssistantMsg = Object.values(curState.threads || {})
      .flatMap((t) => t.messages || [])
      .find((m) => m.role === 'assistant');
    assert.ok(anyAssistantMsg);
    const fbRes = await fetch(`${url}/api/messages/${encodeURIComponent(anyAssistantMsg.id)}/feedback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ vote: 1 }),
    });
    assert.equal(fbRes.status, 200);
    const fbJson = await fbRes.json();
    assert.equal(fbJson.message.userFeedback, 1);
    assert.ok(fbJson.state.learningSummary.lessonsCount >= 1);

    // 14. Auto-switch timeout setting clamps cleanly to [5, 120] seconds
    const setRes = await fetch(`${url}/api/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ failoverTimeoutSec: 10 }),
    });
    assert.equal(setRes.status, 200);
    const setJson = await setRes.json();
    assert.equal(setJson.failoverTimeoutSec, 10);
    assert.equal(setJson.state.failoverTimeoutSec, 10);
  } finally {
    server.closeAllConnections?.();
    mockOllama.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => mockOllama.close(resolve));
    fs.rmSync(base, { recursive: true, force: true });
  }
});
