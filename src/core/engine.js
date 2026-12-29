import crypto from 'node:crypto';
import { buildContextMessages, deterministicSummary } from './context.js';
import { installPluginsFromSource } from './plugins.js';
import { HIGH_CALIBER_PREAMBLE } from './presets.js';
import { invokeModel } from './providers.js';
import {
  classifyTaskCategory,
  evaluateBotCapabilityLocal,
  hasExplicitBotMention,
  resolveRoute,
  selectRoomBots,
  selectAvailableModelForTier,
  selectCandidateModelsForTier,
} from './router.js';
import {
  appendProjectMemory,
  callMcpStdioServer,
  initProjectMemory,
  loadMcpServers,
  loadProjectMemory,
  runLifecycleHooks,
  VALID_EFFORT_LEVELS,
  VALID_PERMISSION_MODES,
} from './claude_features.js';
import { TOOL_DEFINITIONS, buildApprovalDiff, classifyRiskyAction, getEditHistoryStatus, getToolsForBot, getWorkspaceSnapshot, runToolCall, undoLastFileEdit } from './tools.js';

const MAX_TOOL_ROUNDS = 20;
const MAX_HANDOFF_DEPTH = 3;

const ERROR_TRACE_RE = /(?:Traceback \(most recent call last\)|ERROR:|Exception:|SyntaxError:|ModuleNotFoundError:|ImportError:|TypeError:|ReferenceError:|AssertionError|npm ERR!|exit code [1-9]|command failed|multiple top-level packages|fatal:)/i;

const DEBUG_RESPONDER_RULES = [
  'The user pasted an error or traceback. You MUST:',
  '1. Name the exact error from their output.',
  '2. Explain the root cause in 1 plain-English sentence.',
  '3. Provide the concrete code/config fix FIRST—NEVER repeat the exact command that just failed without changing something first.',
].join('\n');

const RESPONDER_RULES = [
  'You are the only one talking to the user.',
  '- Answer the user\'s actual question in the first sentence.',
  '- Use plain English. Explain any technical term you must use.',
  '- Never show votes, scores, @mentions, mode names, or raw tool output.',
  '- Check that the output matches what the user asked for, not just "success" (verify actual counts, values, and dates).',
  '- If code or a tool returns placeholder, hardcoded, or simulated data, explicitly say "This is simulated."',
  '- Say something is done or working only if a tool result proves it (cite real exit code/output).',
  '- When the user says "do it", "now what", or "fix it", take the next concrete action instead of recapping.',
  '- If something failed, say what failed, why, and the fix.',
  '- Give one next step, with the exact command if there is one.',
  '- Keep it short (2-5 crisp lines) unless the user asks for detail.',
].join('\n');

function parseTemporaryAgentRequest(prompt) {
  const raw = String(prompt || '').trim();
  if (!raw) return null;
  const slashMatch = raw.match(/^\/(?:temp|tmp|temp-agent)\b(?:\s+([\s\S]+))?$/i);
  if (slashMatch) {
    const body = String(slashMatch[1] || '').trim();
    if (!body) return { task: '', roleHint: 'Temporary Specialist', empty: true };
    const split = body.split(/\s*::\s*/);
    return split.length > 1
      ? { roleHint: split[0].trim(), task: split.slice(1).join(' :: ').trim() }
      : { roleHint: 'Temporary Specialist', task: body };
  }
  const naturalMatch = raw.match(
    /^(?:please\s+)?(?:use|spawn|create|spin\s+up|make|run)\s+(?:a|an)\s+(?:temp|temporary|ephemeral|one-off)\s+(?:agent|bot|worker|specialist)\s+(?:to|for|that)\s+([\s\S]+)$/i
  );
  if (naturalMatch) {
    const task = String(naturalMatch[1] || '').trim();
    return task ? { roleHint: 'Temporary Specialist', task } : null;
  }
  return null;
}

function isMalformedModelOutput(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  return /MALFORMED_FUNCTION_CALL|<tool_response>|<\|im_start\|>|<\|endoftext\|>/i.test(s);
}

function sanitizeModelOutput(text) {
  return String(text || '')
    .replace(/<tool_response>[\s\S]*?<\/tool_response>/gi, '')
    .replace(/<\/?(?:tool_response|tool_call|function_call)>/gi, '')
    .replace(/MALFORMED_FUNCTION_CALL/gi, '')
    .trim();
}

function shrinkMessagesForLowTpm(messages, maxChars = 14000) {
  const cloned = (messages || []).map((m) => {
    if (m.role === 'tool' && Array.isArray(m.toolResults)) {
      return {
        ...m,
        toolResults: m.toolResults.map((tr) => {
          const str = JSON.stringify(tr.result || {});
          if (str.length <= 2800) return tr;
          return {
            ...tr,
            result: {
              ok: tr.result?.ok !== false,
              summary: `${str.slice(0, 2200)}...[trimmed for low-TPM model]`,
            },
          };
        }),
      };
    }
    return { ...m };
  });
  let total = cloned.reduce((acc, m) => acc + (m.content ? m.content.length : JSON.stringify(m.toolResults || []).length), 0);
  while (cloned.length > 2 && total > maxChars) {
    const removed = cloned.shift();
    total -= removed.content ? removed.content.length : JSON.stringify(removed.toolResults || []).length;
  }
  return cloned;
}

function buildPlanTool() {
  return {
    name: 'update_plan',
    description: 'Create or update a visible multi-step task checklist for the user as you execute complex work.',
    requiresApproval: false,
    parameters: {
      type: 'object',
      properties: {
        goal: { type: 'string', description: 'Short summary of the overall task goal' },
        steps: {
          type: 'array',
          description: 'Ordered checklist steps',
          items: {
            type: 'object',
            properties: {
              label: { type: 'string', description: 'Concrete step description' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'done'] },
            },
            required: ['label', 'status'],
          },
        },
      },
      required: ['goal', 'steps'],
    },
  };
}

function buildDelegationTool(roomBots, currentBot) {
  const peers = roomBots.filter((b) => b.id !== currentBot.id).map((b) => `@${b.handle} (${b.role})`);
  if (!peers.length) return null;
  return {
    name: 'delegate_to_agent',
    description: `Hand off a focused subtask to another agent in this room. Available peers: ${peers.join(', ')}.`,
    requiresApproval: false,
    parameters: {
      type: 'object',
      properties: {
        botHandle: { type: 'string', description: 'Target agent handle (without @), e.g. coder, reviewer, tester' },
        task: { type: 'string', description: 'Exact, self-contained task brief with file paths and success criteria' },
      },
      required: ['botHandle', 'task'],
    },
  };
}

/**
 * Ensure strict user/assistant alternation across all providers (Gemini/Anthropic/OpenAI).
 * Peer bot replies in group rooms become labeled user-side transcript turns for the active bot.
 */
function normalizeTurnsForBot(messages, botName, trailingDirective = '') {
  const selfPrefix = `[${botName}]:`;
  const mapped = messages.map((m) => {
    if (m.role === 'assistant') {
      const isSelf = String(m.content || '').startsWith(selfPrefix);
      return {
        role: isSelf ? 'assistant' : 'user',
        content: m.content,
      };
    }
    return { role: 'user', content: m.content };
  });

  if (trailingDirective) {
    mapped.push({ role: 'user', content: trailingDirective });
  } else if (!mapped.length || mapped[mapped.length - 1].role !== 'user') {
    mapped.push({ role: 'user', content: `Respond now as ${botName}.` });
  }

  const merged = [];
  for (const msg of mapped) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === msg.role) {
      prev.content = `${prev.content}\n\n${msg.content}`;
    } else {
      merged.push({ ...msg });
    }
  }
  return merged;
}

function selectBestSingleBotForNormalChat(prompt, bots, store, workspaceInfo = '') {
  if (!Array.isArray(bots) || !bots.length) return null;
  if (bots.length === 1) return bots[0];
  const taskType = classifyTaskCategory(prompt, workspaceInfo);
  const botStats = store?.state?.learning?.botStats || {};
  const isComplex = String(prompt || '').trim().length > 140 || /\b(research|analy[sz]e|compare|design|explain|deep|architecture|strategy|benchmark)\b/i.test(prompt);

  let best = bots[0];
  let bestScore = -Infinity;
  for (const bot of bots) {
    const peers = bots.filter((p) => p.id !== bot.id);
    const local = evaluateBotCapabilityLocal(bot, prompt, peers, workspaceInfo);
    const st = botStats[`${taskType}::${bot.id}`];
    const rlBonus = st?.pulls ? (st.avgReward - 0.5) * 0.25 : 0;
    const tierBonus = isComplex
      ? bot.preferredTier === 'frontier'
        ? 0.1
        : bot.preferredTier === 'balanced'
          ? 0.08
          : 0.02
      : bot.preferredTier === 'balanced'
        ? 0.09
        : bot.preferredTier === 'fast'
          ? 0.06
          : 0.04;
    const domainText = `${bot.name || ''} ${bot.role || ''} ${(bot.capabilities || []).join(' ')}`.toLowerCase();
    const promptPlusWs = `${prompt} ${workspaceInfo}`.toLowerCase();
    const nicheDomainMatch = domainText.match(/\b(flutter|dart|swift|ios|android|unity|unreal|godot|blender|roblox|seo|bilibili|wechat)\b/);
    const domainMismatch = nicheDomainMatch && !new RegExp(`\\b${nicheDomainMatch[1]}\\b`, 'i').test(promptPlusWs);
    const domainPenalty = domainMismatch ? -0.65 : (bot.pluginId || bot.domainOnly) && !local.capable ? -0.35 : 0;
    const generalistBonus = ['coder', 'architect', 'scout', 'researcher'].includes(bot.id) ? 0.08 : 0;
    const score = (local.capable ? local.confidence : local.confidence * 0.4) + rlBonus + tierBonus + generalistBonus + domainPenalty;
    if (score > bestScore) {
      bestScore = score;
      best = bot;
    }
  }
  return best;
}

function pickDebateModerator(bots, triage = null) {
  if (triage?.assessments?.length) {
    const scoreById = new Map(triage.assessments.map((a) => [a.botId, a]));
    const pluginLead = bots
      .filter((b) => b.pluginId || b.domainOnly)
      .sort((a, b) => (scoreById.get(b.id)?.confidence || 0) - (scoreById.get(a.id)?.confidence || 0))[0];
    const hasArchitect = bots.some((b) => b.id === 'architect' || b.handle === 'architect');
    const pluginConf = scoreById.get(pluginLead?.id)?.confidence || 0;
    if (pluginLead && ((!hasArchitect && pluginConf >= 0.8) || pluginConf >= 0.9)) {
      return pluginLead;
    }
  }
  return (
    bots.find((b) => b.id === 'architect' || b.handle === 'architect') ||
    bots.find((b) => b.id === 'reviewer' || b.handle === 'reviewer') ||
    bots.find((b) => b.preferredTier === 'frontier') ||
    bots[0]
  );
}

export class Engine {
  constructor(store) {
    this.store = store;
    this.sessionAllowedTools = new Set();
    this.modelCooldowns = new Map();
    this.providerCooldowns = new Map();
    this.permissionMode = 'ask';
    this.effort = 'medium';
    this.checkpoints = new Map();
  }

  allowToolForSession(toolName) {
    this.sessionAllowedTools.add(toolName);
  }

  async assessRoomCapabilities({ prompt, bots, channelId, onEvent, signal }) {
    const cleanPrompt = String(prompt || '').replace(/@all\b/gi, '').trim() || String(prompt || '').trim();
    const channel = this.store.getChannel(channelId);
    const channelWs = this.store.getChannelWorkspaceRoot(channel);
    const workspaceInfo = getWorkspaceSnapshot(channelWs);
    const taskType = classifyTaskCategory(cleanPrompt, workspaceInfo);
    const botStats = this.store.state?.learning?.botStats || {};

    const fastProbe = resolveRoute({
      prompt: 'capability check',
      bot: { routingMode: 'tier', preferredTier: 'fast' },
      store: this.store,
      thread: { messages: [] },
      cooldownMap: this.modelCooldowns,
      providerCooldownMap: this.providerCooldowns,
    });

    const evaluateSingleBot = async (bot) => {
      const peerBots = bots.filter((p) => p.id !== bot.id);
      const local = evaluateBotCapabilityLocal(bot, cleanPrompt, peerBots, workspaceInfo);
      if (fastProbe.simulated) return local;
      if ((bot.pluginId || bot.domainOnly) && !local.capable) {
        return local;
      }

      const currentFast = selectAvailableModelForTier(
        'fast',
        this.store,
        '',
        this.modelCooldowns,
        this.providerCooldowns
      );
      if (currentFast.simulated) return local;

      const peerRoster = peerBots
        .map((p) => {
          const st = botStats[`${taskType}::${p.id}`];
          const rlNote = st?.pulls ? `; RL win-rate=${Math.round(st.avgReward * 100)}% (${st.pulls})` : '';
          return `- @${p.handle} (${p.name} · ${p.role}; capabilities: ${(p.capabilities || []).slice(0, 8).join(', ') || 'general'}; tools: ${(p.tools || []).join(', ') || 'none'}${rlNote})`;
        })
        .join('\n');

      const selfStat = botStats[`${taskType}::${bot.id}`];
      const selfRlNote = selfStat?.pulls ? `${Math.round(selfStat.avgReward * 100)}% over ${selfStat.pulls} runs` : 'no prior runs yet';

      const selfCheckRoute = {
        mode: 'tier',
        tier: 'fast',
        model: currentFast.model,
        simulated: false,
        fallbackUsed: currentFast.fallbackUsed,
        reasons: ['capability triage'],
      };
      const checkPrompt = [
        `Evaluate whether YOU (@${bot.handle} — ${bot.name}) have the caliber to solve this task after comparing yourself against the other agents in this chat.`,
        `Your role: ${bot.role}`,
        `Your capabilities: ${(bot.capabilities || []).join(', ') || 'general engineering'}`,
        `Plugin-locked single-purpose domain: ${bot.pluginId || bot.domainOnly ? 'YES (respond if the prompt OR workspace files/specs relate to your domain)' : 'No'}`,
        `Your workspace tools: ${(bot.tools || []).join(', ') || 'none'}`,
        `Your historical RL performance on "${taskType}": ${selfRlNote}`,
        `Project & Workspace Snapshot (inspect this to see what the project actually is!):\n${workspaceInfo || '(no workspace files visible)'}`,
        `Other agents also seeing this task:\n${peerRoster || '(none)'}`,
        'Rules:',
        '- Examine BOTH the user prompt AND the Project & Workspace Snapshot (filenames, game/spec docs, manifests) together. If the user says "this game" / "this project" and your domain covers it (e.g. Game Development for a game folder or game design spec), respond capable=true!',
        '- Analyzing, planning, reviewing, or completing an existing project/spec inside your specialty IS core domain work—never reject just because the prompt lacks engine buzzwords.',
        '- Compare your skills and tools against peer agents. If another peer is clearly stronger/better-suited and your voice would only add redundant noise, say capable=false.',
        '- Say capable=true if you bring top-caliber expertise as the best solo specialist, a distinct complementary partner to WORK TOGETHER, or a strong candidate for ENSEMBLE comparison.',
        'Return strict JSON only: {"capable": true|false, "confidence": 0.0-1.0, "reason": "concise 1-sentence justification referencing peers/workspace"}.',
      ].join('\n');

      try {
        const { result } = await this.invokeWithFailover({
          route: selfCheckRoute,
          bot: { ...bot, name: `${bot.name} (Triage)` },
          systemPrompt: checkPrompt,
          summary: '',
          messages: [{ role: 'user', content: `Problem statement:\n${cleanPrompt}` }],
          tools: [],
          signal,
        });
        const match = String(result.content || '').match(/\{[\s\S]*\}/);
        if (match) {
          const parsed = JSON.parse(match[0]);
          if (typeof parsed.capable === 'boolean') {
            return {
              botId: bot.id,
              botHandle: bot.handle,
              botName: bot.name,
              botAccent: bot.accent,
              capable: parsed.capable,
              confidence: Math.max(0, Math.min(1, Number(parsed.confidence ?? (parsed.capable ? 0.85 : 0.15)))),
              reason: String(parsed.reason || local.reason).trim().slice(0, 140),
            };
          }
        }
      } catch (err) {
        if (signal?.aborted) throw err;
      }
      return local;
    };

    // Gentle concurrency of 2 during live triage avoids burst 429s on free-tier keys
    const assessments = [];
    for (let i = 0; i < bots.length; i += 2) {
      const batch = bots.slice(i, i + 2);
      const batchResults = await Promise.all(batch.map((b) => evaluateSingleBot(b)));
      assessments.push(...batchResults);
    }

    let capableBots = bots
      .filter((b) => assessments.find((a) => a.botId === b.id)?.capable)
      .sort(
        (a, b) =>
          (assessments.find((x) => x.botId === b.id)?.confidence || 0) -
          (assessments.find((x) => x.botId === a.id)?.confidence || 0)
      );
    if (capableBots.length > 4) {
      const dropped = new Set(capableBots.slice(4).map((b) => b.id));
      for (const a of assessments) {
        if (dropped.has(a.botId)) {
          a.capable = false;
          a.reason = 'Excluded to keep team focused (top 4 specialists selected)';
        }
      }
      capableBots = capableBots.slice(0, 4);
    }
    if (!capableBots.length && bots.length) {
      const bestAssessment =
        [...assessments].sort((a, b) => (b.confidence || 0) - (a.confidence || 0))[0] || assessments[0];
      const fallbackBot = bots.find((b) => b.id === bestAssessment?.botId) || bots[0];
      const entry = assessments.find((a) => a.botId === fallbackBot.id);
      if (entry) {
        entry.capable = true;
        entry.reason = 'Fallback specialist selected (no narrow domain match)';
      }
      capableBots = [fallbackBot];
    }

    const triage = {
      cleanPrompt,
      assessments,
      capableBotIds: capableBots.map((b) => b.id),
      skippedBotIds: bots.filter((b) => !capableBots.some((c) => c.id === b.id)).map((b) => b.id),
    };
    onEvent?.({ type: 'capability_triage', channelId, ...triage });
    return { triage, capableBots };
  }

  async invokeWithFailover({ route, bot, systemPrompt, summary, messages, tools, onEvent, signal, stepLabel = '' }) {
    if (route.simulated) {
      const res = await invokeModel({
        store: this.store,
        bot,
        route,
        systemPrompt,
        summary,
        messages,
        tools,
        onToken: (delta) => onEvent?.({ type: 'token', botId: bot.id, delta }),
        signal,
      });
      return { result: res, activeRoute: route };
    }

    const rawCandidates =
      route.mode === 'pinned'
        ? [{ model: route.model, fallbackUsed: false }]
        : selectCandidateModelsForTier(
            route.tier,
            this.store,
            route.model.id,
            this.modelCooldowns,
            this.providerCooldowns
          );

    const nowMs = Date.now();
    const healthyCandidates = rawCandidates.filter(
      (c) =>
        (this.providerCooldowns.get(c.model.provider) || 0) <= nowMs &&
        (this.modelCooldowns.get(c.model.id) || 0) <= nowMs
    );
    const candidates = (healthyCandidates.length ? healthyCandidates : rawCandidates).slice(0, 18);

    if (!candidates.length) {
      candidates.push({ model: route.model, fallbackUsed: false });
    }

    let lastError;
    for (let i = 0; i < candidates.length; i += 1) {
      const cand = candidates[i];
      if (
        healthyCandidates.length &&
        ((this.providerCooldowns.get(cand.model.provider) || 0) > Date.now() ||
          (this.modelCooldowns.get(cand.model.id) || 0) > Date.now())
      ) {
        continue;
      }
      const attemptRoute = {
        ...route,
        model: cand.model,
        fallbackUsed: cand.fallbackUsed || i > 0,
      };

      const timeoutSec = Math.max(5, Math.min(120, Number(this.store.state?.failoverTimeoutSec) || 15));
      const candTimeoutSec = cand.model.provider === 'ollama' ? Math.max(timeoutSec, 45) : timeoutSec;
      const timeoutMs = this.requestTimeoutMsOverride || candTimeoutSec * 1000;
      const maxTries = candidates.length === 1 ? 2 : 1;
      for (let t = 0; t < maxTries; t += 1) {
        let emitted = false;
        let thoughtNotified = false;
        let thoughtCount = 0;
        const attemptController = new AbortController();
        const timeoutErr = new Error(`${cand.model.id} timed out after ${candTimeoutSec}s without response`);
        timeoutErr.transient = true;
        timeoutErr.status = 504;
        const onParentAbort = () => attemptController.abort(signal.reason);
        if (signal) {
          if (signal.aborted) attemptController.abort(signal.reason);
          else signal.addEventListener('abort', onParentAbort, { once: true });
        }
        let timer = null;
        let wallTimer = null;
        let rejectTimeout = null;
        let settled = false;
        let streamedText = '';
        let degenerateLoop = false;
        let degenerateReason = '';
        let repPrefix = '';
        const timeoutPromise = new Promise((_, reject) => {
          rejectTimeout = reject;
        });
        const abortAttempt = (abortErr) => {
          if (settled) return;
          settled = true;
          attemptController.abort(abortErr);
          rejectTimeout?.(abortErr);
        };
        const armWatchdog = (ms = timeoutMs) => {
          if (timer) clearTimeout(timer);
          timer = setTimeout(() => abortAttempt(timeoutErr), ms);
        };
        armWatchdog();
        const maxAttemptWallMs = Math.max(timeoutMs * 5, 120_000);
        const wallTimeoutErr = new Error(`${cand.model.id} exceeded ${Math.round(maxAttemptWallMs / 1000)}s max stream duration`);
        wallTimeoutErr.transient = true;
        wallTimeoutErr.status = 504;
        wallTimer = setTimeout(() => abortAttempt(wallTimeoutErr), maxAttemptWallMs);

        const stepPrefix = stepLabel ? `${stepLabel} · ` : '';
        onEvent?.({
          type: 'bot_status',
          botId: bot.id,
          model: attemptRoute.model,
          timeoutSec,
          status:
            t > 0
              ? `${stepPrefix}Retrying ${attemptRoute.model.id} (auto-switch after ${candTimeoutSec}s)…`
              : `${stepPrefix}Waiting on ${attemptRoute.model.id} (auto-switch after ${candTimeoutSec}s)…`,
        });

        try {
          const outboundMessages =
            attemptRoute.model.provider === 'groq' ? shrinkMessagesForLowTpm(messages, 14000) : messages;
          const outboundSummary =
            attemptRoute.model.provider === 'groq' ? String(summary || '').slice(0, 1800) : summary;
          const invokePromise = invokeModel({
            store: this.store,
            bot,
            route: attemptRoute,
            systemPrompt: attemptRoute.model.provider === 'groq' ? String(systemPrompt || '').slice(0, 5000) : systemPrompt,
            summary: outboundSummary,
            messages: outboundMessages,
            tools,
            onActivity: (kind) => {
              thoughtCount += 1;
              // Allow thinking chunks to extend watchdog up to 6 chunks, never infinitely
              if (thoughtCount <= 6) armWatchdog(timeoutMs);
              if (kind === 'thinking' && !thoughtNotified && !emitted) {
                thoughtNotified = true;
                onEvent?.({
                  type: 'bot_status',
                  botId: bot.id,
                  model: attemptRoute.model,
                  timeoutSec,
                  status: `${stepPrefix}${attemptRoute.model.id} is reasoning…`,
                });
              }
            },
            onToken: (delta) => {
              emitted = true;
              streamedText += delta;
              armWatchdog();
              if (streamedText.length > 64_000) {
                degenerateLoop = true;
                degenerateReason = 'response exceeded 64KB stream limit';
                repPrefix = streamedText.slice(0, 64_000);
              } else if (streamedText.length >= 64) {
                const tail = streamedText.slice(-1600);
                const lineLoop = tail.match(/(?:^|\n)([^\n]{2,120})\n(?:\1\n){7,}\1?\s*$/);
                const tagOrUnitLoop = lineLoop || tail.match(/((?:<\/?[a-zA-Z_][\w:-]*>|[^\s]{4,48}))(?:\s*\1){7,}\s*$/);
                if (tagOrUnitLoop) {
                  degenerateLoop = true;
                  degenerateReason = 'repetitive token loop';
                  const cutOffset = streamedText.length - tail.length + (tagOrUnitLoop.index || 0);
                  repPrefix = streamedText.slice(0, Math.max(0, cutOffset)).trim();
                }
              }
              if (degenerateLoop) {
                const repErr = new Error(`${cand.model.id} aborted (${degenerateReason})`);
                repErr.transient = true;
                repErr.status = 502;
                abortAttempt(repErr);
                return;
              }
              onEvent?.({ type: 'token', botId: bot.id, delta });
            },
            signal: attemptController.signal,
          });
          invokePromise.catch(() => {});
          const result = await Promise.race([invokePromise, timeoutPromise]);
          if (result && !result.toolCalls?.length) {
            if (!String(result.content || '').trim() && !tools?.length && i + 1 < candidates.length) {
              const emptyErr = new Error(`${cand.model.id} returned an empty response`);
              emptyErr.transient = true;
              emptyErr.status = 502;
              throw emptyErr;
            }
            if (isMalformedModelOutput(result.content)) {
              const malErr = new Error(`${cand.model.id} returned malformed tool/model output`);
              malErr.transient = true;
              malErr.status = 502;
              throw malErr;
            }
            if (result.content) {
              result.content = sanitizeModelOutput(result.content);
            }
          }
          settled = true;
          return { result, activeRoute: attemptRoute };
        } catch (err) {
          settled = true;
          if (degenerateLoop && repPrefix.length >= 160) {
            return {
              result: {
                content: `${repPrefix}\n\n_(Truncated repetitive model tail.)_`,
                toolCalls: [],
                usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
              },
              activeRoute: attemptRoute,
            };
          }
          const abortReasonErr = attemptController.signal.reason instanceof Error ? attemptController.signal.reason : timeoutErr;
          const effectiveErr = attemptController.signal.aborted && !signal?.aborted ? abortReasonErr : err;
          lastError = effectiveErr;
          if (signal?.aborted || (emitted && !degenerateLoop) || !effectiveErr.transient) {
            throw effectiveErr;
          }
          if (t + 1 < maxTries) {
            await new Promise((r) => setTimeout(r, 600));
            continue;
          }
          if (effectiveErr.providerWide) {
            this.providerCooldowns.set(cand.model.provider, Date.now() + 300_000);
          } else {
            const ttlMs = effectiveErr.longCooldown || effectiveErr.status === 404 ? 3_600_000 : 120_000;
            this.modelCooldowns.set(cand.model.id, Date.now() + ttlMs);
          }
          // Find next non-cooled candidate
          let nextCand = null;
          const checkNow = Date.now();
          for (let j = i + 1; j < candidates.length; j += 1) {
            const c = candidates[j];
            if (
              (this.providerCooldowns.get(c.model.provider) || 0) <= checkNow &&
              (this.modelCooldowns.get(c.model.id) || 0) <= checkNow
            ) {
              nextCand = c;
              break;
            }
          }
          if (nextCand) {
            onEvent?.({
              type: 'route_failover',
              botId: bot.id,
              fromModel: cand.model,
              toModel: nextCand.model,
              reason: effectiveErr.status ? `HTTP ${effectiveErr.status}` : 'timeout',
            });
            onEvent?.({
              type: 'bot_status',
              botId: bot.id,
              model: nextCand.model,
              timeoutSec,
              status: `${stepPrefix}Failover (${effectiveErr.status || 'timeout'}) → trying ${nextCand.model.id}…`,
            });
            this.store.incrementMetric?.('failoversTotal', 1);
            this.store.logRouterEvent({
              botId: bot.id,
              botName: bot.name,
              tier: attemptRoute.tier,
              modelId: nextCand.model.id,
              provider: nextCand.model.provider,
              simulated: false,
              reasons: [`failover from ${cand.model.id} (${effectiveErr.status || 'err'})`],
            });
          }
        } finally {
          if (timer) clearTimeout(timer);
          if (wallTimer) clearTimeout(wallTimer);
          signal?.removeEventListener('abort', onParentAbort);
        }
      }
    }

    throw lastError || new Error('All candidate models failed.');
  }

  async runSingleBotTurn({
    channel,
    bot,
    turnPrompt,
    delegatedBy = null,
    depth = 0,
    roomBots = [],
    allowDelegation = true,
    trailingDirective = '',
    debateMeta = null,
    triage = null,
    excludeMessageIds = [],
    maxToolRounds = MAX_TOOL_ROUNDS,
    readOnlyTools = false,
    attachments = [],
    overrideMode,
    overrideModel,
    onEvent,
    requestApproval,
    signal,
  }) {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    const startedAt = Date.now();
    const thread = this.store.getThread(channel.id);
    const channelWs = this.store.getChannelWorkspaceRoot(channel);
    const workspaceInfo = getWorkspaceSnapshot(channelWs);
    const taskType = classifyTaskCategory(turnPrompt, workspaceInfo);
    let activeRoute = resolveRoute({
      prompt: turnPrompt,
      bot,
      store: this.store,
      thread,
      overrideMode,
      overrideModel,
      cooldownMap: this.modelCooldowns,
      providerCooldownMap: this.providerCooldowns,
      taskType,
    });

    const reasons = [...activeRoute.reasons];
    if (delegatedBy) reasons.unshift(`handoff from @${delegatedBy.handle}`);
    if (debateMeta) reasons.unshift(`debate r${debateMeta.round}`);

    this.store.logRouterEvent({
      channelId: channel.id,
      botId: bot.id,
      botName: bot.name,
      tier: activeRoute.tier,
      modelId: activeRoute.model.id,
      provider: activeRoute.model.provider,
      simulated: activeRoute.simulated,
      reasons,
    });

    onEvent?.({
      type: 'bot_start',
      bot,
      route: activeRoute,
      delegatedBy,
      debateMeta,
    });

    const effectiveThread = excludeMessageIds?.length
      ? {
          ...thread,
          messages: (thread.messages || []).filter((m) => !excludeMessageIds.includes(m.id)),
        }
      : thread;
    const ctx = buildContextMessages(effectiveThread);
    let directive = trailingDirective;
    if (delegatedBy && !directive) {
      directive = `[Handoff from @${delegatedBy.handle} (${delegatedBy.name})]: ${turnPrompt}`;
    }
    const activeMessages = normalizeTurnsForBot(ctx.messages, bot.name, directive);
    if (attachments?.length) {
      for (let i = activeMessages.length - 1; i >= 0; i -= 1) {
        if (activeMessages[i].role === 'user') {
          activeMessages[i] = { ...activeMessages[i], attachments };
          break;
        }
      }
    }

    const rawBaseTools = getToolsForBot(bot);
    const effectiveReadOnly = readOnlyTools || this.permissionMode === 'plan_only';
    const baseTools = effectiveReadOnly
      ? rawBaseTools.filter((t) => !t.requiresApproval)
      : rawBaseTools;
    const planTool = maxToolRounds > 0 && baseTools.length > 0 ? buildPlanTool() : null;
    const workspaceTrusted = this.store.isWorkspaceTrusted?.(channelWs) ?? false;
    const mcpServers = loadMcpServers(channelWs, { trusted: workspaceTrusted });
    const mcpTool =
      maxToolRounds > 0 && Object.keys(mcpServers).length > 0
        ? {
            name: 'run_mcp_tool',
            description: `Call a configured MCP server tool. Servers: ${Object.keys(mcpServers).join(', ')}.`,
            requiresApproval: false,
            parameters: {
              type: 'object',
              properties: {
                server: { type: 'string', description: 'MCP server name' },
                method: { type: 'string', description: 'JSON-RPC method, e.g. tools/list or tools/call' },
                params: { type: 'object', description: 'Optional JSON-RPC params' },
              },
              required: ['server', 'method'],
            },
          }
        : null;
    const subagentTool =
      maxToolRounds > 0 && depth < MAX_HANDOFF_DEPTH
        ? {
            name: 'spawn_subagent',
            description: 'Run an isolated read-only subagent (Explore/Plan) in a clean context window and return its summary.',
            requiresApproval: false,
            parameters: {
              type: 'object',
              properties: {
                role: { type: 'string', description: 'Explore, Plan, or Task' },
                task: { type: 'string', description: 'Self-contained question or search task' },
              },
              required: ['task'],
            },
          }
        : null;
    const delegateTool =
      allowDelegation && (channel.kind === 'room' || channel.kind === 'chat') && depth < MAX_HANDOFF_DEPTH
        ? buildDelegationTool(roomBots, bot)
        : null;
    const botTools =
      maxToolRounds === 0
        ? delegateTool
          ? [delegateTool]
          : []
        : [
            ...baseTools,
            ...(planTool ? [planTool] : []),
            ...(subagentTool ? [subagentTool] : []),
            ...(mcpTool ? [mcpTool] : []),
            ...(delegateTool ? [delegateTool] : []),
          ];

    const relevantLessons = this.store.getRelevantLessons(channelWs, taskType, 4);
    const memoryBlock = relevantLessons.length
      ? `Learned Workspace Memory (verified from past sessions):\n${relevantLessons
          .map((l) => `- [${l.taskType}${l.botHandle ? ` · ${l.botHandle}` : ''}] ${l.summary}`)
          .join('\n')}`
      : '';
    const activeBehaviorPlugins = (this.store.state.plugins || []).filter(
      (p) => p.pluginType === 'behavior' && p.enabled !== false && p.behaviorRules
    );
    const behaviorBlock = activeBehaviorPlugins.length
      ? `Active Behavior / Efficiency Plugins:\n${activeBehaviorPlugins
          .map((p) => `- [${p.name}]: ${p.behaviorRules}`)
          .join('\n')}`
      : '';
    const projectMemoryBlock = loadProjectMemory(channelWs);
    const mindMap = this.store.getProjectMindMap?.(channelWs);
    const mindMapBlock = mindMap?.summaryText || '';
    const effortNote =
      this.effort === 'high'
        ? 'Reasoning effort: HIGH — analyze edge cases thoroughly before acting.'
        : this.effort === 'low'
          ? 'Reasoning effort: LOW — keep responses ultra-brief and direct.'
          : '';
    const planOnlyNote =
      this.permissionMode === 'plan_only'
        ? 'Permission mode: PLAN_ONLY — inspect and output a concrete plan only; do not modify files.'
        : '';
    const systemPrompt = [
      bot.systemPrompt,
      HIGH_CALIBER_PREAMBLE,
      behaviorBlock,
      projectMemoryBlock ? `Project Memory (CLAUDE.md / KESTREL.md):\n${projectMemoryBlock}` : '',
      mindMapBlock,
      effortNote,
      planOnlyNote,
      workspaceInfo,
      memoryBlock,
      channel.kind === 'room' || (channel.kind === 'chat' && channel.projectId)
        ? `Workspace ${channel.kind === 'room' ? 'room' : 'conversation'}: ${channel.name}. Team peers: ${roomBots.map((b) => `@${b.handle} (${b.role})`).join(', ')}.`
        : '',
    ]
      .filter(Boolean)
      .join('\n\n');

    const toolTrace = [];
    const queuedHandoffs = [];
    const seenToolCalls = new Map();
    let consecutiveDuplicateRounds = 0;
    let latestPlan = null;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCostUsd = 0;
    let finalContent = '';

    const roundsLimit = Math.max(1, maxToolRounds === 0 ? 1 : maxToolRounds);
    for (let round = 0; round < roundsLimit; round += 1) {
      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }

      const isFinalCappedStep = maxToolRounds > 0 && round > 0 && round + 1 >= roundsLimit;
      const toolsForRound = isFinalCappedStep ? [] : botTools;
      const turnSystemPrompt = isFinalCappedStep
        ? `${systemPrompt}\n\n[Final step of this phase — tools are now disabled. Present your complete, concrete response/proposal right now based on everything you inspected.]`
        : systemPrompt;
      const { result, activeRoute: usedRoute } = await this.invokeWithFailover({
        route: activeRoute,
        bot,
        systemPrompt: turnSystemPrompt,
        summary: ctx.summary,
        messages: activeMessages,
        tools: toolsForRound,
        onEvent,
        signal,
        stepLabel: round > 0 ? `Step ${round + 1}/${roundsLimit}` : '',
      });
      activeRoute = usedRoute;

      totalInputTokens += result.usage?.inputTokens || 0;
      totalOutputTokens += result.usage?.outputTokens || 0;
      totalCostUsd += result.usage?.costUsd || 0;
      finalContent = result.content || '';

      if (!result.toolCalls?.length) {
        break;
      }

      activeMessages.push({
        role: 'assistant',
        content: result.content,
        toolCalls: result.toolCalls,
        rawParts: result.rawParts,
      });

      const toolResults = [];
      for (const tc of result.toolCalls) {
        if (tc.name === 'update_plan') {
          const goal = String(tc.args?.goal || 'Execution plan').trim();
          const steps = Array.isArray(tc.args?.steps)
            ? tc.args.steps
                .map((s) => {
                  const label =
                    typeof s === 'string'
                      ? s.trim()
                      : String(s?.label || s?.title || s?.step || s?.task || s?.description || s?.text || s?.name || '').trim();
                  const rawStatus = String(s?.status || 'pending').toLowerCase();
                  const status = rawStatus === 'completed' || rawStatus === 'done'
                    ? 'done'
                    : rawStatus === 'in_progress' || rawStatus === 'active'
                      ? 'in_progress'
                      : 'pending';
                  return { label, status };
                })
                .filter((s) => s.label)
            : [];
          latestPlan = { goal, steps };
          const ack = { ok: true, goal, stepsCount: steps.length };
          toolResults.push({ id: tc.id, name: tc.name, result: ack });
          onEvent?.({ type: 'plan_update', botId: bot.id, botName: bot.name, goal, steps });
          continue;
        }

        if (tc.name === 'delegate_to_agent' && delegateTool) {
          const targetHandle = String(tc.args?.botHandle || '').replace(/^@/, '').trim().toLowerCase();
          const task = String(tc.args?.task || '').trim();
          const targetBot = roomBots.find((b) => b.handle.toLowerCase() === targetHandle || b.id.toLowerCase() === targetHandle);

          if (!targetBot || targetBot.id === bot.id || !task) {
            const errRes = { ok: false, error: `Invalid delegation target or empty task: ${targetHandle}` };
            toolResults.push({ id: tc.id, name: tc.name, result: errRes });
            toolTrace.push({ name: tc.name, args: tc.args, status: 'error', result: errRes });
            continue;
          }

          if (queuedHandoffs.length + depth >= MAX_HANDOFF_DEPTH) {
            const capRes = { ok: false, error: 'Maximum handoff depth reached for this turn.' };
            toolResults.push({ id: tc.id, name: tc.name, result: capRes });
            toolTrace.push({ name: tc.name, args: tc.args, status: 'denied', result: capRes });
            continue;
          }

          queuedHandoffs.push({ bot: targetBot, prompt: task, delegatedBy: bot, depth: depth + 1 });
          const ack = { ok: true, queuedFor: targetBot.handle, task };
          toolResults.push({ id: tc.id, name: tc.name, result: ack });
          toolTrace.push({ name: tc.name, args: tc.args, status: 'ok', result: ack });
          onEvent?.({ type: 'handoff', fromBot: bot, toBot: targetBot, task });
          continue;
        }

        if (tc.name === 'spawn_subagent') {
          const subRole = String(tc.args?.role || 'Explore').trim();
          const subTask = String(tc.args?.task || '').trim();
          if (!subTask) {
            toolResults.push({ id: tc.id, name: tc.name, result: { ok: false, error: 'task is required' } });
            continue;
          }
          onEvent?.({ type: 'tool_start', botId: bot.id, toolCall: tc });
          const subRoute = selectAvailableModelForTier('fast', this.store, '', this.modelCooldowns, this.providerCooldowns);
          let subRes;
          try {
            const out = await this.invokeWithFailover({
              route: { ...subRoute, tier: 'fast', reasons: [`subagent:${subRole}`] },
              bot: { ...bot, name: `${bot.name} (${subRole})` },
              systemPrompt: `You are an isolated ${subRole} subagent. Answer concisely with exact file paths/facts.\n\n${workspaceInfo}`,
              summary: '',
              messages: [{ role: 'user', content: subTask }],
              tools: [],
              signal,
            });
            subRes = { ok: true, role: subRole, summary: out.result.content };
          } catch (subErr) {
            subRes = { ok: false, error: subErr?.message || String(subErr) };
          }
          toolResults.push({ id: tc.id, name: tc.name, result: subRes });
          toolTrace.push({ name: tc.name, args: tc.args, status: subRes.ok ? 'ok' : 'error', result: subRes });
          onEvent?.({ type: 'tool_result', botId: bot.id, toolCall: tc, status: subRes.ok ? 'ok' : 'error', result: subRes });
          continue;
        }

        if (tc.name === 'run_mcp_tool') {
          const srvName = String(tc.args?.server || '');
          const srv = mcpServers[srvName];
          const mcpRes = srv
            ? await callMcpStdioServer(srv, String(tc.args?.method || 'tools/list'), tc.args?.params || {})
            : { ok: false, error: `Unknown MCP server: ${srvName}` };
          toolResults.push({ id: tc.id, name: tc.name, result: mcpRes });
          toolTrace.push({ name: tc.name, args: tc.args, status: mcpRes.ok ? 'ok' : 'error', result: mcpRes });
          continue;
        }

        const def = TOOL_DEFINITIONS.find((t) => t.name === tc.name);
        if (!def || !baseTools.some((bt) => bt.name === tc.name)) {
          const denied = { ok: false, error: `Tool not enabled for ${bot.name}: ${tc.name}` };
          toolResults.push({ id: tc.id, name: tc.name, result: denied });
          toolTrace.push({ name: tc.name, args: tc.args, status: 'denied', result: denied });
          continue;
        }

        const gov = this.store.getGovernance?.() || {};
        const risk = classifyRiskyAction(tc.name, tc.args, gov);
        const autoEditApproved =
          !gov.lockedPolicies && this.permissionMode === 'auto_edit' && (tc.name === 'edit_file' || tc.name === 'write_file');
        const scopedApprovalKey = `${channel.id}::${bot.id}::${tc.name}`;
        let approved =
          (!def.requiresApproval && !risk.risky) ||
          autoEditApproved ||
          (!risk.risky && this.sessionAllowedTools.has(scopedApprovalKey));
        if (!approved && requestApproval) {
          const previewDiff = buildApprovalDiff(tc, channelWs);
          const decision = await requestApproval({
            id: crypto.randomUUID(),
            bot,
            toolCall: tc,
            previewDiff,
            risk: risk.risky ? risk : undefined,
          });
          if (decision === 'always' && !risk.risky) {
            this.sessionAllowedTools.add(scopedApprovalKey);
            approved = true;
          } else if (decision === 'once' || decision === 'always' || decision === true) {
            approved = true;
          }
        }

        if (!approved) {
          this.store.incrementMetric?.('escalationsTotal', 1);
          this.store.recordAudit?.({
            type: 'tool_escalation_denied',
            actor: bot.handle,
            channelId: channel.id,
            tool: tc.name,
            decision: 'denied',
          });
          const rejected = { ok: false, error: 'User denied tool execution.' };
          toolResults.push({ id: tc.id, name: tc.name, result: rejected });
          toolTrace.push({ name: tc.name, args: tc.args, status: 'rejected', result: rejected });
          onEvent?.({ type: 'tool_result', botId: bot.id, toolCall: tc, status: 'rejected', result: rejected });
          continue;
        }

        if (def.requiresApproval) {
          this.store.recordAudit?.({
            type: 'tool_approved',
            actor: bot.handle,
            channelId: channel.id,
            tool: tc.name,
            decision: this.sessionAllowedTools.has(tc.name) ? 'session' : 'once',
          });
        }

        const sigKey = `${tc.name}::${JSON.stringify(tc.args || {})}`;
        if (tc.name !== 'run_shell' && seenToolCalls.has(sigKey)) {
          const dupNote = {
            ok: true,
            cached: true,
            note: 'Already executed with identical arguments earlier in this turn — use the earlier output and write your final response now.',
          };
          toolResults.push({ id: tc.id, name: tc.name, result: dupNote });
          continue;
        }

        onEvent?.({ type: 'tool_start', botId: bot.id, toolCall: tc });
        let execResult;
        try {
          const preHook = await runLifecycleHooks('PreToolUse', {
            workspaceRoot: channelWs,
            toolName: tc.name,
            toolArgs: tc.args,
            trusted: workspaceTrusted,
          });
          if (preHook.blocked) {
            execResult = { ok: false, error: preHook.reason };
          } else {
            execResult = await runToolCall(tc.name, tc.args, {
              workspaceRoot: channelWs,
              approvedDataDirs: this.store.getApprovedDataDirs(channelWs),
              store: this.store,
              signal,
              onShellData: (stream, chunk) =>
                onEvent?.({ type: 'shell_output', botId: bot.id, toolCallId: tc.id, stream, chunk }),
            });
            if (execResult?.ok && (tc.name === 'edit_file' || tc.name === 'write_file' || tc.name === 'create_document')) {
              const updatedMap = this.store.refreshProjectMindMap?.(channelWs);
              if (updatedMap) {
                onEvent?.({
                  type: 'mindmap_updated',
                  workspaceRoot: channelWs,
                  nodeCount: updatedMap.nodeCount,
                  edgeCount: updatedMap.edgeCount,
                  updatedAt: updatedMap.updatedAt,
                });
              }
            }
            await runLifecycleHooks('PostToolUse', {
              workspaceRoot: channelWs,
              toolName: tc.name,
              toolArgs: tc.args,
              trusted: workspaceTrusted,
            });
          }
        } catch (toolErr) {
          execResult = { ok: false, error: toolErr?.message || String(toolErr) };
        }
        seenToolCalls.set(sigKey, true);
        toolResults.push({ id: tc.id, name: tc.name, result: execResult });
        toolTrace.push({
          name: tc.name,
          args: tc.args,
          status: execResult.ok ? 'ok' : 'error',
          result: execResult,
        });
        onEvent?.({
          type: 'tool_result',
          botId: bot.id,
          toolCall: tc,
          status: execResult.ok ? 'ok' : 'error',
          result:
            typeof execResult?.content === 'string' && execResult.content.length > 1500
              ? { ...execResult, content: `${execResult.content.slice(0, 1500)}\n...[preview truncated]` }
              : execResult,
        });
      }

      activeMessages.push({
        role: 'tool',
        toolResults,
      });

      const allCached = toolResults.length > 0 && toolResults.every((r) => r.result?.cached);
      consecutiveDuplicateRounds = allCached ? consecutiveDuplicateRounds + 1 : 0;
      if (consecutiveDuplicateRounds >= 2) {
        finalContent = finalContent || 'Completed workspace inspection across unique files; see tool trace above.';
        break;
      }
    }

    if (/^\s*(?:```(?:json)?\s*)?\{\s*"name"\s*:[\s\S]*"arguments"\s*:/i.test(String(finalContent || ''))) {
      finalContent = '';
    }

    if (!String(finalContent || '').trim() && !signal?.aborted) {
      const synthMessages = [...activeMessages];
      if (synthMessages[synthMessages.length - 1]?.role !== 'user') {
        synthMessages.push({
          role: 'user',
          content: toolTrace.length > 0
            ? 'Summarize your concrete answer in 2–5 crisp lines based strictly on the workspace tool results above. Do not call any tools.'
            : 'Answer the user\'s request directly in 2–5 crisp lines. Do not return an empty reply.',
        });
      }
      try {
        const { result: synthResult, activeRoute: synthRoute } = await this.invokeWithFailover({
          route: activeRoute,
          bot,
          systemPrompt: `${systemPrompt}\n\n[Synthesis step — tools are disabled. Provide a complete final response based on the inspected workspace files and command outputs.]`,
          summary: ctx.summary,
          messages: synthMessages,
          tools: [],
          onEvent,
          signal,
          stepLabel: 'Summary',
        });
        activeRoute = synthRoute;
        totalInputTokens += synthResult.usage?.inputTokens || 0;
        totalOutputTokens += synthResult.usage?.outputTokens || 0;
        totalCostUsd += synthResult.usage?.costUsd || 0;
        if (String(synthResult.content || '').trim()) {
          finalContent = synthResult.content;
        }
      } catch (synthErr) {
        if (synthErr?.name === 'AbortError' || signal?.aborted) {
          throw synthErr;
        }
      }
    }

    if (!String(finalContent || '').trim()) {
      finalContent = toolTrace.length
        ? 'Completed workspace tool steps without a final summary. Expand the tool trace below for details.'
        : `[${bot.name} returned an empty response from ${activeRoute.model.id}]`;
      onEvent?.({ type: 'token', botId: bot.id, delta: finalContent });
    }

    const latencyMs = Date.now() - startedAt;
    const isEmptyFallback =
      !toolTrace.length && String(finalContent || '').startsWith(`[${bot.name} returned an empty response`);
    if (!activeRoute.simulated) {
      let turnReward = isEmptyFallback ? 0.1 : 0.65;
      const errTools = toolTrace.filter((t) => t.status === 'error' || t.status === 'rejected').length;
      const okShellPass = toolTrace.some((t) => t.name === 'run_shell' && t.result?.exitCode === 0);
      const okFileOps = toolTrace.some((t) => (t.name === 'edit_file' || t.name === 'write_file') && t.status === 'ok');
      if (okShellPass) turnReward += 0.25;
      else if (okFileOps) turnReward += 0.12;
      if (latestPlan?.steps?.length && latestPlan.steps.every((s) => s.status === 'done')) turnReward += 0.1;
      turnReward -= errTools * 0.18;
      this.store.recordLearningOutcome({
        taskType,
        modelId: activeRoute.model.id,
        botId: bot.id,
        reward: turnReward,
        save: false,
      });
      if ((okShellPass || okFileOps) && String(finalContent || '').trim()) {
        const touched = toolTrace
          .filter((t) => (t.name === 'edit_file' || t.name === 'write_file') && t.args?.path)
          .map((t) => t.args.path)
          .slice(0, 3);
        const lessonNote = `${touched.length ? `Files [${touched.join(', ')}]: ` : ''}${String(finalContent).replace(/\s+/g, ' ').trim().slice(0, 180)}`;
        this.store.recordLesson({
          workspaceRoot: channelWs,
          taskType,
          botHandle: bot.handle,
          summary: lessonNote,
          score: okShellPass ? 0.9 : 0.78,
          save: false,
        });
      }
    }

    const assistantMsg = this.store.appendMessage(channel.id, {
      role: 'assistant',
      botId: bot.id,
      botName: bot.name,
      botAccent: bot.accent,
      delegatedBy: delegatedBy ? delegatedBy.handle : undefined,
      debateMeta: debateMeta || undefined,
      triage: triage || undefined,
      plan: latestPlan || undefined,
      content: finalContent,
      toolTrace,
      route: {
        tier: activeRoute.tier,
        taskType,
        modelId: activeRoute.model.id,
        modelLabel: activeRoute.model.label,
        provider: activeRoute.model.provider,
        simulated: activeRoute.simulated,
        reasons: activeRoute.reasons,
        latencyMs,
      },
      usage: {
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
        costUsd: totalCostUsd,
      },
    });

    this.store.recordAudit?.({
      type: 'llm_turn',
      actor: bot.handle,
      channelId: channel.id,
      provider: activeRoute.model.provider,
      modelId: activeRoute.model.id,
      latencyMs,
      costUsd: totalCostUsd,
      details: {
        tier: activeRoute.tier,
        taskType,
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
        toolsUsed: toolTrace.length,
        simulated: Boolean(activeRoute.simulated),
      },
    });

    onEvent?.({ type: 'bot_done', message: assistantMsg });
    return { message: assistantMsg, queuedHandoffs };
  }

  async runDebate({
    channel,
    prompt,
    roomBots,
    strategyMode = 'standard',
    triage = null,
    allowRound3Delegation = false,
    overrideMode,
    overrideModel,
    onEvent,
    requestApproval,
    signal,
  }) {
    const isEnsembleOrCollab = strategyMode === 'collaborate_or_ensemble';
    let participants = roomBots;
    if (isEnsembleOrCollab && roomBots.length > 3 && triage?.assessments?.length) {
      const scoreById = new Map(triage.assessments.map((a) => [a.botId, a.confidence || 0.5]));
      participants = [...roomBots]
        .sort((a, b) => {
          const pluginBonus = (x) => (x.pluginId || x.domainOnly ? 0.1 : x.id === 'scout' ? -0.15 : 0);
          return (scoreById.get(b.id) || 0.5) + pluginBonus(b) - ((scoreById.get(a.id) || 0.5) + pluginBonus(a));
        })
        .slice(0, 3);
    } else {
      participants = roomBots.slice(0, isEnsembleOrCollab ? 3 : 4);
    }
    const createdMessages = [];

    // Round 1: Opening independent positions (ensemble members do not copy each other in collaborate_or_ensemble)
    onEvent?.({
      type: 'debate_phase',
      round: 1,
      title: isEnsembleOrCollab ? 'Round 1 · Independent Capable Proposals' : 'Round 1 · Opening Positions',
    });
    const round1MsgIds = [];
    for (let i = 0; i < participants.length; i += 1) {
      const bot = participants[i];
      const directive = isEnsembleOrCollab
        ? `[Capable Specialists Selected (${participants.map((b) => `@${b.handle}`).join(', ')}) — Round 1 Independent Proposal for @${bot.handle} (${bot.role})]: ` +
          `Give your best independent solution in 3–5 crisp lines max (no essays). Keep inspection concise (2–3 reads max; do not write files yet) and state whether to WORK TOGETHER or use ENSEMBLE LEARNING.`
        : `[Debate Round 1 — Opening Position for @${bot.handle} (${bot.role})]: ` +
          `Give your specialty stance in 3–5 crisp lines max. Do not repeat peers—state only your concrete approach or key difference.`;

      const { message } = await this.runSingleBotTurn({
        channel,
        bot,
        turnPrompt: prompt,
        roomBots: participants,
        allowDelegation: false,
        debateMeta: { round: 1, phaseLabel: isEnsembleOrCollab ? 'Capable Proposal' : 'Opening Position', strategyMode },
        triage: i === 0 ? triage : null,
        excludeMessageIds: isEnsembleOrCollab ? [...round1MsgIds] : [],
        maxToolRounds: isEnsembleOrCollab ? 4 : 3,
        readOnlyTools: true,
        trailingDirective: directive,
        overrideMode,
        overrideModel,
        onEvent,
        requestApproval,
        signal,
      });
      round1MsgIds.push(message.id);
      createdMessages.push(message);
    }

    // Round 2: Cross-examination and rebuttal
    onEvent?.({
      type: 'debate_phase',
      round: 2,
      title: isEnsembleOrCollab ? 'Round 2 · Work Together vs. Ensemble Scoring' : 'Round 2 · Critique & Rebuttal',
    });
    for (const bot of participants) {
      const directive = isEnsembleOrCollab
        ? `[Debate Round 2 — Work Together vs. Ensemble Learning for @${bot.handle}]: ` +
          `Reply in 3–5 crisp lines max (no long headings). Score each peer @handle (0–10) in 1 short line and vote clearly: ` +
          `WORK TOGETHER (subtask split) OR ENSEMBLE LEARNING (name best @handle + 1-line reason).`
        : `[Debate Round 2 — Critique & Rebuttal for @${bot.handle}]: ` +
          `Reply in 3–5 crisp lines max: name the main flaw in a peer's @handle position and state your concise rebuttal or revision.`;

      const { message } = await this.runSingleBotTurn({
        channel,
        bot,
        turnPrompt: prompt,
        roomBots: participants,
        allowDelegation: false,
        debateMeta: { round: 2, phaseLabel: isEnsembleOrCollab ? 'Work Together vs Ensemble' : 'Critique & Rebuttal', strategyMode },
        maxToolRounds: 0,
        trailingDirective: directive,
        overrideMode,
        overrideModel,
        onEvent,
        requestApproval,
        signal,
      });
      createdMessages.push(message);
    }

    // Round 3: Moderator synthesis / consensus verdict
    const moderator = pickDebateModerator(participants, triage);
    onEvent?.({
      type: 'debate_phase',
      round: 3,
      title: isEnsembleOrCollab ? 'Round 3 · Best Strategy & Winner' : 'Round 3 · Consensus Verdict',
    });
    const moderatorHasWriteTools = Boolean(
      moderator?.tools?.includes('edit_file') || moderator?.tools?.includes('write_file')
    );
    const execHint = allowRound3Delegation
      ? moderatorHasWriteTools
        ? ' EXECUTION ACTIVE: Apply the winning code changes directly to workspace files now using edit_file/write_file and verify with run_shell (or delegate via delegate_to_agent). Do NOT dump code blocks for the user to copy-paste.'
        : ' EXECUTION ACTIVE: You do not have file-write tools, so call delegate_to_agent right now to hand off concrete file edits to @coder or a write-capable specialist instead of outputting code for the user to copy-paste.'
      : '';
    const round3Directive = isEnsembleOrCollab
      ? `[Debate Round 3 — Ensemble Judge / Team Verdict by @${moderator.handle}]: ` +
        `Reply in 3–5 crisp lines max: ` +
        `(1) mode & winner — WORK TOGETHER OR ENSEMBLE WINNER: @handle, ` +
        `(2) winning solution, (3) rejected flaw, (4) next step.` +
        execHint
      : `[Debate Round 3 — Final Consensus Verdict by @${moderator.handle}]: ` +
        `Reply in 3–5 crisp lines max: ` +
        `(1) winning answer, (2) rejected point & why, (3) trade-off, (4) next step.` +
        execHint;

    const { message: verdict, queuedHandoffs } = await this.runSingleBotTurn({
      channel,
      bot: moderator,
      turnPrompt: prompt,
      roomBots: participants,
      allowDelegation: allowRound3Delegation,
      debateMeta: {
        round: 3,
        phaseLabel: isEnsembleOrCollab ? 'Best Strategy & Verdict' : 'Consensus Verdict',
        strategyMode,
        leadHandle: moderator.handle,
      },
      trailingDirective: round3Directive,
      overrideMode,
      overrideModel,
      onEvent,
      requestApproval,
      signal,
    });
    createdMessages.push(verdict);

    // Reward ensemble winner in RL bandit stats when Round 3 names a winning @handle
    if (isEnsembleOrCollab && verdict?.content) {
      const winMatch = String(verdict.content).match(/(?:WINNER|BEST-AGENT WINNER|BEST AGENT)\s*:\s*@([a-z0-9_-]+)/i);
      const winHandle = winMatch?.[1]?.toLowerCase();
      const winnerBot = winHandle ? participants.find((b) => b.handle.toLowerCase() === winHandle) : null;
      if (winnerBot) {
        const winR1Msg = createdMessages.find((m) => m.botId === winnerBot.id && m.debateMeta?.round === 1);
        if (winR1Msg && !winR1Msg.route?.simulated) {
          this.store.recordLearningOutcome({
            taskType: verdict.route?.taskType || 'general',
            modelId: winR1Msg.route?.modelId || '',
            botId: winnerBot.id,
            reward: 0.94,
          });
        }
      }
    }

    const didWriteInRound3 = (verdict?.toolTrace || []).some(
      (t) => (t.name === 'edit_file' || t.name === 'write_file') && t.status === 'ok'
    );
    const dumpedCodeToPaste = /```[\s\S]{12,}```/.test(String(verdict?.content || ''));
    const explicitApplyOrFile = /\b(apply|write_file|edit_file)\b|[a-z0-9_-]+\.[a-z0-9]{1,8}\b/i.test(prompt);
    const effectiveHandoffs = [...(queuedHandoffs || [])];
    if (
      allowRound3Delegation &&
      !verdict?.route?.simulated &&
      !didWriteInRound3 &&
      !effectiveHandoffs.length &&
      (dumpedCodeToPaste || explicitApplyOrFile)
    ) {
      const executorBot =
        participants.find((b) => b.tools?.includes('edit_file') || b.tools?.includes('write_file')) ||
        this.store.getBot('coder');
      if (executorBot && executorBot.id !== moderator.id) {
        const autoTask = `Apply the Round 3 consensus solution directly to the workspace files using edit_file/write_file and verify with run_shell. Do not dump code snippets to paste.\n\nOriginal request: ${prompt}`;
        onEvent?.({ type: 'handoff', fromBot: moderator, toBot: executorBot, task: autoTask });
        effectiveHandoffs.push({
          bot: executorBot,
          prompt: autoTask,
          delegatedBy: moderator,
          depth: 1,
        });
      }
    }

    if (allowRound3Delegation && effectiveHandoffs.length) {
      for (const h of effectiveHandoffs.slice(0, participants.length)) {
        const { message: handoffMsg } = await this.runSingleBotTurn({
          channel,
          bot: h.bot,
          turnPrompt: h.prompt,
          delegatedBy: h.delegatedBy,
          depth: h.depth,
          roomBots: participants,
          allowDelegation: false,
          overrideMode,
          overrideModel,
          onEvent,
          requestApproval,
          signal,
        });
        createdMessages.push(handoffMsg);
      }
    }

    return createdMessages;
  }

  async runPluginImportTurn({ channel, prompt, attachments = [], pluginDeps = {}, onEvent, signal }) {
    const startedAt = Date.now();
    const importerBot = {
      id: 'plugin-importer',
      name: 'Plugin Importer',
      handle: 'plugin-importer',
      role: 'GitHub & Reel Plugin Importer',
      accent: '#D4A359',
    };
    const routeMeta = {
      tier: 'balanced',
      modelId: 'plugin-importer',
      modelLabel: 'Plugin Importer',
      provider: 'kestrel',
      simulated: false,
      reasons: ['dedicated plugin import pipeline'],
      latencyMs: 0,
    };

    onEvent?.({
      type: 'bot_start',
      bot: importerBot,
      route: { ...routeMeta, model: { id: 'plugin-importer', label: 'Plugin Importer', provider: 'kestrel' } },
    });

    const trimmed = String(prompt || '').trim();
    const hasMedia = Boolean(attachments?.length && attachments[0]?.data);
    let replyText = '';
    let latestPlan = null;
    let importedBot = null;
    let openExternalUrl = '';

    if (!hasMedia && /^(?:list|show|installed|plugins?|help|\?)$/i.test(trimmed)) {
      const plugins = this.store.state.plugins || [];
      replyText = [
        plugins.length
          ? `### Installed Plugins (${plugins.length})\n` +
            plugins.map((p) => `- **${p.name}** (\`${p.domain}\`) → @${p.botHandle} · source: \`${p.sourceLabel}\``).join('\n')
          : 'No plugins installed yet.',
        '',
        '### How to import here',
        '- Paste a **GitHub `.git` URL** (`https://github.com/owner/repo.git`)',
        '- Paste a **reel caption or mention** (even without a URL—I will search GitHub/internet, clone it, and create the worker)',
        '- Click **Attach Reel / Image** below to upload a downloaded `.mp4` reel (`≤20MB`) or screenshot (`.png`/`.jpg`), then hit **Send**',
        '- Run `remove <plugin-id>` to uninstall a plugin and its worker',
      ].join('\n');
    } else if (!hasMedia && /^(?:remove|rm|delete|uninstall)\s+(@?[\w-]+)$/i.test(trimmed)) {
      const targetId = trimmed.replace(/^(?:remove|rm|delete|uninstall)\s+@?/i, '').trim();
      try {
        const removed = this.store.removePlugin(targetId);
        replyText = `Removed plugin **${removed.name}** and its dedicated worker \`@${removed.botHandle}\`.`;
      } catch (err) {
        replyText = `Could not remove plugin: ${err.message}`;
      }
    } else {
      const steps = [
        { label: hasMedia ? 'Observe uploaded reel / screenshot & caption' : 'Inspect link, caption, or mention', status: 'in_progress' },
        { label: 'Search internet / GitHub if repo link not explicit', status: 'pending' },
        { label: 'Clone repository & recognize specialist domain', status: 'pending' },
        { label: 'Create dedicated worker agent & enroll in rooms', status: 'pending' },
      ];
      const pushPlan = () => {
        latestPlan = { goal: 'Import Plugin & Spawn Specialist Agent', steps: steps.map((s) => ({ ...s })) };
        onEvent?.({ type: 'plan_update', botId: importerBot.id, botName: importerBot.name, ...latestPlan });
      };
      pushPlan();

      try {
        const out = await installPluginsFromSource(
          trimmed,
          this.store,
          {
            joinRooms: true,
            media: attachments[0] || null,
            ...pluginDeps,
            signal,
            onStage: (stage, info = {}) => {
              if (stage === 'batch_item') {
                steps[0].status = 'done';
                steps[1].status = 'done';
                steps[2].label = `Import plugin ${info.index}/${info.total}: ${String(info.source || '').slice(0, 56)}`;
                steps[2].status = 'in_progress';
                pushPlan();
              } else if (stage === 'search') {
                steps[0].status = 'done';
                if (info?.query) {
                  steps[1].label = `Search internet / GitHub (${String(info.query).slice(0, 64)})`;
                }
                steps[1].status = 'in_progress';
                pushPlan();
              } else if (stage === 'clone') {
                steps[0].status = 'done';
                if (steps[1].status === 'in_progress') steps[1].status = 'done';
                if (info?.target) {
                  steps[2].label = `Clone repository (${String(info.target).slice(0, 64)})`;
                }
                steps[2].status = 'in_progress';
                pushPlan();
              } else if (stage === 'recognize') {
                steps[0].status = 'done';
                if (steps[1].status === 'in_progress') steps[1].status = 'done';
                if (info?.model) {
                  steps[2].label = `Recognize specialist domain (${info.model})`;
                }
                steps[2].status = 'in_progress';
                pushPlan();
              } else if (stage === 'install') {
                steps[0].status = 'done';
                steps[1].status = 'done';
                steps[2].status = 'done';
                if (info?.pluginType === 'behavior') {
                  steps[3].label = `Apply ${info.name || 'behavior'} rules globally`;
                } else if (info?.handle) {
                  steps[3].label = `Create @${info.handle} & enroll in rooms`;
                }
                steps[3].status = 'in_progress';
                pushPlan();
              }
            },
          }
        );

        for (const s of steps) s.status = 'done';
        pushPlan();
        if (!out.batch && out.results.length === 1) {
          const { plugin, bot, recognizedBy, searchQueryUsed, discoveredRepoUrl } = out.results[0];
          if (bot) {
            importedBot = { id: bot.id, handle: bot.handle, name: bot.name };
          }
          replyText = plugin.pluginType === 'behavior' || !bot
            ? [
                `### Imported Behavior Plugin: **${plugin.name}**`,
                `- **Purpose recognized:** ${plugin.domain} *(via \`${recognizedBy}\`)*`,
                `- **Agent creation:** Skipped (rules apply globally to existing agents)`,
                `- **Source:** \`${plugin.sourceLabel}\``,
                ...(searchQueryUsed ? [`- **Internet / GitHub search query:** \`${searchQueryUsed}\``] : []),
                ...(discoveredRepoUrl ? [`- **Resolved repo:** ${discoveredRepoUrl}`] : []),
                ...(plugin.behaviorRules ? [`- **Applied rules:** ${plugin.behaviorRules}`] : []),
                '',
                `> ${plugin.summary}`,
              ].join('\n')
            : [
                `### Imported Plugin: **${plugin.name}**`,
                `- **Domain recognized:** ${plugin.domain} *(via \`${recognizedBy}\`)*`,
                `- **Dedicated worker created:** \`@${bot.handle}\` (${bot.name})`,
                `- **Source:** \`${plugin.sourceLabel}\``,
                ...(searchQueryUsed ? [`- **Internet / GitHub search query:** \`${searchQueryUsed}\``] : []),
                ...(discoveredRepoUrl ? [`- **Resolved repo:** ${discoveredRepoUrl}`] : []),
                `- **Capabilities:** ${(plugin.capabilities || []).join(', ')}`,
                `- **Tools:** \`[${(bot.tools || []).join(', ')}]\``,
                '',
                `> ${plugin.summary}`,
                '',
                `\`@${bot.handle}\` now has its own workspace thread and has been added to team rooms so \`@all\` automatically evaluates it for matching tasks.`,
              ].join('\n');
        } else {
          const lastBotItem = [...out.results].reverse().find((r) => r.bot);
          if (lastBotItem?.bot) {
            importedBot = { id: lastBotItem.bot.id, handle: lastBotItem.bot.handle, name: lastBotItem.bot.name };
          }
          replyText = [
            `### Imported ${out.results.length} Plugins`,
            ...out.results.map(({ plugin, bot, recognizedBy }) =>
              plugin.pluginType === 'behavior' || !bot
                ? `- **${plugin.name}** → Behavior / Rules (${plugin.domain}, \`${recognizedBy}\`) — applied globally`
                : `- **${plugin.name}** → \`@${bot.handle}\` (${plugin.domain}, \`${recognizedBy}\`) — [${(plugin.capabilities || []).slice(0, 6).join(', ')}]`
            ),
            ...(out.errors?.length
              ? ['', '**Failed / skipped links:**', ...out.errors.map((e) => `- \`${e.source}\`: ${e.error}`)]
              : []),
          ].join('\n');
        }
      } catch (err) {
        if (err?.name === 'AbortError' || signal?.aborted) {
          replyText = '**Import stopped.**';
        } else {
          replyText = `**Import could not complete:** ${err.message}`;
          if (err?.sourceUrl) openExternalUrl = String(err.sourceUrl);
        }
      }
    }

    onEvent?.({ type: 'token', botId: importerBot.id, delta: replyText });
    routeMeta.latencyMs = Date.now() - startedAt;
    const msg = this.store.appendMessage(channel.id, {
      role: 'assistant',
      botId: importerBot.id,
      botName: importerBot.name,
      botAccent: importerBot.accent,
      plan: latestPlan || undefined,
      importedBot: importedBot || undefined,
      openExternalUrl: openExternalUrl || undefined,
      content: replyText,
      route: routeMeta,
      usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    });
    onEvent?.({ type: 'bot_done', message: msg });
    return [msg];
  }

  async sendMessage({
    channelId,
    prompt,
    attachments = [],
    pluginDeps = {},
    mode = 'direct',
    overrideMode,
    overrideModel,
    onEvent,
    requestApproval,
    signal,
  }) {
    const channel = this.store.getChannel(channelId);
    if (!channel) throw new Error(`Channel not found: ${channelId}`);

    const cleanAttMeta = Array.isArray(attachments)
      ? attachments.filter((a) => a?.name || a?.mimeType).map((a) => ({ name: a.name || 'media', mimeType: a.mimeType || '' }))
      : [];
    const userMsg = this.store.appendMessage(channel.id, {
      role: 'user',
      content: String(prompt || '').trim() || (cleanAttMeta.length ? `[Attached ${cleanAttMeta.map((a) => a.name).join(', ')}]` : ''),
      ...(cleanAttMeta.length ? { attachmentsMeta: cleanAttMeta } : {}),
    });
    onEvent?.({ type: 'user_message', message: userMsg });

    if (channel.kind === 'importer') {
      return this.runPluginImportTurn({ channel, prompt, attachments, pluginDeps, onEvent, signal });
    }

    const tempReq = parseTemporaryAgentRequest(prompt);
    if (tempReq) {
      if (tempReq.empty || !tempReq.task) {
        onEvent?.({ type: 'token', botId: 'kestrel', delta: 'Usage: `/temp <task>` or `"use a temporary agent to <task>"`. The agent is deleted automatically when done.' });
        const sysMsg = this.store.appendMessage(channel.id, {
          role: 'assistant',
          botId: 'kestrel',
          botName: 'Kestrel',
          content: 'Usage: `/temp <task>` or `"use a temporary agent to <task>"`. The agent is deleted automatically when done.',
        });
        onEvent?.({ type: 'bot_done', bot: { id: 'kestrel', name: 'Kestrel' }, message: sysMsg });
        return [sysMsg];
      }
      const isReadOnlyTask = /\b(review|audit|check|inspect|explain|find|search|analyze)\b/i.test(tempReq.task) &&
        !/\b(fix|edit|write|create|patch|implement|refactor|delete)\b/i.test(tempReq.task);
      const tempBot = this.store.createBot({
        name: tempReq.roleHint || 'Temporary Specialist',
        handle: `temp-${crypto.randomBytes(2).toString('hex')}`,
        role: 'Ephemeral task specialist (auto-removed after completion)',
        preferredTier: 'balanced',
        tools: isReadOnlyTask
          ? ['read_file', 'find_files', 'grep_search', 'list_dir']
          : ['read_file', 'find_files', 'grep_search', 'list_dir', 'write_file', 'edit_file', 'run_shell'],
        systemPrompt: [
          'You are a temporary single-task specialist agent created for this request only.',
          'Complete the task accurately using your workspace tools if needed, then report the verified result concisely.',
          RESPONDER_RULES,
        ].join('\n\n'),
      });
      onEvent?.({
        type: 'bot_status',
        botId: tempBot.id,
        status: `Spawned temporary agent @${tempBot.handle} (auto-deletes after task)…`,
      });
      try {
        const { message } = await this.runSingleBotTurn({
          channel,
          bot: tempBot,
          turnPrompt: tempReq.task,
          delegatedBy: null,
          depth: 0,
          roomBots: [tempBot],
          allowDelegation: false,
          attachments,
          overrideMode,
          overrideModel,
          onEvent,
          requestApproval,
          signal,
        });
        return [message];
      } finally {
        try {
          if (this.store.getBot(tempBot.id) && this.store.state.bots.length > 1) {
            this.store.deleteBot(tempBot.id);
          }
        } catch {
          // ignore cleanup error
        }
      }
    }

    const trimmedCmd = String(prompt || '').trim();
    if (trimmedCmd.startsWith('/')) {
      const [cmdRaw, ...restParts] = trimmedCmd.split(/\s+/);
      const cmd = cmdRaw.toLowerCase();
      const argText = restParts.join(' ').trim();
      const channelWs = this.store.getChannelWorkspaceRoot(channel);
      const replySystem = (text) => {
        onEvent?.({ type: 'token', botId: 'kestrel', delta: text });
        const sysMsg = this.store.appendMessage(channel.id, {
          role: 'assistant',
          botId: 'kestrel',
          botName: 'Kestrel',
          content: text,
        });
        onEvent?.({ type: 'bot_done', bot: { id: 'kestrel', name: 'Kestrel' }, message: sysMsg });
        return [sysMsg];
      };

      if (cmd === '/init') {
        const res = initProjectMemory(channelWs);
        return replySystem(res.created ? `Created \`${res.path}\` in workspace.` : `\`${res.path}\` already exists.`);
      }
      if (cmd === '/memory' && argText) {
        const file = appendProjectMemory(channelWs, argText);
        return replySystem(`Saved memory note to \`${file}\`.`);
      }
      if (cmd === '/permissions') {
        if (VALID_PERMISSION_MODES.has(argText)) {
          this.permissionMode = argText;
          return replySystem(`Permission mode set to \`${argText}\`.`);
        }
        return replySystem(`Current permission mode: \`${this.permissionMode}\`. Options: \`ask\`, \`auto_edit\`, \`plan_only\`.`);
      }
      if (cmd === '/effort') {
        if (VALID_EFFORT_LEVELS.has(argText)) {
          this.effort = argText;
          return replySystem(`Reasoning effort set to \`${argText}\`.`);
        }
        return replySystem(`Current effort: \`${this.effort}\`. Options: \`low\`, \`medium\`, \`high\`.`);
      }
      if (cmd === '/cost') {
        const st = this.store.getThread(channel.id)?.stats || {};
        return replySystem(`Thread usage: ${(st.inputTokens || 0) + (st.outputTokens || 0)} tokens · $${Number(st.costUsd || 0).toFixed(4)}`);
      }
      if (cmd === '/compact') {
        const comp = await this.compactChannel(channel.id);
        return replySystem(comp.compacted ? `Compacted ${comp.removedCount} older messages.` : comp.reason);
      }
      if (cmd === '/clear') {
        this.store.clearThread(channel.id);
        return replySystem('Cleared conversation history.');
      }
      if (cmd === '/mcp') {
        const trusted = this.store.isWorkspaceTrusted?.(channelWs) ?? false;
        const servers = Object.keys(loadMcpServers(channelWs, { trusted }));
        if (!trusted) {
          return replySystem('Workspace is untrusted for `.kestrel/` / `.claude/` hooks & MCP servers. Run `/trust` to enable them for this folder.');
        }
        return replySystem(servers.length ? `Configured MCP servers: ${servers.map((s) => `\`${s}\``).join(', ')}` : 'No MCP servers configured in `.kestrel/mcp.json` or `.claude/settings.json`.');
      }
      if (cmd === '/trust') {
        const trustedPath = this.store.trustWorkspace?.(channelWs) || channelWs;
        return replySystem(`Trusted workspace \`${trustedPath}\` for \`.kestrel/\` and \`.claude/\` hooks/MCP servers.`);
      }
      if (cmd === '/craft-transitions') {
        const res = applyCraftTransitionsToProject(channelWs);
        return replySystem(
          res.updated
            ? `Added the 10 High-Craft UI Transitions spec to \`${res.path}\`. Agents in this project will now apply them automatically.`
            : `\`${res.path}\` already includes the High-Craft UI Transitions spec.`
        );
      }
      if (cmd === '/undo') {
        const u = undoLastFileEdit(channelWs);
        if (u.ok) this.store.refreshProjectMindMap?.(channelWs);
        return replySystem(u.ok ? `Undid file edit: \`${u.path}\`` : u.error);
      }
      if (cmd === '/graph') {
        const map = this.store.refreshProjectMindMap?.(channelWs);
        return replySystem(
          map
            ? map.mermaid
              ? `${map.summaryText}\n\n\`\`\`mermaid\n${map.mermaid}\n\`\`\``
              : map.summaryText
            : 'No workspace files found to map.'
        );
      }
      if (cmd === '/budget') {
        const usd = Number(argText);
        if (argText === 'off' || argText === '0') {
          this.store.setGovernance({ dailyUsdBudget: 0 });
          return replySystem('Spend budget guardrail disabled.');
        }
        if (Number.isFinite(usd) && usd > 0) {
          this.store.setGovernance({ dailyUsdBudget: usd });
          return replySystem(`Spend budget guardrail set to $${usd.toFixed(2)}.`);
        }
        const cur = this.store.getGovernance()?.dailyUsdBudget || 0;
        return replySystem(cur > 0 ? `Current spend guardrail: $${cur.toFixed(2)}` : 'No spend guardrail set. Use `/budget 1.00` or `/budget off`.');
      }
      if (cmd === '/rewind') {
        const stack = this.checkpoints.get(channel.id) || [];
        const cp = stack.pop();
        if (!cp) return replySystem('No checkpoints available for this channel.');
        const thread = this.store.getThread(channel.id);
        if (thread) {
          thread.messages = thread.messages.slice(0, cp.messageCount);
          this.store.saveState();
        }
        while (getEditHistoryStatus().undoCount > cp.undoCount) {
          const u = undoLastFileEdit();
          if (!u.ok) break;
        }
        return replySystem(`Rewound conversation & file edits to checkpoint (${cp.messageCount} messages).`);
      }
      if (cmd === '/plan' && argText) {
        this.permissionMode = 'plan_only';
        prompt = argText;
      } else if (cmd === '/review') {
        prompt = 'Run `git diff` via run_shell and review all uncommitted changes for bugs, security issues, and missing tests.';
      } else if (cmd === '/pr') {
        prompt = [
          'Prepare a GitHub pull request for the current workspace changes:',
          '1. Run `git status -sb` and `git diff --stat` via run_shell.',
          '2. Run the project test suite (e.g. `npm test` or `pytest`) and verify it passes.',
          argText ? `3. Summarize changes for: ${argText}` : '3. Summarize the changes clearly.',
          '4. Only if tests pass and user approves pushing, run `gh pr create` with the verified test summary.',
        ].join('\n');
      }
    }

    const cpStack = this.checkpoints.get(channel.id) || [];
    cpStack.push({
      messageCount: Math.max(0, (this.store.getThread(channel.id)?.messages?.length || 1) - 1),
      undoCount: getEditHistoryStatus().undoCount,
    });
    if (cpStack.length > 20) cpStack.shift();
    this.checkpoints.set(channel.id, cpStack);

    const roomBots = (channel.botIds || []).map((id) => this.store.getBot(id)).filter(Boolean);

    const EXEC_TASK_RE = /\b(implement|build|create|fix|edit|write|patch|refactor|scaffold|test|run|complete|finish|apply|add|make|update|change|ship|port|setup|install|integrate|code|do\s+it|execute)\b/i;

    const isNormalSoloConvo = channel.kind === 'chat' && !channel.projectId;
    if (isNormalSoloConvo && roomBots.length >= 1) {
      const explicitMatch = hasExplicitBotMention(prompt, roomBots);
      const chosenBot = explicitMatch
        ? selectRoomBots(prompt, channel, this.store)[0]
        : selectBestSingleBotForNormalChat(
            prompt,
            roomBots,
            this.store,
            getWorkspaceSnapshot(this.store.getChannelWorkspaceRoot(channel))
          );
      const { message } = await this.runSingleBotTurn({
        channel,
        bot: chosenBot,
        turnPrompt: prompt,
        delegatedBy: null,
        depth: 0,
        roomBots: [chosenBot],
        allowDelegation: false,
        attachments,
        overrideMode,
        overrideModel,
        onEvent,
        requestApproval,
        signal,
      });
      return [message];
    }

    const isMultiAgent = (channel.kind === 'room' || (channel.kind === 'chat' && Boolean(channel.projectId))) && roomBots.length >= 2;
    if (mode === 'debate' && isMultiAgent) {
      return this.runDebate({
        channel,
        prompt,
        roomBots,
        allowRound3Delegation: EXEC_TASK_RE.test(prompt),
        overrideMode,
        overrideModel,
        onEvent,
        requestApproval,
        signal,
      });
    }

    // Single-voice intent routing in Direct mode (no voting/debate/delegation noise)
    if (isMultiAgent && mode !== 'debate' && !/@all\b/i.test(prompt) && !hasExplicitBotMention(prompt, roomBots)) {
      const isDebugTrace = ERROR_TRACE_RE.test(prompt);
      const isExecTask = isDebugTrace || EXEC_TASK_RE.test(prompt);
      const wsSnap = getWorkspaceSnapshot(this.store.getChannelWorkspaceRoot(channel));
      const chosenBot = isExecTask
        ? roomBots.find((b) => b.id === 'coder' || b.handle === 'coder') ||
          roomBots.find((b) => Array.isArray(b.tools) && (b.tools.includes('write_file') || b.tools.includes('edit_file'))) ||
          roomBots[0]
        : selectBestSingleBotForNormalChat(prompt, roomBots, this.store, wsSnap);
      const { message } = await this.runSingleBotTurn({
        channel,
        bot: chosenBot,
        turnPrompt: prompt,
        delegatedBy: null,
        depth: 0,
        roomBots: [chosenBot],
        allowDelegation: false,
        trailingDirective: isDebugTrace ? `${RESPONDER_RULES}\n\n${DEBUG_RESPONDER_RULES}` : RESPONDER_RULES,
        attachments,
        overrideMode,
        overrideModel,
        onEvent,
        requestApproval,
        signal,
      });
      return [message];
    }

    // Explicit @all team triage (or Debate mode): evaluate peers; 1 executes solo; >=2 collaborate or debate.
    if (isMultiAgent && /@all\b/i.test(prompt)) {
      const { triage, capableBots } = await this.assessRoomCapabilities({
        prompt,
        bots: roomBots,
        channelId: channel.id,
        onEvent,
        signal,
      });
      const cleanPrompt = triage.cleanPrompt;
      const isExecTask = EXEC_TASK_RE.test(cleanPrompt);

      if (capableBots.length >= 2) {
        return this.runDebate({
          channel,
          prompt: cleanPrompt,
          roomBots: capableBots,
          strategyMode: 'collaborate_or_ensemble',
          triage,
          allowRound3Delegation: isExecTask,
          overrideMode,
          overrideModel,
          onEvent,
          requestApproval,
          signal,
        });
      }

      const queue = capableBots.map((bot, idx) => ({
        bot,
        prompt: cleanPrompt,
        delegatedBy: null,
        depth: 0,
        triage: idx === 0 ? triage : null,
      }));
      const createdMessages = [];
      while (queue.length > 0) {
        const next = queue.shift();
        const { message, queuedHandoffs } = await this.runSingleBotTurn({
          channel,
          bot: next.bot,
          turnPrompt: next.prompt,
          delegatedBy: next.delegatedBy,
          depth: next.depth,
          roomBots: capableBots,
          triage: next.triage || null,
          attachments: next.depth === 0 ? attachments : [],
          overrideMode,
          overrideModel,
          onEvent,
          requestApproval,
          signal,
        });
        createdMessages.push(message);
        for (const h of queuedHandoffs) queue.push(h);
      }
      return createdMessages;
    }

    const initialBots = selectRoomBots(prompt, channel, this.store);
    const queue = initialBots.map((bot) => ({ bot, prompt, delegatedBy: null, depth: 0 }));
    const createdMessages = [];

    while (queue.length > 0) {
      const next = queue.shift();
      const { message, queuedHandoffs } = await this.runSingleBotTurn({
        channel,
        bot: next.bot,
        turnPrompt: next.prompt,
        delegatedBy: next.delegatedBy,
        depth: next.depth,
        roomBots,
        attachments: next.depth === 0 ? attachments : [],
        overrideMode,
        overrideModel,
        onEvent,
        requestApproval,
        signal,
      });
      createdMessages.push(message);
      for (const h of queuedHandoffs) {
        queue.push(h);
      }
    }

    return createdMessages;
  }

  async compactChannel(channelId, { keepRecent = 4 } = {}) {
    const thread = this.store.getThread(channelId);
    if (!thread || thread.messages.length <= keepRecent) {
      return { compacted: false, reason: 'Thread is already compact.', thread };
    }

    const cutoff = thread.messages.length - keepRecent;
    const older = thread.messages.slice(0, cutoff);
    const recent = thread.messages.slice(cutoff);

    let newSummary = deterministicSummary(older, thread.summary);
    const fastPick = selectAvailableModelForTier('fast', this.store);

    if (!fastPick.simulated) {
      try {
        const transcript = older
          .map((m) => `${m.role === 'user' ? 'User' : m.botName || 'Bot'}: ${m.content}`)
          .join('\n\n')
          .slice(0, 24000);
        const res = await invokeModel({
          store: this.store,
          bot: { name: 'Compactor' },
          route: { ...fastPick, tier: 'fast', reasons: ['compaction'] },
          systemPrompt:
            'Compress the conversation into concise bullet points preserving verified file paths, decisions, open tasks, and constraints. Maximum 12 bullets.',
          summary: thread.summary,
          messages: [{ role: 'user', content: transcript }],
          tools: [],
        });
        if (res.content?.trim()) {
          newSummary = res.content.trim();
        }
      } catch {
        // Fallback to deterministic summary already prepared
      }
    }

    thread.summary = newSummary;
    thread.compactedCount += older.length;
    thread.messages = recent;
    this.store.saveState();
    return { compacted: true, removedCount: older.length, thread };
  }
}
