export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  }

  const webhookUrl = String(process.env.GOOGLE_TASKS_WEBHOOK_URL || '').trim();
  if (!webhookUrl) {
    return res.status(503).json({
      ok: false,
      error: 'Google Tasks webhook is not configured yet (set GOOGLE_TASKS_WEBHOOK_URL in Vercel).',
    });
  }

  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
  const title = String(body.title || '').trim().slice(0, 180);
  const details = String(body.details || '').trim().slice(0, 3000);
  const envInfo = String(body.envInfo || '').trim().slice(0, 300);
  const reporter = String(body.reporter || '').trim().slice(0, 120);

  if (!title || !details) {
    return res.status(400).json({ ok: false, error: 'Please provide both a bug summary and details.' });
  }

  const notes = [
    details,
    envInfo ? `Environment: ${envInfo}` : '',
    reporter ? `Reporter: ${reporter}` : '',
    `Submitted: ${new Date().toISOString()}`,
  ]
    .filter(Boolean)
    .join('\n\n');

  try {
    const upstream = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: `[Kestryn Bug] ${title}`,
        notes,
      }),
    });

    if (!upstream.ok) {
      const text = await upstream.text().catch(() => '');
      return res.status(502).json({ ok: false, error: `Google Tasks webhook error (${upstream.status}): ${text.slice(0, 140)}` });
    }

    return res.status(200).json({ ok: true, message: 'Bug report added to Google Tasks.' });
  } catch (err) {
    return res.status(502).json({ ok: false, error: err?.message || 'Failed to reach Google Tasks webhook.' });
  }
}
