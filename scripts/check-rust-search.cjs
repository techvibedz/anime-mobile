const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

function load(file, imports = {}) {
  const exports = {};
  const { outputText } = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  new Function("exports", "require", outputText)(exports, name => imports[name]);
  return exports;
}

async function main() {
  const bench = process.argv.includes("--bench");
  const dir = path.resolve("modules/pantoufa-search");
  const target = path.resolve(process.env.CARGO_TARGET_DIR || path.join(dir, "rust/target"));
  execFileSync("cargo", ["build", "--locked", "--features", "android", ...(bench ? ["--release"] : [])], {
    cwd: path.join(dir, "rust"), stdio: "inherit", env: { ...process.env, CARGO_TARGET_DIR: target },
  });
  const { normFuzzy, fuzzyScoreNormalized } = load("lib/fuzzy.ts");
  const { A3RB_CATALOG_SEED } = load("lib/scraper/a3rbCatalogSeed.ts");
  const titles = [...A3RB_CATALOG_SEED.split("\n"), "ناروتو", "أَنِمي ون بيس", "Re:Zero", "full metal", "école", ""].map(normFuzzy);
  const queries = ["", "a", "narto", "naruto shuppudin", "one piece", "jojo part 6",
    "fullmetal", "Re:Zero", "ناروتو", "انمي وَن بيس", "ecole", "hunter x hunter", "bleech"].map(normFuzzy);
  const java = process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, "bin/java") : "java";
  const javac = process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, "bin/javac") : "javac";
  const classes = path.join(target, "jni-tests");
  fs.mkdirSync(classes, { recursive: true });
  execFileSync(javac, ["-d", classes, path.join(dir, "tests/PantoufaSearchModule.java")], { stdio: "inherit" });
  const invoke = (input, ...args) => execFileSync(java, [
    "-Djava.library.path=" + path.join(target, bench ? "release" : "debug"),
    "-cp", classes, "expo.modules.pantoufasearch.PantoufaSearchModule", ...args], {
    input, maxBuffer: 16 * 1024 * 1024,
  });
  const run = (qs, rows, ...args) => invoke(qs.join("\n") + "\t" + rows.join("\n"), ...args);
  await require("./check-rust-html.cjs")(invoke, load, A3RB_CATALOG_SEED);
  const calls = [];
  const native = load("lib/nativeCatalog.ts", { expo: { requireOptionalNativeModule: () => ({
    available: true,
    extractHtmlV1(kind, input) {
      calls.push(kind);
      return invoke(kind + " " + Buffer.from(input).toString("base64"), "--html").toString();
    },
  }) } });
  const matching = load("lib/witanimeMatch.ts", {
    "./fuzzy": load("lib/fuzzy.ts"), "./nativeCatalog": native,
  });
  const names = ["ون بيس One Piece"];
  const cards = ["One Piece", "Another", "One Punch Man", "Bleach"].map((title, i) => ({ title, href: String(i) }));
  const season = () => 1;
  assert.equal(await matching.matchWitanimeBatch(names, cards, season),
    matching.matchWitanimeTitle(names, cards, season));
  const rec = load("lib/recommend.ts", { "./relations": {}, "./nativeCatalog": native });
  const item = (anilistId, rating, seasonYear) => ({ anilistId, rating, seasonYear });
  const batches = [[item(1, 4, 2010), item(2, 2, 2020), item(3, -1, 2018)], [item(2, 3, 2000)]];
  const options = { weights: [1, 0.5], excluded: i => i.anilistId === 3 };
  assert.deepEqual(await rec.rankFinalRecommendations(batches, options), rec.rankRecommendations(batches, options));
  const tag = '<img data-src="p.jpg" class="wp-manga-chapter-img">';
  assert.deepEqual(await native.nativeExtract("images", "<p>test</p>" + tag), [tag]);
  assert.deepEqual(calls, ["pairs", "recommendations", "images"]);
  console.log("Title matching, weighted ranking and manga extraction JNI checks passed");
  const data = run(queries, titles);
  assert.equal(data.length, queries.length * titles.length * 8);
  let engine;
  const { nativeCatalogScores } = load("lib/nativeCatalog.ts", { expo: { requireOptionalNativeModule: () => engine } });
  let offset = 0;
  for (const query of queries) {
    engine = { available: true, scoreBatchV1: (q, packed) => {
      assert.equal(q, query);
      assert.equal(packed, titles.join("\n"));
      return titles.map(() => { const score = data.readDoubleBE(offset); offset += 8; return score; });
    }};
    const scores = await nativeCatalogScores(query, titles, normFuzzy);
    titles.forEach((title, i) => assert.equal(scores[i], fuzzyScoreNormalized(query, title), query + " / " + title));
  }
  for (const result of [null, [], [NaN], [-1], [1.1], [0, 1]]) {
    engine = { available: true, scoreBatchV1: async () => result };
    assert.equal(await nativeCatalogScores("a", ["a"], normFuzzy), null);
  }
  for (engine of [null, { available: false }, { available: true, scoreBatchV1: async () => { throw Error(); } }]) {
    assert.equal(await nativeCatalogScores("a", ["a"], normFuzzy), null);
  }
  console.log(data.length / 8, "identical JNI and TypeScript scores. Fallback checks passed.");
  if (bench) {
    const rows = A3RB_CATALOG_SEED.split("\n").map(normFuzzy);
    const qs = ["naruto", "narto", "one piece", "jojo part 6", "rezero", "ناروتو"];
    const times = [];
    let checksum = 0;
    for (let i = -5; i < 30; i++) {
      const start = performance.now();
      for (const query of qs) for (const title of rows) checksum += fuzzyScoreNormalized(query, title);
      if (i >= 0) times.push((performance.now() - start) / qs.length);
    }
    times.sort((a, b) => a - b);
    const [rustMs, rustSum] = run(qs, rows, "--bench").toString().trim().split(" ").map(Number);
    assert.equal(checksum, rustSum);
    console.log("Desktop median ms/query (no Expo)", { node: (times[14] + times[15]) / 2, rustJNI: rustMs });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
