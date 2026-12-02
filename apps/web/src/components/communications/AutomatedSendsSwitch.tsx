'use client';

import { useState } from 'react';
import { format } from 'date-fns';
import { leadsAPI } from '@/lib/api';

/**
 * Stop all automated sends on a lead. While on, nothing automated reaches
 * anybody on it: AI replies, drips, campaign texts and emails, AI calls. A
 * person can still send by hand. "AI paused" only ever governed AI replies,
 * so a drip kept texting under it and nobody could stop it from the thread.
 *
 * Buttons are styled inline on purpose: `.dc-board button` in
 * pipeline-board.css strips border, background and colour from any bare
 * class inside the surplus panel.
 */
export default function AutomatedSendsSwitch({
  leadId,
  sendsHeldAt,
  onChange,
}: {
  leadId: string;
  sendsHeldAt: string | null | undefined;
  onChange: (sendsHeldAt: string | null) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const held = !!sendsHeldAt;

  const toggle = async () => {
    if (held && !window.confirm('Turn automated sends back on? Drip steps that came due while stopped will start going out again.')) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await leadsAPI.setAutomatedSends(leadId, !held);
      onChange(res.data?.sendsHeldAt ?? null);
    } catch (err: any) {
      setError(err?.response?.data?.message || 'Could not change automated sends. Try again.');
    } finally {
      setBusy(false);
    }
  };

  if (!held) {
    return (
      <div className="shrink-0 flex items-center justify-end gap-2 px-4 py-1">
        {error && <span className="text-[11px] text-red-600 dark:text-red-400">{error}</span>}
        <button
          type="button"
          onClick={toggle}
          disabled={busy}
          title="Stops AI replies, drips, campaign texts and emails, and AI calls to everyone on this lead. You can still send by hand."
          style={{
            border: '1px solid #fca5a5',
            background: 'transparent',
            color: '#b91c1c',
            borderRadius: 6,
            padding: '2px 8px',
            fontSize: 11,
            fontWeight: 600,
            cursor: busy ? 'default' : 'pointer',
            opacity: busy ? 0.6 : 1,
          }}
        >
          {busy ? 'Stopping...' : 'Stop all automated sends'}
        </button>
      </div>
    );
  }

  return (
    <div className="shrink-0 flex items-center justify-between gap-3 px-4 py-2 border-b border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950">
      <div className="text-xs text-red-800 dark:text-red-300">
        <strong>All automated sends stopped</strong>
        {sendsHeldAt ? ` since ${format(new Date(sendsHeldAt), 'MMM d, h:mm a')}` : ''}. No AI replies, drips or
        campaign texts and emails go to anyone on this lead. You can still send by hand.
        {error && <span className="block text-red-600 dark:text-red-400 mt-0.5">{error}</span>}
      </div>
      <button
        type="button"
        onClick={toggle}
        disabled={busy}
        style={{
          border: 'none',
          background: '#b91c1c',
          color: '#fff',
          borderRadius: 6,
          padding: '4px 10px',
          fontSize: 12,
          fontWeight: 600,
          whiteSpace: 'nowrap',
          cursor: busy ? 'default' : 'pointer',
          opacity: busy ? 0.6 : 1,
        }}
      >
        {busy ? 'Turning on...' : 'Turn back on'}
      </button>
    </div>
  );
}
