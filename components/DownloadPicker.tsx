// Server/quality picker shown before a download starts, so the user chooses the
// source + resolution (FHD/HD/SD) instead of getting whatever the auto-pick
// lands on. Reused by the anime detail grid and the watch screen. The .mp4 URL
// for the chosen server is resolved lazily inside startDownload, so opening the
// picker only costs the cheap server-list scrape.

import { useEffect, useState } from "react";
import { View, Text, Pressable, Modal, ScrollView, StyleSheet } from "react-native";
import { LogoLoader } from "./LogoLoader";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { listDownloadServers, type DownloadServer } from "../lib/api";
import { startDownload, type DownloadMeta } from "../lib/downloads";
import { C, R, ABSOLUTE_FILL } from "../lib/theme";
import { t } from "../lib/i18n";

function sourceLabel(provider: string): string {
  if (provider === "vid3rb") return "Anime3rb";
  if (provider === "mp4upload") return "Mp4upload";
  return provider;
}

export function DownloadPicker({
  visible,
  meta,
  onClose,
}: {
  visible: boolean;
  meta: DownloadMeta | null;
  onClose: () => void;
}) {
  const insets = useSafeAreaInsets();
  // null = still loading the server list; [] = none found.
  const [servers, setServers] = useState<DownloadServer[] | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!visible || !meta) {
      setServers(null);
      return;
    }
    let alive = true;
    setServers(null);
    listDownloadServers({
      episodeHref: meta.episodeHref,
      url4up: meta.url4up,
      url3rb: meta.url3rb,
      epNum: meta.epNum,
      animeTitle: meta.animeTitle,
      force: attempt > 0,
      onUpdate: (list) => alive && setServers(list),
    })
      .then((list) => alive && setServers(list))
      .catch(() => alive && setServers([]));
    return () => {
      alive = false;
    };
  }, [visible, meta, attempt]);

  const pick = (s: DownloadServer) => {
    if (!meta) return;
    startDownload({
      ...meta,
      server: {
        name: s.name,
        iframeUrl: s.iframeUrl,
        provider: s.provider,
        quality: s.quality,
        videoUrl: s.videoUrl,
      },
    });
    onClose();
  };

  return (
    <Modal transparent animationType="fade" visible={visible} onRequestClose={onClose}>
      <View style={[st.backdrop, { paddingTop: insets.top + 16, paddingBottom: insets.bottom + 16 }]}>
        <Pressable style={ABSOLUTE_FILL} onPress={onClose} accessibilityRole="button" accessibilityLabel={t.close} />
        <View style={st.sheet}>
          <ScrollView style={st.scroll} contentContainerStyle={st.options}>
          <Text style={st.title}>{t.chooseDownloadServer}</Text>
          <Text style={st.sub}>{t.chooseDownloadServerSub}</Text>

          {servers === null ? (
            <View style={st.loading}>
              <LogoLoader color={C.accent} />
              <Text style={st.loadingText}>{t.loadingServers}</Text>
            </View>
          ) : servers.length === 0 ? (
            <View style={st.emptyState}>
              <Text style={st.empty}>{t.downloadNoServer}</Text>
              <Pressable style={st.retry} onPress={() => setAttempt((value) => value + 1)}>
                <Ionicons name="refresh" size={16} color={C.accent} />
                <Text style={st.retryText}>{t.retry}</Text>
              </Pressable>
            </View>
          ) : (
            servers.map((s, i) => {
              const fhd = s.quality === "FHD";
              return (
                <Pressable key={`${s.provider}-${i}`} style={st.option} onPress={() => pick(s)}>
                  <View style={[st.qBadge, fhd && st.qBadgeFhd]}>
                    <Text style={[st.qText, fhd && st.qTextFhd]}>{s.quality || "—"}</Text>
                  </View>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={st.optTitle}>{s.name}</Text>
                    <Text style={st.optSub}>{sourceLabel(s.provider)}</Text>
                  </View>
                  <Ionicons name="download-outline" size={18} color={C.textMuted} />
                </Pressable>
              );
            })
          )}
          </ScrollView>

          <Pressable style={st.cancel} onPress={onClose}>
            <Text style={st.cancelText}>{t.cancel}</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

const st = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.7)",
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
  },
  sheet: {
    width: "100%",
    maxWidth: 380,
    maxHeight: "100%",
    backgroundColor: C.glassSheet,
    borderRadius: R.xl,
    padding: 20,
    borderWidth: 1,
    borderColor: C.border,
  },
  scroll: { flexShrink: 1 },
  options: { gap: 10 },
  title: {
    color: C.text,
    fontSize: 22,
    fontWeight: "700",
    fontFamily: "Cairo_700Bold",
    textAlign: "right",
  },
  sub: {
    color: C.textMuted,
    fontSize: 13,
    lineHeight: 23,
    textAlign: "right",
    fontFamily: "Cairo_500Medium",
    marginBottom: 8,
  },
  loading: { paddingVertical: 28, alignItems: "center", gap: 10 },
  loadingText: { color: C.textMuted, fontSize: 12, fontFamily: "Cairo_500Medium" },
  emptyState: { alignItems: "center", gap: 8, paddingVertical: 16 },
  empty: {
    color: C.textMuted,
    fontSize: 13,
    textAlign: "center",
    fontFamily: "Cairo_500Medium",
  },
  retry: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 14, paddingVertical: 8 },
  retryText: { color: C.accent, fontSize: 13, fontFamily: "Cairo_600SemiBold" },
  option: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    minHeight: 72, padding: 16,
    borderRadius: R.lg,
    backgroundColor: C.surface,
    borderWidth: 1,
    borderColor: C.glassBorder,
  },
  // The FHD pill earns the single ember spark — it's the privileged choice.
  qBadge: {
    minWidth: 46,
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderRadius: R.pill,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(244,241,234,0.06)",
  },
  qBadgeFhd: { backgroundColor: C.accentSoft },
  qText: { color: C.textSecondary, fontSize: 12, fontWeight: "800", fontFamily: "DMSans_700Bold" },
  qTextFhd: { color: C.accent },
  optTitle: { color: C.text, fontSize: 14, fontWeight: "700", fontFamily: "Cairo_600SemiBold" },
  optSub: { color: C.textMuted, fontSize: 11, marginTop: 2, fontFamily: "DMSans_500Medium" },
  cancel: { minHeight: 48, justifyContent: "center", paddingVertical: 12, alignItems: "center", marginTop: 8 },
  cancelText: { color: C.textMuted, fontSize: 13, fontWeight: "600", fontFamily: "Cairo_500Medium" },
});
