import { useEffect, useState } from 'react';
import { ActionSheetIOS, Alert } from 'react-native';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { prettyPhone } from '@/features/calls/hooks';

/**
 * One number the seller can be reached on. Foreclosure and probate skip traces
 * attach up to four, and the one on the lead is often the landline the county
 * had rather than the phone they carry, so texting and calling both need to be
 * able to aim at a different one.
 */
export interface LeadPhone {
  number: string;
  /** "Primary", "Phone 2", ... */
  label: string;
  /** 'Mobile' | 'Landline' | null, as the skip trace reported it. */
  type: string | null;
  isPrimary: boolean;
  /**
   * The registry ('federal', 'state', 'litigator', 'tcpa') the number is on.
   * Only surplus numbers carry it today. Shown beside the number; calling it
   * is the caller's decision, and the API refuses a text to it.
   */
  dnc?: string | null;
  /** Tried, and it does not reach this person. */
  bad?: boolean;
  /** Set when the number is a case person's on a surplus lead, not the claimant's. */
  heirId?: string | null;
  /** Why this number should not be texted (flagged, bad, opted out, deceased), or null. */
  blocked?: string | null;
}

export interface LeadPhonesResponse {
  /**
   * The number to preselect: the one they last replied from, else the primary.
   * On a surplus case with no person asked for, that is the claimant's.
   */
  selected: string;
  numbers: LeadPhone[];
  /** Asked with person 'last' on a surplus case: the claimant's name. */
  claimantName?: string | null;
  /** Asked with person 'last': why nothing is preselected. */
  pickReason?: string | null;
}

/**
 * The seller's numbers. The API validates whatever the app sends back against
 * this same list, and rejects anything not on it rather than redirecting to the
 * primary, so a stale list cannot text a stranger.
 */
export function useLeadPhones(leadId: string) {
  return useQuery({
    queryKey: ['lead', leadId, 'phones'],
    queryFn: async () => {
      const { data } = await api.get<LeadPhonesResponse>(
        `/leads/${leadId}/messages/to-options`,
      );
      return data;
    },
    enabled: !!leadId,
    staleTime: 60_000,
  });
}

/**
 * Who an answer goes to on a surplus case, where one conversation mixes the
 * claimant, heirs and relatives: whoever wrote last, on their own number.
 *
 * `lastWroteId` is the newest text or email somebody on the case sent. A new
 * one works the number out again, but never under a half-typed text or a
 * number somebody picked. `to` is blank while that is being worked out and
 * when that person has nothing textable. Sending with no number goes to the
 * claimant, so the caller must not send while it is blank.
 *
 * Keep in step with person 'last' in apps/web MessageComposer.
 */
export function useAnswerTo(opts: {
  leadId: string;
  lastWroteId: string | null;
  /** False on any other lead, and until the conversation has loaded. */
  enabled: boolean;
  hasDraft: boolean;
}) {
  const { leadId, lastWroteId, enabled, hasDraft } = opts;
  const [answer, setAnswer] = useState<{
    leadId: string;
    lastWroteId: string | null;
    to: string;
    picked: boolean;
    pending: boolean;
  } | null>(null);
  const query = useQuery({
    queryKey: ['lead', leadId, 'phones', 'last', lastWroteId],
    queryFn: async () => {
      const { data } = await api.get<LeadPhonesResponse>(
        `/leads/${leadId}/messages/to-options`,
        { params: { person: 'last' } },
      );
      return data;
    },
    enabled: enabled && !!leadId,
    staleTime: 0,
  });

  const mine = answer?.leadId === leadId ? answer : null;
  const current = !!mine && mine.lastWroteId === lastWroteId;
  const picked = !!mine?.picked;
  const pending = !mine || mine.pending;

  useEffect(() => {
    if (!enabled || current) return;
    if (mine && !mine.pending && (hasDraft || picked)) return;
    setAnswer({ leadId, lastWroteId, to: '', picked: false, pending: true });
  }, [enabled, current, hasDraft, picked, leadId, lastWroteId]);

  useEffect(() => {
    if (!enabled || !current || !pending || !query.data || query.isFetching) return;
    setAnswer({ leadId, lastWroteId, to: query.data.selected, picked: false, pending: false });
  }, [enabled, current, pending, query.data, query.isFetching]);

  return {
    to: mine?.to ?? '',
    pending,
    failed: pending && query.isError && !query.isFetching,
    retry: () => query.refetch(),
    numbers: query.data?.numbers,
    claimantName: query.data?.claimantName ?? null,
    pickReason: query.data?.pickReason ?? null,
    pick: (number: string) =>
      setAnswer({ leadId, lastWroteId, to: number, picked: true, pending: false }),
    /** A pick is for one text. The number stays until somebody writes again. */
    sent: () => setAnswer((a) => (a ? { ...a, picked: false } : a)),
  };
}

/**
 * Promote a number to primary. Everything automated (drip, campaigns, initial
 * outreach, AI auto-response) sends to the primary, so this is what points them
 * at a number that answers.
 */
export function useSetPrimaryPhone(leadId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (number: string) => {
      const { data } = await api.patch(`/leads/${leadId}/primary-phone`, { number });
      return data;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['lead', leadId, 'phones'] });
      qc.invalidateQueries({ queryKey: ['lead', leadId, 'detail'] });
    },
  });
}

/** "Phone 2 · Mobile", the part of a row that says which number this is. */
export function phoneSubtitle(p: LeadPhone): string {
  return [p.label, p.type, p.dnc ? dncLabel(p.dnc) : null, p.bad ? 'Bad number' : null]
    .filter(Boolean)
    .join(' · ');
}

/** "DNC (federal)" from the registry the number is on. */
export function dncLabel(registry: string): string {
  return `DNC (${registry})`;
}

/**
 * Why a flagged number cannot be texted. The API refuses a text to a DNC
 * number; calls are left to the person dialling, so this is texting only.
 */
export function alertDncText(p: { number: string; dnc?: string | null }) {
  Alert.alert(
    'Do not text',
    `${prettyPhone(p.number)} is on the ${p.dnc} do-not-call list, so Dealcore will not text it.`,
  );
}

/**
 * Action sheet listing the seller's numbers. Used by both texting and calling.
 * Every number shows with its DNC flag in the label. A flagged number can be
 * called; with `forText` set, picking one explains why it cannot be texted.
 */
export function showPhoneSheet(opts: {
  title: string;
  message?: string;
  numbers: LeadPhone[];
  onSelect: (p: LeadPhone) => void;
  forText?: boolean;
}) {
  const labels = opts.numbers.map((n) => `${prettyPhone(n.number)} · ${phoneSubtitle(n)}`);
  ActionSheetIOS.showActionSheetWithOptions(
    {
      title: opts.title,
      message: opts.message,
      options: [...labels, 'Cancel'],
      cancelButtonIndex: labels.length,
    },
    (i) => {
      if (i == null || i >= opts.numbers.length) return;
      const picked = opts.numbers[i];
      if (opts.forText && picked.dnc) {
        alertDncText(picked);
        return;
      }
      opts.onSelect(picked);
    },
  );
}
