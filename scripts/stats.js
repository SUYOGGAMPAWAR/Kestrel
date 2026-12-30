#!/usr/bin/env node
const REPO = 'SUYOGGAMPAWAR/Kestrel';
const SITE_URL = 'https://kestryn-psi.vercel.app';

async function getJson(url) {
  const res = await fetch(url, { headers: { 'User-Agent': 'kestryn-stats' } });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.json();
}

async function main() {
  const t0 = Date.now();
  const siteRes = await fetch(SITE_URL).catch((e) => ({ ok: false, status: e.message }));
  const siteMs = Date.now() - t0;

  const [repo, releases] = await Promise.all([
    getJson(`https://api.github.com/repos/${REPO}`),
    getJson(`https://api.github.com/repos/${REPO}/releases?per_page=10`),
  ]);

  let totalDownloads = 0;
  for (const r of releases) {
    for (const a of r.assets || []) {
      if (!/\.blockmap$|^SHA256SUMS/i.test(a.name)) totalDownloads += Number(a.download_count || 0);
    }
  }

  console.log('\n=== Kestryn Private Monitor ===');
  console.log(`Site:   ${SITE_URL} -> ${siteRes.ok ? `UP (${siteRes.status}, ${siteMs}ms)` : `DOWN (${siteRes.status})`}`);
  console.log(`GitHub: ★ ${repo.stargazers_count} stars · ${repo.forks_count} forks · ${repo.open_issues_count} open issues`);
  console.log(`Total Installer Downloads (last ${releases.length} releases): ${totalDownloads}\n`);

  for (const r of releases.slice(0, 5)) {
    const assets = (r.assets || []).filter((a) => !/\.blockmap$|^SHA256SUMS/i.test(a.name));
    const sum = assets.reduce((acc, a) => acc + Number(a.download_count || 0), 0);
    console.log(`${r.tag_name} (${sum} downloads)`);
    for (const a of assets) {
      console.log(`  - ${a.name}: ${a.download_count}`);
    }
  }
  console.log('');
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
