import { useEffect, useLayoutEffect, useState } from "react";
import { embeddedBrowserName, microphonePermission } from "./voice/microphone-access.js";

type WorkspaceTheme = "light" | "dark";
type MicrophonePolicy = { allowsFeature(feature: string): boolean };

function themeOf(value: unknown): WorkspaceTheme | null {
  return value === "dark" || value === "light" ? value : null;
}

export function workspacePresentation(search: string, framed: boolean, microphoneAvailable: boolean) {
  const options = new URLSearchParams(search);
  const embedded = framed && options.get("workspace") === "mcp";
  return {
    embedded,
    theme: embedded ? themeOf(options.get("theme")) : null,
    voice: !embedded || (microphoneAvailable && options.get("voice") !== "off"),
  };
}

export function useWorkspacePresentation() {
  const framed = window.parent !== window;
  const [presentation] = useState(() => {
    const doc = document as Document & { permissionsPolicy?: MicrophonePolicy; featurePolicy?: MicrophonePolicy };
    const policy = doc.permissionsPolicy ?? doc.featurePolicy;
    const available = typeof navigator.mediaDevices?.getUserMedia === "function" &&
      (policy?.allowsFeature("microphone") ?? true) && !embeddedBrowserName(navigator.userAgent);
    return workspacePresentation(window.location.search, framed, available);
  });
  const [theme, setTheme] = useState(presentation.theme);
  const [voice, setVoice] = useState(presentation.voice);
  useLayoutEffect(() => {
    if (!theme) return;
    document.documentElement.dataset.workspaceTheme = theme;
    return () => { delete document.documentElement.dataset.workspaceTheme; };
  }, [theme]);
  useEffect(() => {
    if (!presentation.embedded) return;
    let active = true;
    let permission: PermissionStatus | null = null;
    const notifyDenied = () => window.parent.postMessage({ type: "curb-workspace-voice-unavailable" }, "*");
    const updateVoice = () => {
      if (permission?.state !== "denied") return;
      setVoice(false);
      notifyDenied();
    };
    const updateTheme = (event: MessageEvent) => {
      if (event.source !== window.parent || event.data?.type !== "curb-workspace-theme") return;
      const theme = themeOf(event.data.theme);
      if (theme) setTheme(theme);
    };
    window.addEventListener("message", updateTheme);
    if (presentation.voice) {
      void microphonePermission().then((status) => {
        if (!active || !status) return;
        permission = status;
        permission.addEventListener("change", updateVoice);
        updateVoice();
      });
    } else {
      notifyDenied();
    }
    return () => {
      active = false;
      permission?.removeEventListener("change", updateVoice);
      window.removeEventListener("message", updateTheme);
    };
  }, [presentation.embedded, presentation.voice]);
  return { embeddedWorkspace: presentation.embedded, voiceAvailable: voice };
}
