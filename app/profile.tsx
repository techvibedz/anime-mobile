import { Fragment, useCallback, useEffect, useState } from "react";
import {
  View,
  Text,
  TextInput,
  Pressable,
  ScrollView,
  StyleSheet,
  Alert,
  KeyboardAvoidingView,
  Platform,
} from "react-native";
import { LogoLoader } from "../components/LogoLoader";
import { Image } from "expo-image";
import { router, useFocusEffect } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { LinearGradient } from "expo-linear-gradient";
import * as ImagePicker from "expo-image-picker";
import { useAuth } from "../lib/auth";
import {
  getHistory,
  isCompleted,
  groupHistoryByAnime,
  removeAnimeFromHistory,
  type AnimeHistoryGroup,
} from "../lib/history";
import { countCompletedAnime } from "../lib/completion";
import { getFavorites } from "../lib/favorites";
import { updateProfile, profileName, profileAvatar } from "../lib/profile";
import { refreshUsageProfile } from "../lib/usage";
import { C, S, R, ELEVATION_GLOW } from "../lib/theme";
import { t } from "../lib/i18n";
import { Aurora, ScreenHeader, SectionLabel, GlassIconButton } from "../components/ScreenChrome";
import { HistoryCard } from "../components/HistoryCard";

/** How many anime cards the profile previews before "see all". */
const PREVIEW = 4;

interface Stats {
  episodesWatched: number;
  watchHours: number;
  watchMins: number;
  animeInList: number;
  watching: number;
  planned: number;
  distinctAnime: number;
  completedAnime: number;
  history: AnimeHistoryGroup[];
}

const EMPTY: Stats = {
  episodesWatched: 0, watchHours: 0, watchMins: 0, animeInList: 0,
  watching: 0, planned: 0, distinctAnime: 0, completedAnime: 0, history: [],
};

function arMonthYear(iso?: string): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (isNaN(d.getTime())) return null;
  try {
    return d.toLocaleDateString("ar", { month: "long", year: "numeric" });
  } catch {
    return `${d.getMonth() + 1}/${d.getFullYear()}`;
  }
}

export default function ProfileScreen() {
  const insets = useSafeAreaInsets();
  const { user } = useAuth();
  const [stats, setStats] = useState<Stats>(EMPTY);

  // Edit state
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState("");
  const [bio, setBio] = useState("");
  const [picked, setPicked] = useState<{ uri: string; base64: string } | null>(null);
  const [saving, setSaving] = useState(false);

  const loadStats = useCallback(() => {
    Promise.all([getHistory(), getFavorites(), countCompletedAnime()])
      .then(([history, favs, completedAnime]) => {
        const completed = history.filter(isCompleted);
        const totalMs = history.reduce((sum, e) => sum + (e.positionMs || 0), 0);
        const totalMin = Math.floor(totalMs / 60000);
        const distinct = new Set(history.map((e) => e.animeHref || e.animeTitle)).size;
        setStats({
          episodesWatched: completed.length,
          watchHours: Math.floor(totalMin / 60),
          watchMins: totalMin % 60,
          animeInList: favs.length,
          watching: favs.filter((f) => f.list === "watching").length,
          planned: favs.filter((f) => f.list === "planned").length,
          distinctAnime: distinct,
          completedAnime,
          history: groupHistoryByAnime(history),
        });
      })
      .catch(() => {});
  }, []);

  useFocusEffect(useCallback(() => loadStats(), [loadStats]));

  const handleDeleteAnime = useCallback(
    (group: AnimeHistoryGroup) => {
      setStats((prev) => ({ ...prev, history: prev.history.filter((g) => g.key !== group.key) }));
      void removeAnimeFromHistory(group.animeHref, group.animeTitle).finally(loadStats);
    },
    [loadStats],
  );

  const displayName = user ? profileName(user, t.guest) : t.guest;
  const bioText = (user?.user_metadata?.bio as string) || "";
  const avatarUrl = profileAvatar(user);
  const initial = (displayName || "?").trim().charAt(0).toUpperCase();
  const since = arMonthYear(user?.created_at);

  // The avatar currently shown: a freshly picked image (preview) wins, then the
  // saved metadata URL.
  const shownAvatar = picked?.uri || avatarUrl;

  // Seed the editable fields from the live metadata whenever it changes (and
  // when entering edit mode), so the form always reflects the saved truth.
  useEffect(() => {
    if (!editing) {
      setName(displayName === t.guest ? "" : displayName);
      setBio(bioText);
    }
  }, [displayName, bioText, editing]);

  const beginEdit = useCallback(() => {
    setName(displayName === t.guest ? "" : displayName);
    setBio(bioText);
    setPicked(null);
    setEditing(true);
  }, [displayName, bioText]);

  const cancelEdit = useCallback(() => {
    setPicked(null);
    setEditing(false);
  }, []);

  const pickAvatar = useCallback(async () => {
    const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!perm.granted) {
      Alert.alert(t.editProfileTitle, t.profilePhotoPermission);
      return;
    }
    const res = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ImagePicker.MediaTypeOptions.Images,
      allowsEditing: true,
      aspect: [1, 1],
      quality: 0.6,
      base64: true,
    });
    if (res.canceled || !res.assets?.length) return;
    const a = res.assets[0];
    if (a.base64) setPicked({ uri: a.uri, base64: a.base64 });
  }, []);

  const onSave = useCallback(async () => {
    if (saving) return;
    if (!name.trim()) {
      Alert.alert(t.editProfileTitle, t.profileNameRequired);
      return;
    }
    setSaving(true);
    const r = await updateProfile({ name, bio, avatarBase64: picked?.base64 ?? null });
    setSaving(false);
    if (r.ok) {
      if (r.user) refreshUsageProfile(r.user);
      // user_metadata change fires USER_UPDATED → AuthProvider refreshes `user`,
      // so the displayed values update on their own. Drop the local preview.
      setPicked(null);
      setEditing(false);
    } else {
      Alert.alert(t.editProfileTitle, t.profileSaveError);
    }
  }, [saving, name, bio, picked]);

  const bigStats = [
    { icon: "play-circle", value: String(stats.episodesWatched), label: t.statsEpisodesWatched, tint: C.accent },
    { icon: "time", value: t.watchTimeValue(stats.watchHours, stats.watchMins), label: t.statsWatchTime, tint: C.violet },
    { icon: "albums", value: String(stats.animeInList), label: t.statsAnimeInList, tint: C.cyan },
  ] as const;

  const miniStats = [
    { icon: "play", value: stats.watching, label: t.statsWatching, color: C.success },
    { icon: "bookmark", value: stats.planned, label: t.statsPlanned, color: C.violet },
    { icon: "checkmark-done", value: stats.completedAnime, label: t.statsCompleted, color: C.success },
  ] as const;

  return (
    <View style={[s.root, { paddingTop: insets.top }]}>
      <Aurora />
      <ScreenHeader
        title={editing ? t.editProfileTitle : t.profileTitle}
        showMenu={false}
        right={
          editing ? (
             <GlassIconButton label={t.profileCancel} icon="close" size={19} tint={C.textSecondary} onPress={cancelEdit} />
          ) : (
            <View style={s.headerActions}>
              <GlassIconButton label={t.editProfileTitle} icon="create-outline" size={19} tint={C.text} onPress={beginEdit} />
              <GlassIconButton label={t.settingsTitle} icon="settings-outline" size={19} tint={C.textSecondary} onPress={() => router.push("/settings")} />
            </View>
          )
        }
      />

      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        keyboardVerticalOffset={insets.top + 50}
      >
      <ScrollView
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingBottom: insets.bottom + 40 }}
      >
        {/* Hero — a soft periwinkle→mint glow behind the avatar */}
        <View style={s.hero}>
          <LinearGradient
            colors={["rgba(139,147,255,0.22)", "rgba(94,234,212,0.08)", "rgba(8,9,12,0)"]}
            locations={[0, 0.5, 1]}
            style={s.heroGlow}
            pointerEvents="none"
          />
          <Pressable onPress={editing ? pickAvatar : undefined} disabled={!editing}>
            <LinearGradient
              colors={[C.accent, C.mint]}
              start={{ x: 0, y: 0 }}
              end={{ x: 1, y: 1 }}
              style={s.avatarRing}
            >
              {shownAvatar ? (
                <Image source={{ uri: shownAvatar }} style={s.avatar} contentFit="cover" transition={150} />
              ) : (
                <View style={[s.avatar, s.avatarFallback]}>
                  <Text style={s.avatarInitial}>{initial}</Text>
                </View>
              )}
            </LinearGradient>
            {editing ? (
              <View style={s.avatarBadge}>
                <Ionicons name="camera" size={15} color={C.textOnAccent} />
              </View>
            ) : null}
          </Pressable>

          {editing ? (
            <View style={s.editForm}>
              <Text style={s.fieldLabel}>{t.profileNameLabel}</Text>
              <TextInput
                style={s.input}
                value={name}
                onChangeText={setName}
                placeholder={t.profileNamePlaceholder}
                placeholderTextColor={C.textMuted}
                textAlign="right"
                maxLength={40}
              />

              <Text style={[s.fieldLabel, { marginTop: 16 }]}>{t.profileBioLabel}</Text>
              <TextInput
                style={s.bioInput}
                value={bio}
                onChangeText={setBio}
                placeholder={t.profileBioPlaceholder}
                placeholderTextColor={C.textMuted}
                multiline
                textAlign="right"
                textAlignVertical="top"
                maxLength={160}
              />

              <View style={s.editActions}>
                <Pressable
                  style={[s.saveBtn, saving && { opacity: 0.7 }]}
                  onPress={onSave}
                  disabled={saving}
                >
                  {saving ? (
                    <LogoLoader size="small" color={C.textOnAccent} />
                  ) : (
                    <Ionicons name="checkmark" size={17} color={C.textOnAccent} />
                  )}
                  <Text style={s.saveText}>{saving ? t.profileSaving : t.profileSave}</Text>
                </Pressable>
                <Pressable style={s.cancelBtn} onPress={cancelEdit} disabled={saving}>
                  <Text style={s.cancelText}>{t.profileCancel}</Text>
                </Pressable>
              </View>
            </View>
          ) : (
            <>
              <Text style={s.name}>{displayName}</Text>
              {user?.email ? <Text style={s.email} numberOfLines={1}>{user.email}</Text> : null}
              {bioText ? <Text style={s.bio}>{bioText}</Text> : null}
              {since ? (
                <View style={s.sinceChip}>
                  <Ionicons name="sparkles" size={11} color={C.violet} />
                  <Text style={s.sinceText}>{t.memberSince(since)}</Text>
                </View>
              ) : null}
            </>
          )}
        </View>

        {!editing && (
        <>
        {/* Unified stats panel — one cohesive block: three primary stats over a
            divider, then three secondary stats. Replaces six separate cards. */}
        <View style={s.statsPanel}>
          <View style={s.statsPrimaryRow}>
            {bigStats.map((st2, i) => (
              <Fragment key={st2.label}>
                {i > 0 ? <View style={s.vDivider} /> : null}
                <View style={s.statCol}>
                  <View style={[s.statColIcon, { backgroundColor: st2.tint + "22" }]}>
                    <Ionicons name={st2.icon as any} size={17} color={st2.tint} />
                  </View>
                  <Text style={s.statColValue} numberOfLines={1} adjustsFontSizeToFit>{st2.value}</Text>
                  <Text style={s.statColLabel} numberOfLines={1}>{st2.label}</Text>
                </View>
              </Fragment>
            ))}
          </View>
          <View style={s.hDivider} />
          <View style={s.statsSecondaryRow}>
            {miniStats.map((m, i) => (
              <Fragment key={m.label}>
                {i > 0 ? <View style={s.vDivider} /> : null}
                <View style={s.statCol}>
                  <View style={[s.secIcon, { backgroundColor: m.color + "22" }]}>
                    <Ionicons name={m.icon as any} size={13} color={m.color} />
                  </View>
                  <Text style={s.secValue}>{m.value}</Text>
                  <Text style={s.secLabel} numberOfLines={1}>{m.label}</Text>
                </View>
              </Fragment>
            ))}
          </View>
        </View>

        {/* Pantoufa Wrapped — the year in anime, shareable */}
        <Pressable
          onPress={() => router.push("/wrapped")}
          style={({ pressed }) => [s.wrappedCard, pressed && { opacity: 0.85 }]}
          accessibilityRole="button"
          accessibilityLabel={t.wrappedEntry(new Date().getFullYear())}
        >
          <LinearGradient
            colors={["rgba(139,147,255,0.30)", "rgba(94,234,212,0.14)"]}
            start={{ x: 1, y: 0 }}
            end={{ x: 0, y: 1 }}
            style={StyleSheet.absoluteFill}
          />
          <Text style={s.wrappedEmoji}>🍿</Text>
          <View style={s.wrappedText}>
            <Text style={s.wrappedTitle}>{t.wrappedEntry(new Date().getFullYear())}</Text>
            <Text style={s.wrappedSub}>{t.wrappedEntrySub}</Text>
          </View>
          <Ionicons name="chevron-back" size={18} color={C.textSecondary} />
        </Pressable>

        {/* Watch history — one card per anime, latest episode reached */}
        <View style={s.section}>
          <View style={s.sectionRow}>
            {stats.history.length > 0 ? (
              <Pressable
                onPress={() => router.push("/history")}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel={t.seeAllShort}
                style={({ pressed }) => [s.seeAll, pressed && { opacity: 0.7 }]}
              >
                <Text style={s.seeAllText}>{t.seeAllShort}</Text>
                <Ionicons name="chevron-back" size={12} color={C.accent} />
              </Pressable>
            ) : (
              <View />
            )}
            <SectionLabel>{t.watchHistory}</SectionLabel>
          </View>
        </View>
        {stats.history.length === 0 ? (
          <View style={s.emptyActivity}>
            <View style={s.emptyIcon}>
              <Ionicons name="film-outline" size={26} color={C.textMuted} />
            </View>
            <Text style={s.emptyText}>{t.noActivity}</Text>
          </View>
        ) : (
          <View style={s.historyList}>
            {stats.history.slice(0, PREVIEW).map((g) => (
              <HistoryCard key={g.key} group={g} onDelete={handleDeleteAnime} />
            ))}
          </View>
        )}
        </>
        )}
      </ScrollView>
      </KeyboardAvoidingView>
    </View>
  );
}

const s = StyleSheet.create({
  root: { flex: 1, backgroundColor: C.bg },

  // Shared horizontal spacer between equal-width cards (margins, not row gap).
  colSpace: { marginLeft: 10 },

  hero: { alignItems: "center", paddingTop: 20, paddingBottom: 32, paddingHorizontal: S.paddingContent },
  heroGlow: { position: "absolute", top: -60, left: 0, right: 0, height: 320 },
  avatarRing: {
    width: 112, height: 112, borderRadius: R.circle,
    alignItems: "center", justifyContent: "center", padding: 3,
  },
  avatar: { width: "100%", height: "100%", borderRadius: R.circle },
  avatarFallback: { backgroundColor: C.bgDeep, alignItems: "center", justifyContent: "center" },
  avatarInitial: { color: C.text, fontSize: 40, fontWeight: "800", fontFamily: "Outfit_800ExtraBold" },
  avatarBadge: {
    position: "absolute", right: 0, bottom: 0,
    width: 34, height: 34, borderRadius: R.circle,
    backgroundColor: C.accent, alignItems: "center", justifyContent: "center",
    borderWidth: 3, borderColor: C.void, ...ELEVATION_GLOW,
  },
  // Name now wraps (was numberOfLines={1} → long Arabic names truncated).
  name: {
    color: C.text, fontSize: 24, lineHeight: 36, fontWeight: "700", fontFamily: "Cairo_700Bold",
    marginTop: 16, textAlign: "center", paddingHorizontal: S.paddingContent,
  },
  email: { color: C.textSecondary, fontSize: 13, marginTop: 5, fontFamily: "Cairo_500Medium" },
  // Bio: full multi-line wrapping, no height clamp — the truncation fix.
  bio: {
    color: C.textSoft, fontSize: 14, lineHeight: 22, fontFamily: "Cairo_500Medium",
    textAlign: "center", marginTop: 12, paddingHorizontal: S.paddingContent,
    alignSelf: "stretch",
  },

  headerActions: { flexDirection: "row", alignItems: "center", gap: 8 },

  // Edit form
  editForm: { width: "100%", marginTop: 18 },
  fieldLabel: {
    color: C.textSecondary, fontSize: 12, fontFamily: "Cairo_600SemiBold",
    textAlign: "right", marginBottom: 8,
  },
  input: {
    height: 56, borderRadius: R.md, paddingHorizontal: 16,
    backgroundColor: C.surface, borderWidth: 1, borderColor: C.border,
    color: C.text, fontSize: 14, fontFamily: "Cairo_500Medium",
  },
  bioInput: {
    minHeight: 96, borderRadius: R.xl, padding: 16,
    backgroundColor: C.surface, borderWidth: 1, borderColor: C.border,
    color: C.text, fontSize: 14, lineHeight: 22, fontFamily: "Cairo_500Medium",
  },
  editActions: { flexDirection: "row", alignItems: "center", gap: 10, marginTop: 22 },
  saveBtn: {
    flex: 1, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8,
    minHeight: 56, paddingVertical: 12, paddingHorizontal: 12, borderRadius: R.md, backgroundColor: C.accent,
  },
  saveText: { flexShrink: 1, textAlign: "center", color: C.textOnAccent, fontSize: 14, lineHeight: 24, fontWeight: "700", fontFamily: "Cairo_700Bold" },
  cancelBtn: {
    paddingHorizontal: 22, minHeight: 52, paddingVertical: 10, alignItems: "center", justifyContent: "center",
    borderRadius: R.md, backgroundColor: C.surface, borderWidth: 1, borderColor: C.borderSoft,
  },
  cancelText: { color: C.textSecondary, fontSize: 14, fontWeight: "700", fontFamily: "Cairo_700Bold" },

  sinceChip: {
    flexDirection: "row", alignItems: "center", marginTop: 12,
    paddingHorizontal: 12, paddingVertical: 6, borderRadius: R.pill,
    backgroundColor: C.violetSoft, borderWidth: 1, borderColor: C.borderViolet,
  },
  sinceText: { color: C.textSoft, fontSize: 12, fontFamily: "Cairo_600SemiBold", marginLeft: 6 },

  // Unified stats panel — one bordered surface, two divider-separated tiers.
  statsPanel: {
    marginHorizontal: S.paddingContent, marginTop: 8,
    borderRadius: R.xl, overflow: "hidden",
    backgroundColor: C.surfaceContainer,
  },
  statsPrimaryRow: { flexDirection: "row", alignItems: "stretch", paddingVertical: 18 },
  statsSecondaryRow: { flexDirection: "row", alignItems: "stretch", paddingVertical: 14 },
  statCol: { flex: 1, alignItems: "center", paddingHorizontal: 6 },
  statColIcon: { width: 36, height: 36, borderRadius: R.circle, alignItems: "center", justifyContent: "center", marginBottom: 8 },
  statColValue: { color: C.text, fontSize: 18, fontWeight: "800", fontFamily: "Outfit_800ExtraBold" },
  statColLabel: { color: C.textSecondary, fontSize: 11, textAlign: "center", marginTop: 6, fontFamily: "Cairo_500Medium" },
  secIcon: { width: 28, height: 28, borderRadius: R.circle, alignItems: "center", justifyContent: "center", marginBottom: 6 },
  secValue: { color: C.text, fontSize: 15, fontWeight: "800", fontFamily: "Outfit_800ExtraBold" },
  secLabel: { color: C.textMuted, fontSize: 10, textAlign: "center", marginTop: 3, fontFamily: "Cairo_500Medium" },
  vDivider: { width: 1, backgroundColor: C.border, marginVertical: 4 },
  hDivider: { height: 1, backgroundColor: C.border, marginHorizontal: 16 },

  section: { paddingHorizontal: S.paddingContent, marginTop: 28 },
  sectionRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  seeAll: { flexDirection: "row", alignItems: "center", gap: 3, marginBottom: 12 },
  seeAllText: { color: C.accent, fontSize: 12, fontFamily: "Cairo_600SemiBold" },

  historyList: { paddingHorizontal: S.paddingContent },

  emptyActivity: { alignItems: "center", paddingVertical: 36 },
  emptyIcon: {
    width: 64, height: 64, borderRadius: R.circle, marginBottom: 12,
    backgroundColor: C.glass, borderWidth: 1, borderColor: C.glassBorder,
    alignItems: "center", justifyContent: "center",
  },
  emptyText: { color: C.textMuted, fontSize: 13, fontFamily: "Cairo_500Medium" },
  wrappedCard: {
    direction: "ltr", flexDirection: "row-reverse", alignItems: "center",
    marginHorizontal: 16, marginTop: 16, padding: 16, borderRadius: 20, overflow: "hidden",
    borderWidth: 1, borderColor: "rgba(139,147,255,0.35)",
  },
  wrappedEmoji: { fontSize: 30, marginLeft: 12 },
  wrappedText: { flex: 1, alignItems: "flex-end" },
  wrappedTitle: { color: C.text, fontSize: 16, fontFamily: "Cairo_700Bold", textAlign: "right" },
  wrappedSub: { color: C.textSecondary, fontSize: 12, fontFamily: "Cairo_500Medium", textAlign: "right" },
});
