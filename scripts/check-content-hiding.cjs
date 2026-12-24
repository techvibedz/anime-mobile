const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");

function load(name, imports = {}) {
  const js = ts.transpileModule(fs.readFileSync("lib/" + name + ".ts","utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  const out = {};
  Function("exports", "require", js)(out, id => {
    assert.ok(id in imports, id);
    return imports[id];
  });
  return out;
}
const identity = load("contentIdentity", { "./relations": load("relations") });
const disk = new Map();
const storage = {
  async getItem(k) { return disk.get(k) ?? null; },
  async setItem(k, v) { disk.set(k, v); },
  async removeItem(k) { disk.delete(k); },
  async multiGet(keys) { return keys.map(k => [k, disk.get(k)]); },
};
let account = "a", auth, offline = false;
const rows = new Map();
const db = {
  auth: { onAuthStateChange(fn) { auth = fn; } },
  from(table) {
    if (offline) throw Error("offline");
    const where = {};
    return {
      select() { return this; }, order() { return this; }, limit() { return { data: [] }; },
      delete() { return this; },
      eq(k,v) {
        where[k] = v;
        if(k === "title_key") rows.delete(where.user_id + ":" + v);
        return this;
      },
      range(a,b) { return {data:[...rows.values()].filter(r => r.user_id === where.user_id).slice(a,b+1)}; },
      upsert(row) { assert.equal(row.user_id, account); rows.set(row.user_id + ":" + row.title_key, row); return {}; },
    };
  },
};
async function restart() {
  const mod = load("contentFilter", {
    react: {}, "@react-native-async-storage/async-storage": storage,
    "./contentIdentity": identity, "./history": { animeTitleKey: s => s.toLowerCase() },
    "./newsSafety": {}, "./supabase": { supabase: db, isSupabaseConfigured: true, readStoredSession: async () => ({user:{id: account}}) },
  });
  await mod.initContentFilter();
  await mod.refreshRemote(true);
  return mod;
}
(async () => {
  disk.set("@content_hidden_personal_v1", JSON.stringify([{key:"legacy",title:"أنمي نَارُوتُو مترجم"}]));
  let c = await restart();
  assert.equal(c.personalKey({title:"ناروتو الحلقة ١٢"}),"legacy");
  const anime = {title:"Shingeki no Kyojin (Attack on Titan)",anilistId:16498};
  await c.hideContentForMe(anime);
  await c.hideContentForMe({ title: "ماروكو الصغيرة (سبيستون)" });
  assert.ok(c.isSuppressed({ title: "ماروكو الصغيرة" }));
  assert.ok(!c.isSuppressed({ title: "آخر (سبيستون)" }));
  await c.hideContentForMe({title:"هجوم العمالقة",href:"https://example.org/anime/another-name/"});
  await c.hideContentForMe({title:"Bleach 2nd Season"});
  await c.hideContentForMe({title:"الكيميائي",href:"https://anime3rb.com/titles/124/fullmetal-alchemist/"});
  assert.ok(c.isSuppressed({title:"Fullmetal Alchemist"}));
  await c.hideContentForMe(c.mangaTarget({title:"اختبار",id:"example-series"}));
  assert.ok(c.isSuppressed(c.mangaTarget({title:"Example Series",id:"other-id"})));
  await c.hideContentForMe({title:"Café",kind:"manga"});
  await c.hideContentForMe({title:"Headline",kind:"news",id:10});
  await c.refreshRemote(true);
  c = await restart();
  for (const title of ["Shingeki no Kyojin", "Attack on Titan مدبلج", "Another Name", "Bleach الموسم الثاني", "Bleach S02"]) assert.ok(c.isSuppressed({title}), title);
  assert.ok(c.isSuppressed({title:"別名",anilistId:16498}));
  assert.ok(c.isSuppressed(c.animeTarget({title:"episode",animeTitle:"Attack on Titan"})));
  assert.ok(!c.isSuppressed({title:"Bleach"}));
  assert.ok(!c.isSuppressed({title:"Cafe"}));
  assert.ok(c.isSuppressed({title:"مانجا Cafe الفصل 4",kind:"manga"}));
  assert.ok(c.isSuppressed({title:"Renamed",kind:"news",id:10}));
  assert.ok(!c.isSuppressed({title:"Headline",kind:"news",id:11}));
  offline = true;
  await c.unhideAnimeForMe(c.personalKey({title:"Attack on Titan"}));
  await c.hideContentForMe({title:"Offline title"});
  c = await restart();
  assert.ok(!c.isSuppressed(anime));
  assert.ok(c.isSuppressed({title:"Offline title"}));
  offline = false;
  await c.refreshRemote(true);
  account = "b"; auth("SIGNED_IN",{user:{id:account}});
  await c.refreshRemote(true);
  assert.ok(!c.isSuppressed({title:"Offline title"}));
  await c.hideContentForMe({title:"Other account"});
  await c.refreshRemote(true);
  account = "a"; auth("SIGNED_IN",{user:{id:account}});
  await c.refreshRemote(true);
  assert.ok(!c.isSuppressed({title:"Other account"}));
  assert.ok(!c.isSuppressed(anime));
  assert.ok(c.isSuppressed({title:"Offline title"}));
  console.log("Content hiding: aliases, episodes, seasons, migration, news, manga, restart, offline undo and accounts passed");
})().catch(e=>{console.error(e);process.exitCode=1});
