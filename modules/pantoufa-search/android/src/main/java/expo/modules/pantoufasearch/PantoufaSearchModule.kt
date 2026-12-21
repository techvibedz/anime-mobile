package expo.modules.pantoufasearch

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class PantoufaSearchModule : Module() {
  private val available by lazy {
    try {
      System.loadLibrary("pantoufa_search")
      true
    } catch (_: UnsatisfiedLinkError) {
      false
    }
  }

  private external fun scoreNative(query: String, titles: String): DoubleArray?
  private external fun extractNative(kind: String, html: String): String?

  override fun definition() = ModuleDefinition {
    Name("PantoufaSearch")
    Constant("available") { available }
    AsyncFunction("extractHtmlV1") { kind: String, html: String ->
      if (available) extractNative(kind, html) else null
    }
    AsyncFunction("scoreBatchV1") { query: String, titles: String ->
      try {
        if (available) scoreNative(query, titles)?.toList() else null
      } catch (_: UnsatisfiedLinkError) {
        null
      }
    }
  }
}
