import { useState } from "react";
import { View, Text, Pressable, ScrollView, TextInput, StyleSheet } from "react-native";
import { LogoLoader } from "../components/LogoLoader";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { router } from "expo-router";
import { Ionicons } from "@expo/vector-icons";
import { scrapeWitanimeHome, extractVideoUrl } from "../lib/scraper";
import { diagnoseAnime3rb } from "../lib/api";
import { summarizeTimings, clearTimings, getTimings } from "../lib/scraper/timing";
import { cfGateSnapshot } from "../lib/scraper/cfGate";
import { archiveSnapshot } from "../lib/scraper/a3rbArchive";
import { getBypass } from "../lib/net/bypass";
import { C, R, F } from "../lib/theme";
import Constants from "expo-constants";
import * as Updates from "expo-updates";

export default function ScraperDebug() {
  const insets = useSafeAreaInsets();
  const [homeStatus, setHomeStatus] = useState<"idle" | "running" | "ok" | "err">("idle");
  const [homeResult, setHomeResult] = useState<string>("");
  const [homeMs, setHomeMs] = useState<number | null>(null);

  const [embedUrl, setEmbedUrl] = useState("");
  const [videoStatus, setVideoStatus] = useState<"idle" | "running" | "ok" | "err">("idle");
  const [videoResult, setVideoResult] = useState<string>("");
  const [videoMs, setVideoMs] = useState<number | null>(null);

  // Speed pass: per-step scrape timings + Cloudflare gate state.
  const [timingText, setTimingText] = useState("");
  function refreshTimings() {
    const rows = summarizeTimings();
    const gate = cfGateSnapshot();
    const lines = rows.length
      ? rows.map((r) => {
          const out = Object.entries(r.outcomes).map(([k, n]) => `${k}:${n}`).join(" ");
          return `${r.key}  n=${r.count}  p50=${r.p50}ms  p90=${r.p90}ms  max=${r.max}ms${r.avgWait ? `  queued~${r.avgWait}ms` : ""}\n   ${out}`;
        })
      : ["(no samples yet — browse the app, then refresh)"];
    const gateLines = gate.length
      ? gate.map((g) => `${g.host}: ${g.blocked ? `BLOCKED ${g.blockedForS}s` : "open"}  last CF ${g.lastBlockedMinAgo ?? "-"}m ago  cleared ${g.lastClearedMinAgo ?? "-"}m ago`)
      : ["(no Cloudflare challenges seen)"];
    const bp = getBypass().snapshot();
    const archive = archiveSnapshot();
    const bypassLine = `supported=${bp.supported} mode=${bp.mode} state=${bp.state}${bp.reason ? ` (${bp.reason})` : ""}  last ban ${bp.lastBlockMinAgo ?? "-"}m ago\n   routes: ${bp.routes.join(" ") || "-"}`;
    const archiveLine = `wayback: ${archive.htmlEntries} pages cached, newest ${archive.freshestMinAgo ?? "-"}m ago`;
    setTimingText(`${getTimings().length} samples\n\n${lines.join("\n")}\n\nCloudflare gate:\n${gateLines.join("\n")}\n\nanime3rb bypass:\n${bypassLine}\n${archiveLine}`);
  }

  // anime3rb chain diagnostic
  const [a3rbTitle, setA3rbTitle] = useState("Jujutsu Kaisen");
  const [a3rbEp, setA3rbEp] = useState("1");
  const [a3rbStatus, setA3rbStatus] = useState<"idle" | "running" | "ok" | "err">("idle");
  const [a3rbResult, setA3rbResult] = useState<string>("");

  async function runA3rb() {
    setA3rbStatus("running");
    setA3rbResult("");
    try {
      const out = await diagnoseAnime3rb(a3rbTitle.trim(), parseInt(a3rbEp, 10) || 1);
      setA3rbStatus(/→ OK:/.test(out) ? "ok" : "err");
      setA3rbResult(out);
    } catch (e: any) {
      setA3rbStatus("err");
      setA3rbResult(`ERROR: ${e?.message ?? String(e)}`);
    }
  }

  async function runHome() {
    setHomeStatus("running");
    setHomeResult("");
    setHomeMs(null);
    const t0 = Date.now();
    try {
      const data = await scrapeWitanimeHome();
      const elapsed = Date.now() - t0;
      setHomeMs(elapsed);
      setHomeStatus("ok");
      setHomeResult(
        `featured: ${data.featured.length}\n` +
        `animes: ${data.animes.length}\n` +
        `episodes: ${data.episodes.length}\n\n` +
        `first featured: ${data.featured[0]?.title ?? "(none)"}\n` +
        `first anime: ${data.animes[0]?.title ?? "(none)"}\n` +
        `first episode: ${data.episodes[0]?.title ?? "(none)"}\n\n` +
        `raw (truncated):\n${JSON.stringify(data, null, 2).slice(0, 2000)}`
      );
    } catch (e: any) {
      setHomeMs(Date.now() - t0);
      setHomeStatus("err");
      setHomeResult(`ERROR: ${e?.message ?? String(e)}`);
    }
  }

  async function runVideo() {
    if (!embedUrl.trim()) {
      setVideoStatus("err");
      setVideoResult("Paste an embed URL first");
      return;
    }
    setVideoStatus("running");
    setVideoResult("");
    setVideoMs(null);
    const t0 = Date.now();
    try {
      const data = await extractVideoUrl(embedUrl.trim());
      const elapsed = Date.now() - t0;
      setVideoMs(elapsed);
      setVideoStatus("ok");
      setVideoResult(`Found URL:\n${data.url}`);
    } catch (e: any) {
      setVideoMs(Date.now() - t0);
      setVideoStatus("err");
      setVideoResult(`ERROR: ${e?.message ?? String(e)}`);
    }
  }

  return (
    <View style={[ss.root, { paddingTop: insets.top + 12, paddingBottom: insets.bottom + 12 }]}>
      <View style={ss.header}>
        <Pressable onPress={() => router.back()} style={ss.backBtn} hitSlop={8}>
          <Ionicons name="chevron-back" size={22} color={C.text} />
        </Pressable>
        <Text style={ss.title}>Scraper PoC</Text>
      </View>

      <ScrollView contentContainerStyle={ss.body}>
        {/* Build / bundle identity — confirm the fix actually reached this device */}
        <View style={ss.card}>
          <Text style={ss.cardTitle}>Build</Text>
          <Text style={ss.meta}>
            app version: {Constants.expoConfig?.version ?? "?"}{"\n"}
            runtime: {(Updates.runtimeVersion as string) ?? "?"}{"\n"}
            OTA channel: {(Updates.channel as string) ?? "(embedded)"}{"\n"}
            OTA update id: {(Updates.updateId as string) ?? "(none — running embedded bundle)"}{"\n"}
            OTA created: {Updates.createdAt ? new Date(Updates.createdAt).toLocaleString() : "(embedded)"}
          </Text>
        </View>

        {/* Speed pass timings */}
        <View style={ss.card}>
          <Text style={ss.cardTitle}>Scrape timings</Text>
          <Text style={ss.cardSub}>How long each step took on this device (direct fetch, hidden WebView, video resolve, Cloudflare warm-up), slowest first.</Text>
          <View style={{ flexDirection: "row", gap: 10 }}>
            <Pressable style={({ pressed }) => [ss.btn, { flex: 1 }, pressed && { opacity: 0.8 }]} onPress={refreshTimings}>
              <Text style={ss.btnText}>Refresh</Text>
            </Pressable>
            <Pressable style={({ pressed }) => [ss.btn, { flex: 1, backgroundColor: C.surface }, pressed && { opacity: 0.8 }]} onPress={() => { clearTimings(); refreshTimings(); }}>
              <Text style={[ss.btnText, { color: C.text }]}>Clear</Text>
            </Pressable>
          </View>
          {!!timingText && <Text style={ss.result}>{timingText}</Text>}
        </View>

        {/* anime3rb chain diagnostic */}
        <View style={ss.card}>
          <Text style={ss.cardTitle}>0. anime3rb chain test</Text>
          <Text style={ss.cardSub}>Runs resolve → episode → player → extract and shows where it breaks. Use any anime name + episode number.</Text>
          <TextInput
            value={a3rbTitle}
            onChangeText={setA3rbTitle}
            placeholder="Anime title"
            placeholderTextColor={C.textMuted}
            style={ss.input}
            autoCapitalize="none"
            autoCorrect={false}
          />
          <TextInput
            value={a3rbEp}
            onChangeText={setA3rbEp}
            placeholder="Episode #"
            placeholderTextColor={C.textMuted}
            style={ss.input}
            keyboardType="number-pad"
          />
          <Pressable
            style={({ pressed }) => [ss.btn, pressed && { opacity: 0.8 }, a3rbStatus === "running" && { opacity: 0.5 }]}
            onPress={runA3rb}
            disabled={a3rbStatus === "running"}
          >
            {a3rbStatus === "running" ? <LogoLoader color={C.textOnAccent} /> : <Text style={ss.btnText}>Run anime3rb test</Text>}
          </Pressable>
          {!!a3rbResult && <Text style={[ss.result, a3rbStatus === "err" && { color: "#ff6b6b" }, a3rbStatus === "ok" && { color: "#51cf66" }]}>{a3rbResult}</Text>}
        </View>

        {/* Home scrape */}
        <View style={ss.card}>
          <Text style={ss.cardTitle}>1. Witanime home scrape</Text>
          <Text style={ss.cardSub}>Loads witanime.site in a hidden WebView, waits for CF clear, extracts featured + cards + episodes.</Text>
          <Pressable
            style={({ pressed }) => [ss.btn, pressed && { opacity: 0.8 }, homeStatus === "running" && { opacity: 0.5 }]}
            onPress={runHome}
            disabled={homeStatus === "running"}
          >
            {homeStatus === "running" ? <LogoLoader color={C.textOnAccent} /> : <Text style={ss.btnText}>Run home scrape</Text>}
          </Pressable>
          {homeMs !== null && <Text style={ss.meta}>{homeMs} ms · {homeStatus.toUpperCase()}</Text>}
          {!!homeResult && <Text style={[ss.result, homeStatus === "err" && { color: "#ff6b6b" }]}>{homeResult}</Text>}
        </View>

        {/* Video extraction */}
        <View style={ss.card}>
          <Text style={ss.cardTitle}>2. Video URL extraction</Text>
          <Text style={ss.cardSub}>Loads an embed page (mp4upload, vidstream, etc.) with fetch/XHR hooks. Reports first m3u8/mp4 URL.</Text>
          <TextInput
            value={embedUrl}
            onChangeText={setEmbedUrl}
            placeholder="Paste embed URL (https://...)"
            placeholderTextColor={C.textMuted}
            style={ss.input}
            autoCapitalize="none"
            autoCorrect={false}
          />
          <Pressable
            style={({ pressed }) => [ss.btn, pressed && { opacity: 0.8 }, videoStatus === "running" && { opacity: 0.5 }]}
            onPress={runVideo}
            disabled={videoStatus === "running"}
          >
            {videoStatus === "running" ? <LogoLoader color={C.textOnAccent} /> : <Text style={ss.btnText}>Extract video URL</Text>}
          </Pressable>
          {videoMs !== null && <Text style={ss.meta}>{videoMs} ms · {videoStatus.toUpperCase()}</Text>}
          {!!videoResult && <Text style={[ss.result, videoStatus === "err" && { color: "#ff6b6b" }]}>{videoResult}</Text>}
        </View>
      </ScrollView>
    </View>
  );
}

const ss = StyleSheet.create({
  root: { flex: 1, backgroundColor: C.bg, paddingHorizontal: 16 },
  header: { flexDirection: "row", alignItems: "center", gap: 12, marginBottom: 16 },
  backBtn: {
    width: 48, height: 48, borderRadius: R.md,
    backgroundColor: C.surface, borderWidth: 1, borderColor: C.borderSoft,
    alignItems: "center", justifyContent: "center",
  },
  title: { color: C.text, fontSize: 22, lineHeight: 32, fontFamily: F.heading },
  body: { gap: 24, paddingBottom: 40 },
  card: {
    backgroundColor: C.surfaceContainer,
    borderRadius: R.lg, padding: 20, gap: 14,
  },
  cardTitle: { color: C.text, fontSize: 18, fontFamily: F.heading },
  cardSub: { color: C.textSecondary, fontSize: 14, lineHeight: 22 },
  input: {
    backgroundColor: C.bg, color: C.text, fontSize: 14,
    minHeight: 56, borderRadius: R.md, paddingHorizontal: 14, paddingVertical: 12,
    borderWidth: 1, borderColor: C.border,
  },
  btn: {
    backgroundColor: C.accent, borderRadius: R.md, minHeight: 52, justifyContent: "center", paddingVertical: 12,
    alignItems: "center", marginTop: 4,
  },
  btnText: { color: C.textOnAccent, fontSize: 14, fontWeight: "700" },
  meta: { color: C.textMuted, fontSize: 11, marginTop: 4 },
  result: {
    color: C.text, fontSize: 11, marginTop: 8, lineHeight: 16,
    fontFamily: "monospace",
  },
});
