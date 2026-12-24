// Admin-only App Health panel. Runs live checks from THIS phone through the
// app's own code paths (lib/healthCheck.ts) and shows, per source / video
// host / manga source / backend service, whether it works, is slow, or is
// broken — plus what real users hit in the last 24h (crowd playback stats +
// error logs from Supabase). Gated by isAdmin(); non-admins are bounced home.

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { View, Text, StyleSheet, ScrollView, Pressable, Animated, Easing } from "react-native";
import { LogoRefreshControl } from "../../components/LogoRefreshControl";
import { LogoLoader } from "../../components/LogoLoader";
import { router } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { LinearGradient } from "expo-linear-gradient";
import { useAuth } from "../../lib/auth";
import { isAdmin } from "../../lib/presence";
import { C, R, S } from "../../lib/theme";
import { ScreenHeader } from "../../components/ScreenChrome";
import { useReducedMotion } from "../../lib/motion";
import {
  BASE_CHECK_COUNT, agoLabel, fetchLiveHealth, formatMs, healthTotals, readLastHealthRun, readLastLiveHealth, runHealthChecks, sortResults,
  type HealthGroupId, type HealthResult, type HealthStatus, type HealthStep, type LiveHealth,
} from "../../lib/healthCheck";

/* ── visual language ───────────────────────────────────────────────────── */

const AMBER = "#FBBF24";
const TONE: Record<HealthStatus, { color: string; soft: string; label: string; icon: keyof typeof Ionicons.glyphMap }> = {
  ok: { color: C.success, soft: C.successSoft, label: "سليم", icon: "checkmark-circle" },
  degraded: { color: AMBER, soft: "rgba(251,191,36,0.15)", label: "بطيء", icon: "alert-circle" },
  down: { color: C.error, soft: "rgba(255,107,107,0.15)", label: "معطّل", icon: "close-circle" },
  skipped: { color: C.textMuted, soft: "rgba(255,255,255,0.06)", label: "لم يُفحص", icon: "remove-circle" },
};
const STEP_TONE: Record<HealthStep["status"], HealthStatus> = { ok: "ok", slow: "degraded", fail: "down", skipped: "skipped" };

const GROUPS: { id: HealthGroupId; title: string; hint: string; icon: keyof typeof Ionicons.glyphMap }[] = [
  { id: "anime", title: "مصادر الأنمي", hint: "الرئيسية · البحث · سيرفرات الحلقات", icon: "tv-outline" },
  { id: "video", title: "سيرفرات الفيديو", hint: "استخراج الرابط وتشغيل البث فعليًا", icon: "videocam-outline" },
  { id: "manga", title: "مصادر المانجا", hint: "الرئيسية · البحث · الفصول · الصور", icon: "book-outline" },
  { id: "services", title: "الخدمات", hint: "الحسابات · البيانات · التحديثات", icon: "server-outline" },
  { id: "users", title: "تجربة المستخدمين", hint: "آخر 24 ساعة · للاطلاع فقط، لا تُحسب في النتيجة", icon: "people-outline" },
];

/** Group hints in the all-users view (what the numbers are made of). */
const LIVE_HINT: Partial<Record<HealthGroupId, string>> = {
  anime: "تحميل الصفحات على أجهزة المستخدمين · المباشر + الاحتياطي",
  video: "نتيجة التشغيل الفعلية عند المستخدمين",
  manga: "تحميل صفحات المانجا على أجهزة المستخدمين",
  users: "سجل الأخطاء آخر 24 ساعة · للاطلاع فقط، لا تُحسب",
};

type Mode = "live" | "device";
const LIVE_REFRESH_MS = 60_000;

const HEADLINE: Record<HealthStatus, string> = {
  ok: "كل الأنظمة تعمل",
  degraded: "بعض الخدمات بطيئة",
  down: "توجد أعطال",
  skipped: "لم يتم الفحص بعد",
};

type Filter = "all" | "down" | "degraded" | "ok";
const FILTERS: { key: Filter; label: string }[] = [
  { key: "all", label: "الكل" },
  { key: "down", label: "معطّل" },
  { key: "degraded", label: "بطيء" },
  { key: "ok", label: "سليم" },
];

/* ── screen ────────────────────────────────────────────────────────────── */

export default function HealthScreen() {
  const insets = useSafeAreaInsets();
  const { user, ready } = useAuth();
  const admin = isAdmin(user?.email);
  const reduced = useReducedMotion();

  const [results, setResults] = useState<HealthResult[]>([]);
  const [lastRunAt, setLastRunAt] = useState<number | null>(null);
  const [running, setRunning] = useState(false);
  const [planned, setPlanned] = useState(BASE_CHECK_COUNT);
  const [filter, setFilter] = useState<Filter>("all");
  const [open, setOpen] = useState<string | null>(null);
  const [, setTick] = useState(0);
  // Score of the previous COMPLETED run, shown next to the new one so the
  // admin can see whether things actually changed.
  const [previous, setPrevious] = useState<number | null>(null);
  const runningRef = useRef(false);
  const resultsRef = useRef<HealthResult[]>([]);
  resultsRef.current = results;
  const [deepRun, setDeepRun] = useState(false);

  // All-users live view (default): no scan, just what users' phones reported.
  const [mode, setMode] = useState<Mode>("live");
  const [win, setWin] = useState<2 | 24>(2);
  const [live, setLive] = useState<LiveHealth | null>(null);
  const [liveLoading, setLiveLoading] = useState(false);
  const deviceOpened = useRef(false);

  useEffect(() => {
    if (ready && !admin) router.replace("/(tabs)");
  }, [ready, admin]);

  const run = useCallback(async (deep = false) => {
    if (runningRef.current) return;
    runningRef.current = true;
    setDeepRun(deep);
    const before = healthTotals(resultsRef.current);
    setPrevious(before.total ? before.score : null);
    setRunning(true);
    setResults([]);
    setOpen(null);
    setPlanned(BASE_CHECK_COUNT);
    try {
      const done = await runHealthChecks({
        deep,
        onResult: (r) => setResults((prev) => [...prev.filter((p) => p.id !== r.id), r]),
        onPlan: (total) => setPlanned(total),
      });
      setLastRunAt(done.finishedAt);
    } finally {
      runningRef.current = false;
      setRunning(false);
    }
  }, []);

  // Device tab: paint the last scan instantly; scan only when the tab is first
  // opened and the last scan is stale (the live tab needs no scan at all).
  useEffect(() => {
    if (!admin || mode !== "device" || deviceOpened.current) return;
    deviceOpened.current = true;
    let alive = true;
    readLastHealthRun().then((last) => {
      if (!alive) return;
      if (last) { setResults(last.results); setLastRunAt(last.finishedAt); }
      if (!last || Date.now() - last.finishedAt > 10 * 60_000) void run();
    });
    return () => { alive = false; };
  }, [admin, mode, run]);

  const loadLive = useCallback(async (hours: 2 | 24) => {
    setLiveLoading(true);
    try {
      setLive(await fetchLiveHealth(hours));
    } catch {} finally {
      setLiveLoading(false);
    }
  }, []);

  // Live tab: cached copy first, then fresh; refresh every minute while shown.
  useEffect(() => {
    if (!admin) return;
    readLastLiveHealth().then((cached) => { if (cached) setLive((cur) => cur ?? cached); });
  }, [admin]);
  useEffect(() => {
    if (!admin || mode !== "live") return;
    void loadLive(win);
    const iv = setInterval(() => void loadLive(win), LIVE_REFRESH_MS);
    return () => clearInterval(iv);
  }, [admin, mode, win, loadLive]);

  // Keep "قبل N د" labels fresh.
  useEffect(() => {
    const iv = setInterval(() => setTick((n) => n + 1), 30_000);
    return () => clearInterval(iv);
  }, []);

  const shown = mode === "live" ? (live?.results ?? []) : results;
  const totals = useMemo(() => healthTotals(shown), [shown]);
  const byGroup = useMemo(() => {
    const m = new Map<HealthGroupId, HealthResult[]>();
    for (const g of GROUPS) m.set(g.id, []);
    for (const r of shown) {
      if (filter !== "all" && r.status !== filter) continue;
      m.get(r.group)?.push(r);
    }
    for (const [k, v] of m) m.set(k, sortResults(v));
    return m;
  }, [shown, filter]);
  const toggle = useCallback((id: string) => setOpen((cur) => (cur === id ? null : id)), []);

  if (!admin) return null;

  const counted = results.filter((r) => r.group !== "users").length;
  const progress = running ? Math.min(1, counted / Math.max(planned, 1)) : 1;
  const anyVisible = [...byGroup.values()].some((v) => v.length);
  const isLive = mode === "live";
  const liveSub = live?.error
    ? "تعذّر التحديث — تُعرض آخر بيانات محفوظة إن وجدت"
    : live
    ? `${live.reporters} مستخدم أرسل بيانات · ${win === 2 ? "آخر ساعتين" : "آخر 24 ساعة"} · ${liveLoading ? "جارٍ التحديث…" : `حُدّث ${agoLabel(live.fetchedAt)}`}`
    : liveLoading ? "جارٍ جلب بيانات المستخدمين…" : "لا توجد بيانات بعد";

  return (
    <View style={[st.root, { paddingTop: insets.top }]}>
      <ScreenHeader title="صحة التطبيق" onBack={() => router.back()} />
      <ScrollView
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{ padding: S.paddingContent, paddingBottom: insets.bottom + 48 }}
        refreshControl={<LogoRefreshControl refreshing={false} onRefresh={() => void (isLive ? loadLive(win) : run())} tintColor={C.accent} />}
      >
        <View style={st.tabs}>
          {([["device", "فحص من جهازي", "phone-portrait-outline"], ["live", "كل المستخدمين", "people-outline"]] as const).map(([key, label, icon]) => {
            const active = mode === key;
            return (
              <Pressable
                key={key}
                onPress={() => { setMode(key); setFilter("all"); setOpen(null); }}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                style={({ pressed }) => [st.tab, active && st.tabActive, pressed && st.pressed]}
              >
                {key === "live" ? <View style={[st.liveDot, !active && { backgroundColor: C.textMuted }]} /> : null}
                <Text style={[st.tabText, active && st.tabTextActive]} numberOfLines={1}>{label}</Text>
                <Ionicons name={icon} size={15} color={active ? C.text : C.textMuted} />
              </Pressable>
            );
          })}
        </View>

        {isLive ? (
          <Hero
            status={!live && liveLoading ? "skipped" : totals.overall}
            headlineOverride={!liveLoading && !totals.total ? "لا توجد بيانات كافية بعد" : undefined}
            score={totals.score}
            previous={null}
            totals={totals}
            running={!live && liveLoading}
            progress={1}
            checked={0}
            planned={0}
            lastRunAt={live?.fetchedAt ?? null}
            reduced={reduced}
            onRun={() => void loadLive(win)}
            eyebrow="كل المستخدمين · مباشر"
            sub={liveSub}
            runLabel="تحديث الآن"
            busy={liveLoading}
          />
        ) : (
          <Hero
            status={running && !results.length ? "skipped" : totals.overall}
            score={totals.score}
            previous={previous}
            totals={totals}
            running={running}
            progress={progress}
            checked={counted}
            planned={planned}
            lastRunAt={lastRunAt}
            reduced={reduced}
            onRun={() => void run(false)}
            eyebrow={deepRun ? "فحص عميق من هذا الجهاز" : "فحص سريع من هذا الجهاز"}
          />
        )}

        {isLive ? (
          <View style={st.windowRow}>
            {([[24, "24 ساعة"], [2, "آخر ساعتين"]] as const).map(([h, label]) => (
              <Pressable
                key={h}
                onPress={() => setWin(h)}
                accessibilityRole="button"
                accessibilityState={{ selected: win === h }}
                style={({ pressed }) => [st.winChip, win === h && st.winChipActive, pressed && st.pressed]}
              >
                <Text style={[st.winText, win === h && st.winTextActive]}>{label}</Text>
              </Pressable>
            ))}
            <Text style={st.windowLabel}>الفترة</Text>
          </View>
        ) : !running ? (
          <Pressable onPress={() => void run(true)} accessibilityRole="button" style={({ pressed }) => [st.deepBtn, pressed && st.pressed]}>
            <Text style={st.deepText}>فحص عميق (أبطأ) — يختبر المسارات الاحتياطية على هذا الجهاز</Text>
            <Ionicons name="flask-outline" size={15} color={C.accent} />
          </Pressable>
        ) : null}

        {isLive && live?.error ? (
          <View style={st.banner}>
            <Text style={st.bannerText}>تعذّر جلب بيانات المستخدمين: {live.error}</Text>
            <Ionicons name="cloud-offline-outline" size={16} color={TONE.down.color} />
          </View>
        ) : null}

        <View style={st.chips}>
          {/* Reversed so "الكل" sits on the reading (right) edge of the LTR row. */}
          {[...FILTERS].reverse().map((f) => {
            const active = filter === f.key;
            const n = f.key === "all" ? totals.total : totals[f.key];
            const tone = f.key === "all" ? null : TONE[f.key];
            return (
              <Pressable
                key={f.key}
                onPress={() => setFilter(f.key)}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                style={({ pressed }) => [st.chip, active && { backgroundColor: tone?.soft ?? C.accentSoft, borderColor: tone?.color ?? C.accent }, pressed && st.pressed]}
              >
                <Text style={[st.chipCount, active && { color: tone?.color ?? C.accent }]}>{n}</Text>
                <Text style={[st.chipText, active && { color: C.text }]}>{f.label}</Text>
                {tone ? <View style={[st.chipDot, { backgroundColor: tone.color }]} /> : null}
              </Pressable>
            );
          })}
        </View>

        {GROUPS.map((g) => {
          const rows = byGroup.get(g.id) ?? [];
          const pending = !isLive && running && !rows.length && filter === "all";
          if (!rows.length && !pending) return null;
          return (
            <View key={g.id} style={st.group}>
              <GroupHeader group={g} rows={rows} hint={isLive ? LIVE_HINT[g.id] : undefined} />
              {rows.map((r) => <CheckCard key={r.id} result={r} open={open === r.id} onToggle={toggle} />)}
              {pending ? <PendingCard label={g.id === "video" ? "ينتظر نتائج مصادر الأنمي…" : g.id === "manga" ? "بالدور بعد سيرفرات الفيديو…" : "جارٍ الفحص…"} /> : null}
            </View>
          );
        })}

        {!(isLive ? liveLoading : running) && !anyVisible ? (
          <View style={st.empty}>
            <View style={st.emptyIcon}><Ionicons name={filter === "all" ? "pulse-outline" : "checkmark-done-outline"} size={34} color={C.mint} /></View>
            <Text style={st.emptyTitle}>{filter === "all" ? "لا توجد نتائج بعد" : "لا شيء هنا"}</Text>
            <Text style={st.emptySub}>{filter !== "all" ? "لا توجد فحوصات بهذه الحالة." : isLive ? "تصل البيانات من أجهزة المستخدمين بعد تحديث التطبيق وأثناء استخدامهم له." : "اضغط «فحص الآن» لتشغيل كل الاختبارات."}</Text>
          </View>
        ) : null}

        <View style={st.note}>
          <Text style={st.noteText}>
            {isLive
              ? "«كل المستخدمين» لا يشغّل أي فحص على أجهزتهم: يعدّ التطبيق فقط نتيجة ما يفعله المستخدم أصلًا (تحميل الصفحات، التشغيل) ويرسل ملخصًا صغيرًا كل بضع دقائق. «بيانات قليلة» تعني أن عدد المحاولات أقل من أن يُحكم عليه."
              : "الفحص السريع يعمل من هذا الجهاز بنفس مسارات التطبيق، ويستخدم بيانات المستخدمين للسيرفرات التي تحتاج المتصفح المخفي. الفحص العميق يختبرها فعليًا على هذا الجهاز (أبطأ). «بطيء» = يعمل لكن ببطء أو عبر المسار الاحتياطي."}
          </Text>
          <Ionicons name="information-circle-outline" size={16} color={C.textMuted} />
        </View>
      </ScrollView>
    </View>
  );
}

/* ── hero ──────────────────────────────────────────────────────────────── */

function Hero({ status, score, previous, totals, running, progress, checked, planned, lastRunAt, reduced, onRun, eyebrow, sub: subOverride, runLabel, busy, headlineOverride }: {
  headlineOverride?: string;
  eyebrow?: string;
  sub?: string;
  runLabel?: string;
  /** Refreshing in the background (live tab): button disabled, score kept. */
  busy?: boolean;
  status: HealthStatus;
  score: number;
  previous: number | null;
  totals: ReturnType<typeof healthTotals>;
  running: boolean;
  progress: number;
  checked: number;
  planned: number;
  lastRunAt: number | null;
  reduced: boolean;
  onRun: () => void;
}) {
  const tone = running && status === "skipped" ? { ...TONE.skipped, color: C.accent, soft: C.accentSoft } : TONE[status];
  const pulse = useRef(new Animated.Value(0)).current;
  const bar = useRef(new Animated.Value(progress)).current;

  useEffect(() => {
    if (!running || reduced) { pulse.stopAnimation(); pulse.setValue(0); return; }
    const loop = Animated.loop(Animated.sequence([
      Animated.timing(pulse, { toValue: 1, duration: 1100, easing: Easing.out(Easing.quad), useNativeDriver: true, isInteraction: false }),
      Animated.timing(pulse, { toValue: 0, duration: 0, useNativeDriver: true, isInteraction: false }),
    ]));
    loop.start();
    return () => loop.stop();
  }, [running, reduced, pulse]);

  useEffect(() => {
    Animated.timing(bar, { toValue: progress, duration: reduced ? 0 : 400, easing: Easing.out(Easing.cubic), useNativeDriver: false, isInteraction: false }).start();
  }, [progress, reduced, bar]);

  const total = Math.max(totals.total, 1);
  const headline = running ? (totals.total ? "جارٍ الفحص…" : "جارٍ تشغيل الفحوصات…") : headlineOverride ?? HEADLINE[status];
  const sub = subOverride ?? (running
    ? `${checked} من ${planned} فحص · تظهر النتيجة عند الانتهاء`
    : lastRunAt ? `آخر فحص ${agoLabel(lastRunAt)} · ${totals.total} فحص` : "لم يتم تشغيل أي فحص");
  const delta = !running && previous != null && totals.total ? score - previous : null;

  return (
    <View style={[st.hero, { borderColor: tone.color + "55" }]}>
      <LinearGradient colors={[tone.soft, "rgba(255,255,255,0)"]} start={{ x: 1, y: 0 }} end={{ x: 0, y: 1 }} style={StyleSheet.absoluteFill} pointerEvents="none" />

      <View style={st.heroTop}>
        <View style={st.heroText}>
          <Text style={[st.heroEyebrow, { color: tone.color }]}>{eyebrow ?? "حالة التطبيق"}</Text>
          <Text style={st.heroTitle}>{headline}</Text>
          <Text style={st.heroSub}>{sub}</Text>
          {delta != null ? (
            <View style={st.deltaRow}>
              <Text style={st.deltaText}>
                {delta === 0 ? "نفس نتيجة الفحص السابق" : `الفحص السابق ${previous}`}
              </Text>
              {delta !== 0 ? (
                <View style={[st.deltaPill, { backgroundColor: (delta > 0 ? TONE.ok : TONE.down).soft }]}>
                  <Text style={[st.deltaPillText, { color: (delta > 0 ? TONE.ok : TONE.down).color }]}>{delta > 0 ? `+${delta}` : `${delta}`}</Text>
                  <Ionicons name={delta > 0 ? "arrow-up" : "arrow-down"} size={11} color={(delta > 0 ? TONE.ok : TONE.down).color} />
                </View>
              ) : <Ionicons name="checkmark" size={13} color={C.textMuted} />}
            </View>
          ) : null}
        </View>
        <View style={st.orbWrap}>
          {running && !reduced ? (
            <Animated.View pointerEvents="none" style={[st.orbPulse, {
              borderColor: tone.color,
              opacity: pulse.interpolate({ inputRange: [0, 1], outputRange: [0.55, 0] }),
              transform: [{ scale: pulse.interpolate({ inputRange: [0, 1], outputRange: [1, 1.45] }) }],
            }]} />
          ) : null}
          <View pointerEvents="none" style={[st.orbHalo, { borderColor: tone.color + "26" }]} />
          <View style={[st.orb, { borderColor: tone.color, backgroundColor: tone.soft }]}>
            {running ? (
              checked && planned ? (
                <>
                  <Text style={[st.orbScore, st.orbProgress]}>{Math.round(progress * 100)}</Text>
                  <Text style={st.orbUnit}>٪ تقدّم</Text>
                </>
              ) : <LogoLoader color={C.accent} />
            ) : (
              <>
                <Text style={[st.orbScore, { color: tone.color }]}>{totals.total ? score : "—"}</Text>
                <Text style={st.orbUnit}>{totals.total ? "٪ صحة" : ""}</Text>
              </>
            )}
          </View>
        </View>
      </View>

      {/* Segmented status bar: green / amber / red share of all checks. */}
      <View style={st.segBar}>
        {totals.total ? (
          <>
            {totals.down ? <View style={[st.seg, { flex: totals.down / total, backgroundColor: TONE.down.color }]} /> : null}
            {totals.degraded ? <View style={[st.seg, { flex: totals.degraded / total, backgroundColor: TONE.degraded.color }]} /> : null}
            {totals.ok ? <View style={[st.seg, { flex: totals.ok / total, backgroundColor: TONE.ok.color }]} /> : null}
          </>
        ) : <View style={[st.seg, { flex: 1, backgroundColor: C.borderSoft }]} />}
      </View>

      <View style={st.legend}>
        <Legend status="down" n={totals.down} />
        <Legend status="degraded" n={totals.degraded} />
        <Legend status="ok" n={totals.ok} />
      </View>

      <Pressable
        onPress={onRun}
        disabled={running || busy}
        accessibilityRole="button"
        accessibilityLabel={running ? "جارٍ الفحص" : runLabel ?? "فحص الآن"}
        style={({ pressed }) => [st.runBtn, (running || busy) && st.runBtnBusy, pressed && st.pressed]}
      >
        {busy && !running ? (
          <>
            <LogoLoader size="small" color={C.accent} />
            <Text style={st.runTextBusy}>جارٍ التحديث…</Text>
          </>
        ) : running && planned ? (
          <>
            <Animated.View style={[st.runFill, { width: bar.interpolate({ inputRange: [0, 1], outputRange: ["0%", "100%"] }) }]} />
            <Text style={st.runTextBusy}>جارٍ الفحص · {Math.round(progress * 100)}٪</Text>
          </>
        ) : (
          <>
            <Text style={st.runText}>{runLabel ?? "فحص الآن"}</Text>
            <Ionicons name="refresh" size={18} color={C.textOnAccent} />
          </>
        )}
      </Pressable>
    </View>
  );
}

function Legend({ status, n }: { status: HealthStatus; n: number }) {
  const tone = TONE[status];
  return (
    <View style={st.legendItem}>
      <Text style={st.legendLabel}>{tone.label}</Text>
      <Text style={[st.legendNum, { color: tone.color }]}>{n}</Text>
      <View style={[st.legendDot, { backgroundColor: tone.color }]} />
    </View>
  );
}

/* ── groups + cards ────────────────────────────────────────────────────── */

function GroupHeader({ group, rows, hint }: { group: (typeof GROUPS)[number]; rows: HealthResult[]; hint?: string }) {
  const bad = rows.filter((r) => r.status === "down").length;
  const slow = rows.filter((r) => r.status === "degraded").length;
  const good = rows.filter((r) => r.status === "ok").length;
  // Only judged rows count: a group of "not enough data" cards is neutral, not green.
  const worst: HealthStatus = bad ? "down" : slow ? "degraded" : good ? "ok" : "skipped";
  return (
    <View style={st.groupHead}>
      <View style={st.groupCounts}>
        {bad ? <MiniCount status="down" n={bad} /> : null}
        {slow ? <MiniCount status="degraded" n={slow} /> : null}
        {!bad && !slow && good ? <MiniCount status="ok" n={good} /> : null}
      </View>
      <View style={st.groupText}>
        <Text style={st.groupTitle}>{group.title}</Text>
        <Text style={st.groupHint} numberOfLines={1}>{hint ?? group.hint}</Text>
      </View>
      <View style={[st.groupIcon, { backgroundColor: TONE[worst].soft }]}>
        <Ionicons name={group.icon} size={18} color={worst === "skipped" ? C.accent : TONE[worst].color} />
      </View>
    </View>
  );
}

function MiniCount({ status, n }: { status: HealthStatus; n: number }) {
  return (
    <View style={[st.mini, { backgroundColor: TONE[status].soft }]}>
      <Text style={[st.miniText, { color: TONE[status].color }]}>{n}</Text>
      <Ionicons name={TONE[status].icon} size={12} color={TONE[status].color} />
    </View>
  );
}

const CheckCard = memo(function CheckCard({ result, open, onToggle }: {
  result: HealthResult;
  open: boolean;
  onToggle: (id: string) => void;
}) {
  const tone = TONE[result.status];
  // All-users cards with too few attempts say so, rather than "not scanned".
  const label = result.status === "skipped" && result.id.startsWith("live:") ? "بيانات قليلة" : tone.label;
  return (
    <Pressable
      onPress={() => onToggle(result.id)}
      accessibilityRole="button"
      accessibilityState={{ expanded: open }}
      accessibilityLabel={`${result.title}: ${label}`}
      style={({ pressed }) => [st.card, open && { borderColor: tone.color + "66" }, pressed && st.pressed]}
    >
      <View style={[st.cardEdge, { backgroundColor: tone.color }]} />
      <View style={st.cardRow}>
        <View style={st.cardSide}>
          <View style={[st.pill, { backgroundColor: tone.soft }]}>
            <Text style={[st.pillText, { color: tone.color }]}>{label}</Text>
            <View style={[st.pillDot, { backgroundColor: tone.color }]} />
          </View>
          {result.ms ? <Text style={st.cardMs}>{formatMs(result.ms)}</Text> : null}
        </View>
        <View style={st.cardText}>
          <Text style={st.cardTitle} numberOfLines={1}>{result.title}</Text>
          <Text style={[st.cardSummary, result.status === "down" && { color: TONE.down.color }]} numberOfLines={open ? 3 : 1}>{result.summary}</Text>
        </View>
        <View style={[st.cardIcon, { backgroundColor: tone.soft }]}>
          <Ionicons name={result.icon as keyof typeof Ionicons.glyphMap} size={19} color={tone.color} />
        </View>
      </View>

      {open ? (
        <View style={st.steps}>
          {result.steps.map((s, i) => {
            const stTone = TONE[STEP_TONE[s.status]];
            const last = i === result.steps.length - 1;
            return (
              <View key={`${s.label}-${i}`} style={st.stepRow}>
                <Text style={st.stepMs}>{formatMs(s.ms)}</Text>
                <View style={st.stepText}>
                  <Text style={st.stepLabel}>{s.label}</Text>
                  {s.detail ? <Text style={[st.stepDetail, s.status === "fail" && { color: stTone.color }]} numberOfLines={3}>{s.detail}</Text> : null}
                </View>
                <View style={st.stepRail}>
                  <Ionicons name={stTone.icon} size={16} color={stTone.color} />
                  {!last ? <View style={st.stepLine} /> : null}
                </View>
              </View>
            );
          })}
          <Text style={st.checkedAt}>فُحص {agoLabel(result.checkedAt)}</Text>
        </View>
      ) : null}
    </Pressable>
  );
});

function PendingCard({ label }: { label: string }) {
  return (
    <View style={[st.card, st.pendingCard]}>
      <View style={st.cardRow}>
        <LogoLoader size="small" color={C.accent} />
        <Text style={st.pendingText}>{label}</Text>
      </View>
    </View>
  );
}

/* ── styles ────────────────────────────────────────────────────────────── */

// Rows are laid out explicitly LTR (icon on the right edge, text right-aligned):
// an Arabic-locale device would otherwise flip row → row-reverse and scramble them.
const ROW = { flexDirection: "row" as const, alignItems: "center" as const, direction: "ltr" as const };

const st = StyleSheet.create({
  root: { flex: 1, backgroundColor: C.bg },

  tabs: { ...ROW, gap: 6, padding: 4, borderRadius: R.lg, backgroundColor: C.surfaceContainer, borderWidth: 1, borderColor: C.borderSoft, marginBottom: 14 },
  tab: { ...ROW, flex: 1, justifyContent: "center", gap: 6, minHeight: 44, borderRadius: R.md, paddingHorizontal: 8 },
  tabActive: { backgroundColor: C.surfaceElevated, borderWidth: 1, borderColor: C.borderLight },
  tabText: { color: C.textMuted, fontFamily: "Cairo_600SemiBold", fontSize: 12, lineHeight: 20, flexShrink: 1 },
  tabTextActive: { color: C.text, fontFamily: "Cairo_700Bold" },
  liveDot: { width: 7, height: 7, borderRadius: 4, backgroundColor: C.success },

  windowRow: { ...ROW, justifyContent: "flex-end", gap: 8, marginBottom: 16 },
  windowLabel: { color: C.textMuted, fontFamily: "Cairo_600SemiBold", fontSize: 12, lineHeight: 20 },
  winChip: { minHeight: 34, paddingHorizontal: 12, justifyContent: "center", borderRadius: R.pill, backgroundColor: C.surfaceCard, borderWidth: 1, borderColor: C.border },
  winChipActive: { backgroundColor: C.accentSoft, borderColor: C.accent },
  winText: { color: C.textSecondary, fontFamily: "Cairo_600SemiBold", fontSize: 12, lineHeight: 20 },
  winTextActive: { color: C.text },

  deepBtn: { ...ROW, justifyContent: "flex-end", gap: 6, marginBottom: 16, paddingVertical: 6 },
  deepText: { color: C.accent, fontFamily: "Cairo_600SemiBold", fontSize: 12, lineHeight: 20, textAlign: "right", flexShrink: 1 },

  banner: { ...ROW, gap: 8, padding: 12, borderRadius: R.md, backgroundColor: "rgba(255,107,107,0.12)", marginBottom: 16 },
  bannerText: { flex: 1, color: C.textSoft, fontFamily: "Cairo_500Medium", fontSize: 12, lineHeight: 20, textAlign: "right" },
  pressed: { opacity: 0.75 },

  hero: {
    borderRadius: R.xl, borderWidth: 1, padding: 18, marginBottom: 16, overflow: "hidden",
    backgroundColor: C.surfaceCard,
  },
  heroTop: { ...ROW, gap: 16 },
  heroText: { flex: 1, minWidth: 0, alignItems: "flex-end" },
  heroEyebrow: { fontFamily: "Cairo_700Bold", fontSize: 12, lineHeight: 20 },
  heroTitle: { color: C.text, fontFamily: "Cairo_700Bold", fontSize: 22, lineHeight: 36, textAlign: "right" },
  heroSub: { color: C.textSecondary, fontFamily: "Cairo_500Medium", fontSize: 12, lineHeight: 20, textAlign: "right" },
  orbWrap: { width: 92, height: 92, alignItems: "center", justifyContent: "center" },
  orbPulse: { position: "absolute", width: 80, height: 80, borderRadius: 40, borderWidth: 2 },
  orb: {
    width: 80, height: 80, borderRadius: 40, borderWidth: 2, alignItems: "center", justifyContent: "center",
  },
  // Soft halo ring instead of an Android elevation shadow (which draws a hard
  // polygon through the translucent fill).
  orbHalo: { position: "absolute", width: 92, height: 92, borderRadius: 46, borderWidth: 4 },
  orbScore: { fontFamily: "Outfit_800ExtraBold", fontSize: 30, lineHeight: 34 },
  orbProgress: { color: C.accent, fontSize: 26 },
  deltaRow: { ...ROW, gap: 6, marginTop: 6 },
  deltaText: { color: C.textMuted, fontFamily: "Cairo_600SemiBold", fontSize: 11, lineHeight: 18 },
  deltaPill: { ...ROW, gap: 3, paddingHorizontal: 7, paddingVertical: 1, borderRadius: R.pill },
  deltaPillText: { fontFamily: "Outfit_700Bold", fontSize: 11, lineHeight: 16 },
  orbUnit: { color: C.textSecondary, fontFamily: "Cairo_600SemiBold", fontSize: 10, lineHeight: 16 },

  segBar: { ...ROW, height: 8, marginTop: 18, gap: 3 },
  seg: { height: 8, borderRadius: 4 },
  legend: { ...ROW, justifyContent: "flex-end", gap: 16, marginTop: 10 },
  legendItem: { ...ROW, gap: 6 },
  legendDot: { width: 8, height: 8, borderRadius: 4 },
  legendNum: { fontFamily: "Outfit_700Bold", fontSize: 14, lineHeight: 18 },
  legendLabel: { color: C.textSecondary, fontFamily: "Cairo_600SemiBold", fontSize: 12, lineHeight: 20 },

  runBtn: {
    ...ROW, justifyContent: "center", gap: 8, marginTop: 16, minHeight: 50, borderRadius: R.lg,
    backgroundColor: C.accent,
  },
  runBtnBusy: { backgroundColor: C.accentSoft, borderWidth: 1, borderColor: C.borderAccent },
  runFill: { position: "absolute", left: 0, top: 0, bottom: 0, borderRadius: R.lg, backgroundColor: "rgba(139,147,255,0.28)" },
  runText: { color: C.textOnAccent, fontFamily: "Cairo_700Bold", fontSize: 15, lineHeight: 24 },
  runTextBusy: { color: C.text, fontFamily: "Cairo_700Bold", fontSize: 14, lineHeight: 24 },

  chips: { ...ROW, justifyContent: "flex-end", flexWrap: "wrap", gap: 8, marginBottom: 20 },
  chip: {
    ...ROW, gap: 6, minHeight: 40, paddingHorizontal: 12, borderRadius: R.pill,
    backgroundColor: C.surfaceCard, borderWidth: 1, borderColor: C.border,
  },
  chipDot: { width: 7, height: 7, borderRadius: 4 },
  chipText: { color: C.textSecondary, fontFamily: "Cairo_600SemiBold", fontSize: 13, lineHeight: 22 },
  chipCount: { color: C.textMuted, fontFamily: "Outfit_700Bold", fontSize: 12, lineHeight: 16 },

  group: { marginBottom: 22 },
  groupHead: { ...ROW, gap: 10, marginBottom: 10 },
  groupIcon: { width: 36, height: 36, borderRadius: 12, alignItems: "center", justifyContent: "center" },
  groupText: { flex: 1, minWidth: 0, alignItems: "flex-end" },
  groupTitle: { color: C.text, fontFamily: "Cairo_700Bold", fontSize: 16, lineHeight: 26 },
  groupHint: { color: C.textMuted, fontFamily: "Cairo_500Medium", fontSize: 11, lineHeight: 18 },
  groupCounts: { ...ROW, gap: 6 },
  mini: { ...ROW, gap: 4, paddingHorizontal: 8, paddingVertical: 3, borderRadius: R.pill },
  miniText: { fontFamily: "Outfit_700Bold", fontSize: 12, lineHeight: 16 },

  card: {
    backgroundColor: C.surfaceContainer, borderRadius: R.lg, borderWidth: 1, borderColor: C.borderSoft,
    paddingVertical: 14, paddingLeft: 14, paddingRight: 18, marginBottom: 8, overflow: "hidden",
  },
  cardEdge: { position: "absolute", right: 0, top: 12, bottom: 12, width: 3, borderTopLeftRadius: 3, borderBottomLeftRadius: 3 },
  cardRow: { ...ROW, gap: 12 },
  cardIcon: { width: 40, height: 40, borderRadius: 13, alignItems: "center", justifyContent: "center" },
  cardText: { flex: 1, minWidth: 0, alignItems: "flex-end" },
  cardTitle: { color: C.text, fontFamily: "Cairo_700Bold", fontSize: 14, lineHeight: 23, textAlign: "right" },
  cardSummary: { color: C.textSecondary, fontFamily: "Cairo_500Medium", fontSize: 12, lineHeight: 20, textAlign: "right" },
  cardSide: { alignItems: "flex-start", gap: 4 },
  pill: { ...ROW, gap: 5, paddingHorizontal: 9, paddingVertical: 3, borderRadius: R.pill },
  pillDot: { width: 6, height: 6, borderRadius: 3 },
  pillText: { fontFamily: "Cairo_700Bold", fontSize: 11, lineHeight: 18 },
  cardMs: { color: C.textMuted, fontFamily: "Outfit_500Medium", fontSize: 11, lineHeight: 14, paddingLeft: 4 },

  steps: { marginTop: 14, paddingTop: 12, borderTopWidth: 1, borderTopColor: C.borderSoft },
  stepRow: { flexDirection: "row", alignItems: "flex-start", direction: "ltr", gap: 10 },
  stepRail: { width: 18, alignItems: "center", alignSelf: "stretch" },
  stepLine: { flex: 1, width: 2, minHeight: 10, backgroundColor: C.borderSoft, marginVertical: 3, borderRadius: 1 },
  stepText: { flex: 1, minWidth: 0, alignItems: "flex-end", paddingBottom: 10 },
  stepLabel: { color: C.textSoft, fontFamily: "Cairo_600SemiBold", fontSize: 13, lineHeight: 20, textAlign: "right" },
  stepDetail: { color: C.textMuted, fontFamily: "Cairo_500Medium", fontSize: 11, lineHeight: 18, textAlign: "right" },
  stepMs: { color: C.textMuted, fontFamily: "Outfit_500Medium", fontSize: 11, lineHeight: 20, minWidth: 44 },
  checkedAt: { color: C.textMuted, fontFamily: "Cairo_500Medium", fontSize: 10, lineHeight: 16, textAlign: "left" },

  pendingCard: { borderStyle: "dashed" },
  pendingText: { flex: 1, color: C.textSecondary, fontFamily: "Cairo_600SemiBold", fontSize: 13, lineHeight: 22, textAlign: "right" },

  empty: { alignItems: "center", paddingVertical: 40 },
  emptyIcon: { width: 64, height: 64, borderRadius: 32, backgroundColor: C.mintSoft, alignItems: "center", justifyContent: "center", marginBottom: 12 },
  emptyTitle: { color: C.text, fontFamily: "Cairo_700Bold", fontSize: 16, lineHeight: 26 },
  emptySub: { color: C.textSecondary, fontFamily: "Cairo_500Medium", fontSize: 13, lineHeight: 22, textAlign: "center", paddingHorizontal: 24 },

  note: { ...ROW, alignItems: "flex-start", gap: 8, marginTop: 4, padding: 12, borderRadius: R.md, backgroundColor: C.surfaceContainer },
  noteText: { flex: 1, color: C.textMuted, fontFamily: "Cairo_500Medium", fontSize: 11, lineHeight: 19, textAlign: "right" },
});
