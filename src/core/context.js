export function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(String(text).length / 4);
}

export function buildContextMessages(thread, { maxMessages = 12, maxChars = 24000 } = {}) {
  const all = thread?.messages || [];
  const selected = [];
  let charBudget = Math.max(0, Number(maxChars) || 0);

  // Walk newest -> oldest so recent turns are always preserved
  for (let i = all.length - 1; i >= 0 && selected.length < maxMessages; i -= 1) {
    const m = all[i];
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    let text = String(m.content || '').trim();
    if (!text) continue;
    const prefix = m.botName && m.role === 'assistant' ? `[${m.botName}]: ` : '';
    if (selected.length === 0 && prefix.length + text.length > charBudget) {
      const marker = '\n...[truncated]';
      const allow = Math.max(0, charBudget - prefix.length - marker.length);
      text = allow > 0 ? `${text.slice(0, allow)}${marker}` : text.slice(0, Math.max(0, charBudget - prefix.length));
    }
    const cost = prefix.length + text.length;
    if (selected.length > 0 && charBudget - cost < 0) break;
    charBudget -= cost;
    selected.unshift({
      role: m.role,
      content: `${prefix}${text}`,
    });
  }

  return {
    summary: thread?.summary || '',
    messages: selected,
    estimatedInputTokens: estimateTokens(thread?.summary || '') + selected.reduce((acc, m) => acc + estimateTokens(m.content), 0),
  };
}

export function deterministicSummary(messages, priorSummary = '') {
  const decisions = [];
  const files = new Set();
  const openTasks = [];
  const excerpts = [];

  for (const m of messages || []) {
    const tag = m.role === 'user' ? 'User' : (m.botName || 'Assistant');
    const raw = String(m.content || '');
    const clean = raw.replace(/\s+/g, ' ').trim();
    if (!clean) continue;

    for (const match of raw.matchAll(/\b(?:[a-z0-9._-]+\/)+[a-z0-9._-]+\.[a-z0-9]+\b/gi)) {
      if (files.size < 16) files.add(match[0]);
    }
    for (const sent of clean.split(/(?<=[.!?])\s+/)) {
      if (/\b(decided|decision|agreed|use|using|switched to|must|never|always|constraint|keep)\b/i.test(sent) && decisions.length < 6) {
        decisions.push(`- ${sent.slice(0, 220)}`);
      } else if (/\b(todo|next|remaining|pending|need to|fix|failing|blocked)\b/i.test(sent) && openTasks.length < 6) {
        openTasks.push(`- ${sent.slice(0, 220)}`);
      }
    }
    excerpts.push(`- ${tag}: ${clean.slice(0, 180)}${clean.length > 180 ? '...' : ''}`);
  }

  const sections = [];
  if (priorSummary) sections.push(priorSummary.trim());
  if (decisions.length) sections.push(`Decisions & Constraints:\n${decisions.join('\n')}`);
  if (files.size) sections.push(`Files Referenced: ${[...files].join(', ')}`);
  if (openTasks.length) sections.push(`Open Tasks:\n${openTasks.join('\n')}`);
  if (excerpts.length) sections.push(`Recent Turns:\n${excerpts.slice(-10).join('\n')}`);
  return sections.join('\n\n').slice(-6000);
}
