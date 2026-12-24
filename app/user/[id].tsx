import { useVisibleItems } from "../../lib/contentFilter";
import { openContentActions } from "../../components/ContentActionSheet";
import { useCallback, useEffect, useState } from "react";
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  Pressable,
} from "react-native";
import { LogoRefreshControl } from "../../components/LogoRefreshControl";
import { LogoLoader } from "../../components/LogoLoader";
import { Image } from "expo-image";
import { router, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { LinearGradient } from "expo-linear-gradient";
import { useAuth } from "../../lib/auth";
import { isAdmin } from "../../lib/presence";
import {
  fetchUserDaily,
  fetchUserWatchHistory,
  type AdminWatchEntry,
  type DailyRow,
} from "../../lib/usage";
import { adminOpenChat } from "../../lib/adminChat";
import { posterUrl } from "../../lib/img";
import { C, S, R, ELEVATION_CARD } from "../../lib/theme";
import { t } from "../../lib/i18n";
import { Aurora, ScreenHeader } from "../../components/ScreenChrome";

// Compact Arabic duration: ث/د/س/ي (seconds/minutes/hours/days).
function fmtDuration(totalSeconds: number): string {
  if (totalSeconds <= 0) return t.usersNever;
  if (totalSeconds < 60) return t.usersSeconds(totalSeconds);
  const min = Math.floor(totalSeconds / 60);
  if (min < 60) return t.liveMinutes(min);
  const h = Math.floor(min / 60);
  if (h < 24) {
    const rm = min % 60;
    return rm ? `${t.liveHours(h)} ${t.liveMinutes(rm)}` : t.liveHours(h);
  }
  const d = Math.floor(h / 24);
  const rh = h % 24;
  return rh ? `${t.usersDays(d)} ${t.liveHours(rh)}` : t.usersDays(d);
}

function timeAgo(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  if (isNaN(ms)) return t.liveJustNow;
  const min = Math.floor(ms / 60000);
  if (min < 1) return t.liveJustNow;
  if (min < 60) return t.liveMinutes(min);
  const h = Math.floor(min / 60);
  if (h < 24) return t.liveHours(h);
  return t.usersDays(Math.floor(h / 24));
}

// "YYYY-MM-DD" → اليوم / أمس / dd/mm/yyyy, using the device's local calendar.
function dayLabel(day: string): string {
  const [y, m, d] = day.split("-").map((n) => parseInt(n, 10));
  if (!y || !m || !d) return day;
  const date = new Date(y, m - 1, d);
  const today = new Date();
  const t0 = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const diffDays = Math.round((t0.getTime() - date.getTime()) / 86400000);
  if (diffDays === 0) return t.userToday;
  if (diffDays === 1) return t.userYesterday;
  const dd = String(d).padStart(2, "0");
  const mm = String(m).padStart(2, "0");
  return `${dd}/${mm}/${y}`;
}

function historyDate(iso: string): string {
  const date = new Date(iso);
  return isNaN(date.getTime()) ? "" : date.toLocaleString("ar");
}

type ProfileTab = "usage" | "history";

export default function UserDetailScreen() {
  const insets = useSafeAreaInsets();
  const { user, ready } = useAuth();
  const params = useLocalSearchParams<{
    id: string;
    name?: string;
    email?: string;
    avatar?: string;
    last?: string;
  }>();
  const userId = String(params.id ?? "");
  const name = params.name || params.email || "";
  const email = params.email || "";
  const avatar = params.avatar || "";
  const lastSeen = params.last || "";

  const [days, setDays] = useState<DailyRow[]>([]);
  const [history, setHistory] = useState<AdminWatchEntry[]>([]);
  const visibleHistory = useVisibleItems(history, e => ({ title: e.animeTitle, image: e.image }));
  const [loaded, setLoaded] = useState(false);
  const [historyLoaded, setHistoryLoaded] = useState(false);
  const [historyError, setHistoryError] = useState(false);
  const [activeTab, setActiveTab] = useState<ProfileTab>("usage");
  const [refreshing, setRefreshing] = useState(false);
  const [chatOpening, setChatOpening] = useState(false);

  const admin = isAdmin(user?.email);

  useEffect(() => {
    if (ready && !admin) router.replace("/(tabs)");
  }, [ready, admin]);

  const load = useCallback(async () => {
    if (!userId) return;
    setHistoryError(false);
    const [nextDays, nextHistory] = await Promise.all([
      fetchUserDaily(userId),
      fetchUserWatchHistory(userId),
    ]);
    setDays(nextDays);
    if (nextHistory.ok) {
      setHistory(nextHistory.entries);
    } else {
      setHistoryError(true);
    }
    setLoaded(true);
    setHistoryLoaded(true);
  }, [userId]);

  useEffect(() => {
    if (admin) load();
  }, [admin, load]);

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await load();
    } finally {
      setRefreshing(false);
    }
  }, [load]);

  // Open (or reopen) the thread with this user, then drop into the conversation.
  // Idempotent server-side — calling it on every visit costs one RPC and is
  // safe even if a thread already exists.
  const onOpenChat = useCallback(async () => {
    if (chatOpening || !userId) return;
    setChatOpening(true);
    const chat = await adminOpenChat(userId);
    setChatOpening(false);
    if (!chat) return;
    router.push({
      pathname: "/admin/chat/[id]",
      params: {
        id: chat.id,
        name,
        email,
        avatar,
      },
    });
  }, [chatOpening, userId, name, email, avatar]);

  if (!admin) return null;

  const totalSeconds = days.reduce((s, d) => s + d.seconds, 0);
  const totalOpens = days.reduce((s, d) => s + d.opens, 0);
  const activeDays = days.length;
  const avgSeconds = activeDays ? Math.round(totalSeconds / activeDays) : 0;
  const maxSeconds = days.reduce((m, d) => Math.max(m, d.seconds), 0);
  const completedEpisodes = history.filter((entry) => entry.completed).length;
  const initial = (name || email || "?").trim().charAt(0).toUpperCase();

  return (
    <View style={[s.root, { paddingTop: insets.top }]}>
      <Aurora />
      <ScreenHeader title={t.userDailyTitle} />

      <ScrollView
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{ padding: S.paddingContent, paddingBottom: insets.bottom + 40 }}
        refreshControl={
          <LogoRefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={C.accent} />
        }
      >
        {/* Profile header */}
        <View style={s.profileCard}>
          <LinearGradient
            colors={[C.accentSoft, "transparent"]}
            start={{ x: 1, y: 0 }}
            end={{ x: 0, y: 1 }}
            style={StyleSheet.absoluteFill}
          />
          <View style={s.profileBody}>
            <Text style={s.profileName} numberOfLines={1}>{name}</Text>
            <Text style={s.profileEmail} numberOfLines={1}>{email}</Text>
            {lastSeen ? (
              <Text style={s.profileLast}>{t.usersLastSeen}: {timeAgo(lastSeen)}</Text>
            ) : null}
          </View>
          <View style={s.avatarWrap}>
            {avatar ? (
              <Image source={{ uri: avatar }} style={s.avatar} contentFit="cover" transition={120} />
            ) : (
              <View style={[s.avatar, s.avatarFallback]}>
                <Text style={s.avatarInitial}>{initial}</Text>
              </View>
            )}
          </View>
        </View>

        {/* Summary */}
        <View style={s.summary}>
          <Summary icon="time-outline" label={t.userTotalTime} value={fmtDuration(totalSeconds)} strong />
          <Summary icon="enter-outline" label={t.userTotalOpens} value={String(totalOpens)} />
          <Summary icon="calendar-outline" label={t.userActiveDays} value={String(activeDays)} />
          <Summary icon="speedometer-outline" label={t.userAvgPerDay} value={fmtDuration(avgSeconds)} />
          <Summary icon="play-outline" label={t.usersEpisodesStarted} value={String(history.length)} />
          <Summary icon="checkmark-circle-outline" label={t.usersEpisodesCompleted} value={String(completedEpisodes)} strong />
        </View>

        {/* Open / jump into the chat thread with this user */}
        <Pressable
          style={({ pressed }) => [s.chatBtn, pressed && s.chatBtnPressed, chatOpening && s.chatBtnBusy]}
          onPress={onOpenChat}
          disabled={chatOpening}
        >
          {chatOpening ? (
            <LogoLoader size="small" color={C.textOnAccent} />
          ) : (
            <Ionicons name="chatbubbles-outline" size={18} color={C.textOnAccent} />
          )}
          <Text style={s.chatBtnText}>
            {chatOpening ? t.chatSending : t.chatOpenBtn}
          </Text>
        </Pressable>

        <View style={s.tabBar} accessibilityRole="tablist">
          {([
            { key: "usage" as const, label: t.userUsageTab },
            { key: "history" as const, label: t.userHistoryTab },
          ]).map((tab) => {
            const active = activeTab === tab.key;
            return (
              <Pressable
                key={tab.key}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                onPress={() => setActiveTab(tab.key)}
                style={[s.tabItem, active && s.tabItemActive]}
              >
                <Text style={[s.tabText, active && s.tabTextActive]}>{tab.label}</Text>
              </Pressable>
            );
          })}
        </View>

        {/* Daily list */}
        {activeTab === "usage" && (
          <View style={s.tabContent}>
            {!loaded ? (
              <View style={s.loadingWrap}>
                <LogoLoader size="large" color={C.accent} />
              </View>
            ) : days.length === 0 ? (
              <View style={s.emptyWrap}>
                <View style={s.emptyIcon}>
                  <Ionicons name="calendar-outline" size={30} color={C.textMuted} />
                </View>
                <Text style={s.emptyTitle}>{t.userNoDays}</Text>
                <Text style={s.emptySub}>{t.userNoDaysSub}</Text>
              </View>
            ) : (
              <View style={s.list}>
                {days.map((d) => {
                  const pct = maxSeconds > 0 ? Math.max(0.06, d.seconds / maxSeconds) : 0;
                  return (
                    <View key={d.day} style={s.dayRow}>
                      <View style={s.dayHead}>
                        <Text style={s.dayTime} numberOfLines={1}>{fmtDuration(d.seconds)}</Text>
                        <Text style={s.dayLabel} numberOfLines={1}>{dayLabel(d.day)}</Text>
                      </View>
                      <View style={s.dayBarTrack}>
                        <View style={[s.dayBarFill, { width: `${Math.round(pct * 100)}%` }]} />
                      </View>
                      <View style={s.dayMeta}>
                        <Text style={s.dayOpens}>{t.userDayOpens(d.opens)}</Text>
                      </View>
                    </View>
                  );
                })}
              </View>
            )}
          </View>
        )}

        {activeTab === "history" && (
          <View style={s.tabContent}>
            {!historyLoaded ? (
              <View style={s.historyLoading}>
                <LogoLoader size="large" color={C.accent} />
              </View>
            ) : historyError ? (
              <View style={s.emptyWrap}>
                <View style={s.emptyIcon}>
                  <Ionicons name="cloud-offline-outline" size={30} color={C.textMuted} />
                </View>
                <Text style={s.emptyTitle}>{t.userHistoryError}</Text>
                <Pressable style={s.retryBtn} onPress={load}>
                  <Text style={s.retryText}>{t.userHistoryRetry}</Text>
                </Pressable>
              </View>
            ) : history.length === 0 ? (
              <View style={s.emptyWrap}>
                <View style={s.emptyIcon}>
                  <Ionicons name="play-outline" size={30} color={C.textMuted} />
                </View>
                <Text style={s.emptyTitle}>{t.userHistoryEmpty}</Text>
                <Text style={s.emptySub}>{t.userHistoryEmptySub}</Text>
              </View>
            ) : (
              <View style={s.historyList}>
                {visibleHistory.map((entry) => {
                  const percent = Math.round(entry.progress * 100);
                  return (
                    <Pressable
                      key={entry.episodeHref}
                      onLongPress={() => openContentActions({ title: entry.animeTitle, image: entry.image })} disabled={!entry.animeTitle}
                      accessibilityRole="button"
                      accessibilityLabel={entry.animeTitle}
                      accessibilityHint="يفتح صفحة البحث"
                      onPress={() => router.push(`/(tabs)/search?q=${encodeURIComponent(entry.animeTitle)}`)}
                      style={({ pressed }) => [s.historyRow, pressed && s.historyRowPressed]}
                    >
                      <HistoryPoster key={entry.image} image={entry.image} />
                      <View style={s.historyBody}>
                        <Text style={s.historyAnime} numberOfLines={1}>{entry.animeTitle}</Text>
                        <Text style={s.historyEpisode} numberOfLines={1}>{entry.episodeTitle}</Text>
                        <View style={s.historyMeta}>
                          <Text style={[s.historyStatus, entry.completed && s.historyCompleted]}>
                            {entry.completed ? t.userHistoryCompleted : t.userHistoryProgress(percent)}
                          </Text>
                          <Text style={s.historyWhen}>{historyDate(entry.updatedAt)}</Text>
                        </View>
                        <View style={s.historyTrack}>
                          <View
                            style={[
                              s.historyFill,
                              entry.completed && s.historyFillCompleted,
                              { width: `${entry.completed ? 100 : percent}%` },
                            ]}
                          />
                        </View>
                      </View>
                    </Pressable>
                  );
                })}
              </View>
            )}
          </View>
        )}
      </ScrollView>
    </View>
  );
}

function HistoryPoster({ image }: { image: string }) {
  const raw = image.trim();
  const optimized = posterUrl(raw, 62);
  const [useRaw, setUseRaw] = useState(false);
  const [failed, setFailed] = useState(false);
  const uri = failed ? undefined : useRaw ? raw || undefined : optimized;

  if (!uri) {
    return (
      <View style={[s.historyImage, s.historyImageFallback]}>
        <Ionicons name="film-outline" size={22} color={C.textMuted} />
      </View>
    );
  }

  return (
    <Image
      source={{ uri }}
      style={s.historyImage}
      contentFit="cover"
      cachePolicy="memory-disk"
      transition={120}
      onError={() => {
        if (!useRaw && optimized !== raw) setUseRaw(true);
        else setFailed(true);
      }}
    />
  );
}

function Summary({
  icon,
  label,
  value,
  strong,
}: {
  icon: keyof typeof Ionicons.glyphMap;
  label: string;
  value: string;
  strong?: boolean;
}) {
  return (
    <View style={s.summaryCell}>
      <View style={s.summaryHead}>
        <Ionicons name={icon} size={13} color={strong ? C.accent : C.textMuted} />
        <Text style={s.summaryLabel} numberOfLines={1}>{label}</Text>
      </View>
      <Text
        style={[s.summaryValue, strong && s.summaryValueStrong]}
        numberOfLines={1}
        adjustsFontSizeToFit
        minimumFontScale={0.8}
      >
        {value}
      </Text>
    </View>
  );
}

const s = StyleSheet.create({
  root: { flex: 1, backgroundColor: C.bg },

  profileCard: {
    flexDirection: "row", alignItems: "center",
    borderRadius: R.lg, padding: 24, overflow: "hidden",
    backgroundColor: C.surfaceContainer,
  },
  profileBody: { flex: 1, marginRight: 14, alignItems: "flex-end" },
  profileName: { color: C.text, fontSize: 18, fontWeight: "800", fontFamily: "Cairo_700Bold", textAlign: "right" },
  profileEmail: { color: C.textSecondary, fontSize: 12.5, marginTop: 3, fontFamily: "Cairo_500Medium", textAlign: "right" },
  profileLast: { color: C.textMuted, fontSize: 11.5, marginTop: 8, fontFamily: "Cairo_500Medium", textAlign: "right" },

  avatarWrap: { width: 60, height: 60 },
  avatar: { width: 60, height: 60, borderRadius: R.circle },
  avatarFallback: { backgroundColor: C.bgDeep, alignItems: "center", justifyContent: "center", borderWidth: 1, borderColor: C.borderViolet },
  avatarInitial: { color: C.text, fontSize: 24, fontWeight: "800", fontFamily: "Outfit_800ExtraBold" },

  summary: {
    flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between",
    marginTop: 12,
  },
  summaryCell: {
    width: "48.5%", marginBottom: 9,
    borderBottomWidth: 1, borderBottomColor: C.borderSoft,
    paddingVertical: 18, paddingHorizontal: 8,
    alignItems: "flex-end",
  },
  summaryHead: { flexDirection: "row-reverse", alignItems: "center" },
  summaryLabel: { color: C.textMuted, fontSize: 11, fontFamily: "Cairo_500Medium", marginRight: 5 },
  summaryValue: { color: C.text, fontSize: 17, fontWeight: "800", fontFamily: "Cairo_700Bold", marginTop: 5, textAlign: "right", alignSelf: "stretch" },
  summaryValueStrong: { color: C.accent },

  chatBtn: {
    flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 9,
    marginTop: 16, height: 56, borderRadius: R.md,
    backgroundColor: C.accent,
  },
  chatBtnPressed: { transform: [{ scale: 0.98 }] },
  chatBtnBusy: { opacity: 0.7 },
  chatBtnText: { color: C.textOnAccent, fontSize: 14.5, fontWeight: "700", fontFamily: "Cairo_700Bold" },

  tabBar: {
    flexDirection: "row", marginTop: 18,
    borderBottomWidth: 1, borderBottomColor: C.line,
  },
  tabItem: {
    flex: 1, alignItems: "center", justifyContent: "center",
    paddingVertical: 13, borderBottomWidth: 2,
    borderBottomColor: "transparent", marginBottom: -1,
  },
  tabItemActive: { borderBottomColor: C.ember },
  tabText: { color: C.textMuted, fontSize: 14, fontFamily: "Cairo_600SemiBold" },
  tabTextActive: { color: C.bone, fontFamily: "Cairo_700Bold" },
  tabContent: { paddingTop: 16 },

  list: { marginTop: 8, gap: 8 },
  dayRow: {
    paddingVertical: 18, borderBottomWidth: 1, borderBottomColor: C.borderSoft,
  },
  dayHead: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  dayTime: { color: C.accent, fontSize: 14, fontWeight: "800", fontFamily: "Cairo_700Bold" },
  dayLabel: { color: C.text, fontSize: 14, fontWeight: "700", fontFamily: "Cairo_700Bold", textAlign: "right" },
  dayBarTrack: {
    height: 6, borderRadius: R.pill, marginTop: 10, overflow: "hidden",
    backgroundColor: C.glass, borderWidth: 1, borderColor: C.glassBorder,
  },
  dayBarFill: { height: "100%", borderRadius: R.pill, backgroundColor: C.accent },
  dayMeta: { marginTop: 8, alignItems: "flex-end" },
  dayOpens: { color: C.textMuted, fontSize: 11.5, fontFamily: "Cairo_500Medium" },

  historyLoading: { paddingVertical: 40, alignItems: "center" },
  historyList: { gap: 8 },
  historyRow: {
    flexDirection: "row-reverse", padding: 10, borderRadius: R.lg,
    backgroundColor: C.surface, borderWidth: 1, borderColor: C.border,
    ...ELEVATION_CARD,
  },
  historyRowPressed: { opacity: 0.82, transform: [{ scale: 0.99 }] },
  historyImage: { width: 62, height: 82, borderRadius: R.md },
  historyImageFallback: {
    backgroundColor: C.glass, alignItems: "center", justifyContent: "center",
    borderWidth: 1, borderColor: C.glassBorder,
  },
  historyBody: { flex: 1, marginRight: 12, alignItems: "flex-end" },
  historyAnime: { color: C.text, fontSize: 14, fontFamily: "Cairo_700Bold", textAlign: "right" },
  historyEpisode: { color: C.textSecondary, fontSize: 12, fontFamily: "Cairo_500Medium", marginTop: 2, textAlign: "right" },
  historyMeta: {
    alignSelf: "stretch", flexDirection: "row-reverse", justifyContent: "space-between",
    alignItems: "center", marginTop: 8,
  },
  historyStatus: { color: C.accent, fontSize: 11, fontFamily: "Cairo_700Bold" },
  historyCompleted: { color: C.success },
  historyWhen: { color: C.textMuted, fontSize: 9.5, fontFamily: "Cairo_500Medium" },
  historyTrack: {
    alignSelf: "stretch", height: 5, borderRadius: R.pill, overflow: "hidden",
    backgroundColor: C.glass, marginTop: 8,
  },
  historyFill: { height: "100%", borderRadius: R.pill, backgroundColor: C.accent },
  historyFillCompleted: { backgroundColor: C.success },
  retryBtn: {
    marginTop: 12, paddingHorizontal: 18, paddingVertical: 8, borderRadius: R.pill,
    backgroundColor: C.accentSoft, borderWidth: 1, borderColor: C.borderAccent,
  },
  retryText: { color: C.accent, fontSize: 12, fontFamily: "Cairo_700Bold" },

  loadingWrap: { paddingVertical: 60, alignItems: "center" },
  emptyWrap: { alignItems: "center", paddingVertical: 56 },
  emptyIcon: {
    width: 72, height: 72, borderRadius: R.circle, marginBottom: 14,
    backgroundColor: C.glass, borderWidth: 1, borderColor: C.glassBorder,
    alignItems: "center", justifyContent: "center",
  },
  emptyTitle: { color: C.text, fontSize: 16, fontWeight: "700", fontFamily: "Cairo_700Bold" },
  emptySub: { color: C.textMuted, fontSize: 13, marginTop: 6, textAlign: "center", fontFamily: "Cairo_500Medium", lineHeight: 19 },
});
