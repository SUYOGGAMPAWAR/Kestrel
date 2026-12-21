import { invokeModel } from './providers.js';
import { selectAvailableModelForTier } from './router.js';
import { TOOL_DEFINITIONS } from './tools.js';

const VALID_TOOLS = new Set(TOOL_DEFINITIONS.map((t) => t.name));
const VALID_TIERS = new Set(['fast', 'balanced', 'frontier']);
const ACCENT_PALETTE = ['#D4A359', '#7FB069', '#7BA6C9', '#C98F6B', '#8AB8A8', '#B48EAD'];

function pickAccent(seed = '') {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return ACCENT_PALETTE[hash % ACCENT_PALETTE.length];
}

export function sanitizeHandle(raw) {
  return (
    String(raw || 'agent')
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 28) || 'agent'
  );
}

export function deterministicAgentSpec(brief) {
  const text = String(brief || '').trim();
  const lower = text.toLowerCase();

  const isSecurity = /\b(security|audit|auditor|pentest|vuln|threat|auth|compliance)\b/.test(lower);
  const isArchitect = /\b(architect|design|review|reviewer|staff|principal|system|scale|distributed|debug|perf|performance|optimiz|benchmark|concurren|migration)\b/.test(lower);
  const isFast = /\b(fast|quick|triage|summari|docs|writer|changelog|format|translate|assistant)\b/.test(lower);
  const needsWrite = /\b(build|implement|code|fix|test|qa|refactor|script|edit|create|develop|engineer|migration)\b/.test(lower);
  const needsShell = /\b(test|qa|debug|shell|cli|run|build|deploy|docker|git|bench|benchmark)\b/.test(lower);

  const preferredTier = isSecurity || isArchitect ? 'frontier' : isFast && !needsWrite ? 'fast' : 'balanced';
  const routingMode = isSecurity || isArchitect ? 'tier' : 'auto';

  const tools = ['list_files', 'find_files', 'grep_search', 'read_file', 'fetch_url'];
  if (needsWrite && !isSecurity) tools.push('edit_file', 'write_file', 'create_document');
  if (needsShell || needsWrite) tools.push('run_shell');

  // Extract concise name from brief
  const cleaned = text
    .replace(/^(create|make|build|add|generate)\s+(me\s+)?(an?\s+)?/i, '')
    .replace(/\b(agent|bot|chatbot|assistant|specialist)\b/gi, '')
    .trim();
  const words = cleaned.split(/\s+/).filter(Boolean).slice(0, 3);
  const name = words.length
    ? words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ')
    : 'Custom Specialist';
  const handle = sanitizeHandle(words.join('-') || 'specialist');

  const role = text.length > 56 ? `${text.slice(0, 53)}…` : text || 'Domain Specialist';

  const systemPrompt = [
    `You are ${name}, an elite specialist focused on: ${text || 'high-accuracy engineering support'}.`,
    'Inspect relevant workspace files directly with read_file and list_files before making assertions.',
    tools.includes('write_file')
      ? 'Make minimal, surgical edits aligned with existing project patterns and verify every change.'
      : 'Keep analysis read-only and cite exact file paths, symbols, and concrete remediation steps.',
    tools.includes('run_shell')
      ? 'Run targeted checks or tests via run_shell to validate your claims rather than assuming success.'
      : 'Flag any unverified assumptions explicitly instead of guessing.',
  ].join(' ');

  return {
    name,
    handle,
    role,
    accent: pickAccent(handle),
    routingMode,
    preferredTier,
    pinnedModel: '',
    tools,
    systemPrompt,
  };
}

export function normalizeAgentSpec(raw, fallbackBrief = '') {
  const base = deterministicAgentSpec(fallbackBrief || raw?.role || raw?.name || 'specialist');
  const name = String(raw?.name || base.name).trim().slice(0, 40) || base.name;
  const handle = sanitizeHandle(raw?.handle || name);
  const role = String(raw?.role || base.role).trim().slice(0, 80) || base.role;
  const preferredTier = VALID_TIERS.has(raw?.preferredTier) ? raw.preferredTier : base.preferredTier;
  const routingMode = ['auto', 'tier', 'pinned'].includes(raw?.routingMode) ? raw.routingMode : base.routingMode;
  const rawTools = Array.isArray(raw?.tools) ? raw.tools.filter((t) => VALID_TOOLS.has(t)) : base.tools;
  const tools = rawTools.length ? [...new Set(rawTools)] : ['list_files', 'find_files', 'grep_search', 'read_file'];
  const systemPrompt = String(raw?.systemPrompt || base.systemPrompt).trim() || base.systemPrompt;
  const capabilities = Array.isArray(raw?.capabilities)
    ? [...new Set(raw.capabilities.map((c) => String(c || '').trim().toLowerCase()).filter(Boolean))].slice(0, 24)
    : [];

  return {
    name,
    handle,
    role,
    accent: pickAccent(handle),
    routingMode,
    preferredTier,
    pinnedModel: '',
    capabilities,
    ...(raw?.pluginId ? { pluginId: String(raw.pluginId) } : {}),
    ...(raw?.domainOnly ? { domainOnly: true } : {}),
    tools,
    systemPrompt,
  };
}

export async function generateAgentSpec(brief, store) {
  const text = String(brief || '').trim();
  if (!text) {
    throw new Error('Describe what kind of agent you want to create.');
  }

  const pick = selectAvailableModelForTier('balanced', store);
  if (pick.simulated) {
    return { spec: deterministicAgentSpec(text), generatedBy: 'heuristic' };
  }

  const factoryPrompt = [
    'Design a high-caliber autonomous AI agent specification as strict JSON (no markdown fences, no commentary).',
    'Allowed tools: ["list_files", "find_files", "grep_search", "read_file", "edit_file", "write_file", "run_shell", "fetch_url"]. Follow least privilege (omit edit_file/write_file/run_shell for pure review/audit roles).',
    'Allowed preferredTier: "fast" | "balanced" | "frontier". Use "frontier" for architecture, security, debugging, or deep review.',
    'Allowed routingMode: "auto" | "tier".',
    'The systemPrompt must enforce inspecting files before claiming facts, checking edge cases, and verifying outcomes.',
    'Return JSON object with exact keys: name, handle, role, preferredTier, routingMode, tools, systemPrompt.',
  ].join('\n');

  try {
    const res = await invokeModel({
      store,
      bot: { name: 'AgentFactory' },
      route: { ...pick, tier: pick.model.tier, reasons: ['agent factory'] },
      systemPrompt: factoryPrompt,
      summary: '',
      messages: [{ role: 'user', content: `Create an agent for: ${text}` }],
      tools: [],
    });

    const jsonMatch = String(res.content || '').match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      return {
        spec: normalizeAgentSpec(parsed, text),
        generatedBy: pick.model.id,
      };
    }
  } catch {
    // Fall back gracefully to deterministic synthesis
  }

  return { spec: deterministicAgentSpec(text), generatedBy: 'heuristic' };
}
