export function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(String(text).length / 4);
}

export function buildContextMessages(thread, { maxMessages = 12, maxChars = 24000 } = {}) {
  const all = thread?.messages || [];
  const selected = [];
  let charBudget = maxChars;

  // Walk newest -> oldest so recent turns are always preserved
  for (let i = all.length - 1; i >= 0 && selected.length < maxMessages; i -= 1) {
    const m = all[i];
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    const text = String(m.content || '').trim();
    if (!text) continue;
    const cost = text.length;
    if (selected.length > 0 && charBudget - cost < 0) break;
    charBudget -= cost;
    selected.unshift({
      role: m.role,
      content: m.botName && m.role === 'assistant' ? `[${m.botName}]: ${text}` : text,
    });
  }

  return {
    summary: thread?.summary || '',
    messages: selected,
    estimatedInputTokens: estimateTokens(thread?.summary || '') + selected.reduce((acc, m) => acc + estimateTokens(m.content), 0),
  };
}

export function deterministicSummary(messages, priorSummary = '') {
  const lines = [];
  if (priorSummary) {
    lines.push(priorSummary.trim());
  }
  for (const m of messages) {
    const tag = m.role === 'user' ? 'User' : (m.botName || 'Assistant');
    const clean = String(m.content || '').replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    lines.push(`- ${tag}: ${clean.slice(0, 180)}${clean.length > 180 ? '...' : ''}`);
  }
  return lines.slice(-14).join('\n');
}
