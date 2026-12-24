// Long-press sheet for any anime poster (and the ⋯ button on the detail page):
//   • Hide this anime (for me)      — personal, synced to the account
//   • Report an inappropriate image — goes to the reports table → Telegram
//   • Admin: hide / unhide for everyone
// Mounted once at the root (<ContentActionSheetHost/>); opened from anywhere
// with openContentActions(). A custom sheet because Android's Alert caps at 3
// buttons.

import { useEffect, useState } from "react";
import { Modal, View, Text, Pressable, StyleSheet, Alert } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { C, R } from "../lib/theme";
import {
  hideContentForMe,
  unhideAnimeForMe,
  hideAnimeForEveryone,
  unhideAnimeForEveryone,
  isHiddenForEveryone,
  personalKey,
} from "../lib/contentFilter";
import type { ContentTarget } from "../lib/contentIdentity";
export type { ContentTarget } from "../lib/contentIdentity";
import { submitReport } from "../lib/reports";
import { supabase } from "../lib/supabase";
import { isAdmin } from "../lib/presence";



let opener: ((t: ContentTarget) => void) | null = null;

/** Open the hide / report sheet for an anime. */
export function openContentActions(target: ContentTarget): void {
  if (target.title) opener?.(target);
}

export function ContentActionSheetHost() {
  const insets = useSafeAreaInsets();
  const [target, setTarget] = useState<ContentTarget | null>(null);
  const [admin, setAdmin] = useState(false);

  useEffect(() => {
    opener = (t) => {
      setTarget(t);
      void supabase.auth.getUser().then(({ data }) => setAdmin(isAdmin(data?.user?.email))).catch(() => {});
    };
    return () => { opener = null; };
  }, []);

  if (!target) return null;
  const close = () => setTarget(null);
  const hiddenForMe = personalKey(target);
  const anime = !target.kind || target.kind === "anime";
  const hiddenForAll = anime && isHiddenForEveryone(target.title);
  const label = target.kind === "news" ? "هذا الخبر" : target.kind === "manga" ? "هذه المانجا" : "هذا الأنمي";

  const rows: { icon: keyof typeof Ionicons.glyphMap; label: string; hint?: string; danger?: boolean; onPress: () => void }[] = [
    hiddenForMe
      ? {
          icon: "eye-outline",
          label: "إظهار " + label,
          onPress: () => { close(); void unhideAnimeForMe(hiddenForMe); },
        }
      : {
          icon: "eye-off-outline",
          label: "إخفاء " + label,
          hint: "يُخفى من حسابك فقط، ويمكنك إظهاره من الإعدادات",
          onPress: () => { close(); void hideContentForMe(target); },
        },
    {
      icon: "flag-outline",
      label: "الإبلاغ عن صورة غير لائقة",
      hint: "سنراجعها ونخفيها للجميع إن لزم",
      onPress: () => {
        close();
        void submitReport({
          category: "content",
          message: `صورة غير لائقة (بلاغ من الملصق)\nالعنوان: ${target.title}\nالصورة: ${target.image || "-"}\nالرابط: ${target.href || "-"}`,
        }).then((r) => {
          Alert.alert(r.ok ? "تم الإبلاغ" : "تعذّر الإرسال", r.ok ? "شكراً لك، سنراجع البلاغ قريباً." : "تحقق من اتصالك وحاول مرة أخرى.");
        });
      },
    },
  ];
  if (admin && anime) {
    rows.push(
      hiddenForAll
        ? {
            icon: "earth-outline",
            label: "إظهار للجميع (مشرف)",
            onPress: () => {
              close();
              void unhideAnimeForEveryone(target.title).then((ok) => { if (!ok) Alert.alert("تعذّر الإظهار"); });
            },
          }
        : {
            icon: "ban-outline",
            label: "إخفاء للجميع (مشرف)",
            danger: true,
            onPress: () => {
              close();
              void hideAnimeForEveryone(target.title, target.image).then((ok) => { if (!ok) Alert.alert("تعذّر الإخفاء", "رفض الخادم الطلب."); });
            },
          },
    );
  }

  return (
    <Modal visible transparent animationType="fade" statusBarTranslucent onRequestClose={close}>
      <Pressable style={s.backdrop} onPress={close} accessibilityLabel="إغلاق" />
      <View style={[s.sheet, { paddingBottom: insets.bottom + 12 }]}>
        <View style={s.grabber} />
        <Text style={s.title} numberOfLines={2}>{target.title}</Text>
        {rows.map((r) => (
          <Pressable
            key={r.label}
            onPress={r.onPress}
            accessibilityRole="button"
            style={({ pressed }) => [s.row, pressed && { backgroundColor: C.surfaceLight }]}
          >
            <View style={s.rowText}>
              <Text style={[s.rowLabel, r.danger && { color: C.error }]}>{r.label}</Text>
              {r.hint ? <Text style={s.rowHint}>{r.hint}</Text> : null}
            </View>
            <Ionicons name={r.icon} size={20} color={r.danger ? C.error : C.text} />
          </Pressable>
        ))}
        <Pressable onPress={close} style={({ pressed }) => [s.cancel, pressed && { opacity: 0.7 }]} accessibilityRole="button">
          <Text style={s.cancelText}>إلغاء</Text>
        </Pressable>
      </View>
    </Modal>
  );
}

const s = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: "rgba(0,0,0,0.55)" },
  sheet: {
    backgroundColor: "#15161C",
    borderTopLeftRadius: R.xl,
    borderTopRightRadius: R.xl,
    borderTopWidth: 1,
    borderColor: C.glassBorder,
    paddingHorizontal: 12,
    paddingTop: 8,
  },
  grabber: { alignSelf: "center", width: 40, height: 4, borderRadius: 2, backgroundColor: "rgba(255,255,255,0.25)", marginBottom: 10 },
  title: {
    color: C.textMuted, fontSize: 13, textAlign: "center", marginBottom: 8, paddingHorizontal: 16,
    fontFamily: "Cairo_600SemiBold",
  },
  row: {
    direction: "ltr", flexDirection: "row", alignItems: "center", justifyContent: "flex-end",
    paddingVertical: 12, paddingHorizontal: 14, borderRadius: R.md,
  },
  rowText: { flex: 1, marginRight: 14, alignItems: "flex-end" },
  rowLabel: { color: C.text, fontSize: 15, fontFamily: "Cairo_600SemiBold", textAlign: "right" },
  rowHint: { color: C.textMuted, fontSize: 12, fontFamily: "Cairo_500Medium", textAlign: "right", marginTop: 1 },
  cancel: { marginTop: 6, paddingVertical: 12, alignItems: "center", borderRadius: R.md, backgroundColor: C.surface },
  cancelText: { color: C.text, fontSize: 15, fontFamily: "Cairo_600SemiBold" },
});
