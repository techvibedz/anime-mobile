package expo.modules.pantoufasearch;

import java.io.DataOutputStream;
import java.nio.charset.StandardCharsets;

// Exercise the production JNI symbol and data types on a host JDK.
class PantoufaSearchModule {
  private native double[] scoreNative(String query, String titles);
  private native String extractNative(String kind, String html);

  public static void main(String[] args) throws Exception {
    System.loadLibrary("pantoufa_search");
    var engine = new PantoufaSearchModule();
    if (args.length > 0 && args[0].equals("--html")) {
      var reader = new java.io.BufferedReader(new java.io.InputStreamReader(System.in, StandardCharsets.UTF_8));
      String line;
      while ((line = reader.readLine()) != null) {
        var parts = line.split(" ", 2);
        var html = new String(java.util.Base64.getDecoder().decode(parts[1]), StandardCharsets.UTF_8);
        var json = engine.extractNative(parts[0], html);
        System.out.write(json.getBytes(StandardCharsets.UTF_8));
        System.out.write(10);
      }
      System.out.flush();
      return;
    }
    var input = new String(System.in.readAllBytes(), StandardCharsets.UTF_8).split("\t", 2);
    var queries = input[0].split("\n", -1);
    if (args.length > 0 && args[0].equals("--bench")) {
      var times = new double[30];
      double checksum = 0;
      for (int i = -5; i < times.length; i++) {
        long start = System.nanoTime();
        for (String query : queries) {
          for (double score : engine.scoreNative(query, input[1])) checksum += score;
        }
        if (i >= 0) times[i] = (System.nanoTime() - start) / 1e6 / queries.length;
      }
      java.util.Arrays.sort(times);
      System.out.println((times[14] + times[15]) / 2 + " " + checksum);
      return;
    }
    var output = new DataOutputStream(System.out);
    for (String query : queries) {
      for (double score : engine.scoreNative(query, input[1])) output.writeDouble(score);
    }
    output.flush();
  }
}
