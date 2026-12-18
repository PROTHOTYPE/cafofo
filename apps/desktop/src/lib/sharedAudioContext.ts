/**
 * Unified 48 kHz AudioContext shared across:
 * - LiveKit remote voice & screen-share GainNode mixer (0-200%)
 * - Native Rust AudioBridge AudioWorklets (mic + WASAPI loopback)
 * - UI sound effects (with automatic idle suspend when no voice/music is active)
 * - MusicAudioEngine boost graph (>100%)
 *
 * Consolidating from 3 separate AudioContexts down to 1 saves 2 permanent WASAPI
 * render threads and ~20-40 MB of WebView2 RAM, while enabling unified `setSinkId()`
 * output device switching across the entire app.
 */

type SinkAwareAudioContext = AudioContext & {
  sinkId?: string;
  setSinkId?: (sinkId: string) => Promise<void>;
};

let sharedCtx: SinkAwareAudioContext | null = null;
let gestureUnlockBound = false;
let activeConsumers = 0;
let idleSuspendTimer: ReturnType<typeof setTimeout> | null = null;
let currentOutputSinkId = "";
let pcmWorkletLoadedForCtx: AudioContext | null = null;
let pcmWorkletLoadPromise: Promise<void> | null = null;

const sinkListeners = new Set<(sinkId: string) => void>();

export function getSharedAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const Ctx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext;
  if (!Ctx) return null;

  if (!sharedCtx || sharedCtx.state === "closed") {
    sharedCtx = new Ctx({
      sampleRate: 48_000,
      latencyHint: "interactive",
    }) as SinkAwareAudioContext;
    pcmWorkletLoadedForCtx = null;
    pcmWorkletLoadPromise = null;
    if (currentOutputSinkId && typeof sharedCtx.setSinkId === "function") {
      void sharedCtx.setSinkId(currentOutputSinkId).catch(() => {});
    }
  }

  if (!gestureUnlockBound) {
    gestureUnlockBound = true;
    const resumeOnGesture = () => {
      if (sharedCtx && sharedCtx.state === "suspended" && activeConsumers > 0) {
        void sharedCtx.resume().catch(() => {});
      }
    };
    window.addEventListener("pointerdown", resumeOnGesture, { passive: true });
    window.addEventListener("keydown", resumeOnGesture, { passive: true });
  }

  return sharedCtx;
}

export function resumeSharedAudioContext(): Promise<void> {
  const ctx = getSharedAudioContext();
  if (!ctx) return Promise.resolve();
  if (idleSuspendTimer) {
    clearTimeout(idleSuspendTimer);
    idleSuspendTimer = null;
  }
  if (ctx.state === "suspended") {
    return ctx.resume().catch(() => {});
  }
  return Promise.resolve();
}

export function retainSharedAudioContext(): AudioContext | null {
  activeConsumers += 1;
  if (idleSuspendTimer) {
    clearTimeout(idleSuspendTimer);
    idleSuspendTimer = null;
  }
  const ctx = getSharedAudioContext();
  if (ctx && ctx.state === "suspended") {
    void ctx.resume().catch(() => {});
  }
  return ctx;
}

export function releaseSharedAudioContext(): void {
  activeConsumers = Math.max(0, activeConsumers - 1);
  scheduleIdleSuspendIfUnused();
}

export function scheduleIdleSuspendIfUnused(delayMs = 4_000): void {
  if (activeConsumers > 0) return;
  if (idleSuspendTimer) {
    clearTimeout(idleSuspendTimer);
  }
  idleSuspendTimer = setTimeout(() => {
    idleSuspendTimer = null;
    if (activeConsumers === 0 && sharedCtx && sharedCtx.state === "running") {
      void sharedCtx.suspend().catch(() => {});
    }
  }, delayMs);
}

export async function ensureCafofoPcmWorkletLoaded(
  ctx: AudioContext,
): Promise<void> {
  if (pcmWorkletLoadedForCtx === ctx) return;
  if (pcmWorkletLoadPromise && pcmWorkletLoadedForCtx === null) {
    return pcmWorkletLoadPromise;
  }
  pcmWorkletLoadPromise = ctx.audioWorklet
    .addModule("/cafofo-pcm-worklet.js")
    .then(() => {
      pcmWorkletLoadedForCtx = ctx;
    })
    .finally(() => {
      pcmWorkletLoadPromise = null;
    });
  return pcmWorkletLoadPromise;
}

export function supportsAudioOutputSelection(): boolean {
  if (typeof window === "undefined") return false;
  const audioProto = HTMLMediaElement.prototype as HTMLMediaElement & {
    setSinkId?: (id: string) => Promise<void>;
  };
  return typeof audioProto.setSinkId === "function";
}

export function getCurrentAudioOutputSinkId(): string {
  return currentOutputSinkId;
}

export async function setSharedAudioOutputSink(sinkId: string | null): Promise<void> {
  const normalized = sinkId?.trim() || "";
  currentOutputSinkId = normalized;
  if (sharedCtx && typeof sharedCtx.setSinkId === "function") {
    await sharedCtx.setSinkId(normalized).catch(() => {});
  }
  for (const listener of sinkListeners) {
    try {
      listener(normalized);
    } catch {
      // ignore
    }
  }
}

export function subscribeAudioOutputSink(
  listener: (sinkId: string) => void,
): () => void {
  sinkListeners.add(listener);
  return () => {
    sinkListeners.delete(listener);
  };
}

export async function listBrowserAudioOutputs(): Promise<
  Array<{ id: string; name: string }>
> {
  if (
    typeof navigator === "undefined" ||
    !navigator.mediaDevices?.enumerateDevices
  ) {
    return [];
  }
  const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
  return devices
    .filter((d) => d.kind === "audiooutput" && d.deviceId)
    .map((d, index) => ({
      id: d.deviceId,
      name: d.label || `Saída de Áudio ${index + 1}`,
    }));
}
