'use client';

import { useEffect, useRef, useState } from 'react';
import { messagesAPI, leadsAPI } from '@/lib/api';
import RichEmailEditor from './RichEmailEditor';
import { formatPhoneDisplay } from '@/lib/format';
import { relativeDraftWarning } from '@/lib/surplus-disclosure';

type Channel = 'sms' | 'email' | 'comment';

/** One of our sending numbers, as offered for this lead's thread. */
interface FromOption {
  number: string;
  label: string;
  isDefault: boolean;
  /** Already the sender on this thread, so replying from it keeps continuity. */
  lastUsed: boolean;
}

/**
 * One of the seller's numbers. Foreclosure and probate skip traces attach up to
 * four, and the one on the lead is often a landline nobody answers, so the
 * composer lets the agent pick which one this text goes to.
 */
interface ToOption {
  number: string;
  /** "Primary", "Phone 2", "Relative: NAME" ... */
  label: string;
  /** 'Mobile' | 'Landline' | null */
  type: string | null;
  isPrimary: boolean;
  /** Set when the number belongs to a person on a surplus case, not the claimant. */
  heirId?: string | null;
  /** That person's name. */
  personName?: string | null;
  /** Why this number cannot be texted (flagged, bad, opted out), or null. */
  blocked?: string | null;
  /**
   * Why drips and the AI skip this number (a landline, or texts that do not
   * deliver), or null. It can still be picked: a person decides by hand.
   */
  noAutoText?: string | null;
}

const prettyPhone = (raw?: string | null) => (raw ? formatPhoneDisplay(raw) : '');

interface TeamMember {
  id: string;
  firstName?: string;
  lastName?: string;
  email?: string;
}

// An email intent raised from the thread (Reply / Forward / Forward thread).
// `nonce` changes on every request so the composer re-applies even for the
// same email clicked twice.
export interface EmailAction {
  nonce: number;
  mode: 'reply' | 'forward';
  subject: string;
  bodyHtml: string;
  to?: string;
  inReplyToEmailId?: string;
}

const CHANNELS: { key: Channel; label: string; icon: string }[] = [
  { key: 'sms', label: 'SMS', icon: '💬' },
  { key: 'email', label: 'Email', icon: '✉' },
  { key: 'comment', label: 'Internal Comment', icon: '👁' },
];

function memberName(m: TeamMember): string {
  return [m.firstName, m.lastName].filter(Boolean).join(' ').trim() || m.email || 'User';
}

// Quill emits "<p><br></p>" for an empty document; treat that as blank.
function htmlIsEmpty(html: string): boolean {
  return !html || !html.replace(/<(p|br|div|span)[^>]*>/gi, '').replace(/<\/[^>]+>/g, '').replace(/&nbsp;/gi, '').trim();
}

/**
 * Match a requested recipient to the option that represents it.
 *
 * The number clicked elsewhere on the page and the number in this list are the
 * same phone written two ways: the surplus panel renders ten digits
 * ("9047662977") and this list carries E.164 ("+19047662977"). Comparing them
 * as strings finds nothing, so the clicked number was sent as bare digits and
 * the picker highlighted no row, which read as the recipient having reverted to
 * the first number.
 *
 * Compared on digits with a leading US 1 dropped. On a match the OPTION's form
 * wins, so what gets sent is the canonical number the rest of the system uses.
 * With no match the request is kept: an ad-hoc number is still a real request.
 */
function resolveTo(requested: string, options: ToOption[]): string {
  const digits = (v: string) => String(v || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  const want = digits(requested);
  if (!want) return requested;
  return options.find((o) => digits(o.number) === want)?.number || requested;
}

export default function MessageComposer({
  leadId,
  surplusCase,
  sellerPhone,
  sellerEmail,
  gmailConnected,
  currentUser,
  teamMembers,
  doNotContact,
  seedBody,
  emailAction,
  composeIntent,
  knownEmails,
  person,
  lastWroteId,
  onSent,
}: {
  leadId: string;
  /** A surplus claim: drafts to a relative are checked for the amount and the source as they are typed. */
  surplusCase?: boolean;
  sellerPhone?: string | null;
  sellerEmail?: string | null;
  gmailConnected?: boolean;
  currentUser: any;
  teamMembers: TeamMember[];
  doNotContact?: boolean;
  seedBody?: string;
  emailAction?: EmailAction | null;
  /**
   * Open on a particular channel and recipient, raised by clicking a phone
   * number or an email address elsewhere on the page. `nonce` changes on every
   * request so clicking the same number twice re-applies.
   */
  composeIntent?: { nonce: number; channel: Channel; to?: string } | null;
  /**
   * Every address on file for this lead, primary first. Offered as
   * suggestions in the To field so a second address (a relative, a new
   * address from research) can be picked without retyping it.
   */
  knownEmails?: string[];
  /**
   * Whose conversation is showing: 'claimant', a case person's id, or null
   * for everyone. The To number defaults to that person's own, and is left
   * blank (somebody picks) when they have nothing that can be texted.
   *
   * 'last' is for a thread that mixes everyone on a surplus case (the
   * Inbox): the To is whoever wrote last, it always says who that is, and
   * nothing sends until it is known.
   */
  person?: string | null;
  /**
   * With person 'last': the newest message somebody on the case wrote. When it
   * changes, the To is worked out again.
   */
  lastWroteId?: string | null;
  onSent: () => void | Promise<void>;
}) {
  const [channel, setChannel] = useState<Channel>('sms');
  const [pickerOpen, setPickerOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // SMS / comment body
  const [body, setBody] = useState('');
  const [draftLoading, setDraftLoading] = useState(false);

  // Email fields. The To field is always editable. On a reply it starts on
  // the lead's primary email, or on whatever address was clicked to open the
  // composer. It used to be read-only on a reply and the clicked address was
  // dropped, so clicking Email beside a daughter's address added from
  // research still wrote to the claimant.
  const [emailMode, setEmailMode] = useState<'reply' | 'forward'>('reply');
  const [emailTo, setEmailTo] = useState(sellerEmail || '');
  /** Set once somebody picks or types a recipient, so a late sellerEmail load does not overwrite it. */
  const emailToChosenRef = useRef(false);
  const [emailSubject, setEmailSubject] = useState('');
  const [emailBodyHtml, setEmailBodyHtml] = useState('');
  const [emailInReplyToId, setEmailInReplyToId] = useState<string | undefined>(undefined);

  // Which of our numbers this text goes out from. The server preselects the one
  // already on this thread, so a reply keeps the same sender the seller knows.
  const [fromNumber, setFromNumber] = useState<string>('');
  const [fromOptions, setFromOptions] = useState<FromOption[]>([]);
  const [emailIdentity, setEmailIdentity] = useState<{
    fromAddress: string;
    brandName: string;
    /** Lines the server appends to this person's emails and texts on this brand, if any. */
    signOff?: string[] | null;
  } | null>(null);
  const [fromPickerOpen, setFromPickerOpen] = useState(false);

  // Which of the seller's numbers this text goes to. The server preselects the
  // one they last replied from, so an answer lands on the phone in their hand.
  const [toNumber, setToNumber] = useState<string>('');
  const [toOptions, setToOptions] = useState<ToOption[]>([]);
  /**
   * Whether the recipient was chosen deliberately, by clicking a number
   * elsewhere on the page or by picking one here.
   *
   * The number list loads asynchronously and finishes by selecting the server's
   * default. Clicking "Text" next to a number also switches to the conversation
   * tab, which MOUNTS this composer, so that load lands AFTER the click has
   * already set the recipient and overwrites it with the first number on the
   * list. A deliberate choice outranks the default, whichever arrives second.
   */
  const chosenRef = useRef<string | null>(null);
  /** Answering whoever wrote last, on a thread that mixes everyone. */
  const toLastWriter = person === 'last';
  /** With 'last': whether the number list, and so who gets this, is known. */
  const [toStatus, setToStatus] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [claimantName, setClaimantName] = useState<string | null>(null);
  const [pickReason, setPickReason] = useState<string | null>(null);
  /** The lastWroteId the To was last worked out for. */
  const answeredRef = useRef<string | null | undefined>(undefined);
  const [toPickerOpen, setToPickerOpen] = useState(false);

  // @mention state (comment mode)
  const [mentions, setMentions] = useState<string[]>([]);
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const bodyRef = useRef<HTMLTextAreaElement | null>(null);

  // Seed the SMS body from a parent-supplied draft (e.g. ?action=reply intent).
  useEffect(() => {
    if (seedBody && seedBody.trim()) {
      setChannel('sms');
      setBody(seedBody);
    }
  }, [seedBody]);

  // Load the sending numbers for this lead. Re-fetched per lead because which
  // number is "last used" is a property of the thread, not of the org.
  useEffect(() => {
    let cancelled = false;
    messagesAPI
      .fromOptions(leadId, currentUser?.id)
      .then((res) => {
        if (cancelled) return;
        setFromOptions(res.data?.numbers || []);
        setFromNumber(res.data?.selected || '');
        setEmailIdentity(res.data?.email || null);
      })
      .catch(() => {
        // Picker stays hidden; the server picks the number on its own. The
        // pick is cleared too, so a number chosen for the previous lead is
        // never sent along for this one.
        if (!cancelled) {
          setFromOptions([]);
          setFromNumber('');
          setEmailIdentity(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [leadId, currentUser?.id]);

  // Load the seller's numbers. Same shape as the From list: on failure the
  // picker stays hidden and the server sends to the primary.
  const toRequestRef = useRef(0);
  const loadTo = () => {
    // Only the newest request counts, whichever answers last.
    const request = ++toRequestRef.current;
    answeredRef.current = lastWroteId;
    setToStatus('loading');
    messagesAPI
      .toOptions(leadId, person || undefined)
      .then((res) => {
        if (request !== toRequestRef.current) return;
        const numbers: ToOption[] = res.data?.numbers || [];
        setToOptions(numbers);
        setClaimantName(res.data?.claimantName || null);
        setPickReason(res.data?.pickReason || null);
        setToStatus('ready');
        setToNumber(
          chosenRef.current
            ? resolveTo(chosenRef.current, numbers)
            : res.data?.selected || '',
        );
      })
      .catch(() => {
        if (request !== toRequestRef.current) return;
        setToOptions([]);
        setToStatus('failed');
      });
  };
  useEffect(() => {
    // A new lead means a new number list, and switching whose conversation is
    // showing is a choice of recipient, so any earlier choice is void.
    chosenRef.current = null;
    loadTo();
    return () => {
      // Drops whatever request is newest by then, on purpose.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      toRequestRef.current++;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leadId, person]);

  // Somebody wrote while this thread is open, so the To may be a different
  // person now. Never under a half-typed text or a number somebody picked:
  // those keep the person they were meant for until sent or cleared.
  const hasDraft = !!body.trim();
  useEffect(() => {
    if (!toLastWriter || answeredRef.current === lastWroteId) return;
    if (hasDraft || chosenRef.current) return;
    loadTo();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [toLastWriter, lastWroteId, hasDraft]);

  // A different lead starts with a clean composer. Where this stays mounted
  // across leads (the inbox, the arrows on a pipeline panel), a recipient or a
  // draft chosen for the last lead used to carry over, and an email could go
  // to the previous lead's address under this lead's name. Declared before
  // the intent effects so an intent raised for the new lead still applies.
  const lastLeadRef = useRef(leadId);
  useEffect(() => {
    if (lastLeadRef.current === leadId) return;
    lastLeadRef.current = leadId;
    setBody('');
    setEmailSubject('');
    setEmailBodyHtml('');
    setEmailInReplyToId(undefined);
    setEmailMode('reply');
    emailToChosenRef.current = false;
    setEmailTo(sellerEmail || '');
    setToNumber('');
    setMentions([]);
    setMentionQuery(null);
    setError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leadId]);

  // Apply a Reply / Forward intent raised from a thread email.
  useEffect(() => {
    if (!emailAction) return;
    setChannel('email');
    setEmailMode(emailAction.mode);
    setEmailSubject(emailAction.subject);
    setEmailBodyHtml(emailAction.bodyHtml);
    setEmailInReplyToId(emailAction.inReplyToEmailId);
    const asked = emailAction.to?.trim();
    emailToChosenRef.current = emailAction.mode === 'forward' || !!asked;
    setEmailTo(emailAction.mode === 'forward' ? emailAction.to ?? '' : asked || sellerEmail || '');
    setError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [emailAction?.nonce]);

  // The lead loads after the composer mounts, so follow the primary email
  // until somebody has chosen a recipient of their own.
  useEffect(() => {
    if (!emailToChosenRef.current) setEmailTo(sellerEmail || '');
  }, [sellerEmail]);

  const reset = () => {
    setBody('');
    setEmailSubject('');
    setEmailBodyHtml('');
    setEmailInReplyToId(undefined);
    setEmailMode('reply');
    emailToChosenRef.current = false;
    setEmailTo(sellerEmail || '');
    setMentions([]);
    setMentionQuery(null);
    setError(null);
  };

  const generateDraft = async () => {
    setDraftLoading(true);
    try {
      const res = await messagesAPI.draft(leadId);
      const msg = (res.data as any)?.message;
      if (typeof msg === 'string') setBody(msg);
    } catch {
      // leave body
    } finally {
      setDraftLoading(false);
    }
  };

  // Track an in-progress "@token" so we can show mention suggestions.
  const onCommentChange = (value: string) => {
    setBody(value);
    const el = bodyRef.current;
    const caret = el ? el.selectionStart : value.length;
    const upToCaret = value.slice(0, caret);
    const match = upToCaret.match(/@([\w.'-]*)$/);
    setMentionQuery(match ? match[1].toLowerCase() : null);
  };

  const applyMention = (m: TeamMember) => {
    const el = bodyRef.current;
    const caret = el ? el.selectionStart : body.length;
    const upToCaret = body.slice(0, caret);
    const rest = body.slice(caret);
    const replaced = upToCaret.replace(/@([\w.'-]*)$/, `@${memberName(m)} `);
    setBody(replaced + rest);
    setMentions((prev) => (prev.includes(m.id) ? prev : [...prev, m.id]));
    setMentionQuery(null);
    setTimeout(() => bodyRef.current?.focus(), 0);
  };

  const mentionMatches =
    mentionQuery == null
      ? []
      : teamMembers
          .filter((m) => memberName(m).toLowerCase().includes(mentionQuery))
          .slice(0, 6);

  const send = async () => {
    if (sending) return;
    setError(null);
    setSending(true);
    try {
      if (channel === 'sms') {
        if (!body.trim()) return;
        await messagesAPI.send(
          leadId,
          body,
          currentUser?.id,
          fromNumber || undefined,
          toNumber || undefined,
        );
        // That pick was for this text. The To stays where it is until
        // somebody on the case writes again.
        if (toLastWriter) chosenRef.current = null;
      } else if (channel === 'email') {
        const recipient = emailTo.trim();
        if (!emailSubject.trim() || htmlIsEmpty(emailBodyHtml) || !recipient || !currentUser?.id) return;
        if (!/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(recipient)) {
          setError('The To field needs one valid email address.');
          return;
        }
        // Sends from the logged-in user via Mailgun, in the lead's brand, to
        // whatever the To field says. The server falls back to the lead's
        // primary email only when no address is sent.
        await messagesAPI.sendEmail(leadId, {
          userId: currentUser.id,
          subject: emailSubject,
          bodyHtml: emailBodyHtml,
          to: recipient,
          inReplyToEmailId: emailInReplyToId,
        });
      } else {
        if (!body.trim() || !currentUser) return;
        await leadsAPI.addNote(leadId, body, currentUser.id, {
          isInternalComment: true,
          mentions,
        });
      }
      reset();
      await onSent();
    } catch (err: any) {
      setError(err?.response?.data?.message || err?.message || 'Failed to send');
    } finally {
      setSending(false);
    }
  };

  // Clicking a number or an email elsewhere on the page opens the composer on
  // that channel with that recipient, rather than making somebody re-pick what
  // they just clicked.
  useEffect(() => {
    if (!composeIntent) return;
    setChannel(composeIntent.channel);
    if (composeIntent.channel === 'sms' && composeIntent.to) {
      chosenRef.current = composeIntent.to;
      setToNumber(resolveTo(composeIntent.to, toOptions));
    }
    if (composeIntent.channel === 'email' && composeIntent.to) {
      emailToChosenRef.current = true;
      setEmailTo(composeIntent.to);
    }
  }, [composeIntent?.nonce]); // eslint-disable-line react-hooks/exhaustive-deps

  const selectedTo = toOptions.find((o) => o.number === toNumber);
  // A text to somebody on the case who is not the claimant must not name the
  // amount or the source. The API holds it; this says so before Send.
  const draftWarning =
    surplusCase && channel === 'sms' && selectedTo?.heirId
      ? relativeDraftWarning(body, selectedTo.personName || selectedTo.label.replace(/^[^:]+:\s*/, ''))
      : null;
  // The number list is what knows who may be texted: a claimant who opted out
  // blocks their own numbers, not a relative's. Only when the list did not
  // load does the lead's flag block the whole composer, as before.
  const blockedReason =
    channel !== 'sms'
      ? null
      : selectedTo?.blocked
        ? selectedTo.blocked
        : toOptions.length === 0 && doNotContact
          ? 'Do Not Contact'
          : null;
  const blockedBySms = !!blockedReason;
  // A send with no number goes to the claimant, so on a mixed thread nothing
  // sends until the list says who wrote last.
  const toUnknown = channel === 'sms' && toLastWriter && toStatus !== 'ready';
  // Said by name on a surplus case, claimant included: the thread is headed
  // with the claimant's name whoever this text is going to.
  const namesRecipient = toLastWriter && !!claimantName;
  // Nobody preselected: the person showing has nothing textable. A blank To
  // used to send to the primary without saying so; now somebody picks.
  const needsPick = channel === 'sms' && !toNumber && (toOptions.length > 0 || namesRecipient);
  const recipientLabel = !selectedTo
    ? null
    : namesRecipient && !selectedTo.heirId
      ? `Claimant: ${claimantName}`
      : selectedTo.isPrimary
        ? null
        : selectedTo.label;
  const isComment = channel === 'comment';

  return (
    <div
      className={`border-t px-4 py-3 space-y-2 ${
        isComment
          ? 'border-amber-200 dark:border-amber-900/40 bg-amber-50/50 dark:bg-amber-900/10'
          : 'border-gray-200 dark:border-gray-700'
      }`}
    >
      {/* Channel pick-box */}
      <div className="flex items-center gap-2">
        <div className="relative">
          <button
            type="button"
            onClick={() => setPickerOpen((o) => !o)}
            className="flex items-center gap-1 text-xs font-semibold text-gray-600 dark:text-gray-300 px-2 py-1 rounded border border-gray-200 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-800"
          >
            <span>{CHANNELS.find((c) => c.key === channel)?.icon}</span>
            {CHANNELS.find((c) => c.key === channel)?.label}
            <span className="text-gray-400">▾</span>
          </button>
          {pickerOpen && (
            <div className="absolute z-50 bottom-full mb-1 left-0 w-44 bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-lg shadow-lg py-1">
              {CHANNELS.map((c) => (
                <button
                  key={c.key}
                  type="button"
                  onClick={() => {
                    setChannel(c.key);
                    setPickerOpen(false);
                    setError(null);
                  }}
                  className={`w-full text-left px-3 py-1.5 text-sm flex items-center gap-2 hover:bg-gray-50 dark:hover:bg-gray-800 ${
                    channel === c.key ? 'text-teal-700 dark:text-teal-400 font-semibold' : 'text-gray-700 dark:text-gray-300'
                  }`}
                >
                  <span>{c.icon}</span>
                  {c.label}
                  {channel === c.key && <span className="ml-auto text-teal-600">✓</span>}
                </button>
              ))}
            </div>
          )}
        </div>

        {channel === 'sms' && (
          <button
            type="button"
            onClick={generateDraft}
            disabled={draftLoading || sending || blockedBySms}
            className="text-xs text-teal-700 dark:text-teal-400 hover:underline disabled:opacity-50"
          >
            {draftLoading ? 'Generating…' : '✨ AI draft'}
          </button>
        )}
      </div>

      {/* From / To. Only shown when there is a real choice to make on one side
          or the other: one sending number and one seller number is not a
          decision worth a row of chrome. */}
      {channel === 'sms' && (fromOptions.length > 1 || toOptions.length > 1 || needsPick || namesRecipient || !!selectedTo?.blocked) && (
        <div className="flex items-center gap-3 text-xs">
          <div className="relative flex items-center gap-1.5">
            <span className="text-gray-400">From:</span>
            {fromOptions.length > 1 ? (
            <button
              type="button"
              onClick={() => setFromPickerOpen((o) => !o)}
              className="flex items-center gap-1 font-medium text-gray-700 dark:text-gray-200 hover:text-gray-900 dark:hover:text-white"
            >
              {prettyPhone(fromNumber)}
              <span className="text-gray-400">▾</span>
            </button>
            ) : (
              <span className="font-medium text-gray-700 dark:text-gray-200">
                {prettyPhone(fromNumber) || '-'}
              </span>
            )}
            {fromPickerOpen && (
              <div className="absolute z-50 bottom-full mb-1 left-0 w-72 bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-lg shadow-lg py-1">
                {fromOptions.map((o) => (
                  <button
                    key={o.number}
                    type="button"
                    onClick={() => {
                      setFromNumber(o.number);
                      setFromPickerOpen(false);
                    }}
                    className="w-full text-left px-3 py-2 hover:bg-gray-50 dark:hover:bg-gray-800"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className={`text-sm ${
                          o.number === fromNumber
                            ? 'text-teal-700 dark:text-teal-400 font-semibold'
                            : 'text-gray-800 dark:text-gray-200'
                        }`}
                      >
                        {prettyPhone(o.number)}
                      </span>
                      <span className="flex items-center gap-1 shrink-0">
                        {o.lastUsed && (
                          <span className="text-[10px] font-semibold text-teal-600 dark:text-teal-400">
                            Last Used
                          </span>
                        )}
                        {o.isDefault && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-gray-100 dark:bg-gray-800 text-gray-500 dark:text-gray-400">
                            Default
                          </span>
                        )}
                      </span>
                    </div>
                    {o.label && o.label !== prettyPhone(o.number) && (
                      <div className="text-[11px] text-gray-400 mt-0.5">{o.label}</div>
                    )}
                  </button>
                ))}
              </div>
            )}
          </div>

          <span className="h-3 w-px bg-gray-200 dark:bg-gray-700" />

          <div className="relative flex items-center gap-1.5 min-w-0">
            <span className="text-gray-400">To:</span>
            {toOptions.length > 1 || needsPick || namesRecipient ? (
              <button
                type="button"
                onClick={() => setToPickerOpen((o) => !o)}
                className="flex items-center gap-1 font-medium text-gray-700 dark:text-gray-200 hover:text-gray-900 dark:hover:text-white"
              >
                {needsPick ? (
                  <span className="text-amber-700 dark:text-amber-400">Pick a number</span>
                ) : (
                  prettyPhone(toNumber) || '-'
                )}
                {/* Texting anything but the primary is the exception, so say so
                    in the collapsed state rather than only inside the picker. */}
                {recipientLabel && (
                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-400">
                    {recipientLabel}
                  </span>
                )}
                <span className="text-gray-400">▾</span>
              </button>
            ) : (
              <span className="font-medium text-gray-700 dark:text-gray-200 truncate">
                {prettyPhone(toNumber) || prettyPhone(sellerPhone) || '-'}
              </span>
            )}
            {toPickerOpen && (
              <div className="absolute z-50 bottom-full mb-1 left-0 w-80 max-w-[calc(100vw-2rem)] bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-lg shadow-lg py-1">
                {toOptions.map((o) => (
                  <button
                    key={o.number}
                    type="button"
                    // A blocked number is listed so nobody wonders where it
                    // went, with the reason, but cannot be picked.
                    disabled={!!o.blocked}
                    title={o.blocked || undefined}
                    onClick={() => {
                      if (o.blocked) return;
                      chosenRef.current = o.number;
                      setToNumber(o.number);
                      setToPickerOpen(false);
                    }}
                    className="w-full text-left px-3 py-2 hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-transparent"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className={`text-sm whitespace-nowrap ${
                          o.number === toNumber
                            ? 'text-teal-700 dark:text-teal-400 font-semibold'
                            : 'text-gray-800 dark:text-gray-200'
                        }`}
                      >
                        {prettyPhone(o.number)}
                      </span>
                      <span className="flex items-center gap-1 shrink-0">
                        {/* Line type is the one thing that predicts whether a
                            text will arrive at all. */}
                        {o.type && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-gray-100 dark:bg-gray-800 text-gray-500 dark:text-gray-400">
                            {o.type}
                          </span>
                        )}
                        {o.blocked && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-red-50 dark:bg-red-900/30 text-red-700 dark:text-red-400">
                            {o.blocked}
                          </span>
                        )}
                        {!o.blocked && o.noAutoText && (
                          <span
                            title={o.noAutoText}
                            className="text-[10px] px-1.5 py-0.5 rounded bg-amber-50 dark:bg-amber-900/30 text-amber-700 dark:text-amber-400"
                          >
                            No auto texts
                          </span>
                        )}
                        {o.isPrimary && (
                          <span className="text-[10px] font-semibold text-teal-600 dark:text-teal-400">
                            Primary
                          </span>
                        )}
                      </span>
                    </div>
                    <div className="text-[11px] text-gray-400 mt-0.5">{o.label}</div>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {needsPick && !toUnknown && pickReason && (
        <div className="text-xs text-amber-700 dark:text-amber-400" role="status">
          {pickReason}
        </div>
      )}
      {toUnknown && toStatus === 'failed' && (
        <div className="text-xs text-red-600 dark:text-red-400" role="alert">
          Could not load who this text would go to.{' '}
          <button type="button" onClick={loadTo} className="underline">
            Try again
          </button>
        </div>
      )}

      {/* On a brand that signs, the server appends the sender's name, company,
          site and phone to every email and text a person sends. Say so, or
          people type their own and the message ends with two. */}
      {channel !== 'comment' && emailIdentity?.signOff && emailIdentity.signOff.length > 0 && (
        <div className="text-xs text-gray-500 dark:text-gray-400">
          Signs off with{' '}
          <span className="font-medium text-gray-700 dark:text-gray-200">
            {emailIdentity.signOff.join(', ')}
          </span>
        </div>
      )}

      {/* Email channel - sends from the logged-in user via Mailgun */}
      {channel === 'email' ? (
        <div className="space-y-2">
          {/* Not a picker: the brand follows the lead, so this states what the
              recipient will see rather than offering a choice. */}
          {emailIdentity && (
            <div className="text-xs text-gray-500 dark:text-gray-400">
              Sending as{' '}
              <span className="font-medium text-gray-700 dark:text-gray-200">
                {emailIdentity.fromAddress}
              </span>{' '}
              ({emailIdentity.brandName})
            </div>
          )}
          <div className="flex items-center gap-2">
            <label
              htmlFor={`email-to-${leadId}`}
              className="text-xs font-medium text-gray-500 dark:text-gray-400 shrink-0"
            >
              {emailMode === 'forward' ? 'Forward to' : 'To'}
            </label>
            <input
              id={`email-to-${leadId}`}
              type="email"
              value={emailTo}
              onChange={(e) => {
                emailToChosenRef.current = true;
                setEmailTo(e.target.value);
              }}
              list={knownEmails && knownEmails.length > 1 ? `email-to-options-${leadId}` : undefined}
              className="input w-full text-sm"
              placeholder={
                emailMode === 'forward'
                  ? 'Forward to (email address)'
                  : sellerEmail
                    ? 'To (email address)'
                    : 'No email on file. Type an address to send to.'
              }
            />
            {knownEmails && knownEmails.length > 1 && (
              <datalist id={`email-to-options-${leadId}`}>
                {knownEmails.map((e) => (
                  <option key={e} value={e} />
                ))}
              </datalist>
            )}
          </div>
          <input
            type="text"
            value={emailSubject}
            onChange={(e) => setEmailSubject(e.target.value)}
            className="input w-full text-sm"
            placeholder="Subject"
          />
          <RichEmailEditor
            value={emailBodyHtml}
            onChange={setEmailBodyHtml}
            placeholder="Write an email…"
          />
        </div>
      ) : (
        <div className="relative">
          <textarea
            ref={bodyRef}
            className="input w-full text-sm"
            rows={3}
            value={body}
            onChange={(e) => (isComment ? onCommentChange(e.target.value) : setBody(e.target.value))}
            disabled={sending}
            placeholder={
              isComment
                ? '@ to tag teammates. Internal comment - visible only to your team.'
                : blockedBySms
                  ? `This number cannot be texted: ${blockedReason}.`
                  : needsPick
                    ? 'Pick who to text first.'
                    : 'Type a message…'
            }
          />
          {isComment && mentionMatches.length > 0 && (
            <div className="absolute z-10 bottom-full mb-1 left-0 w-56 bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-lg shadow-lg py-1">
              {mentionMatches.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => applyMention(m)}
                  className="w-full text-left px-3 py-1.5 text-sm text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800"
                >
                  @{memberName(m)}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {draftWarning && (
        <div className="text-xs text-amber-700 dark:text-amber-400" role="status">
          {draftWarning}
        </div>
      )}
      {error && <div className="text-xs text-red-600 dark:text-red-400">{error}</div>}

      {/* `composer-actions` lets the pipeline work panel pin this row to its
          bottom edge, so Send stays in view under a long message. */}
      <div className="composer-actions flex items-center justify-end gap-2">
        {channel === 'email' && (emailInReplyToId || emailMode === 'forward' || !htmlIsEmpty(emailBodyHtml)) && (
          <button
            type="button"
            onClick={reset}
            disabled={sending}
            className="btn btn-sm btn-secondary disabled:opacity-50"
            title="Discard this email"
          >
            🗑 Discard
          </button>
        )}
        <button
          type="button"
          onClick={send}
          disabled={
            sending ||
            blockedBySms ||
            needsPick ||
            toUnknown ||
            (channel === 'email'
              ? !emailSubject.trim() || htmlIsEmpty(emailBodyHtml) || !emailTo.trim()
              : !body.trim())
          }
          className={`btn btn-sm ${isComment ? 'btn-secondary' : 'btn-primary'} disabled:opacity-50`}
        >
          {sending
            ? 'Sending…'
            : isComment
              ? 'Post comment'
              : channel === 'email' && emailMode === 'forward'
                ? 'Forward'
                : 'Send'}
        </button>
      </div>
    </div>
  );
}
