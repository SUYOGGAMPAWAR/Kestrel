#!/usr/bin/env node
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { exec, spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MODEL_CATALOG, PROVIDERS } from '../src/core/catalog.js';
import { Engine } from '../src/core/engine.js';
import { runEvaluationSuite } from '../src/core/eval.js';
import { generateAgentSpec } from '../src/core/factory.js';
import { installPluginFromSource } from '../src/core/plugins.js';
import { PRESET_AGENTS } from '../src/core/presets.js';
import { verifyProvider } from '../src/core/providers.js';
import { buildRagIndex, queryRagIndex } from '../src/core/rag.js';
import { Store } from '../src/core/store.js';
import { executeShellCommand } from '../src/core/tools.js';
import { startServer } from '../src/server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_SCRIPT = path.resolve(__dirname, '../src/desktop/mausbot_app.py');
const CLI_SCRIPT = path.resolve(__dirname, './mausbot.js');

const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  green: '\x1b[32m',
  cyan: '\x1b[36m',
  amber: '\x1b[33m',
  red: '\x1b[31m',
  slate: '\x1b[90m',
};

function openBrowser(url) {
  const cmd =
    process.platform === 'darwin'
      ? `open "${url}"`
      : process.platform === 'win32'
        ? `start "" "${url}"`
        : `xdg-open "${url}" >/dev/null 2>&1 || true`;
  exec(cmd);
}

function getLanUrls(port) {
  const urls = [];
  const ifaces = os.networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    for (const addr of entries || []) {
      if (addr.family === 'IPv4' && !addr.internal) {
        urls.push(`http://${addr.address}:${port}`);
      }
    }
  }
  return [...new Set(urls)];
}

function openStandaloneAppWindow(url) {
  if (process.platform === 'win32') {
    const cmd = `start "" msedge --app="${url}" 2>nul || start "" chrome --app="${url}" 2>nul || start "" "${url}"`;
    exec(cmd);
    return;
  }
  if (process.platform === 'darwin') {
    const cmd = `open -na "Google Chrome" --args --app="${url}" 2>/dev/null || open -na "Microsoft Edge" --args --app="${url}" 2>/dev/null || open "${url}"`;
    exec(cmd);
    return;
  }
  const cmd = `google-chrome --app="${url}" >/dev/null 2>&1 || chromium --app="${url}" >/dev/null 2>&1 || xdg-open "${url}" >/dev/null 2>&1 || true`;
  exec(cmd);
}

function printBanner(store, routeOverride) {
  const ch = store.getChannel(store.state.activeChannelId);
  const providers = store.getConfiguredProviders();
  const activeProviders = Object.entries(providers)
    .filter(([, v]) => v.configured)
    .map(([k]) => k);

  console.log('');
  console.log(`${C.bold}${C.amber}Kestrel${C.reset} ${C.dim}— High-Accuracy Multi-Agent CLI${C.reset}`);
  console.log(
    `${C.slate}Workspace:${C.reset} ${store.state.workspaceRoot}  ${C.slate}|  Channel:${C.reset} ${C.cyan}${ch?.kind === 'room' ? `#${ch.name}` : `@${ch?.name}`}${C.reset}  ${C.slate}|  Route:${C.reset} ${routeOverride || 'auto'}`
  );
  console.log(
    `${C.slate}Providers:${C.reset} ${activeProviders.length ? `${C.green}${activeProviders.join(', ')}${C.reset}` : `${C.amber}none configured (simulated mode — run /keys set <provider> <key>)${C.reset}`}`
  );
  console.log(`${C.dim}Type /help for commands, !<cmd> for shell, /bot preset to install specialists, or @agent in rooms.${C.reset}\n`);
}

function printHelp() {
  console.log(`
${C.bold}Commands${C.reset}
  /use <name>                   Switch to a bot or room (e.g. /use coder, /use core-team)
  /bots                         List installed agents and routing policies
  /bot preset [id]              List curated specialists or install one by id
  /bot gen <description>        Auto-generate a high-accuracy specialist from 1 sentence
  /bot new <name>               Create a custom agent interactively
  /bot clone <id>               Duplicate an existing agent
  /bot rm <id>                  Delete an agent
  /plugins                      List installed plugins and linked workers
  /plugin add <url|caption|mp4>  Install GitHub .git, caption+link, reel .mp4/.png, or path
  /plugin rm <id>               Remove a plugin and its linked worker
  /rooms                        List channels/rooms
  /room new <name> [b1,b2]      Create a multi-agent room
  /room rm <id>                 Delete a room
  /workspace <path>             Switch active workspace directory
  /mode <direct|debate>         Set room mode (debate = multi-round argue & consensus)
  /debate <topic>               Run a multi-round room debate right now
  /implement                    Hand off the latest plan/consensus in room to @coder to build
  /route <mode|model>           Override route: auto, fast, balanced, frontier, or model ID
  /models                       Show built-in + synced local models
  /keys                         Show provider connection status
  /keys set <prov> <val>        Save API key or Ollama host (~/.mausbot/keys.json)
  /keys test [prov]             Test API key connectivity or probe Ollama
  /keys rm <prov>               Remove saved key
  /compact                      Compact current thread to save input tokens
  /rag [query]                  Index approved data dirs & search RAG with citations
  /governance [mode]            Show or set privacy mode (redact_cloud|local_only|standard)
  /eval [--live]                Run automated evaluation harness (RAG, safety, privacy, cost)
  /clear                        Clear current thread history
  /exec <cmd>  or  !<cmd>       Execute shell command in workspace
  /serve [port]                 Start web server
  /exit                         Quit CLI
`);
}

async function runPrompt(engine, store, { channelId, prompt, mode = 'direct', overrideMode, overrideModel, rl }) {
  let activeBotHeader = false;

  await engine.sendMessage({
    channelId,
    prompt,
    mode,
    overrideMode,
    overrideModel,
    onEvent: (evt) => {
      if (evt.type === 'capability_triage') {
        const cap = (evt.assessments || []).filter((a) => a.capable).map((a) => `@${a.botHandle}`).join(', ');
        const ign = (evt.assessments || []).filter((a) => !a.capable).map((a) => `@${a.botHandle}`).join(', ');
        console.log(`\n${C.bold}${C.slate}Triage${C.reset} · ${C.green}responding:${C.reset} ${cap || 'none'}  ${C.dim}| ignored: ${ign || 'none'}${C.reset}`);
      } else if (evt.type === 'debate_phase') {
        console.log(`\n${C.bold}${C.amber}━━ ${evt.title} ━━${C.reset}`);
      } else if (evt.type === 'plan_update') {
        console.log(`\n${C.bold}${C.cyan}Plan · ${evt.goal}${C.reset}`);
        for (const step of evt.steps || []) {
          const mark =
            step.status === 'done'
              ? `${C.green}✓${C.reset}`
              : step.status === 'in_progress'
                ? `${C.amber}▸${C.reset}`
                : `${C.slate}○${C.reset}`;
          console.log(`  ${mark} ${step.label}`);
        }
      } else if (evt.type === 'route_failover') {
        console.log(
          `${C.amber}↻ failover:${C.reset} ${evt.fromModel.id} (${evt.reason}) → ${C.cyan}${evt.toModel.id}${C.reset}`
        );
      } else if (evt.type === 'handoff') {
        console.log(
          `\n${C.amber}↳ handoff:${C.reset} @${evt.fromBot.handle} → ${C.cyan}@${evt.toBot.handle}${C.reset} ${C.dim}(${evt.task.slice(0, 90)})${C.reset}`
        );
      } else if (evt.type === 'bot_start') {
        activeBotHeader = true;
        const simTag = evt.route.simulated ? ` ${C.amber}[SIMULATED]${C.reset}` : '';
        const via = evt.delegatedBy ? ` ${C.dim}(via @${evt.delegatedBy.handle})${C.reset}` : '';
        const rTag = evt.debateMeta ? ` ${C.dim}[${evt.debateMeta.phaseLabel}]${C.reset}` : '';
        console.log(
          `\n${C.bold}${C.cyan}${evt.bot.name}${C.reset}${via}${rTag} ${C.slate}· ${evt.route.model.id} (${evt.route.tier})${C.reset}${simTag}`
        );
      } else if (evt.type === 'bot_status') {
        if (evt.status) console.log(`${C.dim}  ${evt.status}${C.reset}`);
      } else if (evt.type === 'token') {
        process.stdout.write(evt.delta);
      } else if (evt.type === 'tool_start') {
        if (activeBotHeader) console.log('');
        console.log(`${C.amber}▸ tool:${C.reset} ${evt.toolCall.name} ${C.dim}${JSON.stringify(evt.toolCall.args)}${C.reset}`);
      } else if (evt.type === 'shell_output') {
        process.stdout.write(`${C.dim}${evt.chunk}${C.reset}`);
      } else if (evt.type === 'tool_result') {
        const badge = evt.status === 'ok' ? `${C.green}ok${C.reset}` : `${C.red}${evt.status}${C.reset}`;
        console.log(`${C.slate}  ↳ ${evt.toolCall.name}: ${badge}${C.reset}`);
      } else if (evt.type === 'bot_done') {
        const u = evt.message.usage || {};
        console.log(
          `\n${C.slate}[${u.inputTokens || 0} in / ${u.outputTokens || 0} out · $${(u.costUsd || 0).toFixed(5)} · ${evt.message.route?.latencyMs || 0}ms]${C.reset}\n`
        );
      }
    },
    requestApproval: async ({ bot, toolCall, previewDiff }) => {
      if (!rl) return 'deny';
      console.log(`\n${C.amber}${C.bold}Approval required${C.reset} (${bot.name} wants to run ${C.cyan}${toolCall.name}${C.reset}):`);
      if (previewDiff) {
        for (const diffLine of previewDiff.split('\n')) {
          if (diffLine.startsWith('+')) console.log(`${C.green}${diffLine}${C.reset}`);
          else if (diffLine.startsWith('-')) console.log(`${C.red}${diffLine}${C.reset}`);
          else console.log(`${C.dim}${diffLine}${C.reset}`);
        }
      } else {
        console.log(`${C.dim}${JSON.stringify(toolCall.args, null, 2)}${C.reset}`);
      }
      const ans = (await rl.question(`${C.amber}Approve? [y] once / [a] always this session / [N] deny: ${C.reset}`)).trim().toLowerCase();
      if (ans === 'a' || ans === 'always') return 'always';
      if (ans === 'y' || ans === 'yes') return 'once';
      return 'deny';
    },
  });
}

async function handleBotCommand(trimmed, store, rl) {
  const rest = trimmed.slice(4).trim();
  if (rest === 'preset' || rest === 'presets') {
    console.log(`\n${C.bold}Curated Specialists${C.reset} (install with ${C.cyan}/bot preset <id>${C.reset}):`);
    for (const p of PRESET_AGENTS) {
      console.log(`  ${C.cyan}${p.id.padEnd(14)}${C.reset} ${p.name} (${p.preferredTier}) — ${p.description}`);
    }
    console.log('');
    return;
  }

  if (rest.startsWith('preset ')) {
    const id = rest.slice(7).trim();
    const preset = PRESET_AGENTS.find((p) => p.id === id);
    if (!preset) {
      console.log(`${C.red}Unknown preset "${id}". Run /bot preset to see available ids.${C.reset}`);
      return;
    }
    const created = store.createBot(preset);
    store.state.activeChannelId = `thread-${created.id}`;
    store.saveState();
    console.log(`${C.green}Installed @${created.handle} (${created.name}) and switched to its workspace.${C.reset}`);
    return;
  }

  if (rest.startsWith('gen ')) {
    const brief = rest.slice(4).trim();
    const { spec, generatedBy } = await generateAgentSpec(brief, store);
    const created = store.createBot(spec);
    store.state.activeChannelId = `thread-${created.id}`;
    store.saveState();
    console.log(
      `${C.green}Generated @${created.handle}${C.reset} (${created.name}, tier=${created.preferredTier}, tools=[${created.tools.join(', ')}], via ${generatedBy}).`
    );
    return;
  }

  if (rest.startsWith('new')) {
    const nameArg = rest.slice(3).trim();
    const name = nameArg || (await rl.question('Agent name: ')).trim();
    if (!name) return;
    const role = (await rl.question('Role: ')).trim() || 'Specialist Agent';
    const tierAns = (await rl.question('Tier [fast/balanced/frontier] (balanced): ')).trim() || 'balanced';
    const tier = ['fast', 'balanced', 'frontier'].includes(tierAns) ? tierAns : 'balanced';
    const prompt = (await rl.question('System instructions: ')).trim() || `You are ${name}, ${role}.`;
    const created = store.createBot({ name, role, preferredTier: tier, systemPrompt: prompt });
    store.state.activeChannelId = `thread-${created.id}`;
    store.saveState();
    console.log(`${C.green}Created @${created.handle}.${C.reset}`);
    return;
  }

  if (rest.startsWith('clone ')) {
    const id = rest.slice(6).trim().replace(/^@/, '');
    const cloned = store.duplicateBot(id);
    store.state.activeChannelId = `thread-${cloned.id}`;
    store.saveState();
    console.log(`${C.green}Cloned @${id} -> @${cloned.handle}.${C.reset}`);
    return;
  }

  if (rest.startsWith('rm ')) {
    const id = rest.slice(3).trim().replace(/^@/, '');
    const removed = store.deleteBot(id);
    console.log(`${C.amber}Removed agent @${removed}.${C.reset}`);
    return;
  }

  console.log(`${C.red}Usage: /bot preset [id] | /bot gen <desc> | /bot new <name> | /bot clone <id> | /bot rm <id>${C.reset}`);
}

async function runCli() {
  const store = new Store();
  const engine = new Engine(store);
  let overrideMode = '';
  let overrideModel = '';
  let roomMode = 'direct';

  const rl = readline.createInterface({ input, output });
  printBanner(store, overrideMode || overrideModel || 'auto');

  try {
    while (true) {
      const ch = store.getChannel(store.state.activeChannelId);
      const label = ch?.kind === 'room' ? `#${ch.name}` : `@${ch?.name || 'coder'}`;
      let line;
      try {
        line = await rl.question(`${C.amber}kestrel${C.reset}:${C.cyan}${label}${C.reset}> `);
      } catch {
        break;
      }
      const trimmed = line.trim();
      if (!trimmed) continue;
      store.keys = store.loadKeys();
      store.state = store.loadState();

      try {
        if (trimmed === '/exit' || trimmed === '/quit') break;
        if (trimmed === '/help') {
          printHelp();
          continue;
        }

        if (trimmed === '/bots') {
          for (const b of store.state.bots) {
            console.log(`  ${C.cyan}@${b.handle}${C.reset} (${b.name}) — ${b.role} · mode=${b.routingMode} · tier=${b.preferredTier} · tools=[${b.tools.join(', ')}]`);
          }
          console.log('');
          continue;
        }

        if (trimmed.startsWith('/bot')) {
          await handleBotCommand(trimmed, store, rl);
          continue;
        }

        if (trimmed === '/plugins') {
          const plugins = store.state.plugins || [];
          if (!plugins.length) {
            console.log(`${C.dim}No plugins installed. Use /plugin add <github.git|path|text>${C.reset}\n`);
          } else {
            for (const p of plugins) {
              console.log(`  ${C.cyan}${p.id}${C.reset} (${p.name}) · domain=${p.domain} · worker=${C.green}@${p.botHandle}${C.reset} · caps=[${(p.capabilities || []).slice(0, 6).join(', ')}]`);
            }
            console.log('');
          }
          continue;
        }

        if (trimmed.startsWith('/plugin ')) {
          const rest = trimmed.slice(8).trim();
          if (rest.startsWith('add ')) {
            let src = rest.slice(4).trim();
            let joinRooms = true;
            if (src.endsWith(' --no-room')) {
              joinRooms = false;
              src = src.slice(0, -10).trim();
            }
            const { plugin, bot, recognizedBy } = await installPluginFromSource(src, store, { joinRooms });
            console.log(
              `${C.green}Installed plugin "${plugin.name}"${C.reset} (domain=${plugin.domain}, via ${recognizedBy}) → dedicated worker ${C.cyan}@${bot.handle}${C.reset} [${bot.tools.join(', ')}]${joinRooms ? ' (joined team rooms)' : ''}.`
            );
          } else if (rest.startsWith('rm ')) {
            const id = rest.slice(3).trim();
            const removed = store.removePlugin(id);
            console.log(`${C.amber}Removed plugin "${removed.name}" and linked worker @${removed.botHandle}.${C.reset}`);
          } else {
            console.log(`${C.red}Usage: /plugin add <github.git|path|text> [--no-room] | /plugin rm <id>${C.reset}`);
          }
          continue;
        }

        if (trimmed === '/rooms') {
          for (const c of store.state.channels) {
            const t = store.getThread(c.id);
            const prefix = c.kind === 'room' ? '#' : '@';
            const active = c.id === store.state.activeChannelId ? `${C.green}*${C.reset}` : ' ';
            console.log(` ${active} ${C.cyan}${prefix}${c.name}${C.reset} (${c.id}) · msgs=${t.messages.length} · $${(t.stats?.costUsd || 0).toFixed(4)}`);
          }
          console.log('');
          continue;
        }

        if (trimmed.startsWith('/room ')) {
          const rest = trimmed.slice(6).trim();
          if (rest.startsWith('new ')) {
            const parts = rest.slice(4).trim().split(/\s+/);
            const name = parts[0];
            const bots = parts[1] ? parts[1].split(',').map((s) => s.replace(/^@/, '').trim()) : store.state.bots.map((b) => b.id);
            const room = store.createRoom({ name, botIds: bots });
            console.log(`${C.green}Created room #${room.name} (${room.id}) with [${room.botIds.join(', ')}].${C.reset}`);
          } else if (rest.startsWith('rm ')) {
            const id = rest.slice(3).trim();
            store.deleteRoom(id);
            console.log(`${C.amber}Removed room ${id}.${C.reset}`);
          } else {
            console.log(`${C.red}Usage: /room new <name> [bot1,bot2] | /room rm <roomId>${C.reset}`);
          }
          continue;
        }

        if (trimmed.startsWith('/workspace ')) {
          const dir = trimmed.slice(11).trim();
          const next = store.setWorkspaceRoot(dir);
          console.log(`${C.green}Workspace switched to ${next}${C.reset}`);
          continue;
        }

        if (trimmed.startsWith('/mode ')) {
          const m = trimmed.slice(6).trim().toLowerCase();
          if (m !== 'direct' && m !== 'debate') {
            console.log(`${C.red}Usage: /mode direct | debate${C.reset}`);
          } else {
            roomMode = m;
            console.log(`${C.green}Room mode set to ${roomMode}.${C.reset}`);
          }
          continue;
        }

        if (trimmed.startsWith('/debate ')) {
          const topic = trimmed.slice(8).trim();
          if (!topic) continue;
          const active = store.getChannel(store.state.activeChannelId);
          const targetId = active?.kind === 'room' ? active.id : store.state.channels.find((c) => c.kind === 'room')?.id || active.id;
          await runPrompt(engine, store, {
            channelId: targetId,
            prompt: topic,
            mode: 'debate',
            overrideMode,
            overrideModel,
            rl,
          });
          continue;
        }

        if (trimmed === '/implement' || trimmed === '/exec-plan') {
          await runPrompt(engine, store, {
            channelId: store.state.activeChannelId,
            prompt: '@coder Implement the consensus plan/architecture above step by step in the workspace. Use update_plan, make clean edits, and verify with tests.',
            mode: 'direct',
            overrideMode,
            overrideModel,
            rl,
          });
          continue;
        }

        if (trimmed.startsWith('/use ')) {
          const target = trimmed.slice(5).trim().replace(/^[@#]/, '').toLowerCase();
          const found = store.state.channels.find(
            (c) =>
              c.id.toLowerCase() === target ||
              c.name.toLowerCase() === target ||
              c.id === `thread-${target}` ||
              (target === 'importer' && c.kind === 'importer') ||
              (target === 'plugin-importer' && c.kind === 'importer')
          );
          if (!found) {
            console.log(`${C.red}No bot or room matching "${target}". Try /rooms.${C.reset}`);
          } else {
            store.state.activeChannelId = found.id;
            store.saveState();
            console.log(`${C.green}Switched to ${found.kind === 'room' ? `#${found.name}` : `@${found.name}`}.${C.reset}`);
          }
          continue;
        }

        if (trimmed.startsWith('/route')) {
          const arg = trimmed.slice(6).trim();
          if (!arg || arg === 'auto') {
            overrideMode = '';
            overrideModel = '';
            console.log(`${C.green}Routing set to auto (smart router).${C.reset}`);
          } else if (['fast', 'balanced', 'frontier'].includes(arg)) {
            overrideMode = arg;
            overrideModel = '';
            console.log(`${C.green}Routing tier override: ${arg}.${C.reset}`);
          } else {
            overrideMode = 'pinned';
            overrideModel = arg;
            console.log(`${C.green}Pinned model override: ${arg}.${C.reset}`);
          }
          continue;
        }

        if (trimmed === '/models') {
          for (const m of [...MODEL_CATALOG, ...store.getAllModels()]) {
            console.log(`  ${C.cyan}${m.id.padEnd(40)}${C.reset} ${m.provider.padEnd(11)} ${m.tier}`);
          }
          console.log('');
          continue;
        }

        if (trimmed === '/eval' || trimmed === '/eval --live') {
          const report = await runEvaluationSuite({
            store,
            engine,
            includeLiveLlm: trimmed.includes('--live'),
          });
          console.log(`\n${C.bold}Eval Suite:${C.reset} ${report.passed}/${report.total} passed (${Math.round(report.passRate * 100)}%) in ${report.durationMs}ms`);
          for (const c of report.cases) {
            const mark = c.passed ? `${C.green}PASS${C.reset}` : `${C.red}FAIL${C.reset}`;
            console.log(`  [${mark}] ${c.id} (${c.category}, ${c.latencyMs}ms) — ${c.detail}`);
          }
          console.log('');
          continue;
        }

        if (trimmed === '/rag' || trimmed.startsWith('/rag ')) {
          const q = trimmed.slice(4).trim();
          const idx = buildRagIndex(store.getApprovedDataDirs());
          store.saveRagIndex(idx);
          if (!q) {
            console.log(`${C.green}RAG indexed ${idx.docCount} files (${idx.chunkCount} chunks) from ${idx.roots.length} approved dir(s).${C.reset}\n`);
          } else {
            const res = queryRagIndex(idx, q, { topK: 5 });
            console.log(`\n${C.bold}RAG Results (${res.results.length}/${res.totalChunks} chunks):${C.reset}`);
            for (const r of res.results) {
              console.log(`  ${C.cyan}${r.citation}${C.reset} (score ${r.score})\n  ${C.dim}${r.excerpt.slice(0, 180).replace(/\n/g, ' ')}${C.reset}`);
            }
            console.log('');
          }
          continue;
        }

        if (trimmed === '/governance' || trimmed.startsWith('/governance ')) {
          const modeArg = trimmed.slice(11).trim();
          if (modeArg) {
            const next = store.setGovernance({ privacyMode: modeArg });
            console.log(`${C.green}Governance privacyMode -> ${next.privacyMode}${C.reset}\n`);
          } else {
            const g = store.getPublicGovernance();
            console.log(`\n${C.bold}Governance:${C.reset} privacyMode=${C.cyan}${g.privacyMode}${C.reset}, approvedDirs=${g.approvedDataDirs.length}, auth=${g.hasApiAuthToken ? 'token' : 'open-local'}\n`);
          }
          continue;
        }

        if (trimmed === '/keys') {
          const provs = store.getConfiguredProviders();
          for (const [id, info] of Object.entries(provs)) {
            const status = info.configured ? `${C.green}${info.masked} (${info.source})${C.reset}` : `${C.dim}not set${C.reset}`;
            console.log(`  ${id.padEnd(11)} ${status}`);
          }
          console.log('');
          continue;
        }

        if (trimmed.startsWith('/keys set ')) {
          const parts = trimmed.slice(10).trim().split(/\s+/);
          const [prov, key] = parts;
          if (!PROVIDERS[prov] || !key) {
            console.log(`${C.red}Usage: /keys set <gemini|openai|anthropic|openrouter|ollama> <value>${C.reset}`);
          } else {
            store.setApiKey(prov, key);
            console.log(`${C.green}Saved ${prov} config to ${store.keysPath}.${C.reset}`);
          }
          continue;
        }

        if (trimmed.startsWith('/keys test')) {
          const arg = trimmed.slice(10).trim();
          const targets = arg ? [arg] : Object.keys(PROVIDERS);
          for (const prov of targets) {
            if (!PROVIDERS[prov]) {
              console.log(`${C.red}Unknown provider: ${prov}${C.reset}`);
              continue;
            }
            const res = await verifyProvider(prov, store);
            const color = res.ok ? C.green : C.amber;
            console.log(`  ${prov.padEnd(11)} ${color}${res.message}${C.reset}`);
          }
          console.log('');
          continue;
        }

        if (trimmed.startsWith('/keys rm ')) {
          const prov = trimmed.slice(9).trim();
          if (!PROVIDERS[prov]) {
            console.log(`${C.red}Unknown provider: ${prov}${C.reset}`);
          } else {
            store.setApiKey(prov, '');
            console.log(`${C.amber}Removed ${prov} config.${C.reset}`);
          }
          continue;
        }

        if (trimmed === '/compact') {
          const res = await engine.compactChannel(store.state.activeChannelId);
          console.log(
            res.compacted
              ? `${C.green}Compacted ${res.removedCount} older messages into thread summary.${C.reset}`
              : `${C.dim}${res.reason}${C.reset}`
          );
          continue;
        }

        if (trimmed === '/clear') {
          store.clearThread(store.state.activeChannelId);
          console.log(`${C.green}Cleared active thread.${C.reset}`);
          continue;
        }

        const directShell = /^(?:ollama\s+(?:pull|list|ps|run|rm|show|serve|stop)\b|nvidia-smi\b|pwd\b|ls(?:\s|$))/i.test(trimmed);
        if (trimmed.startsWith('/exec ') || trimmed.startsWith('!') || directShell) {
          const cmd = trimmed.startsWith('!') ? trimmed.slice(1).trim() : trimmed.startsWith('/exec ') ? trimmed.slice(6).trim() : trimmed;
          if (!cmd) continue;
          const result = await executeShellCommand(cmd, {
            cwd: store.state.workspaceRoot,
            onData: (_stream, chunk) => process.stdout.write(chunk),
          });
          console.log(`${C.slate}[exit ${result.exitCode} in ${result.durationMs}ms]${C.reset}`);
          continue;
        }

        if (trimmed.startsWith('/serve')) {
          const portArg = Number(trimmed.slice(6).trim()) || 4173;
          const srv = await startServer({ port: portArg, store });
          console.log(`${C.green}MausBot Server running at ${srv.url}${C.reset}`);
          openBrowser(srv.url);
          continue;
        }

        await runPrompt(engine, store, {
          channelId: store.state.activeChannelId,
          prompt: trimmed,
          mode: roomMode,
          overrideMode,
          overrideModel,
          rl,
        });
      } catch (err) {
        console.log(`${C.red}Error:${C.reset} ${err.message}`);
      }
    }
  } finally {
    rl.close();
  }
}

async function launchDesktopApp() {
  const srv = await startServer({ port: 0, host: '127.0.0.1' });

  const startBrowserAppFallback = () => {
    console.log(`${C.bold}${C.green}Kestrel App Window${C.reset} running at ${C.cyan}${srv.url}${C.reset}`);
    console.log(`${C.dim}Opened in standalone browser app mode. Press Ctrl+C to stop.${C.reset}`);
    openStandaloneAppWindow(srv.url);
    const keepAlive = () => {
      srv.server.close();
      process.exit(0);
    };
    process.on('SIGINT', keepAlive);
    process.on('SIGTERM', keepAlive);
  };

  if (process.platform !== 'linux') {
    startBrowserAppFallback();
    return;
  }

  const startedAt = Date.now();
  const child = spawn(
    'python3',
    [
      DESKTOP_SCRIPT,
      '--url',
      srv.url,
      '--cwd',
      srv.store.state.workspaceRoot,
      '--node-bin',
      process.execPath,
      '--cli-script',
      CLI_SCRIPT,
    ],
    { stdio: 'inherit' }
  );

  const cleanup = () => {
    srv.server.close();
  };

  child.on('error', () => {
    startBrowserAppFallback();
  });

  child.on('exit', (code) => {
    if (code && Date.now() - startedAt < 2500) {
      startBrowserAppFallback();
      return;
    }
    cleanup();
    process.exit(code ?? 0);
  });
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (!cmd || cmd === 'app' || cmd === 'desktop') {
    await launchDesktopApp();
    return;
  }

  if (cmd === 'cli') {
    await runCli();
    return;
  }

  if (cmd === 'serve') {
    const portIdx = args.indexOf('--port');
    const hostIdx = args.indexOf('--host');
    const isLan = args.includes('--lan');
    const port = portIdx >= 0 ? Number(args[portIdx + 1]) : Number(process.env.PORT || 4173);
    const host = hostIdx >= 0 ? args[hostIdx + 1] : isLan ? '0.0.0.0' : process.env.HOST || '127.0.0.1';
    const shouldOpen = args.includes('--open');
    const srv = await startServer({ port, host });
    console.log(`${C.bold}${C.green}Kestrel Server${C.reset} listening at ${C.cyan}${srv.url}${C.reset}`);
    if (host === '0.0.0.0') {
      const lanUrls = getLanUrls(srv.port);
      if (lanUrls.length) {
        console.log(`${C.bold}LAN / Mobile (Android, Windows, Mac):${C.reset} ${lanUrls.map((u) => `${C.cyan}${u}${C.reset}`).join('  ')}`);
      }
      if (!srv.store.getPublicGovernance().hasApiAuthToken) {
        console.log(`${C.amber}Warning:${C.reset} Exposed on 0.0.0.0 without apiAuthToken. Set one via POST /api/governance before untrusted network use.`);
      }
    }
    console.log(`${C.dim}Workspace: ${srv.store.state.workspaceRoot}${C.reset}`);
    if (shouldOpen) openBrowser(srv.url);
    return;
  }

  if (cmd === 'ask') {
    const store = new Store();
    const engine = new Engine(store);
    const botIdx = args.indexOf('--bot');
    const routeIdx = args.indexOf('--route');
    const botArg = botIdx >= 0 ? args[botIdx + 1] : 'coder';
    const routeArg = routeIdx >= 0 ? args[routeIdx + 1] : '';
    const promptParts = args.filter((a, i) => {
      if (i === 0) return false;
      if (a === '--bot' || a === '--route') return false;
      if (botIdx >= 0 && i === botIdx + 1) return false;
      if (routeIdx >= 0 && i === routeIdx + 1) return false;
      return true;
    });
    const prompt = promptParts.join(' ').trim();
    if (!prompt) {
      console.error('Usage: mausbot ask [--bot coder] [--route auto|fast|balanced|frontier] "<prompt>"');
      process.exit(1);
    }
    const ch = store.state.channels.find((c) => c.id === `thread-${botArg}` || c.name.toLowerCase() === botArg.toLowerCase()) || store.getChannel();
    await runPrompt(engine, store, {
      channelId: ch.id,
      prompt,
      overrideMode: ['fast', 'balanced', 'frontier'].includes(routeArg) ? routeArg : undefined,
      overrideModel: routeArg && !['auto', 'fast', 'balanced', 'frontier'].includes(routeArg) ? routeArg : undefined,
      rl: null,
    });
    return;
  }

  if (cmd === '--help' || cmd === '-h') {
    console.log(`Kestrel — Native Desktop App & Multi-Agent CLI\n\nUsage:\n  kestrel              Launch Native Desktop App (with built-in CLI & Shell PTY)\n  kestrel cli          Launch interactive CLI multi-agent workspace in terminal\n  kestrel serve        Launch headless HTTP server (http://127.0.0.1:4173)\n  kestrel ask "..."    Run a single prompt headlessly`);
    return;
  }

  await runCli();
}

main().catch((err) => {
  console.error(`${C.red}Fatal:${C.reset} ${err.message}`);
  process.exit(1);
});
