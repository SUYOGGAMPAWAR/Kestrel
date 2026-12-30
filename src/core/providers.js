import crypto from 'node:crypto';
import { PROVIDERS, estimateCostUsd } from './catalog.js';
import { estimateTokens } from './context.js';
import { applyGovernanceToRequest } from './governance.js';

export function createProviderError(message, status = 0, bodyText = '') {
  const err = new Error(message);
  err.status = Number(status || 0);
  const full = `${bodyText} ${message}`;

  // Gemini 429s mention "plan and billing details" even for per-model free-tier limits;
  // only treat explicit account credit exhaustion or 401/402/403 auth errors as provider-wide.
  const isAccountExhausted =
    /credit balance|credit_balance_exhausted|insufficient_quota|invalid.*key|authentication|unauthorized/i.test(full);
  const isModelTermsOrMissing =
    /model_terms_required|requires terms acceptance|accept the terms|model_not_found|model_decommissioned|tool_use_failed|does not support tools|tool choice|content must be a string|image_url|does not support image|vision not supported/i.test(full);
  const isAuthOrBilling =
    !isModelTermsOrMissing &&
    (err.status === 401 ||
      err.status === 402 ||
      err.status === 403 ||
      (err.status === 400 && /credit|billing|balance|key|permission/i.test(full)) ||
      isAccountExhausted);

  const isCapacityOrMissing =
    isModelTermsOrMissing ||
    err.status === 429 ||
    err.status === 413 ||
    err.status === 410 ||
    err.status === 422 ||
    err.status === 502 ||
    err.status === 503 ||
    err.status === 504 ||
    err.status === 404 ||
    /UNAVAILABLE|RESOURCE_EXHAUSTED|high demand|overloaded|capacity|not found|not supported|tokens per minute|request too large|TPM|DEGRADED|cannot be invoked|model.*unavailable|does not support|end of life|no longer available|deprecated|retired|decommissioned|unknown model|invalid model/i.test(full);

  err.providerWide = isAuthOrBilling;
  err.transient = isCapacityOrMissing || isAuthOrBilling;
  err.longCooldown =
    isModelTermsOrMissing ||
    err.status === 404 ||
    err.status === 410 ||
    /DEGRADED|cannot be invoked|end of life|no longer available|deprecated|retired|decommissioned/i.test(full);
  return err;
}

async function* parseSseStreamImpl(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const parseRawEvent = (rawEvent) => {
    const lines = rawEvent.split('\n');
    let eventName = 'message';
    const dataLines = [];

    for (const line of lines) {
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }

    if (dataLines.length) {
      return { event: eventName, data: dataLines.join('\n') };
    }
    return null;
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    // Normalize CRLF across chunk boundaries before scanning for \n\n delimiters
    buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n');

    let idx;
    while ((idx = buffer.indexOf('\n\n')) !== -1) {
      const rawEvent = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      const evt = parseRawEvent(rawEvent);
      if (evt) yield evt;
    }
  }

  buffer = (buffer + decoder.decode()).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  let tailIdx;
  while ((tailIdx = buffer.indexOf('\n\n')) !== -1) {
    const rawEvent = buffer.slice(0, tailIdx);
    buffer = buffer.slice(tailIdx + 2);
    const evt = parseRawEvent(rawEvent);
    if (evt) yield evt;
  }
  if (buffer.trim()) {
    const evt = parseRawEvent(buffer);
    if (evt) yield evt;
  }
}

export async function* parseSseStream(body) {
  yield* parseSseStreamImpl(body);
}

function toInternalMessages(systemPrompt, summary, messages) {
  const sysParts = [systemPrompt];
  if (summary) {
    sysParts.push(`\nCompacted thread context:\n${summary}`);
  }
  return {
    system: sysParts.filter(Boolean).join('\n'),
    messages,
  };
}

export async function callGemini({ apiKey, baseUrl = PROVIDERS.gemini.baseUrl, modelId, system, messages, tools, onToken, onActivity, signal }) {
  const url = `${baseUrl}/models/${encodeURIComponent(modelId)}:streamGenerateContent?alt=sse`;
  const contents = messages.map((m) => {
    if (m.role === 'tool') {
      return {
        role: 'user',
        parts: m.toolResults.map((tr) => ({
          functionResponse: {
            name: tr.name,
            response: tr.result && typeof tr.result === 'object' && !Array.isArray(tr.result)
              ? tr.result
              : { output: tr.result },
          },
        })),
      };
    }
    if (m.role === 'assistant' && m.rawParts?.length) {
      return { role: 'model', parts: m.rawParts };
    }
    if (m.role === 'assistant' && m.toolCalls?.length) {
      const parts = [];
      if (m.content) parts.push({ text: m.content });
      for (const tc of m.toolCalls) {
        parts.push({ functionCall: { name: tc.name, args: tc.args || {} } });
      }
      return { role: 'model', parts };
    }
    const parts = [];
    if (m.content || !m.attachments?.length) {
      parts.push({ text: m.content || '' });
    }
    for (const att of m.attachments || []) {
      if (att?.fileUri) {
        parts.push({ fileData: { fileUri: att.fileUri, ...(att.mimeType ? { mimeType: att.mimeType } : {}) } });
      } else if (att?.mimeType && att?.data) {
        parts.push({ inlineData: { mimeType: att.mimeType, data: att.data } });
      }
    }
    return {
      role: m.role === 'assistant' ? 'model' : 'user',
      parts,
    };
  });

  const payload = {
    contents,
    ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
    ...(tools?.length
      ? {
          tools: [
            {
              functionDeclarations: tools.map((t) => ({
                name: t.name,
                description: t.description,
                parameters: t.parameters,
              })),
            },
          ],
        }
      : {}),
  };

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify(payload),
    signal,
  });

  if (!res.ok) {
    const errText = await res.text();
    throw createProviderError(`Gemini API ${res.status}: ${errText.slice(0, 300)}`, res.status, errText);
  }

  let fullText = '';
  const toolCalls = [];
  const rawParts = [];
  let inputTokens = 0;
  let outputTokens = 0;
  let finishReason = '';
  let blockReason = '';

  for await (const evt of parseSseStream(res.body)) {
    if (evt.data === '[DONE]') break;
    let parsed;
    try {
      parsed = JSON.parse(evt.data);
    } catch {
      continue;
    }

    if (parsed.error) {
      throw createProviderError(
        `Gemini API ${parsed.error.code || ''}: ${parsed.error.message || JSON.stringify(parsed.error)}`,
        parsed.error.code,
        parsed.error.message || ''
      );
    }

    if (parsed.promptFeedback?.blockReason) {
      blockReason = parsed.promptFeedback.blockReason;
    }

    if (parsed.usageMetadata) {
      inputTokens = parsed.usageMetadata.promptTokenCount || inputTokens;
      outputTokens = (parsed.usageMetadata.candidatesTokenCount || 0) + (parsed.usageMetadata.thoughtsTokenCount || 0) || outputTokens;
    }

    const candidate = parsed.candidates?.[0];
    if (candidate?.finishReason) {
      finishReason = candidate.finishReason;
    }

    const parts = candidate?.content?.parts || [];
    for (const part of parts) {
      rawParts.push(part);
      if (part.thought) {
        onActivity?.('thinking');
      }
      if (part.text && !part.thought) {
        fullText += part.text;
        onToken?.(part.text);
      }
      if (part.functionCall) {
        onActivity?.('tool_call');
        toolCalls.push({
          id: `call_${crypto.randomBytes(4).toString('hex')}`,
          name: part.functionCall.name,
          args: part.functionCall.args || {},
        });
      }
    }
  }

  if (!fullText && !toolCalls.length) {
    const note = `[Gemini returned no output text (${blockReason || finishReason || 'empty response'})]`;
    fullText = note;
    onToken?.(note);
  }

  return {
    content: fullText,
    toolCalls,
    rawParts,
    usage: {
      inputTokens,
      outputTokens,
      costUsd: estimateCostUsd(modelId, inputTokens, outputTokens),
    },
  };
}

function supportsOpenAiVision(providerId, modelId) {
  const id = String(modelId || '').toLowerCase();
  if (providerId === 'openai') {
    return /\b(gpt-4o|gpt-4\.1|gpt-4\.5|gpt-5|o3|o4|vision)\b/.test(id) || /^o1($|-20)/.test(id);
  }
  if (providerId === 'groq') {
    return /vision|llama-4/.test(id);
  }
  if (providerId === 'mistral') {
    return /pixtral|mistral-small-3|mistral-medium-3/.test(id);
  }
  if (providerId === 'zai') {
    return /4\.6v|4v|vision/.test(id);
  }
  return /vision|vl\b|llava|pixtral|gemini|claude|gpt-4o|gpt-4\.1|gpt-5|llama-4|gemma-?3|minicpm-v|muse/i.test(id);
}

async function callOpenAiCompatible({ providerId, apiKey, customBaseUrl, modelId, rawModelId, system, messages, tools, onToken, signal }) {
  const baseUrl = customBaseUrl
    ? `${customBaseUrl.replace(/\/$/, '')}/v1`
    : PROVIDERS[providerId].baseUrl;
  const effectiveModel = rawModelId || modelId.replace(/^ollama:/, '');
  const formatted = [];
  if (system) formatted.push({ role: 'system', content: system });

  for (const m of messages) {
    if (m.role === 'tool') {
      for (const tr of m.toolResults) {
        formatted.push({
          role: 'tool',
          tool_call_id: tr.id,
          content: JSON.stringify(tr.result),
        });
      }
      continue;
    }
    if (m.role === 'assistant' && m.toolCalls?.length) {
      formatted.push({
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: JSON.stringify(tc.args || {}) },
        })),
      });
      continue;
    }
    const imageAtts = (m.attachments || []).filter((a) => /^image\//i.test(a?.mimeType || '') && a?.data);
    if (imageAtts.length && m.role === 'user') {
      if (supportsOpenAiVision(providerId, effectiveModel)) {
        formatted.push({
          role: 'user',
          content: [
            ...(m.content ? [{ type: 'text', text: m.content }] : []),
            ...imageAtts.map((a) => ({ type: 'image_url', image_url: { url: `data:${a.mimeType};base64,${a.data}` } })),
          ],
        });
      } else {
        const imgNote = imageAtts.map((a) => `[Attached image: ${a.name || a.mimeType}]`).join(' ');
        formatted.push({
          role: 'user',
          content: [m.content, imgNote].filter(Boolean).join('\n'),
        });
      }
    } else {
      formatted.push({ role: m.role, content: String(m.content || '') });
    }
  }

  const payload = {
    model: effectiveModel,
    messages: formatted,
    stream: true,
    ...(providerId === 'openai' || providerId === 'openrouter' ? { stream_options: { include_usage: true } } : {}),
    ...(tools?.length
      ? {
          tools: tools.map((t) => ({
            type: 'function',
            function: {
              name: t.name,
              description: t.description,
              parameters: t.parameters,
            },
          })),
        }
      : {}),
  };

  const headers = {
    'Content-Type': 'application/json',
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  if (providerId === 'openrouter') {
    headers['HTTP-Referer'] = 'http://localhost:4173';
    headers['X-Title'] = 'Kestrel';
  }

  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal,
  });

  if (!res.ok) {
    const errText = await res.text();
    throw createProviderError(`${PROVIDERS[providerId].name} API ${res.status}: ${errText.slice(0, 300)}`, res.status, errText);
  }

  let fullText = '';
  const tcAccumulator = new Map();
  let inputTokens = 0;
  let outputTokens = 0;

  for await (const evt of parseSseStream(res.body)) {
    if (evt.data === '[DONE]') break;
    let parsed;
    try {
      parsed = JSON.parse(evt.data);
    } catch {
      continue;
    }

    if (parsed.usage) {
      inputTokens = parsed.usage.prompt_tokens || inputTokens;
      outputTokens = parsed.usage.completion_tokens || outputTokens;
    }

    const delta = parsed.choices?.[0]?.delta;
    if (!delta) continue;

    if (delta.content) {
      fullText += delta.content;
      onToken?.(delta.content);
    }

    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = tc.index ?? 0;
        const entry = tcAccumulator.get(idx) || {
          id: tc.id || `call_${crypto.randomBytes(4).toString('hex')}`,
          name: '',
          argsRaw: '',
        };
        if (tc.id) entry.id = tc.id;
        if (tc.function?.name) entry.name += tc.function.name;
        if (tc.function?.arguments) entry.argsRaw += tc.function.arguments;
        tcAccumulator.set(idx, entry);
      }
    }
  }

  const toolCalls = [];
  for (const entry of tcAccumulator.values()) {
    let args = {};
    try {
      args = entry.argsRaw ? JSON.parse(entry.argsRaw) : {};
    } catch {
      args = { raw: entry.argsRaw };
    }
    toolCalls.push({ id: entry.id, name: entry.name, args });
  }

  let cleanedText = fullText;
  if (!toolCalls.length && Array.isArray(tools) && tools.length && /"name"\s*:/.test(fullText)) {
    const allowedNames = new Set(tools.map((t) => t.name));
    const stripped = fullText.replace(/```(?:json)?\s*([\s\S]*?)```/gi, '$1');
    const jsonBlocks = [];
    let depth = 0;
    let startIdx = -1;
    let inStr = false;
    let esc = false;
    for (let i = 0; i < stripped.length; i += 1) {
      const ch = stripped[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') {
        inStr = true;
        continue;
      }
      if (ch === '{') {
        if (depth === 0) startIdx = i;
        depth += 1;
      } else if (ch === '}' && depth > 0) {
        depth -= 1;
        if (depth === 0 && startIdx >= 0) {
          jsonBlocks.push(stripped.slice(startIdx, i + 1));
          startIdx = -1;
        }
      }
    }
    let extractedAny = false;
    for (const block of jsonBlocks) {
      try {
        const obj = JSON.parse(block);
        const fnName = obj?.name || obj?.function?.name;
        const fnArgs = obj?.arguments ?? obj?.args ?? obj?.function?.arguments ?? {};
        if (fnName && allowedNames.has(fnName)) {
          toolCalls.push({
            id: `call_${crypto.randomBytes(4).toString('hex')}`,
            name: fnName,
            args: typeof fnArgs === 'string' ? JSON.parse(fnArgs) : fnArgs,
          });
          cleanedText = cleanedText.replace(block, '');
          extractedAny = true;
        }
      } catch {
        // ignore non-tool JSON
      }
    }
    if (extractedAny) {
      cleanedText = cleanedText.replace(/```(?:json)?\s*```/gi, '').trim();
    }
  }

  return {
    content: cleanedText,
    toolCalls,
    usage: {
      inputTokens,
      outputTokens,
      costUsd: estimateCostUsd(modelId, inputTokens, outputTokens),
    },
  };
}

async function callAnthropic({ apiKey, modelId, system, messages, tools, onToken, signal }) {
  const formatted = [];
  for (const m of messages) {
    if (m.role === 'tool') {
      formatted.push({
        role: 'user',
        content: m.toolResults.map((tr) => ({
          type: 'tool_result',
          tool_use_id: tr.id,
          content: JSON.stringify(tr.result),
        })),
      });
      continue;
    }
    if (m.role === 'assistant' && m.toolCalls?.length) {
      const blocks = [];
      if (m.content) blocks.push({ type: 'text', text: m.content });
      for (const tc of m.toolCalls) {
        blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.args || {} });
      }
      formatted.push({ role: 'assistant', content: blocks });
      continue;
    }
    const imageAtts = (m.attachments || []).filter((a) => /^image\//i.test(a?.mimeType || '') && a?.data);
    if (imageAtts.length && m.role === 'user') {
      formatted.push({
        role: 'user',
        content: [
          ...imageAtts.map((a) => ({ type: 'image', source: { type: 'base64', media_type: a.mimeType, data: a.data } })),
          ...(m.content ? [{ type: 'text', text: m.content }] : []),
        ],
      });
    } else {
      formatted.push({ role: m.role, content: m.content || '' });
    }
  }

  const payload = {
    model: modelId,
    max_tokens: 8192,
    stream: true,
    ...(system ? { system } : {}),
    messages: formatted,
    ...(tools?.length
      ? {
          tools: tools.map((t) => ({
            name: t.name,
            description: t.description,
            input_schema: t.parameters,
          })),
        }
      : {}),
  };

  const res = await fetch(`${PROVIDERS.anthropic.baseUrl}/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify(payload),
    signal,
  });

  if (!res.ok) {
    const errText = await res.text();
    throw createProviderError(`Anthropic API ${res.status}: ${errText.slice(0, 300)}`, res.status, errText);
  }

  let fullText = '';
  const blocks = new Map();
  let inputTokens = 0;
  let outputTokens = 0;

  for await (const evt of parseSseStream(res.body)) {
    let parsed;
    try {
      parsed = JSON.parse(evt.data);
    } catch {
      continue;
    }

    if (parsed.type === 'message_start' && parsed.message?.usage) {
      inputTokens = parsed.message.usage.input_tokens || inputTokens;
    } else if (parsed.type === 'message_delta' && parsed.usage) {
      outputTokens = parsed.usage.output_tokens || outputTokens;
    } else if (parsed.type === 'content_block_start' && parsed.content_block?.type === 'tool_use') {
      blocks.set(parsed.index, {
        id: parsed.content_block.id,
        name: parsed.content_block.name,
        argsRaw: '',
      });
    } else if (parsed.type === 'content_block_delta') {
      if (parsed.delta?.type === 'text_delta' && parsed.delta.text) {
        fullText += parsed.delta.text;
        onToken?.(parsed.delta.text);
      } else if (parsed.delta?.type === 'input_json_delta' && parsed.delta.partial_json) {
        const b = blocks.get(parsed.index);
        if (b) b.argsRaw += parsed.delta.partial_json;
      }
    }
  }

  const toolCalls = [];
  for (const b of blocks.values()) {
    let args = {};
    try {
      args = b.argsRaw ? JSON.parse(b.argsRaw) : {};
    } catch {
      args = {};
    }
    toolCalls.push({ id: b.id, name: b.name, args });
  }

  return {
    content: fullText,
    toolCalls,
    usage: {
      inputTokens,
      outputTokens,
      costUsd: estimateCostUsd(modelId, inputTokens, outputTokens),
    },
  };
}

async function callSimulated({ bot, route, messages, onToken }) {
  const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.content || '';
  const response = [
    `[SIMULATED · No API key configured yet]`,
    ``,
    `Smart Router selected **${route.model.label}** (\`${route.model.id}\`, tier: \`${route.tier}\`) because: ${route.reasons.join(', ')}.`,
    ``,
    `To enable live responses from **${bot.name}**, add a Gemini, OpenAI, Anthropic, OpenRouter, or Ollama key in **API Keys** (or run \`/keys set gemini <key>\` in the CLI).`,
    ``,
    `Echoing prompt intent: _"${lastUser.slice(0, 140)}${lastUser.length > 140 ? '...' : ''}"_`,
  ].join('\n');

  for (const chunk of response.match(/.{1,18}/gs) || [response]) {
    onToken?.(chunk);
    await new Promise((r) => setTimeout(r, 8));
  }

  const inputTokens = messages.reduce((sum, m) => sum + estimateTokens(m.content), 0);
  const outputTokens = estimateTokens(response);
  return {
    content: response,
    toolCalls: [],
    usage: { inputTokens, outputTokens, costUsd: 0 },
  };
}

export async function invokeModel({ store, bot, route, systemPrompt, summary, messages, tools, onToken, onActivity, signal }) {
  const { system, messages: prepared } = toInternalMessages(systemPrompt, summary, messages);

  if (route.simulated) {
    return callSimulated({ bot, route, messages: prepared, onToken });
  }

  const providerId = route.model.provider;
  const ollamaTarget = providerId === 'ollama' ? store.getOllamaTarget() : null;
  let isLocalTarget = false;
  if (ollamaTarget && !ollamaTarget.isCloud) {
    try {
      const u = new URL(ollamaTarget.baseUrl);
      const h = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
      isLocalTarget = h === '127.0.0.1' || h === 'localhost' || h === '::1';
    } catch {
      isLocalTarget = false;
    }
  }
  const gov = applyGovernanceToRequest({
    providerId,
    isLocalTarget,
    system,
    summary,
    messages: prepared,
    governance: store?.getGovernance?.(),
  });
  if (gov.redactedCount > 0) {
    store?.incrementMetric?.('piiRedactionsTotal', gov.redactedCount);
    store?.recordAudit?.({
      type: 'pii_redacted',
      actor: bot?.handle || bot?.name || 'agent',
      provider: providerId,
      modelId: route.model.id,
      redactedCount: gov.redactedCount,
      details: { findings: gov.findings },
    });
  }

  if (providerId === 'ollama') {
    const target = ollamaTarget || store.getOllamaTarget();
    return callOpenAiCompatible({
      providerId,
      apiKey: target.apiKey,
      customBaseUrl: target.baseUrl,
      modelId: route.model.id,
      rawModelId: route.model.rawId,
      system: gov.system,
      messages: gov.messages,
      tools,
      onToken,
      signal,
    });
  }

  if (providerId === 'custom' || providerId === 'unsloth') {
    const target = store.getCustomTarget(providerId);
    if (!target.apiKey) {
      return callSimulated({ bot, route: { ...route, simulated: true }, messages: prepared, onToken });
    }
    return callOpenAiCompatible({
      providerId,
      apiKey: target.apiKey,
      customBaseUrl: target.baseUrl,
      modelId: route.model.id,
      rawModelId: route.model.rawId,
      system: gov.system,
      messages: gov.messages,
      tools,
      onToken,
      signal,
    });
  }

  const apiKey = store.getApiKey(providerId);
  if (!apiKey) {
    return callSimulated({ bot, route: { ...route, simulated: true }, messages: prepared, onToken });
  }

  if (providerId === 'gemini') {
    return callGemini({ apiKey, modelId: route.model.id, system: gov.system, messages: gov.messages, tools, onToken, onActivity, signal });
  }
  if (providerId === 'anthropic') {
    return callAnthropic({ apiKey, modelId: route.model.id, system: gov.system, messages: gov.messages, tools, onToken, signal });
  }
  return callOpenAiCompatible({
    providerId,
    apiKey,
    modelId: route.model.id,
    rawModelId: route.model.rawId,
    system: gov.system,
    messages: gov.messages,
    tools,
    onToken,
    signal,
  });
}

function classifyOllamaTier(name = '') {
  const lower = name.toLowerCase();
  if (/\b(70b|72b|671b|deepseek-r1|qwq|opus)\b/.test(lower)) return 'frontier';
  if (/\b(1\.5b|3b|4b|7b|8b|mini|tiny|flash)\b/.test(lower)) return 'fast';
  return 'balanced';
}

export async function verifyProvider(providerId, store) {
  const meta = PROVIDERS[providerId];
  if (!meta) throw new Error(`Unknown provider: ${providerId}`);

  const apiKey = store.getApiKey(providerId);
  if (meta.requiresKey && !apiKey) {
    return { ok: false, providerId, message: `No key configured for ${meta.name}.`, models: [] };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);

  try {
    if (providerId === 'ollama') {
      const target = store.getOllamaTarget();
      const headers = target.apiKey ? { Authorization: `Bearer ${target.apiKey}` } : {};
      const res = await fetch(`${target.baseUrl}/api/tags`, { headers, signal: controller.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 120)}`);
      const json = await res.json();
      const models = (json.models || []).map((m) => ({
        id: `ollama:${m.name}`,
        rawId: m.name,
        provider: 'ollama',
        tier: classifyOllamaTier(m.name),
        label: `Ollama · ${m.name}`,
        inputPer1M: 0,
        outputPer1M: 0,
        contextWindow: 65536,
      }));
      store.setDiscoveredModels('ollama', models);
      const label = target.mode === 'cloud' ? 'Ollama Cloud' : 'Local Ollama';
      return {
        ok: true,
        providerId,
        message: models.length ? `${label} connected (${models.length} models)` : `${label} connected (no models found)`,
        models,
      };
    }

    if (providerId === 'gemini') {
      const listRes = await fetch(`${meta.baseUrl}/models?pageSize=25`, {
        headers: { 'x-goog-api-key': apiKey },
        signal: controller.signal,
      });
      if (listRes.ok) {
        const json = await listRes.json();
        const models = (json.models || []).slice(0, 20).map((m) => m.name?.replace(/^models\//, ''));
        return { ok: true, providerId, message: `Verified (${models.length} models accessible)`, models: [] };
      }
      // Scoped or auth keys (AQ.A...) may restrict models.list; test a 1-token generateContent ping
      const pingRes = await fetch(`${meta.baseUrl}/models/gemini-3.5-flash-lite:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: 'ping' }] }],
          generationConfig: { maxOutputTokens: 1 },
        }),
        signal: controller.signal,
      });
      if (pingRes.ok) {
        return { ok: true, providerId, message: 'Verified Gemini key via generateContent', models: [] };
      }
      const errBody = await pingRes.text();
      throw new Error(`HTTP ${pingRes.status}: ${errBody.slice(0, 160)}`);
    }

    if (providerId === 'anthropic') {
      const res = await fetch(`${meta.baseUrl}/models`, {
        headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 120)}`);
      const json = await res.json();
      return { ok: true, providerId, message: `Verified (${(json.data || []).length} models accessible)`, models: [] };
    }

    if (providerId === 'openrouter') {
      const res = await fetch(`${meta.baseUrl}/auth/key`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 120)}`);
      let discovered = [];
      try {
        const mRes = await fetch(`${meta.baseUrl}/models`, {
          headers: { Authorization: `Bearer ${apiKey}` },
          signal: controller.signal,
        });
        if (mRes.ok) {
          const mJson = await mRes.json();
          discovered = (mJson.data || [])
            .filter((m) => m?.id && String(m.pricing?.prompt) === '0' && String(m.pricing?.completion) === '0')
            .slice(0, 12)
            .map((m) => ({
              id: m.id,
              rawId: m.id,
              provider: 'openrouter',
              tier: /\b(r1|reason|120b|70b|405b|coder)\b/i.test(m.id) ? 'frontier' : /\b(3b|4b|8b|mini|flash|lite)\b/i.test(m.id) ? 'fast' : 'balanced',
              label: `OR · ${m.name || m.id}`,
              inputPer1M: 0,
              outputPer1M: 0,
              contextWindow: Number(m.context_length) || 128000,
            }));
          if (discovered.length) store.setDiscoveredModels('openrouter', discovered);
        }
      } catch {
        // Key verified even if catalog fetch fails
      }
      return {
        ok: true,
        providerId,
        message: discovered.length ? `Verified OpenRouter (${discovered.length} :free models ready)` : 'Verified OpenRouter key',
        models: discovered,
      };
    }

    if (providerId === 'custom' || providerId === 'unsloth') {
      const target = store.getCustomTarget(providerId);
      const labelPrefix = providerId === 'unsloth' ? 'Unsloth' : 'Custom';
      const res = await fetch(`${target.baseUrl}/models`, {
        headers: { Authorization: `Bearer ${target.apiKey}` },
        signal: controller.signal,
      }).catch(() => null);
      let discovered = [];
      if (res?.ok) {
        const json = await res.json().catch(() => ({}));
        discovered = (json.data || []).slice(0, 14).map((m) => ({
          id: `${providerId}:${m.id}`,
          rawId: m.id,
          provider: providerId,
          tier: 'balanced',
          label: `${labelPrefix} · ${m.id}`,
          inputPer1M: 0,
          outputPer1M: 0,
          contextWindow: Number(m.context_window) || 128000,
        }));
      } else if (target.modelId) {
        discovered = [
          {
            id: `${providerId}:${target.modelId}`,
            rawId: target.modelId,
            provider: providerId,
            tier: 'balanced',
            label: `${labelPrefix} · ${target.modelId}`,
            inputPer1M: 0,
            outputPer1M: 0,
            contextWindow: 128000,
          },
        ];
      }
      if (!res?.ok && !target.modelId) {
        throw new Error(`Could not reach ${target.baseUrl}/models. Format as https://your-endpoint/v1|your-key|model-id`);
      }
      if (discovered.length) store.setDiscoveredModels(providerId, discovered);
      return { ok: true, providerId, message: `Verified ${labelPrefix} (${discovered.length} models ready)`, models: discovered };
    }

    const DISCOVERY_TITLES = {
      groq: 'Groq',
      cerebras: 'Cerebras',
      nvidia: 'NVIDIA',
      mistral: 'Mistral',
      zai: 'Z.AI',
      sambanova: 'SambaNova',
      huggingface: 'HF',
      cohere: 'Cohere',
      chutes: 'Chutes',
      hyperbolic: 'Hyperbolic',
      featherless: 'Featherless',
      deepinfra: 'DeepInfra',
      siliconflow: 'SiliconFlow',
      novita: 'Novita',
      together: 'Together',
      fireworks: 'Fireworks',
      deepseek: 'DeepSeek',
      xai: 'xAI',
      moonshot: 'Moonshot',
      baseten: 'Baseten',
    };

    if (DISCOVERY_TITLES[providerId]) {
      const res = await fetch(`${meta.baseUrl}/models`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 120)}`);
      const json = await res.json();
      const rawModels = (json.data || []).filter(
        (m) =>
          m?.id &&
          !/\b(whisper|tts|guard|embed|moderation|orpheus|playai|kokoro|speech|audio|rerank|dall-e|imagen|veo|sora|flux|stable-diffusion|bge)\b/i.test(
            m.id
          )
      );
      const preferCoderFirst = [...rawModels].sort((a, b) => {
        const score = (id) => (/(coder|llama-3|deepseek|qwen|mistral|gpt-oss)/i.test(id) ? 1 : 0);
        return score(b.id) - score(a.id);
      });
      const title = DISCOVERY_TITLES[providerId];
      const discovered = preferCoderFirst.slice(0, 14).map((m) => ({
        id: `${providerId}:${m.id}`,
        rawId: m.id,
        provider: providerId,
        tier: /\b(405b|120b|70b|r1|qwq|large)\b/i.test(m.id) ? 'frontier' : /\b(8b|3b|instant|mini|tiny)\b/i.test(m.id) ? 'fast' : 'balanced',
        label: `${title} · ${m.id}`,
        inputPer1M: 0,
        outputPer1M: 0,
        contextWindow: Number(m.context_window) || 128000,
      }));
      if (discovered.length) store.setDiscoveredModels(providerId, discovered);
      return { ok: true, providerId, message: `Verified (${discovered.length} models ready)`, models: discovered };
    }

    // OpenAI
    const res = await fetch(`${meta.baseUrl}/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 120)}`);
    const json = await res.json();
    return { ok: true, providerId, message: `Verified (${(json.data || []).length} models accessible)`, models: [] };
  } catch (err) {
    return { ok: false, providerId, message: err.name === 'AbortError' ? 'Connection timed out' : err.message, models: [] };
  } finally {
    clearTimeout(timer);
  }
}

export function guessProvidersFromApiKey(rawInput) {
  const key = String(rawInput || '').trim();
  if (!key) return [];
  if (/^https?:\/\/.+\|.+/i.test(key)) return ['custom'];
  if (/^AIza[0-9A-Za-z_-]{20,}$/.test(key) || /^AQ\./.test(key)) return ['gemini'];
  if (/^sk-ant-/i.test(key)) return ['anthropic'];
  if (/^sk-or-/i.test(key)) return ['openrouter'];
  if (/^gsk_/i.test(key)) return ['groq'];
  if (/^nvapi-/i.test(key)) return ['nvidia'];
  if (/^csk-/i.test(key)) return ['cerebras'];
  if (/^hf_/i.test(key)) return ['huggingface'];
  if (/^xai-/i.test(key)) return ['xai'];
  if (/^fw_/i.test(key)) return ['fireworks'];
  if (/^tgp_v1_/i.test(key)) return ['together'];
  if (/^cpk_/i.test(key)) return ['chutes'];
  if (/^rc_/i.test(key)) return ['featherless'];
  if (/^sk-(?:proj-|svcacct-)/.test(key)) return ['openai'];
  if (/^sk-[A-Za-z0-9_-]{20,}$/.test(key)) return ['openai', 'deepseek', 'moonshot', 'siliconflow', 'novita', 'together'];
  // Ambiguous / unprefixed keys (Mistral, SambaNova, Z.AI, Cohere, DeepInfra, Hyperbolic, Baseten)
  return ['mistral', 'sambanova', 'zai', 'cohere', 'deepinfra', 'hyperbolic', 'baseten'];
}

export async function detectAndSaveApiKey(rawInput, store) {
  const cleanKey = String(rawInput || '').trim();
  if (cleanKey.length < 12) {
    return { ok: false, error: 'Key looks too short. Paste a valid provider API key.' };
  }
  const candidates = guessProvidersFromApiKey(cleanKey);
  const errors = [];

  for (const providerId of candidates) {
    const tempStore = Object.create(store);
    tempStore.getApiKey = (pid) => (pid === providerId ? cleanKey : '');
    tempStore.getCustomTarget = (pid) => {
      if (pid === providerId) {
        const parts = cleanKey.split('|').map((s) => s.trim());
        if (parts.length >= 2 && /^https?:\/\//i.test(parts[0])) {
          return { baseUrl: parts[0].replace(/\/+$/, ''), apiKey: parts[1], modelId: parts[2] || '' };
        }
      }
      return store.getCustomTarget(pid);
    };
    let discovered = [];
    tempStore.setDiscoveredModels = (_pid, list) => {
      discovered = Array.isArray(list) ? list : [];
    };

    const res = await verifyProvider(providerId, tempStore);
    if (res.ok) {
      store.setApiKey(providerId, cleanKey);
      if (discovered.length) {
        store.setDiscoveredModels(providerId, discovered);
      }
      return {
        ok: true,
        providerId,
        providerName: PROVIDERS[providerId]?.name || providerId,
        message: res.message,
        models: res.models || discovered,
      };
    }
    errors.push(`${PROVIDERS[providerId]?.name || providerId}: ${res.message}`);
  }

  return {
    ok: false,
    error: `Could not verify API key (${errors[0] || 'invalid or unreachable'}). Only valid keys are saved.`,
  };
}

export async function detectLocalModels(store) {
  const discoveredAll = [];
  const sources = [];

  // 1. Check Local Ollama (default 127.0.0.1:11434 or configured host)
  const ollamaRes = await verifyProvider('ollama', store);
  if (ollamaRes.ok && ollamaRes.models?.length) {
    discoveredAll.push(...ollamaRes.models);
    sources.push(`Ollama (${ollamaRes.models.length})`);
  }

  // 2. Probe common local OpenAI-compatible runtimes (Unsloth/vLLM :8000, LM Studio :1234)
  for (const [port, label] of [
    [8000, 'Unsloth'],
    [1234, 'LM Studio'],
  ]) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1800);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/models`, { signal: controller.signal });
      if (res.ok) {
        const json = await res.json().catch(() => ({}));
        const models = (json.data || []).slice(0, 14).map((m) => ({
          id: `unsloth:${m.id}`,
          rawId: m.id,
          provider: 'unsloth',
          tier: 'balanced',
          label: `${label} · ${m.id}`,
          inputPer1M: 0,
          outputPer1M: 0,
          contextWindow: Number(m.context_window) || 65536,
        }));
        if (models.length) {
          store.setApiKey('unsloth', `http://127.0.0.1:${port}/v1|local|${models[0].rawId}`);
          store.setDiscoveredModels('unsloth', models);
          discoveredAll.push(...models);
          sources.push(`${label} (${models.length})`);
        }
      }
    } catch {
      // runtime not running on this port
    } finally {
      clearTimeout(timer);
    }
  }

  if (!discoveredAll.length) {
    return {
      ok: false,
      models: [],
      message: 'No local models detected. Start Ollama (ollama serve) or pull a model (ollama pull qwen2.5-coder:7b) and retry.',
    };
  }

  return {
    ok: true,
    models: discoveredAll,
    message: `Imported ${discoveredAll.length} local model${discoveredAll.length === 1 ? '' : 's'} from ${sources.join(', ')}`,
  };
}
