import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const VALID_PRIVACY_MODES = new Set(['redact_cloud', 'local_only', 'standard']);
export const VALID_SANDBOX_MODES = new Set(['none', 'docker', 'bwrap']);

export function normalizeGovernanceConfig(raw = {}) {
  const mode = VALID_PRIVACY_MODES.has(raw.privacyMode) ? raw.privacyMode : 'redact_cloud';
  const sandboxMode = VALID_SANDBOX_MODES.has(raw.sandboxMode) ? raw.sandboxMode : 'none';
  const approvedDataDirs = Array.isArray(raw.approvedDataDirs)
    ? [...new Set(raw.approvedDataDirs.map((d) => String(d || '').trim()).filter(Boolean).map((d) => path.resolve(d)))]
    : [];
  const allowedFetchDomains = Array.isArray(raw.allowedFetchDomains)
    ? [...new Set(raw.allowedFetchDomains.map((d) => String(d || '').trim().toLowerCase()).filter(Boolean))]
    : [];
  return {
    privacyMode: mode,
    sandboxMode,
    requireSandbox: Boolean(raw.requireSandbox),
    lockedPolicies: Boolean(raw.lockedPolicies),
    allowedFetchDomains,
    approvedDataDirs,
    apiAuthToken: String(raw.apiAuthToken || '').trim(),
    auditEnabled: raw.auditEnabled !== false,
    blockCloudAttachments: Boolean(raw.blockCloudAttachments),
    dailyTokenBudget: Math.max(0, Number(raw.dailyTokenBudget) || 0),
    dailyUsdBudget: Math.max(0, Number(raw.dailyUsdBudget) || 0),
  };
}

function passesLuhn(digits) {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let n = digits.charCodeAt(i) - 48;
    if (n < 0 || n > 9) return false;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

export function redactSensitiveText(input) {
  let text = String(input ?? '');
  if (!text) return { text, redactedCount: 0, findings: [] };

  let redactedCount = 0;
  const findings = new Set();

  const replaceCount = (re, label, fnOrReplacement) => {
    text = text.replace(re, (...args) => {
      redactedCount += 1;
      findings.add(label);
      return typeof fnOrReplacement === 'function' ? fnOrReplacement(...args) : fnOrReplacement;
    });
  };

  replaceCount(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    'private_key',
    '[REDACTED:PRIVATE_KEY]'
  );

  replaceCount(
    /\b(?:sk-ant-[A-Za-z0-9_-]{12,}|sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{25,}|gsk_[A-Za-z0-9]{16,}|nvapi-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g,
    'api_key',
    '[REDACTED:API_KEY]'
  );

  replaceCount(
    /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    'jwt',
    '[REDACTED:JWT]'
  );

  replaceCount(
    /(Authorization\s*:\s*Bearer\s+)([A-Za-z0-9._-]{12,})/gi,
    'bearer_token',
    (_m, prefix) => `${prefix}[REDACTED:TOKEN]`
  );

  replaceCount(/\b\d{3}-\d{2}-\d{4}\b/g, 'ssn', '[REDACTED:SSN]');
  replaceCount(/\b[A-Z]{5}\d{4}[A-Z]\b/g, 'pan', '[REDACTED:PAN]');
  replaceCount(/\b\d{4}\s\d{4}\s\d{4}\b/g, 'aadhaar', '[REDACTED:AADHAAR]');
  replaceCount(/(?<![A-Za-z0-9])\+91[\s-]?\d{10}\b/g, 'phone_in', '[REDACTED:PHONE]');

  text = text.replace(/(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g, (match) => {
    const digits = match.replace(/[^0-9]/g, '');
    if (/^1[5-9]\d{11}$/.test(digits)) return match; // Skip 13-digit Unix ms timestamps
    if (!/[ -]/.test(match) && !/^[3456]/.test(digits)) return match;
    if (!passesLuhn(digits)) return match;
    redactedCount += 1;
    findings.add('payment_card');
    return '[REDACTED:CARD]';
  });

  replaceCount(
    /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    'email',
    '[REDACTED:EMAIL]'
  );

  replaceCount(
    /(?<![A-Za-z0-9_.-])(?:\+\d{1,3}[\s.-])?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/g,
    'phone',
    '[REDACTED:PHONE]'
  );

  return { text, redactedCount, findings: [...findings] };
}

export function applyGovernanceToRequest({ providerId, isLocalTarget, system = '', summary = '', messages = [], governance = {} }) {
  const cfg = normalizeGovernanceConfig(governance);
  const isLocal = isLocalTarget !== undefined ? Boolean(isLocalTarget) : providerId === 'ollama';

  if (cfg.privacyMode === 'local_only' && !isLocal) {
    const err = new Error(`Blocked by governance policy (local_only): provider "${providerId}" is disabled for external calls.`);
    err.status = 403;
    err.providerWide = true;
    err.transient = true;
    err.governanceBlocked = true;
    throw err;
  }

  if (isLocal || cfg.privacyMode !== 'redact_cloud') {
    return { system, summary, messages, redactedCount: 0, findings: [] };
  }

  let totalRedacted = 0;
  const allFindings = new Set();
  const scrub = (val) => {
    if (typeof val !== 'string' || !val) return val;
    const res = redactSensitiveText(val);
    totalRedacted += res.redactedCount;
    for (const f of res.findings) allFindings.add(f);
    return res.text;
  };
  const scrubValue = (val, depth = 0) => {
    if (depth > 12 || val === null || val === undefined) return val;
    if (typeof val === 'string') return scrub(val);
    if (Array.isArray(val)) return val.map((item) => scrubValue(item, depth + 1));
    if (typeof val === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(val)) {
        out[k] = scrubValue(v, depth + 1);
      }
      return out;
    }
    return val;
  };

  const scrubbedMessages = (messages || []).map((m) => {
    if (m.role === 'tool' && Array.isArray(m.toolResults)) {
      return {
        ...m,
        toolResults: m.toolResults.map((tr) => ({
          ...tr,
          result: scrubValue(tr.result ?? {}),
        })),
      };
    }
    const outMsg = {
      ...m,
      content: scrubValue(m.content),
    };
    if (cfg.blockCloudAttachments && Array.isArray(m.attachments) && m.attachments.length) {
      totalRedacted += m.attachments.length;
      allFindings.add('attachment_blocked');
      delete outMsg.attachments;
    }
    return outMsg;
  });

  return {
    system: scrub(system),
    summary: scrub(summary),
    messages: scrubbedMessages,
    redactedCount: totalRedacted,
    findings: [...allFindings],
  };
}

export function getAuditLogPath(homeDir) {
  return path.join(homeDir, 'audit-log.jsonl');
}

export function appendAuditRecord(homeDir, record = {}) {
  if (!homeDir) return;
  try {
    fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
    const filePath = getAuditLogPath(homeDir);
    let prevHash = 'GENESIS';
    if (fs.existsSync(filePath)) {
      const lines = fs.readFileSync(filePath, 'utf8').trim().split(/\r?\n/).filter(Boolean);
      if (lines.length) {
        try {
          prevHash = JSON.parse(lines[lines.length - 1]).hash || 'GENESIS';
        } catch {
          prevHash = 'GENESIS';
        }
      }
    }
    const base = {
      timestamp: new Date().toISOString(),
      prevHash,
      ...record,
    };
    const hash = crypto.createHash('sha256').update(JSON.stringify(base)).digest('hex');
    const entry = { ...base, hash };
    fs.appendFileSync(filePath, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  } catch {
    // non-fatal audit write failure should not crash execution
  }
}

export function verifyAuditChain(homeDir) {
  const filePath = getAuditLogPath(homeDir);
  if (!filePath || !fs.existsSync(filePath)) return { ok: true, count: 0 };
  const lines = fs.readFileSync(filePath, 'utf8').trim().split(/\r?\n/).filter(Boolean);
  let expectedPrev = 'GENESIS';
  for (let i = 0; i < lines.length; i += 1) {
    let parsed;
    try {
      parsed = JSON.parse(lines[i]);
    } catch {
      return { ok: false, index: i, reason: 'Invalid JSON in audit log' };
    }
    const { hash, ...rest } = parsed;
    if (rest.prevHash !== expectedPrev) {
      return { ok: false, index: i, reason: 'Audit chain prevHash mismatch' };
    }
    const actualHash = crypto.createHash('sha256').update(JSON.stringify(rest)).digest('hex');
    if (hash !== actualHash) {
      return { ok: false, index: i, reason: 'Audit entry hash mismatch' };
    }
    expectedPrev = hash;
  }
  return { ok: true, count: lines.length };
}

export function readAuditRecords(homeDir, limit = 100) {
  const filePath = getAuditLogPath(homeDir);
  if (!filePath || !fs.existsSync(filePath)) return [];
  try {
    const lines = fs
      .readFileSync(filePath, 'utf8')
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    const max = Math.max(1, Math.min(1000, Number(limit) || 100));
    return lines
      .slice(-max)
      .reverse()
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

export function verifyApiRequestAuth(req, governance = {}) {
  const expected = String(governance?.apiAuthToken || '').trim();
  if (!expected) return true;

  const authHeader = String(req.headers?.authorization || '');
  const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
  const xToken = String(req.headers?.['x-kestrel-token'] || '').trim();
  const provided = bearer || xToken;
  if (!provided) return false;

  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}
