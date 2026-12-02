package expo.modules.pantoufatunnel

import android.app.Activity
import android.net.VpnService
import com.wireguard.android.backend.GoBackend
import com.wireguard.android.backend.Tunnel
import com.wireguard.config.Config
import com.wireguard.config.InetNetwork
import com.wireguard.config.Interface
import com.wireguard.config.Peer
import com.wireguard.crypto.Key
import com.wireguard.crypto.KeyPair
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record

private const val CONSENT_REQUEST = 0x7A11

// Tunnel names must match [a-zA-Z0-9_=+.-]{1,15}.
private class PantoufaTunnel : Tunnel {
  @Volatile var state: Tunnel.State = Tunnel.State.DOWN
  override fun getName() = "pantoufa"
  override fun onStateChange(newState: Tunnel.State) { state = newState }
}

class TunnelUpConfig : Record {
  @Field val privateKey: String = ""
  @Field val addressV4: String = ""
  @Field val addressV6: String? = null
  @Field val peerPublicKey: String = ""
  @Field val endpoint: String = ""
  @Field val allowedIps: List<String> = emptyList()
}

class PantoufaTunnelModule : Module() {
  private val tunnel = PantoufaTunnel()
  private var backend: GoBackend? = null
  private var peerKey: Key? = null
  private var pendingConsent: Promise? = null

  private fun backend(): GoBackend {
    val ctx = appContext.reactContext ?: throw Exceptions.ReactContextLost()
    return backend ?: GoBackend(ctx.applicationContext).also { backend = it }
  }

  override fun definition() = ModuleDefinition {
    Name("PantoufaTunnel")

    Function("generateKeyPair") {
      val kp = KeyPair()
      mapOf("publicKey" to kp.publicKey.toBase64(), "privateKey" to kp.privateKey.toBase64())
    }

    // VpnService.prepare returns null once the user has consented (and no other
    // VPN app has since taken over), so after the first grant this resolves
    // instantly with no UI.
    AsyncFunction("prepare") { promise: Promise ->
      val ctx = appContext.reactContext ?: throw Exceptions.ReactContextLost()
      val intent = VpnService.prepare(ctx)
      if (intent == null) {
        promise.resolve(true)
        return@AsyncFunction
      }
      // Nothing on screen to host the system dialog (app backgrounded). Not a
      // refusal — JS retries at the next foreground request.
      val activity = appContext.currentActivity
      if (activity == null) {
        promise.reject("NO_ACTIVITY", "No foreground activity to show VPN consent", null)
        return@AsyncFunction
      }
      pendingConsent?.resolve(false)
      pendingConsent = promise
      activity.startActivityForResult(intent, CONSENT_REQUEST)
    }.runOnQueue(Queues.MAIN)

    OnActivityResult { _, payload ->
      if (payload.requestCode == CONSENT_REQUEST) {
        pendingConsent?.resolve(payload.resultCode == Activity.RESULT_OK)
        pendingConsent = null
      }
    }

    // Split tunnel on two axes: only this app's traffic enters the VPN
    // (includeApplication), and of that only the given CIDRs are routed —
    // every other destination keeps using the normal network.
    AsyncFunction("up") { cfg: TunnelUpConfig ->
      val ctx = appContext.reactContext ?: throw Exceptions.ReactContextLost()
      require(cfg.allowedIps.isNotEmpty()) { "no routes" }
      val iface = Interface.Builder()
        .parsePrivateKey(cfg.privateKey)
        .addAddress(InetNetwork.parse("${cfg.addressV4}/32"))
        .apply { cfg.addressV6?.takeIf { it.isNotBlank() }?.let { addAddress(InetNetwork.parse("$it/128")) } }
        .includeApplication(ctx.packageName)
        .setMtu(1280)
        .build()
      val peer = Peer.Builder()
        .parsePublicKey(cfg.peerPublicKey)
        .parseEndpoint(cfg.endpoint)
        .setPersistentKeepalive(25)
        .apply { cfg.allowedIps.forEach { addAllowedIp(InetNetwork.parse(it)) } }
        .build()
      val config = Config.Builder().setInterface(iface).addPeer(peer).build()
      peerKey = Key.fromBase64(cfg.peerPublicKey)
      backend().setState(tunnel, Tunnel.State.UP, config) == Tunnel.State.UP
    }

    AsyncFunction("down") {
      val b = backend ?: return@AsyncFunction true
      b.setState(tunnel, Tunnel.State.DOWN, null) == Tunnel.State.DOWN
    }

    Function("state") { tunnel.state.name }

    AsyncFunction("stats") {
      val b = backend ?: return@AsyncFunction null
      if (tunnel.state != Tunnel.State.UP) return@AsyncFunction null
      val s = b.getStatistics(tunnel)
      val handshake = peerKey?.let { s.peer(it)?.latestHandshakeEpochMillis() } ?: 0L
      mapOf(
        "rxBytes" to s.totalRx().toDouble(),
        "txBytes" to s.totalTx().toDouble(),
        "lastHandshakeMs" to handshake.toDouble(),
      )
    }
  }
}
