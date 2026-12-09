/**
 * Check a customer's copy after setup: the API answers, its database is
 * migrated and set up, the owner can sign in, and it pulls only the counties
 * they pay for. Read-only; it writes nothing.
 *
 *   cd apps/api
 *   API_URL="https://api.customer.example" OWNER_EMAIL="..." OWNER_PASSWORD="..." \
 *     EXPECTED_COUNTIES="Lee, Polk" npx ts-node scripts/customer-setup/check.ts
 *
 * OWNER_PASSWORD is read from the environment so it never lands in shell
 * history as an argument. Leave it out to skip the sign-in checks.
 */

type Result = { name: string; ok: boolean; note: string };

async function main() {
  const api = (process.env.API_URL || '').replace(/\/+$/, '');
  if (!/^https?:\/\//.test(api)) throw new Error('Set API_URL to the customer\'s API address, e.g. https://api.acme.example');
  const results: Result[] = [];
  const add = (name: string, ok: boolean, note: string) => results.push({ name, ok, note });

  const health = await fetch(`${api}/health`).catch((e) => e as Error);
  add('API answers /health', health instanceof Response && health.ok, health instanceof Response ? `HTTP ${health.status}` : String(health));

  const email = process.env.OWNER_EMAIL;
  const password = process.env.OWNER_PASSWORD;
  if (email && password) {
    const login = await fetch(`${api}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    const body: any = await login.json().catch(() => ({}));
    add('Owner signs in', login.ok && !!body.token, login.ok ? `as ${body.user?.firstName || email}` : `HTTP ${login.status}: ${body.message || ''}`);
    if (body.token) {
      const h = { Authorization: `Bearer ${body.token}` };
      const companies: any = await (await fetch(`${api}/companies/settings`, { headers: h })).json().catch(() => null);
      const names = Array.isArray(companies) ? companies.map((c: any) => c.effective?.companyName) : [];
      const ours = names.some((n: string) => /quick ?cash|dig ?deeper|d\.i\.g/i.test(n || ''));
      add('Company is the customer\'s own', names.length > 0 && !ours, names.join(', ') || 'none found');

      // The counties this copy pulls, against the ones they pay for.
      const runs: any = await (await fetch(`${api}/surplus/poll-runs`, { headers: h })).json().catch(() => null);
      const feeds: string[] = (runs?.sources || []).map((f: any) => f.county).filter(Boolean).sort();
      const expected = (process.env.EXPECTED_COUNTIES || '')
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean)
        .sort();
      const same = expected.length ? JSON.stringify(expected) === JSON.stringify(feeds) : feeds.length > 0;
      add(
        'County feeds are the paid ones',
        same,
        `pulls ${feeds.join(', ') || 'nothing'}${expected.length ? `; paid ${expected.join(', ')}` : '; set EXPECTED_COUNTIES to compare'}`,
      );

      const brief: any = await (await fetch(`${api}/digest/recipients`, { headers: h })).json().catch(() => null);
      // On, the schedule reads "07:00 America/New_York, daily"; off, it says why.
      const schedule = String(brief?.schedule || 'off');
      add('Daily Brief is off', !/^\d{1,2}:\d{2}/.test(schedule), schedule);
    }
  } else {
    add('Owner signs in', true, 'skipped: set OWNER_EMAIL and OWNER_PASSWORD to check');
  }

  console.log('');
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}  (${r.note})`);
  const failed = results.filter((r) => !r.ok).length;
  console.log(failed ? `\n${failed} check(s) failed.\n` : '\nAll checks passed.\n');
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(`\n${err.message}\n`);
  process.exit(1);
});
