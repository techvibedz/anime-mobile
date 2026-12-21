import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.zip.ZipFile;

// Run with java scripts/CheckRustApk.java path/to/app-release.apk
class CheckRustApk {
  static void require(boolean ok, String message) {
    if (!ok) throw new IllegalStateException(message);
  }

  static void checkAbi(ZipFile apk, String abi, int machine) throws Exception {
    var lib = apk.getEntry("lib/" + abi + "/libpantoufa_search.so");
    require(lib != null, "Missing Rust library for " + abi);
    try (var stream = apk.getInputStream(lib)) {
      var bytes = stream.readAllBytes();
      var elf = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN);
      require(elf.getInt(0) == 0x464c457f && elf.getShort(18) == machine, "Wrong ELF for " + abi);
      var strings = new String(bytes, StandardCharsets.ISO_8859_1);
      require(strings.contains("Java_expo_modules_pantoufasearch_PantoufaSearchModule_scoreNative\0"),
          "Missing JNI entry point for " + abi);
      require(strings.contains("Java_expo_modules_pantoufasearch_PantoufaSearchModule_extractNative\0"),
          "Missing HTML parser for " + abi);
      System.out.println(abi + " Rust JNI library present");
    }
  }

  public static void main(String[] args) throws Exception {
    try (var apk = new ZipFile(args[0])) {
      checkAbi(apk, "arm64-v8a", 183);
      checkAbi(apk, "armeabi-v7a", 40);
      boolean module = false;
      for (var entry : apk.stream().filter(e -> e.getName().matches("classes[0-9]*\\.dex")).toList()) {
        try (var input = apk.getInputStream(entry)) {
          var dex = new String(input.readAllBytes(), StandardCharsets.ISO_8859_1);
          module |= dex.contains("Lexpo/modules/pantoufasearch/PantoufaSearchModule;")
              && dex.contains("scoreBatchV1") && dex.contains("extractHtmlV1");
        }
      }
      require(module, "Missing Android search module in DEX");
      var bundle = apk.getEntry("assets/index.android.bundle");
      require(bundle != null, "Missing embedded JS bundle");
      try (var input = apk.getInputStream(bundle)) {
        var js = new String(input.readAllBytes(), StandardCharsets.ISO_8859_1);
        require(js.contains("PantoufaSearch") && js.contains("scoreBatchV1") && js.contains("extractHtmlV1"), "Missing JS caller");
      }
      System.out.println("Android module and bundled search caller present");
    }
  }
}
