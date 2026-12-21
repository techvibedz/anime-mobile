# Android catalog scoring and HTML extraction

Rust scores normalized Anime3rb titles in batches. TypeScript owns
the catalog, normalization, 0.62 cutoff, season adjustment, stable ordering and
result limits.

The asynchronous `extractHtmlV1` method parses static pages on device. Each
call receives a parser name and page text and returns JSON in document order.

| Parser | Captures |
| --- | --- |
| wit | Modern and legacy Witanime cards, including type badges |
| up4 | Anime4up cards with image, type and status |
| episodes | Anime4up grid links and title attributes before pagination |
| a3rbEpisodes | Anime3rb plain and escaped episode links |
| slugs | Anime3rb title sitemap entries, including partial downloads |

TypeScript retains entity decoding, URL resolution, deduplication, episode
numbering and source-specific filtering. It uses the existing regex parsers
for unavailable modules, failed calls, empty or malformed results and inputs
over 4,194,304 UTF-16 code units. Other parsers, including JavaScript running
inside WebViews, remain unchanged.

## Verify from the repository root

With a stable Rust toolchain, JDK 17+ and the app dependencies installed, run

```sh
cargo test --locked --features android --manifest-path modules/pantoufa-search/rust/Cargo.toml
node scripts/check-rust-search.cjs
node scripts/check-rust-search.cjs --bench
node scripts/check-anime-search.cjs
```

The Java harness uses the same JNI class name and signatures as the Kotlin
module. It compares host Rust scores and parsing results with TypeScript.
It does not exercise Expo serialization, Android packaging or the UI.

## Build a pilot APK

Use a machine with the Android SDK and NDK, JDK and Cargo on PATH. Set
ANDROID_HOME and point ANDROID_NDK_HOME to the installed project NDK.
For the two ARM architectures in the local project, run in PowerShell

```powershell
rustup target add aarch64-linux-android armv7-linux-androideabi
cargo install cargo-ndk --locked
$env:PANTOUFA_RUST_SEARCH = '1'
.\android\gradlew.bat -p android :app:assembleDebug -PreactNativeArchitectures=arm64-v8a,armeabi-v7a
```

If android is absent, generate it with the project's Expo prebuild first.
For x86 emulators install the corresponding Rust target and select the matching ABI.
The normal build leaves PANTOUFA_RUST_SEARCH unset. Older APKs, missing
libraries, rejected calls and invalid batches use the existing JS scorer.
Changing the Rust library requires a native rebuild.

For a standalone two-ABI release build, run
`java scripts/CheckRustApk.java android/app/build/outputs/apk/release/app-release.apk`
to check both JNI exports, the Android module and the JS bundle. When using
ARM translation on the Android 14 x86_64 emulator, pass
`-Pexpo.useLegacyPackaging=true` to Gradle so Android extracts the libraries.
On a phone verify that nativeCatalogScores returns an array, then compare
identical cached searches on both builds. Include bridge time, UI frame
drops and repeated query latency. Check Arabic, typos, duplicate titles and
season ordering. Keep the pilot opt-in until those checks pass.

## Production Android builds

The production profile requires both precompiled ARM libraries. The release
workflow uses cargo-ndk to generate them before EAS uploads the archive. To
prepare a clean release checkout locally, from modules/pantoufa-search/rust run

```sh
cargo ndk -t arm64-v8a -t armeabi-v7a -o ../android/src/main/jniLibs build --locked --release --features android
```

Keep these outputs out of Git. Use a separate checkout for the pilot build
flag so Gradle never packages the same ABI from two different directories.
Verify the new APK signature against the prior published APK and test an
in-place upgrade. Publish the APK asset and verify its download before
advancing version.json on master.

The Rust library also handles normalized title pairs, final weighted
recommendation scores and image-tag extraction for Asq and Mangalik.
The app retains the season and ambiguity rules, filters watched items and
resolves chapter images using the same source-specific logic as before.
