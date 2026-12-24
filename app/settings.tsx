import { hiddenKind } from "../lib/contentIdentity";
import { useCallback, useState } from "react";
import {
  View,
  Text,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Alert,
} from "react-native";
import { LogoLoader } from "../components/LogoLoader";
import { useFocusEffect, router } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { LinearGradient } from "expo-linear-gradient";
import Constants from "expo-constants";
import * as Application from "expo-application";
import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  getNotificationsEnabled,
  setNotificationsEnabled,
  getAutoplayNext,
  setAutoplayNext,
  getAutoSkipIntro,
  setAutoSkipIntro,
  getSkipFiller,
  setSkipFiller,
  getShowReactions,
  setShowReactions,
  getRecapOffers,
  setRecapOffers,
  getNotificationScope,
  setNotificationScope,
  getPrefetchNext,
  setPrefetchNext,
  getDailyAnimeNotif,
  setDailyAnimeNotif,
  clearContentCache,
  type NotificationScope,
} from "../lib/settings";
import { getBypass } from "../lib/net/bypass";
import {
  requestNotificationPermission,
  hasNotificationPermission,
  notificationsModuleAvailable,
  updateNotificationScopeRemote,
  updateNotificationsEnabledRemote,
  sendTestNotificationAsync,
  syncDailyAnimeReminders,
} from "../lib/push";
import * as Updates from "expo-updates";
import { supabase } from "../lib/supabase";
import { checkForApkUpdate, checkForOtaUpdate, downloadAndInstallApk, applyOtaUpdate } from "../lib/updater";
import { useAuth } from "../lib/auth";
import { isAdmin } from "../lib/presence";
import { C, S, R } from "../lib/theme";
import { t } from "../lib/i18n";
import { Aurora, ScreenHeader, SectionLabel } from "../components/ScreenChrome";
import { RewardedAdPreview } from "../components/RewardedAdPreview";
import { useSafeMode, setSafeMode, usePersonalHidden, unhideAnimeForMe } from "../lib/contentFilter";

const HISTORY_KEY = "watch_history";

// Fixed controls and icons leave the middle column free to wrap Arabic text.

export default function SettingsScreen() {
  const insets = useSafeAreaInsets();
  const { user } = useAuth();
  const admin = isAdmin(user?.email);
  const [notifs, setNotifs] = useState(true);
  const [autoplay, setAutoplay] = useState(true);
  const [autoSkip, setAutoSkip] = useState(false);
  const [skipFiller, setSkipFillerState] = useState(false);
  const [showReactions, setShowReactionsState] = useState(true);
  const [recapOffers, setRecapOffersState] = useState(true);
  // Only binaries that ship the tunnel module show the bypass row.
  const [bypassSupported] = useState(() => getBypass().snapshot().supported);
  const [bypassOn, setBypassOn] = useState(false);
  const [scope, setScope] = useState<NotificationScope>("all");
  const [prefetch, setPrefetch] = useState(true);
  const [dailyAnime, setDailyAnime] = useState(false);
  const [permGranted, setPermGranted] = useState(false);
  const [checking, setChecking] = useState(false);
  const [testing, setTesting] = useState(false);
  const [adminChecking, setAdminChecking] = useState(false);
  const [showRewardedAdPreview, setShowRewardedAdPreview] = useState(false);
  // Hook must run unconditionally; admin gating happens in render.
  const { isUpdatePending } = Updates.useUpdates();

  useFocusEffect(
    useCallback(() => {
      getNotificationsEnabled().then(setNotifs);
      getAutoplayNext().then(setAutoplay);
      getAutoSkipIntro().then(setAutoSkip);
      getSkipFiller().then(setSkipFillerState);
      getShowReactions().then(setShowReactionsState);
      getRecapOffers().then(setRecapOffersState);
      getBypass().getMode().then((m) => setBypassOn(m === "on"));
      getNotificationScope().then(setScope);
      getPrefetchNext().then(setPrefetch);
      getDailyAnimeNotif().then(setDailyAnime);
      hasNotificationPermission().then(setPermGranted);
    }, []),
  );

  const changeScope = useCallback(async (value: NotificationScope) => {
    setScope(value);
    await setNotificationScope(value);
    // Sync to the server so closed-app push honors the change immediately.
    void updateNotificationScopeRemote(value);
  }, []);

  const toggleNotifs = useCallback(async (value: boolean) => {
    if (value && notificationsModuleAvailable()) {
      const granted = await requestNotificationPermission();
      setPermGranted(granted);
      if (!granted) {
        Alert.alert(t.settingsNotifications, t.enableNotifsPrompt);
        // Still allow the in-app preference to be on; OS-level alerts just
        // won't show until the user grants permission in system settings.
      }
    }
    setNotifs(value);
    await setNotificationsEnabled(value);
    // Sync to the server so closed-app push stops/resumes immediately.
    void updateNotificationsEnabledRemote(value);
    // Daily reminders depend on the master switch — reschedule/cancel now so
    // pending notifications don't outlive the setting.
    void syncDailyAnimeReminders().catch(() => {});
  }, []);

  const onSendTest = useCallback(async () => {
    if (testing) return;
    setTesting(true);
    try {
      const { data } = await supabase.auth.getUser();
      const userId = data?.user?.id;
      if (!userId) {
        Alert.alert(t.settingsNotifications, t.testNotifSignedOut);
        return;
      }
      if (notificationsModuleAvailable()) {
        const granted = await requestNotificationPermission();
        setPermGranted(granted);
        if (!granted) {
          Alert.alert(t.settingsNotifications, t.enableNotifsPrompt);
          return;
        }
      }
      const res = await sendTestNotificationAsync(userId);
      Alert.alert(t.settingsNotifications, res.ok ? t.testNotifSent : t.testNotifFailed);
    } finally {
      setTesting(false);
    }
  }, [testing]);

  const toggleAutoplay = useCallback(async (value: boolean) => {
    setAutoplay(value);
    await setAutoplayNext(value);
  }, []);

  const toggleAutoSkip = useCallback(async (value: boolean) => {
    setAutoSkip(value);
    await setAutoSkipIntro(value);
  }, []);

  const toggleSkipFiller = useCallback(async (value: boolean) => {
    setSkipFillerState(value);
    await setSkipFiller(value);
  }, []);

  const toggleShowReactions = useCallback(async (value: boolean) => {
    setShowReactionsState(value);
    await setShowReactions(value);
  }, []);

  const toggleRecapOffers = useCallback(async (value: boolean) => {
    setRecapOffersState(value);
    await setRecapOffers(value);
  }, []);

  // On = start silently whenever anime3rb confirms a ban; off = never ask again.
  const toggleBypass = useCallback(async (value: boolean) => {
    setBypassOn(value);
    await getBypass().setMode(value ? "on" : "off");
  }, []);

  const togglePrefetch = useCallback(async (value: boolean) => {
    setPrefetch(value);
    await setPrefetchNext(value);
  }, []);

  const toggleDailyAnime = useCallback(async (value: boolean) => {
    if (value && notificationsModuleAvailable()) {
      const granted = await requestNotificationPermission();
      setPermGranted(granted);
      if (!granted) {
        Alert.alert(t.settingsDailyAnime, t.enableNotifsPrompt);
        // Preference still flips on; scheduling degrades to a no-op until the
        // OS permission is granted in system settings.
      }
    }
    setDailyAnime(value);
    await setDailyAnimeNotif(value);
    // ON schedules the next 7 days; OFF cancels via the preference guard.
    void syncDailyAnimeReminders().catch(() => {});
  }, []);

  const onClearCache = useCallback(async () => {
    const n = await clearContentCache();
    Alert.alert(t.settingsClearCache, t.cacheCleared(n));
  }, []);

  const onClearHistory = useCallback(() => {
    Alert.alert(t.settingsClearHistory, t.confirmClearHistory, [
      { text: t.cancel, style: "cancel" },
      {
        text: t.confirm,
        style: "destructive",
        onPress: async () => {
          await AsyncStorage.removeItem(HISTORY_KEY);
          Alert.alert(t.settingsClearHistory, t.historyCleared);
        },
      },
    ]);
  }, []);

  const onCheckUpdate = useCallback(async () => {
    if (checking) return;
    setChecking(true);
    try {
      const apk = await checkForApkUpdate();
      if (apk?.apkUrl) {
        Alert.alert(
          t.settingsCheckUpdate,
          apk.releaseNotes || `${t.settingsVersion} ${apk.version}`,
          [
            { text: t.cancel, style: "cancel" },
            { text: t.notifWatchNow, onPress: () => void downloadAndInstallApk(apk.apkUrl!) },
          ],
        );
        return;
      }
      const ota = await checkForOtaUpdate();
      if (ota) {
        applyOtaUpdate();
        return;
      }
      Alert.alert(t.settingsCheckUpdate, t.noUpdates);
    } finally {
      setChecking(false);
    }
  }, [checking]);

  // Admin-only: explicitly check for an OTA update and apply it (reload).
  const onAdminCheckOta = useCallback(async () => {
    if (adminChecking) return;
    setAdminChecking(true);
    try {
      if (isUpdatePending) {
        applyOtaUpdate();
        return;
      }
      const ota = await checkForOtaUpdate();
      if (ota) {
        Alert.alert(t.adminOtaSection, t.adminOtaApplied);
        applyOtaUpdate();
        return;
      }
      Alert.alert(t.adminOtaSection, t.adminOtaNone);
    } finally {
      setAdminChecking(false);
    }
  }, [adminChecking, isUpdatePending]);

  // Native APK version, the one the updater compares against. NOT
  // Constants.expoConfig?.version: that is the JS/OTA bundle version, which can
  // disagree with the installed APK after an OTA publish and show users a
  // version they never installed.
  const version = Application.nativeApplicationVersion ?? Constants.expoConfig?.version ?? "1.4.0";

  // Static OTA bundle identity (available on the Updates module directly).
  const otaRuntime = (Updates.runtimeVersion as string) ?? "?";
  const otaChannel = (Updates.channel as string) ?? t.adminEmbedded;
  const otaUpdateId = (Updates.updateId as string) ?? t.adminEmbedded;
  const otaCreated = Updates.createdAt
    ? new Date(Updates.createdAt).toLocaleString()
    : t.adminEmbedded;

  // Hidden entry to the scraper diagnostics screen: tap the version 7×.
  // (The old welcome-screen link was removed; this gives support a way to ask a
  // user to run the anime3rb chain test on their own device/network.)
  const [, setVerTaps] = useState(0);
  const onVersionTap = useCallback(() => {
    setVerTaps((n) => {
      const next = n + 1;
      if (next >= 7) { router.push("/scraper-debug"); return 0; }
      return next;
    });
  }, []);

  return (
    <View style={[s.root, { paddingTop: insets.top }]}>
      <Aurora />
      <ScreenHeader title={t.settingsTitle} />

      <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={{ padding: S.paddingContent, paddingBottom: insets.bottom + 40 }}>
        {/* General */}
        <SectionLabel>{t.settingsGeneral}</SectionLabel>
        <View style={s.group}>
          <ToggleRow
            icon="notifications-outline"
            tint={C.accent}
            title={t.settingsNotifications}
            desc={
              notificationsModuleAvailable() && !permGranted && notifs
                ? t.settingsPermissionNeeded
                : t.settingsNotificationsDesc
            }
            value={notifs}
            onChange={toggleNotifs}
          />
          {notifs && (
            <>
              <Divider />
              <ScopeRow scope={scope} onChange={changeScope} />
              <Divider />
              <ActionRow
                icon="paper-plane-outline"
                tint={C.cyan}
                title={t.settingsTestNotif}
                desc={testing ? t.testNotifSending : t.settingsTestNotifDesc}
                onPress={onSendTest}
                right={testing ? <LogoLoader size="small" color={C.accent} /> : undefined}
              />
            </>
          )}
          <Divider />
          <ToggleRow
            icon="play-forward-outline"
            tint={C.violet}
            title={t.settingsAutoplay}
            desc={t.settingsAutoplayDesc}
            value={autoplay}
            onChange={toggleAutoplay}
          />
          <Divider />
          <ToggleRow
            icon="play-skip-forward-outline"
            tint={C.cyan}
            title={t.settingsAutoSkipIntro}
            desc={t.settingsAutoSkipIntroDesc}
            value={autoSkip}
            onChange={toggleAutoSkip}
          />
          <Divider />
          <ToggleRow
            icon="cut-outline"
            tint={C.mint}
            title={t.settingsSkipFiller}
            desc={t.settingsSkipFillerDesc}
            value={skipFiller}
            onChange={toggleSkipFiller}
          />
          <Divider />
          <ToggleRow
            icon="flame-outline"
            tint={C.accent}
            title={t.settingsShowReactions}
            desc={t.settingsShowReactionsDesc}
            value={showReactions}
            onChange={toggleShowReactions}
          />
          <Divider />
          <ToggleRow
            icon="sparkles-outline"
            tint={C.violet}
            title={t.settingsRecapOffers}
            desc={t.settingsRecapOffersDesc}
            value={recapOffers}
            onChange={toggleRecapOffers}
          />
          <Divider />
          {bypassSupported && (
            <>
              <ToggleRow
                icon="shield-checkmark-outline"
                tint={C.accent}
                title={t.settingsBypass}
                desc={t.settingsBypassDesc}
                value={bypassOn}
                onChange={toggleBypass}
              />
              <Divider />
            </>
          )}
          <ToggleRow
            icon="download-outline"
            tint={C.gold}
            title={t.settingsPrefetchNext}
            desc={t.settingsPrefetchNextDesc}
            value={prefetch}
            onChange={togglePrefetch}
          />
          {notifs && (
            <>
              <Divider />
              <ToggleRow
                icon="sparkles-outline"
                tint={C.violet}
                title={t.settingsDailyAnime}
                desc={t.settingsDailyAnimeDesc}
                value={dailyAnime}
                onChange={toggleDailyAnime}
              />
            </>
          )}
        </View>

        {/* Content filter */}
        <View style={s.sectionGap} />
        <SectionLabel>المحتوى</SectionLabel>
        <ContentSection />

        {/* Data */}
        <View style={s.sectionGap} />
        <SectionLabel>{t.settingsData}</SectionLabel>
        <View style={s.group}>
          <ActionRow icon="trash-bin-outline" tint={C.cyan} title={t.settingsClearCache} desc={t.settingsClearCacheDesc} onPress={onClearCache} />
          <Divider />
          <ActionRow icon="time-outline" title={t.settingsClearHistory} desc={t.settingsClearHistoryDesc} onPress={onClearHistory} danger />
        </View>

        {/* About */}
        <View style={s.sectionGap} />
        <SectionLabel>{t.settingsAbout}</SectionLabel>
        <View style={s.group}>
          <ActionRow
            icon="cloud-download-outline"
            tint={C.violet}
            title={t.settingsCheckUpdate}
            desc={`${t.settingsVersion} ${version}`}
            onPress={onCheckUpdate}
            right={checking ? <LogoLoader size="small" color={C.accent} /> : undefined}
          />
        </View>

        {/* Admin-only: OTA bundle info + explicit check/apply */}
        {admin && (
          <>
            <View style={s.sectionGap} />
            <SectionLabel>{t.adminOtaSection}</SectionLabel>
            <View style={s.group}>
              <View style={s.otaInfo}>
                <Text style={s.otaText}>
                  {`${t.adminAppVersion}: ${version}\n`}
                  {`${t.adminRuntime}: ${otaRuntime}\n`}
                  {`${t.adminChannel}: ${otaChannel}\n`}
                  {`${t.adminUpdateId}: ${otaUpdateId}\n`}
                  {`${t.adminCreated}: ${otaCreated}\n`}
                  {`${t.adminPending}: ${isUpdatePending ? t.adminYes : t.adminNo}`}
                </Text>
              </View>
              <Divider />
              <ActionRow
                icon="sync-circle-outline"
                tint={C.accent}
                title={t.adminCheckOta}
                desc={t.adminCheckOtaDesc}
                onPress={onAdminCheckOta}
                right={adminChecking ? <LogoLoader size="small" color={C.accent} /> : undefined}
              />
              <Divider />
              <ActionRow
                icon="videocam-outline"
                tint="#D946EF"
                title={t.adminRewardedAdPreview}
                desc={t.adminRewardedAdPreviewDesc}
                onPress={() => setShowRewardedAdPreview(true)}
              />
            </View>
          </>
        )}

        {/* Brand footer */}
        <View style={s.brandFooter}>
          <LinearLogoMark />
          <Text style={s.brandName}>{t.settingsAppName}</Text>
          <Text style={s.brandTag}>{t.settingsTagline}</Text>
          <Pressable onPress={onVersionTap} hitSlop={10}>
            <Text style={s.brandVersion}>v{version}</Text>
          </Pressable>
        </View>
      </ScrollView>
      <RewardedAdPreview
        visible={admin && showRewardedAdPreview}
        onClose={() => setShowRewardedAdPreview(false)}
        onWatchAd={() => Alert.alert(t.adminRewardedAdTestTitle, t.adminRewardedAdTestSuccess)}
      />
    </View>
  );
}

/* ── Brand mark ──────────────────────────────── */
// Gradient lockup matching the sidebar + profile avatar ring, so the brand mark
// reads the same everywhere it appears.
function LinearLogoMark() {
  return (
    <View style={s.logoWrap}>
      <LinearGradient
        colors={[C.accent, C.violet]}
        start={{ x: 0, y: 0 }}
        end={{ x: 1, y: 1 }}
        style={s.logoMark}
      >
        <Text style={s.logoGlyph}>P</Text>
      </LinearGradient>
    </View>
  );
}

/* ── Rows ────────────────────────────────────── */
// Visual order is [control] · [text (right-aligned)] · [icon] so the icon rail
// hugs the right edge for Arabic readers.

function RowIcon({ icon, tint, danger }: { icon: keyof typeof Ionicons.glyphMap; tint?: string; danger?: boolean }) {
  const color = danger ? C.accent : tint ?? C.text;
  const bg = danger ? C.accentSoft : tint ? tint + "1F" : C.surfaceLight;
  return (
    <View style={[s.rowIcon, { backgroundColor: bg }]}>
      <Ionicons name={icon} size={19} color={color} />
    </View>
  );
}

function ToggleRow({
  icon, tint, title, desc, value, onChange,
}: {
  icon: keyof typeof Ionicons.glyphMap;
  tint?: string;
  title: string;
  desc: string;
  value: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <View style={s.row}>
      <View style={s.rowControl}>
        <Switch
          value={value}
          onValueChange={onChange}
          accessibilityLabel={title}
          trackColor={{ false: C.surfaceLight, true: C.accent }}
          thumbColor="#fff"
          ios_backgroundColor={C.surfaceLight}
        />
      </View>
      <View style={s.rowText}>
        <Text style={s.rowTitle}>{title}</Text>
        <Text style={s.rowDesc}>{desc}</Text>
      </View>
      <RowIcon icon={icon} tint={tint} />
    </View>
  );
}

function ScopeRow({
  scope, onChange,
}: {
  scope: NotificationScope;
  onChange: (v: NotificationScope) => void;
}) {
  const options: { key: NotificationScope; label: string; icon: keyof typeof Ionicons.glyphMap }[] = [
    { key: "all", label: t.scopeAll, icon: "earth" },
    { key: "mylist", label: t.scopeMyList, icon: "heart" },
  ];
  return (
    <View style={s.scopeRow}>
      <View style={s.scopeHead}>
        <View style={s.scopeBody}>
          <Text style={s.rowTitle}>{t.settingsNotifScope}</Text>
          <Text style={s.rowDesc}>{t.settingsNotifScopeDesc}</Text>
        </View>
        <RowIcon icon="funnel-outline" tint={C.gold} />
      </View>
      <View style={s.segment}>
        {options.map((opt, i) => {
          const active = scope === opt.key;
          return (
            <Pressable
              key={opt.key}
              onPress={() => onChange(opt.key)}
              style={[s.segmentBtn, i > 0 && { marginLeft: 6 }, active && s.segmentBtnActive]}
            >
              <Ionicons name={opt.icon} size={14} color={active ? C.textOnAccent : C.textSecondary} />
              <Text style={[s.segmentText, active && s.segmentTextActive]}>{opt.label}</Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

function ActionRow({
  icon, tint, title, desc, onPress, danger, right,
}: {
  icon: keyof typeof Ionicons.glyphMap;
  tint?: string;
  title: string;
  desc: string;
  onPress: () => void;
  danger?: boolean;
  right?: React.ReactNode;
}) {
  return (
    <Pressable style={({ pressed }) => [s.row, pressed && { backgroundColor: C.glass }]} onPress={onPress}>
      <View style={s.rowControl}>
        {right ?? <Ionicons name="chevron-back" size={18} color={C.textMuted} />}
      </View>
      <View style={s.rowText}>
        <Text style={[s.rowTitle, danger && { color: C.accent }]}>{title}</Text>
        <Text style={s.rowDesc}>{desc}</Text>
      </View>
      <RowIcon icon={icon} tint={tint} danger={danger} />
    </Pressable>
  );
}

function ContentSection() {
  const safe = useSafeMode();
  const hidden = usePersonalHidden();
  return (
    <View style={s.group}>
      <ToggleRow
        icon="shield-half-outline"
        tint={C.mint}
        title="الوضع الآمن"
        desc="تمويه صور الأنمي المصنّفة +18 أو التي تحتوي على مشاهد غير لائقة"
        value={safe}
        onChange={setSafeMode}
      />
      <Divider />
      <View style={s.row}>
        <View style={s.rowText}>
          <Text style={s.rowTitle}>المحتوى المخفي ({hidden.length})</Text>
          <Text style={s.rowDesc}>
            {hidden.length ? "اضغط على عنوان لإظهاره من جديد" : "اضغط مطولاً على الملصق أو الخبر ثم اختر الإخفاء"}
          </Text>
        </View>
        <RowIcon icon="eye-off-outline" tint={C.gold} />
      </View>
      {hidden.map((h) => (
        <View key={h.key}>
          <Divider />
          <ActionRow
            icon="eye-outline"
            tint={C.textMuted}
            title={h.title}
            desc={{ anime: "أنمي", manga: "مانجا", news: "خبر" }[hiddenKind(h.key)]}
            right={<Text style={[s.rowDesc, { color: C.accent }]}>إظهار</Text>}
            onPress={() =>
              Alert.alert("إظهار هذا المحتوى؟", h.title, [
                { text: "إلغاء", style: "cancel" },
                { text: "إظهار", onPress: () => void unhideAnimeForMe(h.key) },
              ])
            }
          />
        </View>
      ))}
    </View>
  );
}

function Divider() {
  return <View style={s.divider} />;
}

const s = StyleSheet.create({
  root: { flex: 1, backgroundColor: C.bg },

  sectionGap: { height: 32 },
  group: {
    borderRadius: R.lg, backgroundColor: C.surfaceContainer,
    overflow: "hidden",
  },
  row: {
    flexDirection: "row", alignItems: "center", gap: 12, minHeight: 80,
    paddingVertical: 12, paddingHorizontal: 14,
  },
  rowIcon: {
    flexShrink: 0, width: 36, height: 36, borderRadius: R.md,
    alignItems: "center", justifyContent: "center",
  },
  // Left control (Switch / chevron / spinner), vertically centered.
  rowControl: { width: 52, flexShrink: 0, alignItems: "center", justifyContent: "center" },
  rowText: { flex: 1, minWidth: 0 },
  rowTitle: { color: C.text, fontSize: 15, fontWeight: "600", fontFamily: "Cairo_600SemiBold", textAlign: "right" },
  rowDesc: { color: C.textMuted, fontSize: 12, marginTop: 6, lineHeight: 21, fontFamily: "Cairo_500Medium", textAlign: "right" },
  // Indent the divider so it stops short of the icon rail on the right.
  divider: { height: 1, backgroundColor: C.border, marginLeft: 14, marginRight: 68 },

  scopeRow: { paddingVertical: 15, paddingHorizontal: 14 },
  scopeHead: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: 44 },
  scopeBody: { flex: 1, minWidth: 0 },
  segment: {
    flexDirection: "row", marginTop: 14,
    padding: 4, borderRadius: R.md,
    backgroundColor: C.bgDeep,
  },
  segmentBtn: {
    flex: 1, flexDirection: "row", alignItems: "center", justifyContent: "center",
    minHeight: 48, paddingVertical: 10, paddingHorizontal: 8, borderRadius: R.sm,
  },
  segmentBtnActive: { backgroundColor: C.accent },
  segmentText: { flexShrink: 1, textAlign: "center", color: C.textSecondary, fontSize: 13, lineHeight: 23, fontWeight: "700", fontFamily: "Cairo_600SemiBold", marginLeft: 6 },
  segmentTextActive: { color: C.textOnAccent },

  brandFooter: { alignItems: "center", marginTop: 44, gap: 4 },
  // Admin OTA info block — monospace-ish multi-line readout inside the group.
  otaInfo: { paddingVertical: 14, paddingHorizontal: 14 },
  otaText: {
    color: C.textSecondary, fontSize: 12, lineHeight: 19,
    fontFamily: "Cairo_500Medium", textAlign: "right",
  },
  logoWrap: {
    borderRadius: 19, padding: 3, marginBottom: 10,
    backgroundColor: C.glass, borderWidth: 1, borderColor: C.glassBorder,
  },
  logoMark: {
    width: 52, height: 52, borderRadius: 16,
    alignItems: "center", justifyContent: "center",
  },
  logoGlyph: { color: C.textOnAccent, fontSize: 26, fontWeight: "900", fontFamily: "Outfit_900Black" },
  brandName: { color: C.text, fontSize: 19, fontWeight: "800", fontFamily: "Cairo_700Bold" },
  brandTag: { color: C.textSecondary, fontSize: 12, fontFamily: "Cairo_500Medium" },
  brandVersion: { color: C.textMuted, fontSize: 11, marginTop: 6, fontFamily: "Cairo_500Medium" },
});
