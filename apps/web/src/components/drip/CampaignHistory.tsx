'use client';

import { useEffect, useState } from 'react';
import { campaignAPI } from '@/lib/api';
import { describePreview, CampaignEditPreview } from '@/lib/campaign-preview';

interface RevisionStep {
  id: string | null;
  stepOrder: number;
  channel: 'TEXT' | 'EMAIL';
  delayDays: number;
  delayHours: number;
  subject: string | null;
  body: string;
  isActive: boolean;
}

interface Revision {
  id: string;
  createdAt: string;
  createdByName: string | null;
  steps: RevisionStep[];
}

function when(iso: string) {
  return new Date(iso).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function delayLabel(s: RevisionStep) {
  const parts = [`Day ${s.delayDays}`];
  if (s.delayHours) parts.push(`+${s.delayHours}h`);
  return parts.join(' ');
}

/**
 * A campaign's version history: its steps as they were before each edit that
 * changed one, newest first, with Restore. Restoring runs through the normal
 * save, so it is recorded here too and can itself be undone.
 */
export default function CampaignHistory({ campaignId }: { campaignId: string }) {
  const [revisions, setRevisions] = useState<Revision[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [restoring, setRestoring] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    campaignAPI
      .revisions(campaignId)
      .then((res) => setRevisions(res.data || []))
      .catch(() => setError('Could not load the version history.'));
  }, [campaignId]);

  async function restore(rev: Revision) {
    setRestoring(rev.id);
    setError(null);
    try {
      let summary = '';
      try {
        const preview: CampaignEditPreview = (await campaignAPI.preview(campaignId, { steps: rev.steps })).data;
        summary = describePreview(preview).join('\n\n');
      } catch {
        summary = 'Could not check how this affects enrolled leads.';
      }
      const ok = confirm(
        `Restore the steps from ${when(rev.createdAt)}?\n\n${summary}\n\n` +
          'The current steps are saved to this history first, so you can undo this too.',
      );
      if (!ok) return;
      await campaignAPI.restoreRevision(campaignId, rev.id);
      // The builder above holds the old steps in its own state.
      window.location.reload();
    } catch (err) {
      console.error('Restore failed:', err);
      setError('Restore failed. Nothing was changed.');
    } finally {
      setRestoring(null);
    }
  }

  return (
    <section className="max-w-3xl mx-auto mt-10 pb-16">
      <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">Version history</h2>
      <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
        The steps as they were before each change. Restoring keeps everyone&apos;s place in the
        sequence and never sends anything sooner.
      </p>

      {error && <p className="mt-3 text-sm text-red-600 dark:text-red-400">{error}</p>}

      {revisions === null && !error && (
        <p className="mt-4 text-sm text-gray-400 dark:text-gray-500">Loading...</p>
      )}

      {revisions && revisions.length === 0 && (
        <p className="mt-4 text-sm text-gray-500 dark:text-gray-400">
          No earlier versions yet. One is saved each time you change a step.
        </p>
      )}

      {revisions && revisions.length > 0 && (
        <ul className="mt-4 divide-y divide-gray-200 dark:divide-gray-700 border border-gray-200 dark:border-gray-700 rounded-lg">
          {revisions.map((rev) => (
            <li key={rev.id} className="px-4 py-3">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <button
                  type="button"
                  onClick={() => setOpen(open === rev.id ? null : rev.id)}
                  className="text-left flex-1 min-w-0"
                  aria-expanded={open === rev.id}
                >
                  <span className="text-sm font-medium text-gray-900 dark:text-gray-100">
                    Before the change on {when(rev.createdAt)}
                  </span>
                  <span className="block text-xs text-gray-500 dark:text-gray-400">
                    {rev.createdByName ? `Changed by ${rev.createdByName} · ` : ''}
                    {rev.steps.length} step{rev.steps.length === 1 ? '' : 's'}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => restore(rev)}
                  disabled={restoring !== null}
                  className="text-sm px-3 py-1.5 rounded-md border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-50"
                >
                  {restoring === rev.id ? 'Restoring...' : 'Restore'}
                </button>
              </div>

              {open === rev.id && (
                <ol className="mt-3 space-y-2">
                  {rev.steps.map((s) => (
                    <li key={`${rev.id}-${s.stepOrder}`} className="text-sm text-gray-700 dark:text-gray-300">
                      <span className="font-medium">
                        {s.stepOrder}. {s.channel === 'EMAIL' ? 'Email' : 'Text'} · {delayLabel(s)}
                        {!s.isActive && ' · off'}
                      </span>
                      {s.subject && <span className="block text-gray-500 dark:text-gray-400">{s.subject}</span>}
                      <span className="block text-gray-500 dark:text-gray-400 line-clamp-2 whitespace-pre-line">{s.body}</span>
                    </li>
                  ))}
                </ol>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
