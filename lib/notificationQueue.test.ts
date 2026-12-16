import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { episodeFp, shouldRunEpisodeNotifier } from "./notificationQueue";

assert.equal(shouldRunEpisodeNotifier(null), false);
assert.equal(shouldRunEpisodeNotifier([]), false);
assert.equal(shouldRunEpisodeNotifier([{ episode_key: "anime#1" }]), true);

const notifier = readFileSync("supabase/functions/episode-notifier/index.ts", "utf8");
const notificationSchema = readFileSync("supabase/notifications.sql", "utf8");
assert.ok(
  notifier.indexOf('.from("episode_queue")') < notifier.indexOf("// 1. Tokens"),
  "episode-notifier must check queue work before downloading fan-out data",
);
assert.match(notifier, /\.is\("processed_at", null\)/);
assert.match(notifier, /\.update\(\{ processed_at: new Date\(\)\.toISOString\(\) \}\)/);
assert.match(notificationSchema, /add column if not exists processed_at timestamptz/);

// Cross-source identity: every variant of one show collapses to one key.
const same = (keys: string[]) => {
  const fps = new Set(keys.map(episodeFp));
  assert.equal(fps.size, 1, `expected one fingerprint for ${keys.join(", ")}, got ${[...fps].join(", ")}`);
  assert.ok([...fps][0].startsWith("fp:"));
};
same(["anime/hotel-inhumans-season-2", "animee4up/anime/hotel-inhumans-2nd-season", "https://witanime.site/anime/hotel-inhumans-season-2", "https://animee4up.com/anime/hotel-inhumans-2nd-season/", "titles/hotel-inhumans-2nd-season"]);
same(["anime/meitantei-conan", "https://animee4up.com/anime/detective-conan/"]);
same(["anime/chitose-kun-wa-ramune-bin-no-naka-2nd-cour", "q9k3a2g/anime/chitose-kun-wa-ramune-bin-no-naka-part-2"]);
same(["anime/battle-spirits-re-zekkai-no-ku", "animee4up/anime/battle-spirits-re-zekkai-no-kuu"]);
same(["anime/keroro-gunsou%e2%98%86", "titles/keroro-gunsou"]);
same(["anime/magical-explorer", "titles/magicalexplorer"]);
same(["anime/tantei-wa-mou-shindeiru-season2", "ki74ik2/anime/tantei-wa-mou-shindeiru-season-2"]);
same(["anime/black-clover-2nd-season", "animee4up/anime/%d8%a7%d9%86%d9%85%d9%8a-black-clover-2nd-season"]);
// Different seasons / shows must stay apart.
assert.notEqual(episodeFp("anime/hotel-inhumans"), episodeFp("anime/hotel-inhumans-season-2"));
assert.notEqual(episodeFp("anime/kusuriya-no-hitorigoto-2nd-season"), episodeFp("anime/kusuriya-no-hitorigoto-3rd-season"));
assert.equal(episodeFp(""), "");

// The edge function must carry a byte-identical copy of the fingerprint
// (and the alias table), since it can't import app code.
const body = (src: string, name: string) => {
  const i = src.indexOf(`function ${name}(`);
  assert.ok(i >= 0, `${name} missing`);
  const lines = src.slice(i).split(/\r?\n/);
  const end = lines.findIndex((l) => l === "}");
  return lines.slice(1, end).map((l) => l.replace(/\s*\/\/.*$/, "").trim()).filter(Boolean).join("\n");
};
const lib = readFileSync("lib/notificationQueue.ts", "utf8");
assert.equal(body(notifier, "episodeFp"), body(lib, "episodeFp"), "episodeFp drifted between app and edge function");
assert.match(notifier, /detectiveconan: "meitanteiconan"/);
assert.match(notificationSchema, /create or replace function public\.episode_fp/);

console.log("notification queue tests passed");
