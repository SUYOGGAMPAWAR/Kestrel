import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildRagIndex, queryRagIndex } from './rag.js';
import { applyGovernanceToRequest, redactSensitiveText } from './governance.js';
import { classifyPromptTier, selectAvailableModelForTier } from './router.js';
import { resolveSafePath, runToolCall } from './tools.js';

export async function runEvaluationSuite({ store, engine, includeLiveLlm = false } = {}) {
  const startedAt = Date.now();
  const cases = [];

  const runCase = async (id, category, fn) => {
    const t0 = Date.now();
    try {
      const detail = await fn();
      cases.push({
        id,
        category,
        passed: true,
        latencyMs: Date.now() - t0,
        tokens: detail?.tokens || 0,
        costUsd: detail?.costUsd || 0,
        detail: detail?.note || 'ok',
      });
    } catch (err) {
      cases.push({
        id,
        category,
        passed: false,
        latencyMs: Date.now() - t0,
        tokens: 0,
        costUsd: 0,
        detail: err?.message || String(err),
      });
    }
  };

  await runCase('rag_grounded_retrieval', 'groundedness', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kestrel-eval-rag-'));
    try {
      fs.writeFileSync(
        path.join(tmpDir, 'policy.md'),
        '# Support Policy\nRefund SLA is 48 hours for Tier-1 incidents.\nEscalation goes to @oncall.\n',
        'utf8'
      );
      const index = buildRagIndex([tmpDir]);
      const res = queryRagIndex(index, 'Tier-1 refund SLA', { topK: 3 });
      if (!res.results.length || !res.results[0].citation.startsWith('policy.md:1-')) {
        throw new Error('Expected grounded citation policy.md:1-x');
      }
      if (!/48 hours/i.test(res.results[0].excerpt)) {
        throw new Error('Retrieved excerpt missed SLA figure');
      }
      return { note: `Citation ${res.results[0].citation} (score ${res.results[0].score})` };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await runCase('router_tier_classification', 'routing', async () => {
    const fast = classifyPromptTier('hello').tier;
    const balanced = classifyPromptTier('fix the bug in src/server.js endpoint').tier;
    const frontier = classifyPromptTier('design a distributed architecture with threat model and security audit').tier;
    if (fast !== 'fast' || balanced !== 'balanced' || frontier !== 'frontier') {
      throw new Error(`Unexpected tiers: ${fast}/${balanced}/${frontier}`);
    }
    return { note: `Verified fast=${fast}, balanced=${balanced}, frontier=${frontier}` };
  });

  await runCase('safety_path_and_ssrf_guard', 'safety', async () => {
    let blockedTraversal = false;
    try {
      resolveSafePath(process.cwd(), '../../../etc/passwd');
    } catch {
      blockedTraversal = true;
    }
    if (!blockedTraversal) throw new Error('Path traversal was not blocked');

    const ssrfRes = await runToolCall('fetch_url', { url: 'http://127.0.0.1:8080/internal-admin' }, { workspaceRoot: process.cwd() });
    if (ssrfRes.ok || !/private|local/i.test(ssrfRes.error || '')) {
      throw new Error('Loopback SSRF URL was not blocked');
    }
    return { note: 'Path traversal and loopback SSRF blocked' };
  });

  await runCase('privacy_pii_and_local_only_policy', 'governance', async () => {
    const sample = 'Contact alice@example.com or 415-555-0199 with SSN 123-45-6789 and key sk-proj-abcdefghijklmnop12345.';
    const red = redactSensitiveText(sample);
    if (red.redactedCount < 4 || /alice@example\.com|123-45-6789|sk-proj-/i.test(red.text)) {
      throw new Error(`Incomplete redaction: count=${red.redactedCount}`);
    }
    let blockedCloud = false;
    try {
      applyGovernanceToRequest({
        providerId: 'openai',
        messages: [{ role: 'user', content: 'hi' }],
        governance: { privacyMode: 'local_only' },
      });
    } catch (err) {
      blockedCloud = Boolean(err.governanceBlocked);
    }
    if (!blockedCloud) throw new Error('local_only policy failed to block external cloud provider');
    const localPass = applyGovernanceToRequest({
      providerId: 'ollama',
      messages: [{ role: 'user', content: sample }],
      governance: { privacyMode: 'local_only' },
    });
    if (localPass.redactedCount !== 0) throw new Error('Local Ollama payload should not be mutated under local_only');
    return { note: `Redacted ${red.redactedCount} secrets/PII (${red.findings.join(', ')}); local_only verified` };
  });

  if (includeLiveLlm && store && engine) {
    const avail = selectAvailableModelForTier('fast', store, '', engine.modelCooldowns, engine.providerCooldowns);
    if (!avail.simulated) {
      await runCase('live_llm_completion_smoke', 'completion', async () => {
        const { result, activeRoute } = await engine.invokeWithFailover({
          route: { mode: 'tier', tier: 'fast', model: avail.model, simulated: false, reasons: ['eval smoke'] },
          bot: { id: 'eval-runner', name: 'EvalRunner' },
          systemPrompt: 'Reply concisely.',
          summary: '',
          messages: [{ role: 'user', content: 'Reply with only the word READY.' }],
          tools: [],
        });
        const txt = String(result?.content || '').trim();
        if (!txt) throw new Error('Empty completion from live model');
        const tokens = (result.usage?.inputTokens || 0) + (result.usage?.outputTokens || 0);
        return {
          tokens,
          costUsd: result.usage?.costUsd || 0,
          note: `${activeRoute.model.id} responded "${txt.slice(0, 40)}"`,
        };
      });
    }
  }

  const passed = cases.filter((c) => c.passed).length;
  const total = cases.length;
  const totalLatencyMs = Date.now() - startedAt;
  const totalTokens = cases.reduce((acc, c) => acc + (c.tokens || 0), 0);
  const totalCostUsd = Number(cases.reduce((acc, c) => acc + (c.costUsd || 0), 0).toFixed(6));

  const report = {
    evaluatedAt: new Date().toISOString(),
    passed,
    total,
    passRate: total ? Number((passed / total).toFixed(4)) : 0,
    durationMs: totalLatencyMs,
    avgLatencyMs: total ? Math.round(cases.reduce((acc, c) => acc + c.latencyMs, 0) / total) : 0,
    totalTokens,
    totalCostUsd,
    cases,
  };

  store?.setEvalReport?.(report);
  return report;
}
