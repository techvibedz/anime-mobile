# GoBackend calls into libwg-go.so via JNI and the Go side calls back by name.
-keep class com.wireguard.** { *; }
-dontwarn com.wireguard.**
