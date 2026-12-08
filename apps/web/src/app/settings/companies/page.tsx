'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import AppShell from '@/components/AppShell';
import { companiesAPI } from '@/lib/api';

/**
 * Settings > Companies: each company's name, phone, website, email setup,
 * credibility links, AI name and texting sender name, as every send reads
 * them. An empty box falls back to the old setting, shown as its
 * placeholder, so clearing a field never leaves a send unbranded.
 */

type Field =
  | 'legalName'
  | 'shortName'
  | 'phone'
  | 'website'
  | 'websiteUrl'
  | 'address'
  | 'signOff'
  | 'emailDomain'
  | 'emailFromAddress'
  | 'emailFromName'
  | 'filingUrl'
  | 'onePagerUrl'
  | 'aiPersonaName'
  | 'senderIdText';

interface Company {
  id: string;
  key: string;
  active: boolean;
  modules: string[];
  stored: Record<Field, string | boolean | null>;
  effective: Record<string, string | null>;
}

const MODULE_LABEL: Record<string, string> = {
  PROPERTY_LEADS: 'Property Leads',
  FORECLOSURES: 'Foreclosures',
  PROBATE: 'Probate',
  TAX_SALES: 'Tax Sales',
  SURPLUS_FUNDS: 'Surplus Funds',
};

/** The boxes, in groups, with the help line under each. */
const GROUPS: { title: string; note?: string; fields: { key: Field; label: string; help?: string; fallback?: string }[] }[] = [
  {
    title: 'Who sellers see',
    fields: [
      { key: 'legalName', label: 'Company name', help: 'As filed with the state. Signatures, letters and the packet use it.' },
      { key: 'shortName', label: 'Spoken name', help: 'How the team says it on a call. Empty uses the company name.' },
      { key: 'phone', label: 'Phone', help: 'The callback number in signatures and letters.', fallback: 'phone' },
      { key: 'website', label: 'Website (as shown)', help: 'For example acmeoffers.com.', fallback: 'website' },
      { key: 'websiteUrl', label: 'Website link', help: 'The full https:// link.', fallback: 'websiteUrl' },
      { key: 'address', label: 'Business address', help: 'For documents.' },
    ],
  },
  {
    title: 'Email',
    note: 'The sending domain must be verified in Mailgun first. The Mailgun key stays in Railway.',
    fields: [
      { key: 'emailDomain', label: 'Sending domain', help: 'For example mail.acmeoffers.com.', fallback: 'emailDomain' },
      { key: 'emailFromAddress', label: 'From address', help: 'Where automated email comes from.', fallback: 'emailFromAddress' },
      { key: 'emailFromName', label: 'From name', help: 'Empty uses the company name.', fallback: 'emailFromName' },
    ],
  },
  {
    title: 'Texting and AI',
    fields: [
      {
        key: 'senderIdText',
        label: 'Texting sender name',
        help: 'Put on the first text to a lead. Must match the company on its texting registration.',
        fallback: 'senderIdText',
      },
      { key: 'aiPersonaName', label: 'AI name', help: 'The first name the AI texts as.', fallback: 'aiPersonaName' },
    ],
  },
  {
    title: 'Credibility packet',
    note: 'The packet sends once the website link, the state filing and the one-pager are all set.',
    fields: [
      { key: 'filingUrl', label: 'State filing link', help: 'The company record on Sunbiz or the state site.', fallback: 'filingUrl' },
      { key: 'onePagerUrl', label: 'One-pager link', help: 'A PDF about the company.', fallback: 'onePagerUrl' },
    ],
  },
];

function getUser() {
  try {
    return JSON.parse(localStorage.getItem('user') || '{}');
  } catch {
    return {};
  }
}

function CompanyCard({ company, isAdmin, onSaved }: { company: Company; isAdmin: boolean; onSaved: (c: Company) => void }) {
  const initial = () => {
    const d: Record<string, string | boolean> = {};
    for (const g of GROUPS) for (const f of g.fields) d[f.key] = (company.stored[f.key] as string) || '';
    d.signOff = !!company.stored.signOff;
    return d;
  };
  const [draft, setDraft] = useState<Record<string, string | boolean>>(initial);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  // A save returns the company as stored (the phone tidied, the domain
  // lowercased), so the boxes follow it.
  useEffect(() => {
    setDraft(initial());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [company]);

  const changed = Object.keys(draft).filter((k) => {
    const was = k === 'signOff' ? !!company.stored.signOff : (company.stored[k as Field] as string) || '';
    return draft[k] !== was;
  });

  const save = async () => {
    setSaving(true);
    setMsg(null);
    try {
      const patch: Record<string, unknown> = {};
      for (const k of changed) patch[k] = draft[k];
      const res = await companiesAPI.update(company.id, patch);
      onSaved(res.data);
      setMsg({ ok: true, text: 'Saved. New sends use it within a minute.' });
    } catch (err: any) {
      setMsg({ ok: false, text: err?.response?.data?.message || 'Could not save.' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="card max-w-3xl mb-6">
      <div className="flex items-start justify-between gap-4 mb-4">
        <div>
          <h3 className="text-lg font-semibold text-gray-900 dark:text-gray-100">{company.effective.companyName}</h3>
          <p className="text-sm text-gray-600 dark:text-gray-400 mt-1">
            {company.modules.length
              ? `Runs ${company.modules.map((m) => MODULE_LABEL[m] || m).join(', ')}. Leads in these pipelines send as this company.`
              : 'Runs no pipeline yet.'}
          </p>
        </div>
        {!company.active && <span className="text-xs text-gray-500">Inactive</span>}
      </div>

      {GROUPS.map((g) => (
        <fieldset key={g.title} className="mb-5">
          <legend className="text-sm font-semibold text-gray-800 dark:text-gray-200 mb-1">{g.title}</legend>
          {g.note && <p className="text-xs text-gray-500 dark:text-gray-400 mb-2">{g.note}</p>}
          <div className="grid sm:grid-cols-2 gap-3">
            {g.fields.map((f) => (
              <label key={f.key} className="block">
                <span className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">{f.label}</span>
                <input
                  type="text"
                  value={draft[f.key] as string}
                  disabled={!isAdmin || saving}
                  placeholder={f.fallback ? company.effective[f.fallback] || '' : ''}
                  onChange={(e) => setDraft((d) => ({ ...d, [f.key]: e.target.value }))}
                  className="w-full border border-gray-200 dark:border-gray-700 rounded-lg px-3 py-1.5 text-sm dark:bg-gray-800 dark:text-gray-100 disabled:opacity-70"
                />
                {f.help && <span className="block text-[11px] text-gray-500 dark:text-gray-400 mt-0.5">{f.help}</span>}
              </label>
            ))}
          </div>
          {g.title === 'Who sellers see' && (
            <label className="flex items-center gap-2 mt-3 text-sm text-gray-700 dark:text-gray-300">
              <input
                type="checkbox"
                checked={!!draft.signOff}
                disabled={!isAdmin || saving}
                onChange={(e) => setDraft((d) => ({ ...d, signOff: e.target.checked }))}
              />
              End each person&apos;s emails and texts with their name, the company, the website and the phone
            </label>
          )}
        </fieldset>
      ))}

      <p className="text-xs text-gray-500 dark:text-gray-400 mb-3">
        A grey value is what sends use now, from the older Railway setting. Type over it to set it here.
      </p>

      {isAdmin ? (
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={save}
            disabled={!changed.length || saving}
            className="px-4 py-2 bg-blue-600 text-white text-sm font-medium rounded-lg hover:bg-blue-700 disabled:opacity-50"
          >
            {saving ? 'Saving...' : 'Save'}
          </button>
          {changed.length > 0 && !saving && (
            <button type="button" onClick={() => setDraft(initial())} className="text-sm text-gray-600 dark:text-gray-400">
              Undo changes
            </button>
          )}
          {msg && <span className={`text-sm ${msg.ok ? 'text-green-700 dark:text-green-400' : 'text-red-600'}`}>{msg.text}</span>}
        </div>
      ) : (
        <p className="text-sm text-gray-500">Only an admin can change company details.</p>
      )}
    </div>
  );
}

export default function CompaniesSettingsPage() {
  const [companies, setCompanies] = useState<Company[] | null>(null);
  const [error, setError] = useState('');
  const [isAdmin, setIsAdmin] = useState(false);

  useEffect(() => {
    setIsAdmin(getUser()?.role === 'ADMIN');
    companiesAPI
      .settings()
      .then((r) => setCompanies(r.data))
      .catch(() => setError('Could not load the companies.'));
  }, []);

  return (
    <AppShell>
      <main className="max-w-screen-2xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
        <Link href="/settings" className="text-sm text-primary-600">
          &larr; Settings
        </Link>
        <h2 className="text-xl font-bold text-gray-900 dark:text-gray-100 mt-2 mb-1">Companies</h2>
        <p className="text-sm text-gray-600 dark:text-gray-400 mb-6 max-w-3xl">
          What sellers see from each company: emails, texts, letters, the credibility packet and the AI. A lead sends as
          the company that runs its pipeline.
        </p>
        {error && <p className="text-sm text-red-600">{error}</p>}
        {!companies && !error && <p className="text-sm text-gray-400 animate-pulse">Loading...</p>}
        {companies?.map((c) => (
          <CompanyCard
            key={c.id}
            company={c}
            isAdmin={isAdmin}
            onSaved={(next) => setCompanies((list) => (list || []).map((x) => (x.id === next.id ? next : x)))}
          />
        ))}
      </main>
    </AppShell>
  );
}
