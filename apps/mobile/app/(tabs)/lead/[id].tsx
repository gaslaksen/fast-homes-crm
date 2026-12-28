import { useEffect, useRef, useState } from 'react';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  KeyboardAvoidingView,
  Platform,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useGenerateDraft, useMarkRead, useSendMessage } from '@/features/inbox/hooks';
import { useCommunications, type TimelineItem } from '@/features/inbox/timeline';
import { TimelineRow, DateSeparator } from '@/features/inbox/TimelineRow';
import { useLeadDetail, useUpdateLead, fullName } from '@/features/leads/leads';
import { useCall } from '@/features/calls/CallContext';
import { prettyPhone } from '@/features/calls/hooks';
import {
  useAnswerTo,
  useLeadPhones,
  showPhoneSheet,
  phoneSubtitle,
  type LeadPhone,
} from '@/features/leads/leadPhones';
import {
  SparkleIcon,
  PhoneIcon,
  MessageIcon,
  MailIcon,
  ChevronLeft,
  ChevronRight,
} from '@/components/icons';
import { sameDay } from '@/lib/format';
import { useThemed, type Colors } from '@/theme';

function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

/** GHL-style header avatar with a tiny last-channel badge. */
function HeaderAvatar({ name, kind }: { name: string; kind?: string }) {
  const { colors, styles } = useThemed(makeStyles);
  const Badge = kind === 'call' ? PhoneIcon : kind === 'email' ? MailIcon : MessageIcon;
  return (
    <View>
      <View style={styles.avatar}>
        <Text style={styles.avatarText}>{initialsOf(name)}</Text>
      </View>
      <View style={styles.badge}>
        <Badge size={10} color="#fff" />
      </View>
    </View>
  );
}

/**
 * Header call button. With several numbers on file it asks which one to dial,
 * since the number on the lead is often the one that never answers.
 */
function ThreadCallButton({
  phone,
  name,
  numbers,
  leadId,
  source,
}: {
  phone: string | null;
  name: string;
  numbers: LeadPhone[];
  leadId: string;
  source?: string | null;
}) {
  const { colors, styles } = useThemed(makeStyles);
  const { startCall } = useCall();
  if (!phone && !numbers.length) return null;

  function onPress() {
    const lead = { id: leadId, source };
    if (numbers.length < 2) {
      const only = numbers[0]?.number ?? phone;
      if (only) startCall(only, name, lead);
      return;
    }
    showPhoneSheet({
      title: 'Call',
      message: `Which number should we dial for ${name}?`,
      numbers,
      onSelect: (p) => startCall(p.number, name, lead),
    });
  }

  return (
    <TouchableOpacity onPress={onPress} hitSlop={10} style={styles.headerIcon}>
      <PhoneIcon size={22} color={colors.primary} />
    </TouchableOpacity>
  );
}

export default function ThreadScreen() {
  const { colors, styles } = useThemed(makeStyles);
  const { id, from } = useLocalSearchParams<{ id: string; from?: string }>();
  const leadId = String(id);
  const router = useRouter();
  const { data, isLoading } = useCommunications(leadId);
  const { data: lead } = useLeadDetail(leadId);
  const update = useUpdateLead(leadId);
  const send = useSendMessage(leadId);
  const draftMut = useGenerateDraft(leadId);
  const markRead = useMarkRead();
  const [draft, setDraft] = useState('');
  // The box empties as soon as Send is tapped and a failed send puts the text
  // back, so the recipient is held until the send is settled.
  const [sending, setSending] = useState(false);
  const listRef = useRef<FlatList<TimelineItem>>(null);

  // Which of the seller's numbers this text goes to. Starts on whichever the
  // API preselects (the one they last replied from) and stays put after that,
  // so a poll refresh cannot move the recipient out from under a half-typed
  // message.
  const { data: phones } = useLeadPhones(leadId);
  const numbers = phones?.numbers ?? [];
  const [sellerTo, setSellerTo] = useState('');
  useEffect(() => {
    if (phones?.selected) setSellerTo((cur) => cur || phones.selected);
  }, [phones?.selected]);

  const timeline = data?.timeline ?? [];

  // A surplus case mixes the claimant, heirs and relatives in one thread, so
  // an answer goes to whoever wrote last. The number above is the claimant's
  // there. Until the lead loads the server is asked, and it gives any other
  // lead its usual number.
  const answersLastWriter = !lead?.source || lead.source === 'SURPLUS';
  const lastWroteId =
    [...timeline]
      .reverse()
      .find((t) => t.direction === 'INBOUND' && (t.kind === 'sms' || t.kind === 'email'))?.id ?? null;
  const answer = useAnswerTo({
    leadId,
    lastWroteId,
    enabled: answersLastWriter && !isLoading,
    hasDraft: !!draft.trim() || sending,
  });
  const to = answersLastWriter ? answer.to : sellerTo;
  const toNumbers = (answersLastWriter && answer.numbers) || numbers;
  const selectedTo = toNumbers.find((n) => n.number === to);
  // Sending with no number goes to the claimant, so nothing sends until it is
  // known who this is for.
  const noRecipient = answersLastWriter && !to;
  const toCaption =
    selectedTo && answer.claimantName && answersLastWriter && !selectedTo.heirId
      ? `Claimant: ${answer.claimantName}`
      : selectedTo && !selectedTo.isPrimary
        ? phoneSubtitle(selectedTo)
        : null;

  function pickTo() {
    if (answersLastWriter && answer.failed) {
      answer.retry();
      return;
    }
    showPhoneSheet({
      title: 'Send to',
      message: answersLastWriter
        ? 'Who should this text go to?'
        : 'Which of their numbers should this text go to?',
      numbers: toNumbers,
      onSelect: (p) => {
        if (!answersLastWriter) {
          setSellerTo(p.number);
          return;
        }
        if (p.blocked) {
          Alert.alert('Do not text', `${prettyPhone(p.number)}: ${p.blocked}.`);
          return;
        }
        answer.pick(p.number);
      },
      forText: true,
    });
  }

  const name = lead ? fullName(lead) : 'Conversation';

  useEffect(() => {
    if (leadId) markRead.mutate(leadId);
  }, [leadId]);

  /**
   * Back always returns to the list this conversation was opened from, the
   * Inbox unless a caller said otherwise. Popping the stack instead walked you
   * back through previously-read conversations one at a time.
   */
  function goBack() {
    if (from === 'lead') {
      router.replace({ pathname: '/lead/detail/[id]', params: { id: leadId } });
      return;
    }
    router.replace(from === 'leads' ? '/leads' : '/inbox');
  }

  async function onSend() {
    const body = draft.trim();
    if (!body || send.isPending || noRecipient) return;
    setDraft('');
    setSending(true);
    try {
      await send.mutateAsync({ message: body, to: to || undefined });
      answer.sent();
    } catch {
      setDraft(body);
    } finally {
      setSending(false);
    }
  }

  async function onSuggest() {
    if (draftMut.isPending) return;
    try {
      const msg = await draftMut.mutateAsync(undefined);
      if (msg) setDraft(msg);
    } catch {
      // best-effort
    }
  }

  return (
    <SafeAreaView style={styles.safe} edges={['bottom']}>
      <Stack.Screen
        options={{
          headerLeft: () => (
            <TouchableOpacity onPress={goBack} hitSlop={10} style={styles.headerBack}>
              <ChevronLeft size={26} color={colors.primary} />
            </TouchableOpacity>
          ),
          headerTitle: () => (
            <TouchableOpacity
              style={styles.headerWrap}
              onPress={() => router.push({ pathname: '/lead/detail/[id]', params: { id: leadId } })}
              hitSlop={6}
            >
              <HeaderAvatar name={name} kind={timeline[timeline.length - 1]?.kind} />
              <View style={styles.headerTextCol}>
                <Text style={styles.headerName} numberOfLines={1}>
                  {name}
                </Text>
                <Text style={styles.headerSub}>Tap for lead details</Text>
              </View>
            </TouchableOpacity>
          ),
          headerRight: () => (
            <ThreadCallButton
              phone={lead?.sellerPhone ?? null}
              name={name}
              numbers={numbers}
              leadId={leadId}
              source={lead?.source}
            />
          ),
        }}
      />
      {isLoading ? (
        <View style={styles.center}>
          <ActivityIndicator />
        </View>
      ) : (
        <KeyboardAvoidingView
          style={styles.flex}
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          keyboardVerticalOffset={90}
        >
          <FlatList
            ref={listRef}
            data={timeline}
            keyExtractor={(t) => t.id}
            contentContainerStyle={styles.listContent}
            onContentSizeChange={() =>
              requestAnimationFrame(() => listRef.current?.scrollToEnd({ animated: false }))
            }
            onLayout={() =>
              requestAnimationFrame(() => listRef.current?.scrollToEnd({ animated: false }))
            }
            renderItem={({ item, index }) => {
              const prev = index > 0 ? timeline[index - 1] : null;
              const showDate = !prev || !sameDay(prev.at, item.at);
              return (
                <>
                  {showDate ? <DateSeparator date={item.at} /> : null}
                  <TimelineRow item={item} leadId={leadId} />
                </>
              );
            }}
          />

          {lead ? (
            <View style={styles.aiBar}>
              <SparkleIcon size={15} color={lead.autoRespond ? colors.primary : colors.textMuted} />
              <Text style={styles.aiText}>
                AI auto-reply {lead.autoRespond ? 'on' : 'off'}
              </Text>
              <View style={styles.spacer} />
              <Switch
                value={!!lead.autoRespond}
                onValueChange={(v) => update.mutate({ autoRespond: v })}
                trackColor={{ true: colors.primary, false: colors.border }}
              />
            </View>
          ) : null}

          {/* Only shown when there is a real choice. One number on file is not
              a decision worth a row above the keyboard. */}
          {numbers.length > 1 || (answersLastWriter && (noRecipient || !!answer.claimantName)) ? (
            <TouchableOpacity style={styles.toBar} activeOpacity={0.7} onPress={pickTo}>
              <Text style={styles.toLabel}>To</Text>
              {noRecipient ? (
                <Text style={[styles.toAlt, styles.toReason]}>
                  {answer.failed
                    ? 'Could not load who this would go to. Tap to try again.'
                    : answer.pending
                      ? 'Checking who wrote last...'
                      : answer.pickReason || 'Pick a number'}
                </Text>
              ) : (
                <Text style={styles.toValue} numberOfLines={1}>
                  {prettyPhone(to || phones?.selected)}
                </Text>
              )}
              {toCaption ? (
                <Text style={[styles.toAlt, styles.toCaption]} numberOfLines={1}>
                  {toCaption}
                </Text>
              ) : null}
              <View style={styles.spacer} />
              <ChevronRight size={15} color={colors.textMuted} />
            </TouchableOpacity>
          ) : null}

          <View style={styles.composer}>
            <TouchableOpacity
              style={styles.aiBtn}
              onPress={onSuggest}
              disabled={draftMut.isPending}
              hitSlop={6}
            >
              {draftMut.isPending ? (
                <ActivityIndicator size="small" color={colors.primary} />
              ) : (
                <SparkleIcon size={24} color={colors.primary} />
              )}
            </TouchableOpacity>
            <TextInput
              style={styles.input}
              placeholder="Message"
              placeholderTextColor={colors.textMuted}
              value={draft}
              onChangeText={setDraft}
              multiline
            />
            <TouchableOpacity
              style={[styles.sendBtn, (!draft.trim() || send.isPending || noRecipient) && styles.sendDisabled]}
              onPress={onSend}
              disabled={!draft.trim() || send.isPending || noRecipient}
            >
              {send.isPending ? (
                <ActivityIndicator color="#fff" size="small" />
              ) : (
                <Text style={styles.sendText}>Send</Text>
              )}
            </TouchableOpacity>
          </View>
        </KeyboardAvoidingView>
      )}
    </SafeAreaView>
  );
}

const makeStyles = (colors: Colors) => StyleSheet.create({
  safe: { flex: 1, backgroundColor: colors.surface },
  headerIcon: { paddingHorizontal: 4 },
  headerBack: { paddingRight: 12 },
  headerWrap: { flexDirection: 'row', alignItems: 'center', gap: 9 },
  headerTextCol: { justifyContent: 'center' },
  headerName: { fontSize: 16, fontWeight: '600', color: colors.text },
  headerSub: { fontSize: 11, color: colors.textSecondary },
  avatar: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: colors.primarySoft,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarText: { fontSize: 13, fontWeight: '700', color: colors.primaryDark },
  badge: {
    position: 'absolute',
    bottom: -2,
    right: -2,
    width: 16,
    height: 16,
    borderRadius: 8,
    backgroundColor: colors.primary,
    borderWidth: 1.5,
    borderColor: colors.surface,
    alignItems: 'center',
    justifyContent: 'center',
  },
  flex: { flex: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  listContent: { padding: 12, gap: 8 },

  aiBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 7,
    backgroundColor: colors.bg,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
  },
  aiText: { fontSize: 13, color: colors.textSecondary, fontWeight: '500' },
  spacer: { flex: 1 },

  toBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 7,
    backgroundColor: colors.bg,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
  },
  toLabel: { fontSize: 12, color: colors.textMuted },
  toValue: { fontSize: 13, fontWeight: '600', color: colors.text },
  toAlt: { fontSize: 11, color: colors.primary, fontWeight: '600' },
  toCaption: { flexShrink: 1 },
  toReason: { flex: 1 },

  composer: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    padding: 8,
    gap: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
  },
  aiBtn: { width: 38, height: 40, alignItems: 'center', justifyContent: 'center' },
  input: {
    flex: 1,
    backgroundColor: colors.bubbleIn,
    borderRadius: 20,
    paddingHorizontal: 16,
    paddingVertical: 10,
    fontSize: 15,
    maxHeight: 120,
    color: colors.text,
  },
  sendBtn: {
    backgroundColor: colors.primary,
    borderRadius: 20,
    paddingHorizontal: 18,
    paddingVertical: 11,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sendDisabled: { opacity: 0.5 },
  sendText: { color: '#fff', fontWeight: '700' },
});
