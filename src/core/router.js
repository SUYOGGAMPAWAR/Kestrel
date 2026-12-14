import { DEFAULT_TIER_PREFERENCE, MODEL_CATALOG, findModel } from './catalog.js';

const FRONTIER_PATTERNS = [
  /\b(architect|architecture|system design|trade-?off|threat model|security audit|vulnerability|race condition|deadlock|distributed|consensus|refactor across|migrate|migration|benchmark|optimi[sz]e|root cause|post-?mortem|invariants)\b/i,
];

const FAST_PATTERNS = [
  /^(hi|hello|hey|yo|thanks|thank you|ok|cool|ping)\b/i,
  /\b(tldr|tl;dr|summari[sz]e|bullet points|what is|define|explain briefly|translate|format this|rename|list files)\b/i,
];

const CODING_PATTERNS = [
  /\b(implement|build|fix|debug|test|write|edit|patch|run|shell|command|script|function|class|api|endpoint|bug|error|stack trace|npm|git|docker|sql)\b/i,
  /```/,
];

const GAME_PATTERNS = [
  /\b(game|gameplay|player|level|enemy|quest|rpg|npc|combat|shader|godot|unity|unreal|pygame|phaser|canvas|collision|physics|sprite|tilemap|inventory|fps|platformer)\b/i,
];

export function classifyTaskCategory(prompt, workspaceInfo = '') {
  const combined = `${String(prompt || '')}\n${String(workspaceInfo || '')}`;
  if (GAME_PATTERNS.some((re) => re.test(combined))) return 'game';
  if (/\b(docker|kubernetes|k8s|terraform|argocd|ci\/cd|devops|mlops|helm|prometheus|grafana)\b/i.test(combined)) return 'devops';
  if (FRONTIER_PATTERNS.some((re) => re.test(combined))) return 'architecture';
  if (CODING_PATTERNS.some((re) => re.test(combined))) return 'coding';
  if (FAST_PATTERNS.some((re) => re.test(combined))) return 'lookup';
  return 'general';
}

export function classifyPromptTier(prompt, historyLength = 0) {
  const rawText = String(prompt || '').trim();
  const text = rawText.replace(/@[a-z0-9_-]+/gi, '').trim() || rawText;
  const reasons = [];

  if (!text) {
    return { tier: 'fast', reasons: ['empty prompt'] };
  }

  let score = 0;
  const hasFrontier = FRONTIER_PATTERNS.some((re) => re.test(text));
  const hasCoding = CODING_PATTERNS.some((re) => re.test(text));
  const hasFast = FAST_PATTERNS.some((re) => re.test(text));
  const isExecutionContinuation = /\b(do it|go ahead|proceed|complete|finish|execute|start building|make it)\b/i.test(text);

  if (text.length > 650) {
    score += 2;
    reasons.push('long prompt');
  } else if (text.length < 90 && !hasFrontier && !isExecutionContinuation && historyLength < 2) {
    score -= 1;
    reasons.push('short prompt');
  }

  if (historyLength > 10) {
    score += 1;
    reasons.push('deep thread context');
  }

  if (hasFrontier) {
    score += 3;
    reasons.push('architecture/high-rigor intent');
  }

  if (hasCoding || isExecutionContinuation) {
    score += 1;
    reasons.push('code/tool execution intent');
  }

  if (hasFast && score <= 1 && !isExecutionContinuation) {
    score -= 2;
    reasons.push('quick lookup/summary intent');
  }

  if (score >= 3) return { tier: 'frontier', reasons };
  if (score <= -1) return { tier: 'fast', reasons };
  return { tier: 'balanced', reasons: reasons.length ? reasons : ['standard reasoning/coding'] };
}

export function selectCandidateModelsForTier(
  tier,
  store,
  preferredModelId = '',
  cooldownMap = null,
  providerCooldownMap = null,
  taskType = ''
) {
  const extraModels = store.getAllModels ? store.getAllModels() : [];
  const hasProviderAccess = (providerId) => {
    if (providerId === 'ollama') {
      return Boolean(store.getApiKey('ollama') || extraModels.some((m) => m.provider === 'ollama'));
    }
    return Boolean(store.getApiKey(providerId));
  };

  const now = Date.now();
  const isCooled = (m) =>
    Boolean((cooldownMap && (cooldownMap.get(m.id) || 0) > now) || (providerCooldownMap && (providerCooldownMap.get(m.provider) || 0) > now));
  const isSavedLocally = (providerId) => Boolean(store.keys?.[providerId]);

  const localReady = [];
  const envReady = [];
  const cooled = [];
  const seen = new Set();

  const NON_CHAT_MODEL_RE =
    /\b(whisper|tts|guard|embed|moderation|orpheus|playai|kokoro|speech|audio|rerank|dall-e|imagen|veo|sora|flux|stable-diffusion|bge)\b/i;

  const pushCandidate = (model, fallbackUsed) => {
    if (!model || seen.has(model.id) || NON_CHAT_MODEL_RE.test(model.id) || !hasProviderAccess(model.provider)) return;
    seen.add(model.id);
    if (isCooled(model)) cooled.push({ model, fallbackUsed });
    else if (isSavedLocally(model.provider)) localReady.push({ model, fallbackUsed });
    else envReady.push({ model, fallbackUsed });
  };

  if (preferredModelId) {
    pushCandidate(findModel(preferredModelId, extraModels), false);
  }

  const orderedTiers =
    tier === 'frontier'
      ? ['frontier', 'balanced', 'fast']
      : tier === 'fast'
        ? ['fast', 'balanced', 'frontier']
        : ['balanced', 'frontier', 'fast'];

  for (const candidateTier of orderedTiers) {
    const prefs = DEFAULT_TIER_PREFERENCE[candidateTier] || [];
    for (const id of prefs) {
      pushCandidate(findModel(id, extraModels), candidateTier !== tier);
    }
    for (const m of [...MODEL_CATALOG, ...extraModels]) {
      if (m.tier === candidateTier) {
        pushCandidate(m, candidateTier !== tier);
      }
    }
  }

  for (const m of extraModels) {
    pushCandidate(m, true);
  }

  // Contextual Bandit (UCB1) re-ranking within same-tier locally saved candidates once reward data exists
  const modelStats = taskType ? store.state?.learning?.modelStats || {} : {};
  const exactTierLocal = localReady.filter((c) => !c.fallbackUsed);
  const totalPulls = exactTierLocal.reduce((acc, c) => acc + (modelStats[`${taskType}::${c.model.id}`]?.pulls || 0), 0);
  if (!preferredModelId && taskType && exactTierLocal.length >= 2 && totalPulls >= 2) {
    const fallbackLocal = localReady.filter((c) => c.fallbackUsed);
    const ucbScore = (cand, origIdx) => {
      const s = modelStats[`${taskType}::${cand.model.id}`];
      const pulls = s?.pulls || 0;
      const avg = pulls > 0 ? s.avgReward : 0.55;
      const explore = 0.35 * Math.sqrt(Math.log(totalPulls + 1) / (pulls + 1));
      return { score: avg + explore, origIdx };
    };
    const rankedExact = exactTierLocal
      .map((cand, idx) => ({ cand: { ...cand, rlApplied: true }, ...ucbScore(cand, idx) }))
      .sort((a, b) => b.score - a.score || a.origIdx - b.origIdx)
      .map((x) => x.cand);
    return [...rankedExact, ...fallbackLocal, ...envReady, ...cooled];
  }

  return [...localReady, ...envReady, ...cooled];
}

export function selectAvailableModelForTier(
  tier,
  store,
  preferredModelId = '',
  cooldownMap = null,
  providerCooldownMap = null,
  taskType = ''
) {
  const extraModels = store.getAllModels ? store.getAllModels() : [];
  const candidates = selectCandidateModelsForTier(tier, store, preferredModelId, cooldownMap, providerCooldownMap, taskType);
  if (candidates.length) {
    return { ...candidates[0], simulated: false };
  }

  const nominalId = (DEFAULT_TIER_PREFERENCE[tier] || DEFAULT_TIER_PREFERENCE.balanced)[0];
  return {
    model: findModel(nominalId, extraModels) || MODEL_CATALOG[0],
    fallbackUsed: false,
    simulated: true,
  };
}

export function resolveRoute({ prompt, bot, store, thread, overrideMode, overrideModel, cooldownMap, providerCooldownMap, taskType = '' }) {
  const historyLength = thread?.messages?.length || 0;
  const mode = overrideMode || bot.routingMode || 'auto';
  const category = taskType || classifyTaskCategory(prompt);

  let targetTier = bot.preferredTier || 'balanced';
  let reasons = [`bot default (${targetTier})`];

  if (mode === 'pinned' && (overrideModel || bot.pinnedModel)) {
    const chosenId = overrideModel || bot.pinnedModel;
    const picked = selectAvailableModelForTier(targetTier, store, chosenId, cooldownMap, providerCooldownMap, category);
    return {
      mode: 'pinned',
      tier: picked.model.tier,
      model: picked.model,
      simulated: picked.simulated,
      fallbackUsed: picked.fallbackUsed,
      taskType: category,
      reasons: [`pinned to ${chosenId}`],
    };
  }

  if (mode === 'fast' || mode === 'balanced' || mode === 'frontier') {
    targetTier = mode;
    reasons = [`manual tier (${mode})`];
  } else if (mode === 'tier') {
    targetTier = bot.preferredTier || 'balanced';
    reasons = [`bot tier policy (${targetTier})`];
  } else {
    const classified = classifyPromptTier(prompt, historyLength);
    targetTier = classified.tier;
    reasons = classified.reasons;
  }

  const picked = selectAvailableModelForTier(targetTier, store, overrideModel || '', cooldownMap, providerCooldownMap, category);
  if (picked.rlApplied) reasons = [...reasons, `RL UCB1 (${category})`];
  return {
    mode,
    tier: targetTier,
    model: picked.model,
    simulated: picked.simulated,
    fallbackUsed: picked.fallbackUsed,
    taskType: category,
    reasons,
  };
}

export function hasExplicitBotMention(prompt, bots = []) {
  const text = String(prompt || '');
  if (/@all\b/i.test(text)) return false;
  return bots.some((bot) => new RegExp(`@${bot.handle}\\b`, 'i').test(text));
}

export function selectRoomBots(prompt, channel, store) {
  const memberBots = (channel.botIds || [])
    .map((id) => store.getBot(id))
    .filter(Boolean);

  if (!memberBots.length) return [];
  if (!['room', 'chat'].includes(channel.kind) || memberBots.length === 1) {
    return [memberBots[0]];
  }

  const text = String(prompt || '');
  if (/@all\b/i.test(text)) {
    return memberBots;
  }

  const mentioned = [];
  for (const bot of memberBots) {
    const re = new RegExp(`@${bot.handle}\\b`, 'i');
    if (re.test(text)) {
      mentioned.push(bot);
    }
  }
  if (mentioned.length) return mentioned;

  // Smart speaker routing based on intent
  const classified = classifyPromptTier(text);
  if (classified.tier === 'frontier') {
    const arch = memberBots.find((b) => b.id === 'architect' || b.preferredTier === 'frontier');
    if (arch) return [arch];
  }
  if (classified.tier === 'fast' && !CODING_PATTERNS.some((re) => re.test(text))) {
    const scout = memberBots.find((b) => b.id === 'scout' || b.preferredTier === 'fast');
    if (scout) return [scout];
  }
  const coder = memberBots.find((b) => b.id === 'coder' || b.tools?.includes('run_shell'));
  return [coder || memberBots[0]];
}

const GENERIC_CAP_WORDS = new Set([
  'agent', 'plugin', 'specialist', 'domain', 'engineering', 'engineer', 'developer', 'assistant',
  'system', 'tools', 'tool', 'work', 'task', 'tasks', 'mode', 'fast', 'balanced', 'frontier', 'custom',
  'architect', 'architecture', 'design', 'designer', 'model', 'models', 'modeling', 'code', 'coding',
  'build', 'review', 'audit', 'debug', 'debugging', 'data', 'file', 'files', 'project', 'workflow',
  'api', 'docs', 'doc', 'spec', 'specs', 'test', 'testing', 'ops', 'plan', 'senior', 'dev', 'guide',
  'optimization', 'performance',
]);

function expandBotKeywords(bot) {
  const tokens = new Set();
  const sources = [
    ...(Array.isArray(bot?.capabilities) ? bot.capabilities : []),
    bot?.name || '',
    bot?.handle || '',
    bot?.role || '',
  ];
  for (const src of sources) {
    for (const part of String(src).toLowerCase().split(/[^a-z0-9+#.]+/)) {
      if (
        (part.length >= 3 || part === 'ai' || part === 'ml' || part === 'ui' || part === 'ux' || part === '3d' || part === 'go' || part === 'c') &&
        !GENERIC_CAP_WORDS.has(part)
      ) {
        tokens.add(part);
      }
    }
  }
  return [...tokens];
}

export function evaluateBotCapabilityLocal(bot, prompt, peerBots = [], workspaceInfo = '') {
  const clean = String(prompt || '').replace(/@all\b/gi, '').trim();
  const searchable = `${clean}\n${String(workspaceInfo || '')}`;
  const lower = searchable.toLowerCase();
  const keywords = expandBotKeywords(bot);
  const hits = keywords.filter((kw) => {
    const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[^a-z0-9])${escaped}(s|ing|ed)?($|[^a-z0-9])`, 'i').test(lower);
  });

  // Check if a specialized peer domain matches strongly while we are only a generic helper
  const hasDomainSpecialistPeer = peerBots.some((p) => {
    if (p.id === bot.id || !(p.pluginId || p.domainOnly)) return false;
    const pKeywords = expandBotKeywords(p);
    return pKeywords.some((kw) => new RegExp(`(^|[^a-z0-9])${kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(s|ing|ed)?($|[^a-z0-9])`, 'i').test(lower));
  });

  // Plugin / domain-locked specialist agents strictly match their domain capabilities
  if (bot.pluginId || bot.domainOnly) {
    if (hits.length >= 1) {
      return {
        botId: bot.id,
        botHandle: bot.handle,
        botName: bot.name,
        botAccent: bot.accent,
        capable: true,
        confidence: Math.min(0.98, 0.78 + hits.length * 0.06),
        reason: `Domain match (${hits.slice(0, 3).join(', ')})`,
      };
    }
    return {
      botId: bot.id,
      botHandle: bot.handle,
      botName: bot.name,
      botAccent: bot.accent,
      capable: false,
      confidence: 0.1,
      reason: `Outside ${bot.name} plugin domain`,
    };
  }

  if (bot.id === 'scout' || bot.handle === 'scout') {
    const isLookup = /\b(list|find|search|where|map|status|overview|read|inspect|which files|repo|workspace|codebase|readme|summari[sz]e)\b/i.test(clean);
    const isBuildOrDomain = /\b(implement|build|create|write|edit|patch|fix|refactor|migrate|architect|design|shader|game|godot|unity|unreal|binding)\b/i.test(clean);
    if (isLookup && !isBuildOrDomain && !hasDomainSpecialistPeer) {
      return {
        botId: bot.id,
        botHandle: bot.handle,
        botName: bot.name,
        botAccent: bot.accent,
        capable: true,
        confidence: 0.85,
        reason: 'Fast codebase lookup & summarization vs peers',
      };
    }
    return {
      botId: bot.id,
      botHandle: bot.handle,
      botName: bot.name,
      botAccent: bot.accent,
      capable: false,
      confidence: 0.2,
      reason: hasDomainSpecialistPeer ? 'Specialist peer covers domain better — skipped' : 'Non-lookup build/design task — skipped',
    };
  }

  if (bot.id === 'architect' || bot.handle === 'architect') {
    const isDesign =
      FRONTIER_PATTERNS.some((re) => re.test(clean)) ||
      /\b(idea|ideas|project|architect|design|strategy|trade-?off|review|audit|compare|scal|invariant|pipeline|devops|ai|ml|digital twin|multiplayer|engine|security)\b/i.test(clean);
    const isTinyLookup = /^(list files|rename|format|hello|hi|ping|fix typo)\b/i.test(clean);
    if (isDesign && !isTinyLookup) {
      return {
        botId: bot.id,
        botHandle: bot.handle,
        botName: bot.name,
        botAccent: bot.accent,
        capable: true,
        confidence: 0.86,
        reason: 'Systems architecture, design & trade-off analysis',
      };
    }
    return {
      botId: bot.id,
      botHandle: bot.handle,
      botName: bot.name,
      botAccent: bot.accent,
      capable: false,
      confidence: 0.25,
      reason: 'No architectural or system design scope',
    };
  }

  if (bot.id === 'coder' || bot.handle === 'coder') {
    const isImpl =
      CODING_PATTERNS.some((re) => re.test(clean)) ||
      /\b(idea|project|code|program|script|controller|movement|app|server|test|devops|ml|ai|refactor|bug)\b/i.test(clean);
    const isReadOnlyOrExplain =
      /\b(audit|threat model|vulnerability|summarize|explain|review only|tips)\b/i.test(clean) &&
      !/\b(implement|build|create|fix|edit|write|patch|refactor)\b/i.test(clean);
    if (isImpl && !isReadOnlyOrExplain) {
      return {
        botId: bot.id,
        botHandle: bot.handle,
        botName: bot.name,
        botAccent: bot.accent,
        capable: true,
        confidence: 0.84,
        reason: 'Implementation, scripting & test verification',
      };
    }
    return {
      botId: bot.id,
      botHandle: bot.handle,
      botName: bot.name,
      botAccent: bot.accent,
      capable: false,
      confidence: 0.22,
      reason: 'Read-only or non-implementation task',
    };
  }

  // Preset / custom domain specialists
  if (hits.length >= 1) {
    return {
      botId: bot.id,
      botHandle: bot.handle,
      botName: bot.name,
      botAccent: bot.accent,
      capable: true,
      confidence: Math.min(0.95, 0.78 + hits.length * 0.05),
      reason: `Specialist match (${hits.slice(0, 3).join(', ')})`,
    };
  }

  return {
    botId: bot.id,
    botHandle: bot.handle,
    botName: bot.name,
    botAccent: bot.accent,
    capable: false,
    confidence: 0.15,
    reason: `Outside ${bot.name} specialization`,
  };
}
