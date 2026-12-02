import { useEffect } from "react";
import { Alert } from "react-native";
import { getBypass, initBypass } from "../lib/net/bypass";
import { t } from "../lib/i18n";

// Headless: mounts the bypass controller and answers its prompt with a native
// dialog. Renders nothing; the prompt only ever fires after a confirmed ban.
export function BypassPrompt() {
  useEffect(() => {
    const cleanup = initBypass();
    const b = getBypass();
    // Explain a failure only when the user just chose to enable the bypass —
    // never surface errors for something they didn't ask for.
    let userJustAllowed = false;
    const off = b.subscribe((e) => {
      if (e.type === "prompt") {
        Alert.alert(
          t.bypassPromptTitle,
          t.bypassPromptBody,
          [
            { text: t.bypassNever, style: "destructive", onPress: () => { void b.respondToPrompt("never"); } },
            { text: t.bypassLater, style: "cancel", onPress: () => { void b.respondToPrompt("later"); } },
            { text: t.bypassAllow, onPress: () => { userJustAllowed = true; void b.respondToPrompt("allow"); } },
          ],
          { cancelable: true, onDismiss: () => { void b.respondToPrompt("later"); } },
        );
      } else if (e.state === "on") {
        userJustAllowed = false;
      } else if (e.state === "failed" && userJustAllowed) {
        userJustAllowed = false;
        Alert.alert(t.bypassFailedTitle, t.bypassFailed(e.reason ?? "error"));
      }
    });
    return () => { off(); cleanup(); };
  }, []);
  return null;
}
