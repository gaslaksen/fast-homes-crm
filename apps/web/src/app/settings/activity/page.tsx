'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import AppShell from '@/components/AppShell';
import { auditAPI } from '@/lib/api';

/**
 * Settings > Activity log: who changed what in the account, newest first.
 * Settings, companies, the team, campaigns, bulk changes and deletions,
 * opt-outs and sign-ins. Kept forever; an entry outlives the lead, campaign
 * or person it is about.
 */

interface AuditEvent {
  id: string;
  actorName: string | null;
  action: string;
  area: string;
  targetLabel: string | null;
  summary: string;
  before: any;
  after: any;
  details: any;
  createdAt: string;
}

function when(iso: string) {
  return new Date(iso).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'America/New_York',
  });
}

/** The fields that changed between two snapshots, one line each. */
function changes(before: any, after: any): { field: string; from: string; to: string }[] {
  if (!before || !after || typeof before !== 'object' || typeof after !== 'object') return [];
  const show = (v: any) => (v === null || v === undefined || v === '' ? '(empty)' : typeof v === 'object' ? JSON.stringify(v) : String(v));
  const keys = Array.from(new Set([...Object.keys(before), ...Object.keys(after)])).filter((k) => !/updatedAt|createdAt/.test(k));
  return keys
    .filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]))
    .map((k) => ({ field: k, from: show(before[k]), to: show(after[k]) }));
}

function Entry({ e, areas }: { e: AuditEvent; areas: Record<string, string> }) {
  const [open, setOpen] = useState(false);
  const diff = changes(e.before, e.after);
  const leads: { id: string; label: string }[] = e.details?.leads || [];
  const extra = e.details && !e.details.leads ? e.details : null;
  const hasMore = diff.length > 0 || leads.length > 0 || !!extra || (!!e.before && !e.after);

  return (
    <li className="border-b border-gray-100 dark:border-gray-800 py-3">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="text-sm text-gray-900 dark:text-gray-100">{e.summary}</div>
          <div className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
            {e.actorName || 'Dealcore'} &middot; {areas[e.area] || e.area} &middot; {when(e.createdAt)}
          </div>
        </div>
        {hasMore && (
          <button type="button" onClick={() => setOpen((o) => !o)} className="text-xs text-blue-600 hover:underline flex-shrink-0">
            {open ? 'Hide' : 'Details'}
          </button>
        )}
      </div>
      {open && (
        <div className="mt-2 text-xs text-gray-700 dark:text-gray-300 bg-gray-50 dark:bg-gray-950 rounded-lg p-3 space-y-1">
          {diff.map((d) => (
            <div key={d.field} className="break-words">
              <span className="font-medium">{d.field}</span>: <span className="line-through text-gray-400">{d.from.slice(0, 300)}</span>{' '}
              &rarr; {d.to.slice(0, 300)}
            </div>
          ))}
          {!!e.before && !e.after && (
            <pre className="whitespace-pre-wrap break-words">{JSON.stringify(e.before, null, 2).slice(0, 3000)}</pre>
          )}
          {leads.length > 0 && (
            <div>
              <div className="font-medium mb-1">{leads.length === 1 ? 'Lead' : `${leads.length} leads`}</div>
              <ul className="list-disc pl-4 space-y-0.5">
                {leads.map((l) => (
                  <li key={l.id}>{l.label}</li>
                ))}
              </ul>
            </div>
          )}
          {extra && <pre className="whitespace-pre-wrap break-words">{JSON.stringify(extra, null, 2).slice(0, 2000)}</pre>}
        </div>
      )}
    </li>
  );
}

export default function ActivityLogPage() {
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [areas, setAreas] = useState<Record<string, string>>({});
  const [area, setArea] = useState('');
  const [q, setQ] = useState('');
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(
    async (before?: string) => {
      setLoading(true);
      setError('');
      try {
        const res = await auditAPI.list({ area: area || undefined, q: q.trim() || undefined, before });
        setAreas(res.data.areas || {});
        setEvents((list) => (before ? [...list, ...res.data.events] : res.data.events));
        setNext(res.data.next);
      } catch {
        setError('Could not load the activity log.');
      } finally {
        setLoading(false);
      }
    },
    [area, q],
  );

  // Reload when the area changes; the search waits for Enter or the button.
  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [area]);

  return (
    <AppShell>
      <main className="max-w-screen-2xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
        <Link href="/settings" className="text-sm text-primary-600">
          &larr; Settings
        </Link>
        <h2 className="text-xl font-bold text-gray-900 dark:text-gray-100 mt-2 mb-1">Activity Log</h2>
        <p className="text-sm text-gray-600 dark:text-gray-400 mb-4 max-w-3xl">
          Who changed what in the account. Each lead&apos;s own history stays on the lead; this keeps the changes that
          reach across the account, and deletions, which outlive the leads they removed.
        </p>

        <div className="card max-w-4xl">
          <form
            className="flex flex-wrap items-center gap-2 mb-3"
            onSubmit={(ev) => {
              ev.preventDefault();
              load();
            }}
          >
            <select
              value={area}
              onChange={(ev) => setArea(ev.target.value)}
              aria-label="Area"
              className="border border-gray-200 dark:border-gray-700 rounded-lg px-2 py-1.5 text-sm dark:bg-gray-800 dark:text-gray-100"
            >
              <option value="">Everything</option>
              {Object.entries(areas).map(([k, label]) => (
                <option key={k} value={k}>
                  {label}
                </option>
              ))}
            </select>
            <input
              value={q}
              onChange={(ev) => setQ(ev.target.value)}
              placeholder="Search names, numbers, people..."
              className="flex-1 min-w-[200px] border border-gray-200 dark:border-gray-700 rounded-lg px-3 py-1.5 text-sm dark:bg-gray-800 dark:text-gray-100"
            />
            <button type="submit" className="px-3 py-1.5 bg-blue-600 text-white text-sm rounded-lg hover:bg-blue-700">
              Search
            </button>
          </form>

          {error && <p className="text-sm text-red-600">{error}</p>}
          {!loading && !error && events.length === 0 && <p className="text-sm text-gray-500">Nothing recorded yet.</p>}
          <ul>
            {events.map((e) => (
              <Entry key={e.id} e={e} areas={areas} />
            ))}
          </ul>
          {loading && <p className="text-sm text-gray-400 animate-pulse mt-2">Loading...</p>}
          {next && !loading && (
            <button type="button" onClick={() => load(next)} className="mt-3 text-sm text-blue-600 hover:underline">
              Older
            </button>
          )}
        </div>
      </main>
    </AppShell>
  );
}
