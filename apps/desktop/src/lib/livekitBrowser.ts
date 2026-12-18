import { useSyncExternalStore } from "react";
import {
  SCREEN_SHARE_PRESETS,
  useVoiceStore,
  type NoiseSuppressionMode,
  type ScreenAudioMode,
  type ScreenSharePresetId,
  type VoiceTransportAdapter,
} from "@cafofo/core-logic";
import {
  AudioPresets,
  ConnectionQuality,
  ConnectionState,
  createLocalAudioTrack,
  LocalAudioTrack,
  LocalVideoTrack,
  RemoteAudioTrack,
  RemoteParticipant,
  RemoteTrack,
  RemoteTrackPublication,
  RemoteVideoTrack,
  Room,
  RoomEvent,
  Track,
  VideoQuality,
} from "livekit-client";
import {
  openNativeAudioBridgeStream,
  type NativeAudioStreamHandle,
} from "./nativeAudioBridge";
import {
  getCurrentAudioOutputSinkId,
  getSharedAudioContext,
  releaseSharedAudioContext,
  retainSharedAudioContext,
  setSharedAudioOutputSink,
  subscribeAudioOutputSink,
} from "./sharedAudioContext";
import {
  isTauriRuntime,
  listenPttStateChanged,
  setPushToTalkConfig,
  startNativeMic,
  startWasapiLoopback,
  stopNativeMic,
  stopWasapiLoopback,
  updateNativeMicControls,
  type LoopbackMode,
} from "./tauri";

export type VoiceConnectionQuality =
  | "excellent"
  | "good"
  | "poor"
  | "lost"
  | "unknown";

export interface VoiceConnectionStats {
  rttMs: number | null;
  packetLossPct: number | null;
  audioCodec: string | null;
}

export interface BrowserMediaSnapshot {
  connected: boolean;
  remoteVideoByUser: Record<string, RemoteVideoTrack>;
  remoteParticipantIds: string[];
  localScreenVideoTrack: LocalVideoTrack | null;
  audioPlaybackBlocked: boolean;
  micNotice: string | null;
  rmsLevel: number;
  webRnnoiseActive: boolean;
  nativeRnnoiseActive: boolean;
  pttActive: boolean;
  micTesting: boolean;
  loopbackMode: LoopbackMode | null;
  connectionQuality: VoiceConnectionQuality;
  remoteVideoPaused: boolean;
}

type SinkAwareAudioElement = HTMLAudioElement & {
  setSinkId?: (sinkId: string) => Promise<void>;
};

interface AttachedAudioEntry {
  trackSid: string;
  participantIdentity: string;
  isScreenAudio: boolean;
  track: RemoteAudioTrack;
  element: SinkAwareAudioElement;
  sourceNode: MediaStreamAudioSourceNode | null;
  gainNode: GainNode | null;
  usingWebAudio: boolean;
  retainedAudioCtx: boolean;
}

const HIGH_QUALITY_VOICE_PRESET = {
  maxBitrate: 64_000,
};

let activeRoom: Room | null = null;
let activeRoomName: string | null = null;
let localMicTrack: LocalAudioTrack | null = null;
let nativeMicHandle: NativeAudioStreamHandle | null = null;
let localScreenVideoTrack: LocalVideoTrack | null = null;
let localScreenAudioTrack: LocalAudioTrack | null = null;
let nativeLoopbackHandle: NativeAudioStreamHandle | null = null;
let hiddenAudioHost: HTMLDivElement | null = null;
let joinSessionSeq = 0;
let micPublishSeq = 0;

let lastRequestedMicOpts: {
  deviceId?: string | null;
  label?: string | null;
  noiseSuppressionMode: NoiseSuppressionMode;
  vadGateThreshold: number;
  inputGain: number;
} | null = null;

// Standalone mic test resources (used when testing outside a voice call or in WebRTC/Off mode)
let standaloneTestHandle: NativeAudioStreamHandle | null = null;
let standaloneWebTestStream: MediaStream | null = null;
let standaloneWebTestSource: MediaStreamAudioSourceNode | null = null;
let standaloneWebTestGain: GainNode | null = null;
let standaloneWebTestAnalyser: AnalyserNode | null = null;
let standaloneWebTestTimer: ReturnType<typeof setInterval> | null = null;
let standaloneWebTestRetained = false;

const attachedAudio = new Map<string, AttachedAudioEntry>();
const remoteVideos = new Map<string, RemoteVideoTrack>();
const remoteVideoPauseReasons = new Set<string>();

let browserMuted = false;
let browserDeafened = false;
let browserNoiseMode: NoiseSuppressionMode = "native_rnnoise";
let browserVadThreshold = 0.35;
let browserInputGain = 1.0;
let browserPttKey: number | null = null;
let browserPttPressed = false;
let currentUserVolumes: Record<string, number> = {};
let currentScreenVolumes: Record<string, number> = {};
let pttListenerBound = false;
let sinkListenerBound = false;
let audioBridgeMetricsVisible = true;

let snapshot: BrowserMediaSnapshot = {
  connected: false,
  remoteVideoByUser: {},
  remoteParticipantIds: [],
  localScreenVideoTrack: null,
  audioPlaybackBlocked: false,
  micNotice: null,
  rmsLevel: 0,
  webRnnoiseActive: false,
  nativeRnnoiseActive: false,
  pttActive: false,
  micTesting: false,
  loopbackMode: null,
  connectionQuality: "unknown",
  remoteVideoPaused: false,
};

const listeners = new Set<() => void>();
let currentMicRms = 0;
let currentMicVad = 0;
const rmsListeners = new Set<() => void>();
const vadListeners = new Set<() => void>();

function setMicRms(nextRaw: number): void {
  const quantized =
    nextRaw < 0.01 ? 0 : Math.min(1, Math.round(nextRaw * 50) / 50);
  if (quantized === currentMicRms) return;
  currentMicRms = quantized;
  for (const listener of rmsListeners) {
    listener();
  }
}

function setMicVad(nextRaw: number): void {
  const quantized =
    nextRaw < 0.02 ? 0 : Math.min(1, Math.round(nextRaw * 50) / 50);
  if (quantized === currentMicVad) return;
  currentMicVad = quantized;
  for (const listener of vadListeners) {
    listener();
  }
}

export function useBrowserMicRms(): number {
  return useSyncExternalStore(
    (cb) => {
      rmsListeners.add(cb);
      return () => {
        rmsListeners.delete(cb);
      };
    },
    () => currentMicRms,
    () => 0,
  );
}

export function useBrowserMicVad(): number {
  return useSyncExternalStore(
    (cb) => {
      vadListeners.add(cb);
      return () => {
        vadListeners.delete(cb);
      };
    },
    () => currentMicVad,
    () => 0,
  );
}

export function setAudioBridgeMetricsVisible(visible: boolean): void {
  audioBridgeMetricsVisible = visible;
  nativeMicHandle?.setMetricsEnabled(visible);
  standaloneTestHandle?.setMetricsEnabled(visible);
  if (!visible) {
    setMicRms(0);
    setMicVad(0);
  }
}

function mapConnectionQuality(q: ConnectionQuality): VoiceConnectionQuality {
  switch (q) {
    case ConnectionQuality.Excellent:
      return "excellent";
    case ConnectionQuality.Good:
      return "good";
    case ConnectionQuality.Poor:
      return "poor";
    case ConnectionQuality.Lost:
      return "lost";
    default:
      return "unknown";
  }
}

function collectRemoteParticipantIds(): string[] {
  const ids = new Set<string>();
  if (activeRoom && activeRoom.state !== ConnectionState.Disconnected) {
    for (const participant of activeRoom.remoteParticipants.values()) {
      const normalized = normalizeParticipantIdentity(participant.identity);
      if (normalized) ids.add(normalized);
    }
  }
  for (const identity of remoteVideos.keys()) {
    ids.add(identity);
  }
  for (const entry of attachedAudio.values()) {
    ids.add(entry.participantIdentity);
  }
  return Array.from(ids);
}

function notifyListeners(): void {
  const videoRecord: Record<string, RemoteVideoTrack> = {};
  for (const [identity, track] of remoteVideos.entries()) {
    videoRecord[identity] = track;
  }

  snapshot = {
    ...snapshot,
    remoteVideoByUser: videoRecord,
    remoteParticipantIds: collectRemoteParticipantIds(),
  };

  for (const listener of listeners) {
    listener();
  }
}

function updateSnapshot(patch: Partial<BrowserMediaSnapshot>): void {
  snapshot = {
    ...snapshot,
    ...patch,
  };
  for (const listener of listeners) {
    listener();
  }
}

function ensureGlobalDesktopBindings(): void {
  if (!sinkListenerBound) {
    sinkListenerBound = true;
    subscribeAudioOutputSink((sinkId) => {
      for (const entry of attachedAudio.values()) {
        if (typeof entry.element.setSinkId === "function") {
          void entry.element.setSinkId(sinkId).catch(() => {});
        }
      }
    });
  }

  if (isTauriRuntime() && !pttListenerBound) {
    pttListenerBound = true;
    void listenPttStateChanged(({ active }) => {
      browserPttPressed = active;
      updateSnapshot({ pttActive: active });
      // For native Rust mic mode, Rust gates audio frames in <1ms inside the audio thread.
      // For WebRTC / Raw browser mic modes, mute/unmute the LiveKit track directly on edge.
      if (localMicTrack && !nativeMicHandle && browserPttKey !== null) {
        const shouldMute = browserMuted || browserDeafened || !active;
        if (shouldMute) {
          setMicRms(0);
          void localMicTrack.mute().catch(() => {});
        } else {
          void localMicTrack.unmute().catch(() => {});
        }
      }
    }).catch(() => {});
  }
}

function hasActiveWebAudioConsumer(): boolean {
  if (nativeMicHandle || nativeLoopbackHandle) return true;
  for (const entry of attachedAudio.values()) {
    if (entry.usingWebAudio) return true;
  }
  return false;
}

function demoteEntryFromWebAudio(entry: AttachedAudioEntry): void {
  try {
    entry.sourceNode?.disconnect();
  } catch {
    // ignore
  }
  try {
    entry.gainNode?.disconnect();
  } catch {
    // ignore
  }
  entry.sourceNode = null;
  entry.gainNode = null;
  entry.usingWebAudio = false;
  if (entry.retainedAudioCtx) {
    entry.retainedAudioCtx = false;
    releaseSharedAudioContext();
  }
}

function promoteEntryToWebAudio(
  entry: AttachedAudioEntry,
  targetGain: number,
): boolean {
  if (entry.usingWebAudio && entry.gainNode) return true;
  if (!entry.track.mediaStreamTrack) return false;

  const ctx = retainSharedAudioContext();
  if (!ctx) return false;
  entry.retainedAudioCtx = true;

  try {
    const mediaStream = new MediaStream([entry.track.mediaStreamTrack]);
    const sourceNode = ctx.createMediaStreamSource(mediaStream);
    const gainNode = ctx.createGain();
    gainNode.gain.value = targetGain;
    sourceNode.connect(gainNode);
    gainNode.connect(ctx.destination);

    entry.sourceNode = sourceNode;
    entry.gainNode = gainNode;
    entry.usingWebAudio = true;
    // Keep remote WebRTC MediaStream attached to a muted <audio> element so Chromium
    // continues decoding frames while audio routes cleanly through GainNode (>100% boost).
    entry.element.muted = true;
    entry.element.volume = 0;
    if (ctx.state === "suspended") {
      updateSnapshot({ audioPlaybackBlocked: true });
    }
    return true;
  } catch {
    demoteEntryFromWebAudio(entry);
    return false;
  }
}

function getHiddenAudioHost(): HTMLDivElement {
  if (hiddenAudioHost && document.body.contains(hiddenAudioHost)) {
    return hiddenAudioHost;
  }
  const el = document.createElement("div");
  el.setAttribute("data-cafofo-browser-audio", "true");
  el.style.display = "none";
  document.body.appendChild(el);
  hiddenAudioHost = el;
  return el;
}

function applyPlaybackVolumes(): void {
  const peers = useVoiceStore.getState().peers;

  for (const entry of attachedAudio.values()) {
    let volumePct = currentUserVolumes[entry.participantIdentity] ?? 100;
    if (entry.isScreenAudio) {
      const streamId =
        peers[entry.participantIdentity]?.screen_sharing?.stream_id;
      volumePct = streamId ? (currentScreenVolumes[streamId] ?? 100) : 100;
    }

    const targetGain = browserDeafened
      ? 0
      : Math.max(0, Math.min(2, volumePct / 100));

    // Bypass Web Audio Graph completely for 0..100% (reduces Chromium AudioThread & Windows audiodg.exe load).
    // Promote on-demand to GainNode ONLY for boost > 100% (101..200%).
    if (targetGain > 1.001) {
      if (promoteEntryToWebAudio(entry, targetGain) && entry.gainNode) {
        const ctx = getSharedAudioContext();
        try {
          if (ctx) {
            entry.gainNode.gain.setTargetAtTime(
              targetGain,
              ctx.currentTime,
              0.015,
            );
          } else {
            entry.gainNode.gain.value = targetGain;
          }
        } catch {
          entry.gainNode.gain.value = targetGain;
        }
        entry.element.muted = true;
        entry.element.volume = 0;
        continue;
      }
    } else if (entry.usingWebAudio) {
      demoteEntryFromWebAudio(entry);
    }

    const clamped = Math.min(1, targetGain);
    entry.track.setVolume(clamped);
    entry.element.volume = clamped;
    entry.element.muted = browserDeafened || clamped === 0;
  }
}

function normalizeParticipantIdentity(identity: string): string {
  return identity.endsWith("-screen")
    ? identity.slice(0, -"-screen".length)
    : identity;
}

function cleanupAudioEntry(entry: AttachedAudioEntry): void {
  demoteEntryFromWebAudio(entry);
  entry.track.detach(entry.element);
  entry.element.remove();
}

function syncRemoteVideoEnabledState(): void {
  const paused = remoteVideoPauseReasons.size > 0;
  if (snapshot.remoteVideoPaused !== paused) {
    updateSnapshot({ remoteVideoPaused: paused });
  }
  if (!activeRoom || activeRoom.state === ConnectionState.Disconnected) return;

  for (const participant of activeRoom.remoteParticipants.values()) {
    for (const pub of participant.trackPublications.values()) {
      if (pub.kind === Track.Kind.Video) {
        try {
          pub.setEnabled(!paused);
          if (!paused) {
            pub.setVideoQuality(VideoQuality.HIGH);
          }
        } catch {
          // ignore transient state errors
        }
      }
    }
  }
}

/**
 * Pauses/resumes remote LiveKit video RTP decoding (SFU stops sending video packets
 * while audio stays 100% live). Eliminates GPU video decode + RAM/VRAM usage when
 * Cafofo is minimized to tray during games or when the voice stage is collapsed.
 */
export function setRemoteVideoPaused(reason: string, paused: boolean): void {
  if (paused) {
    remoteVideoPauseReasons.add(reason);
  } else {
    remoteVideoPauseReasons.delete(reason);
  }
  syncRemoteVideoEnabledState();
}

function attachRemoteTrack(
  track: RemoteTrack,
  publication: RemoteTrackPublication,
  participant: RemoteParticipant,
): void {
  const sid = track.sid ?? publication.trackSid;
  const identity = normalizeParticipantIdentity(participant.identity);

  if (track.kind === Track.Kind.Audio && track instanceof RemoteAudioTrack) {
    if (attachedAudio.has(sid)) return;

    const element = track.attach() as SinkAwareAudioElement;
    element.autoplay = true;
    element.setAttribute("playsinline", "true");
    const sinkId = getCurrentAudioOutputSinkId();
    if (sinkId && typeof element.setSinkId === "function") {
      void element.setSinkId(sinkId).catch(() => {});
    }
    getHiddenAudioHost().appendChild(element);

    const isScreenAudio =
      track.source === Track.Source.ScreenShareAudio ||
      publication.source === Track.Source.ScreenShareAudio ||
      publication.trackName === "screen-audio" ||
      participant.identity.endsWith("-screen");

    attachedAudio.set(sid, {
      trackSid: sid,
      participantIdentity: identity,
      isScreenAudio,
      track,
      element,
      sourceNode: null,
      gainNode: null,
      usingWebAudio: false,
      retainedAudioCtx: false,
    });
    applyPlaybackVolumes();
    const attached = attachedAudio.get(sid);
    void element.play().catch(() => {
      if (!attached?.usingWebAudio) {
        updateSnapshot({ audioPlaybackBlocked: true });
      }
    });
    return;
  }

  if (track.kind === Track.Kind.Video && track instanceof RemoteVideoTrack) {
    const isPaused = remoteVideoPauseReasons.size > 0;
    const isScreenShare =
      publication.source === Track.Source.ScreenShare ||
      track.source === Track.Source.ScreenShare ||
      publication.trackName === "screen-video" ||
      participant.identity.endsWith("-screen");

    if (isPaused) {
      try {
        publication.setEnabled(false);
      } catch {
        // ignore
      }
    } else if (isScreenShare && typeof publication.setVideoQuality === "function") {
      publication.setVideoQuality(VideoQuality.HIGH);
    }

    if (typeof track.setPlayoutDelay === "function") {
      track.setPlayoutDelay(0);
    }
    const rtpReceiver = track.receiver as
      | (RTCRtpReceiver & { playoutDelayHint?: number })
      | undefined;
    if (rtpReceiver && "playoutDelayHint" in rtpReceiver) {
      rtpReceiver.playoutDelayHint = 0;
    }

    remoteVideos.set(identity, track);
    notifyListeners();
  }
}

function detachRemoteTrack(
  track: RemoteTrack,
  publication: RemoteTrackPublication,
  participant: RemoteParticipant,
): void {
  const sid = track.sid ?? publication.trackSid;
  const identity = normalizeParticipantIdentity(participant.identity);
  const audioEntry = attachedAudio.get(sid);
  if (audioEntry) {
    cleanupAudioEntry(audioEntry);
    attachedAudio.delete(sid);
  }

  if (track.kind === Track.Kind.Video) {
    const current = remoteVideos.get(identity);
    if (current === track) {
      remoteVideos.delete(identity);
      notifyListeners();
    }
  }
}

async function resolvePreferredBrowserMicId(
  preferredId?: string | null,
  preferredLabel?: string | null,
): Promise<string | undefined> {
  if (
    typeof navigator === "undefined" ||
    !navigator.mediaDevices?.enumerateDevices
  ) {
    return preferredId || undefined;
  }

  const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
  const inputs = devices.filter((d) => d.kind === "audioinput" && d.deviceId);
  if (inputs.length === 0) return preferredId || undefined;

  if (preferredId && inputs.some((d) => d.deviceId === preferredId)) {
    return preferredId;
  }

  if (preferredLabel) {
    const normalizedTarget = preferredLabel.trim().toLowerCase();
    const byLabel = inputs.find(
      (d) => d.label && d.label.trim().toLowerCase() === normalizedTarget,
    );
    if (byLabel) {
      return byLabel.deviceId;
    }
  }

  return preferredId || undefined;
}

async function teardownLocalMic(): Promise<void> {
  if (nativeMicHandle) {
    nativeMicHandle.stop();
    nativeMicHandle = null;
  }
  if (isTauriRuntime()) {
    await stopNativeMic().catch(() => {});
  }
  if (localMicTrack) {
    if (activeRoom) {
      await activeRoom.localParticipant
        .unpublishTrack(localMicTrack)
        .catch(() => {});
    }
    await localMicTrack.stopProcessor().catch(() => {});
    localMicTrack.stop();
    localMicTrack = null;
  }
  updateSnapshot({
    nativeRnnoiseActive: false,
    webRnnoiseActive: false,
  });
}

function isTransientPublishError(err: unknown): boolean {
  const name = err instanceof Error ? err.name : "";
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    name === "PublishTrackError" ||
    msg.includes("engine not connected") ||
    msg.includes("within timeout") ||
    msg.includes("not connected") ||
    msg.includes("timeout") ||
    msg.includes("reconnecting")
  );
}

async function waitForRoomConnected(
  room: Room,
  timeoutMs = 10_000,
): Promise<boolean> {
  if (activeRoom !== room) return false;
  if (room.state === ConnectionState.Connected) return true;
  if (room.state === ConnectionState.Disconnected) return false;

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      room.off(RoomEvent.Connected, onConnected);
      room.off(RoomEvent.Reconnected, onConnected);
      room.off(RoomEvent.Disconnected, onDisconnected);
      resolve(ok);
    };
    const onConnected = () => finish(activeRoom === room);
    const onDisconnected = () => finish(false);
    const timer = setTimeout(
      () =>
        finish(
          activeRoom === room && room.state === ConnectionState.Connected,
        ),
      timeoutMs,
    );

    room.on(RoomEvent.Connected, onConnected);
    room.on(RoomEvent.Reconnected, onConnected);
    room.on(RoomEvent.Disconnected, onDisconnected);
  });
}

async function createWebMicTrack(params: {
  deviceId?: string | null;
  label?: string | null;
  noiseSuppressionMode: NoiseSuppressionMode;
}): Promise<{ track: LocalAudioTrack; webRnnoiseActive: boolean }> {
  const resolvedId = await resolvePreferredBrowserMicId(
    params.deviceId,
    params.label,
  );
  const wantWebRtcAec = params.noiseSuppressionMode === "webrtc_aec";
  const wantWebRnnoise =
    !isTauriRuntime() && params.noiseSuppressionMode === "native_rnnoise";

  const baseConstraints = {
    echoCancellation: wantWebRtcAec || wantWebRnnoise,
    autoGainControl: wantWebRtcAec || wantWebRnnoise,
    noiseSuppression: wantWebRtcAec,
  };

  let audioTrack: LocalAudioTrack;
  if (resolvedId) {
    try {
      audioTrack = await createLocalAudioTrack({
        deviceId: { exact: resolvedId },
        ...baseConstraints,
      });
    } catch {
      try {
        audioTrack = await createLocalAudioTrack({
          deviceId: resolvedId,
          ...baseConstraints,
        });
      } catch {
        audioTrack = await createLocalAudioTrack(baseConstraints);
      }
    }
  } else {
    audioTrack = await createLocalAudioTrack(baseConstraints);
  }

  // Lazy-load Web RNNoise WASM ONLY on pure Web browsers (0 KB / 0 MB on Desktop!)
  let webRnnoiseActive = false;
  if (wantWebRnnoise) {
    try {
      const mod = await import("./webRnnoiseProcessor");
      if (mod.isWebRnnoiseSupported()) {
        await audioTrack.setProcessor(mod.createWebRnnoiseProcessor());
        webRnnoiseActive = true;
      } else {
        await audioTrack.mediaStreamTrack
          .applyConstraints({ noiseSuppression: true })
          .catch(() => {});
      }
    } catch {
      await audioTrack.mediaStreamTrack
        .applyConstraints({ noiseSuppression: true })
        .catch(() => {});
    }
  }

  return { track: audioTrack, webRnnoiseActive };
}

async function createAndPublishBrowserMic(
  room: Room,
  opts: {
    deviceId?: string | null;
    label?: string | null;
    noiseSuppressionMode: NoiseSuppressionMode;
    vadGateThreshold: number;
    inputGain: number;
  },
): Promise<void> {
  const publishSeq = ++micPublishSeq;
  lastRequestedMicOpts = { ...opts };

  const isStale = () =>
    activeRoom !== room ||
    publishSeq !== micPublishSeq ||
    room.state === ConnectionState.Disconnected;

  // Stop any standalone mic test cleanly before binding live call mic
  await stopLocalMicTest();
  await teardownLocalMic();
  if (isStale()) return;

  let audioTrack: LocalAudioTrack | null = null;
  let usedNativeRust = false;
  let webRnnoiseActive = false;
  let fallbackNotice: string | null = null;

  // Desktop Option B Path: Native Rust `nnnoiseless` + VAD Noise Gate via LocalAudioBridge -> Worker -> AudioWorklet
  if (isTauriRuntime() && opts.noiseSuppressionMode === "native_rnnoise") {
    try {
      const nativeDeviceHint = opts.label || opts.deviceId || null;
      await startNativeMic({
        deviceId: nativeDeviceHint,
        rnnoiseEnabled: true,
        vadGateThreshold: opts.vadGateThreshold,
        inputGain: opts.inputGain,
      });
      if (isStale()) {
        await stopNativeMic().catch(() => {});
        return;
      }

      const handle = await openNativeAudioBridgeStream({
        route: "mic",
        channels: 1,
        onMetrics: ({ rms, vad }) => {
          setMicRms(rms);
          setMicVad(vad);
          const speakingNow =
            !browserMuted &&
            !browserDeafened &&
            (browserPttKey === null || browserPttPressed) &&
            (rms > 0.018 || vad >= Math.max(0.35, browserVadThreshold));
          useVoiceStore.getState().setLocalSpeaking(speakingNow);
        },
      });

      if (isStale()) {
        handle.stop();
        await stopNativeMic().catch(() => {});
        return;
      }

      handle.setMetricsEnabled(audioBridgeMetricsVisible);
      await updateNativeMicControls({
        muted: browserMuted,
        deafened: browserDeafened,
        rnnoiseEnabled: true,
        vadGateThreshold: opts.vadGateThreshold,
        inputGain: opts.inputGain,
      });

      nativeMicHandle = handle;
      audioTrack = new LocalAudioTrack(handle.mediaStreamTrack, undefined, false);
      usedNativeRust = true;
    } catch (err) {
      await stopNativeMic().catch(() => {});
      const reason = err instanceof Error ? err.message : String(err);
      fallbackNotice = `Microfone nativo Rust indisponível (${reason}); usando WebRTC + Eco.`;
    }
  }

  // Fallback / WebRTC AEC / Raw 48kHz path
  if (!audioTrack) {
    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices?.getUserMedia
    ) {
      updateSnapshot({
        micNotice:
          "Microfone bloqueado pelo navegador fora de HTTPS/localhost (modo ouvinte ativo).",
      });
      return;
    }

    const effectiveMode: NoiseSuppressionMode =
      opts.noiseSuppressionMode === "native_rnnoise" && isTauriRuntime()
        ? "webrtc_aec"
        : opts.noiseSuppressionMode;

    const built = await createWebMicTrack({
      deviceId: opts.deviceId,
      label: opts.label,
      noiseSuppressionMode: effectiveMode,
    });
    audioTrack = built.track;
    webRnnoiseActive = built.webRnnoiseActive;
  }

  if (isStale()) {
    if (nativeMicHandle) {
      nativeMicHandle.stop();
      nativeMicHandle = null;
      await stopNativeMic().catch(() => {});
    }
    await audioTrack.stopProcessor().catch(() => {});
    audioTrack.stop();
    return;
  }

  const shouldBeMuted =
    browserMuted ||
    browserDeafened ||
    (!usedNativeRust && browserPttKey !== null && !browserPttPressed);
  if (shouldBeMuted && !usedNativeRust) {
    await audioTrack.mute();
  }

  const maxAttempts = 3;
  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (isStale()) {
      if (nativeMicHandle) {
        nativeMicHandle.stop();
        nativeMicHandle = null;
        await stopNativeMic().catch(() => {});
      }
      await audioTrack.stopProcessor().catch(() => {});
      audioTrack.stop();
      return;
    }

    const ready = await waitForRoomConnected(room, 10_000);
    if (isStale()) {
      if (nativeMicHandle) {
        nativeMicHandle.stop();
        nativeMicHandle = null;
        await stopNativeMic().catch(() => {});
      }
      await audioTrack.stopProcessor().catch(() => {});
      audioTrack.stop();
      return;
    }
    if (!ready) {
      lastErr = new Error("Conexão de voz indisponível ao publicar microfone.");
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 700 * attempt));
        continue;
      }
      break;
    }

    try {
      await room.localParticipant.publishTrack(audioTrack, {
        source: Track.Source.Microphone,
        name: "microphone",
        audioPreset: HIGH_QUALITY_VOICE_PRESET,
        dtx: true,
        red: true,
      });
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      if (!isTransientPublishError(err) || attempt >= maxAttempts) {
        break;
      }
      await new Promise((r) => setTimeout(r, 750 * attempt));
    }
  }

  if (lastErr) {
    if (nativeMicHandle) {
      nativeMicHandle.stop();
      nativeMicHandle = null;
      await stopNativeMic().catch(() => {});
    }
    await audioTrack.stopProcessor().catch(() => {});
    audioTrack.stop();
    if (isStale()) return;
    throw lastErr;
  }

  if (isStale()) {
    await room.localParticipant.unpublishTrack(audioTrack).catch(() => {});
    if (nativeMicHandle) {
      nativeMicHandle.stop();
      nativeMicHandle = null;
      await stopNativeMic().catch(() => {});
    }
    await audioTrack.stopProcessor().catch(() => {});
    audioTrack.stop();
    return;
  }

  localMicTrack = audioTrack;
  updateSnapshot({
    micNotice: fallbackNotice,
    nativeRnnoiseActive: usedNativeRust,
    webRnnoiseActive,
  });
}

export async function retryBrowserMicPublish(): Promise<void> {
  if (
    !activeRoom ||
    activeRoom.state !== ConnectionState.Connected ||
    !lastRequestedMicOpts
  ) {
    return;
  }
  updateSnapshot({ micNotice: null });
  try {
    await createAndPublishBrowserMic(activeRoom, lastRequestedMicOpts);
  } catch (err) {
    const errName = err instanceof Error ? err.name : "";
    const errMsg = err instanceof Error ? err.message : String(err);
    updateSnapshot({
      micNotice: `Falha ao ativar microfone (${errName || "erro"}): ${errMsg}`,
    });
  }
}

export async function startLocalMicTest(): Promise<void> {
  await stopLocalMicTest();
  const vs = useVoiceStore.getState();

  // If native Rust mic is already running inside a call, just tap local monitor!
  if (nativeMicHandle) {
    await updateNativeMicControls({ micTestMode: true }).catch(() => {});
    nativeMicHandle.setMetricsEnabled(true);
    nativeMicHandle.setLocalMonitorEnabled(true);
    updateSnapshot({ micTesting: true });
    return;
  }

  // Standalone Desktop native RNNoise test (outside a voice call)
  if (isTauriRuntime() && vs.noiseSuppressionMode === "native_rnnoise") {
    try {
      await startNativeMic({
        deviceId: vs.selectedMicLabel || vs.selectedMicDeviceId || null,
        rnnoiseEnabled: true,
        vadGateThreshold: vs.vadGateThreshold,
        inputGain: vs.inputGain,
      });
      await updateNativeMicControls({ micTestMode: true }).catch(() => {});
      const handle = await openNativeAudioBridgeStream({
        route: "mic",
        channels: 1,
        onMetrics: ({ rms, vad }) => {
          setMicRms(rms);
          setMicVad(vad);
        },
      });
      handle.setMetricsEnabled(true);
      handle.setLocalMonitorEnabled(true);
      standaloneTestHandle = handle;
      updateSnapshot({ micTesting: true });
      return;
    } catch {
      await stopNativeMic().catch(() => {});
      // Fall through to Web Audio test below
    }
  }

  if (
    typeof navigator === "undefined" ||
    !navigator.mediaDevices?.getUserMedia
  ) {
    return;
  }

  const resolvedId = await resolvePreferredBrowserMicId(
    vs.selectedMicDeviceId,
    vs.selectedMicLabel,
  );
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      deviceId: resolvedId ? { ideal: resolvedId } : undefined,
      echoCancellation: vs.noiseSuppressionMode === "webrtc_aec",
      noiseSuppression: vs.noiseSuppressionMode !== "off",
      autoGainControl: vs.noiseSuppressionMode !== "off",
    },
    video: false,
  });

  const ctx = retainSharedAudioContext();
  if (!ctx) {
    stream.getTracks().forEach((t) => t.stop());
    return;
  }
  standaloneWebTestRetained = true;
  if (ctx.state === "suspended") {
    await ctx.resume().catch(() => {});
  }

  const source = ctx.createMediaStreamSource(stream);
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 512;
  const gain = ctx.createGain();
  gain.gain.value = Math.max(0.2, Math.min(1.5, vs.inputGain * 0.85));

  source.connect(analyser);
  analyser.connect(gain);
  gain.connect(ctx.destination);

  const samples = new Float32Array(analyser.fftSize);
  standaloneWebTestTimer = setInterval(() => {
    analyser.getFloatTimeDomainData(samples);
    let sumSq = 0;
    for (let i = 0; i < samples.length; i++) {
      sumSq += samples[i] * samples[i];
    }
    const rms = Math.sqrt(sumSq / samples.length);
    setMicRms(rms);
    setMicVad(rms > 0.02 ? Math.min(1, rms * 6) : 0);
  }, 65);

  standaloneWebTestStream = stream;
  standaloneWebTestSource = source;
  standaloneWebTestGain = gain;
  standaloneWebTestAnalyser = analyser;
  updateSnapshot({ micTesting: true });
}

export async function stopLocalMicTest(): Promise<void> {
  if (nativeMicHandle) {
    nativeMicHandle.setLocalMonitorEnabled(false);
    nativeMicHandle.setMetricsEnabled(audioBridgeMetricsVisible);
    await updateNativeMicControls({ micTestMode: false }).catch(() => {});
  }

  if (standaloneTestHandle) {
    standaloneTestHandle.stop();
    standaloneTestHandle = null;
    if (isTauriRuntime() && !nativeMicHandle) {
      await stopNativeMic().catch(() => {});
    }
    setMicRms(0);
    setMicVad(0);
  }

  if (standaloneWebTestTimer) {
    clearInterval(standaloneWebTestTimer);
    standaloneWebTestTimer = null;
  }
  try {
    standaloneWebTestSource?.disconnect();
    standaloneWebTestAnalyser?.disconnect();
    standaloneWebTestGain?.disconnect();
  } catch {
    // ignore
  }
  standaloneWebTestStream?.getTracks().forEach((t) => t.stop());
  standaloneWebTestStream = null;
  standaloneWebTestSource = null;
  standaloneWebTestGain = null;
  standaloneWebTestAnalyser = null;

  if (standaloneWebTestRetained) {
    standaloneWebTestRetained = false;
    releaseSharedAudioContext();
  }

  if (snapshot.micTesting) {
    updateSnapshot({ micTesting: false });
  }
}

async function teardownScreenAudioOnly(): Promise<void> {
  if (nativeLoopbackHandle) {
    nativeLoopbackHandle.stop();
    nativeLoopbackHandle = null;
  }
  if (isTauriRuntime()) {
    await stopWasapiLoopback().catch(() => {});
  }
  if (localScreenAudioTrack) {
    if (activeRoom) {
      await activeRoom.localParticipant
        .unpublishTrack(localScreenAudioTrack)
        .catch(() => {});
    }
    localScreenAudioTrack.stop();
    localScreenAudioTrack = null;
  }
  updateSnapshot({ loopbackMode: null });
}

async function teardownAllScreenTracks(): Promise<void> {
  await teardownScreenAudioOnly();
  if (localScreenVideoTrack) {
    if (activeRoom) {
      await activeRoom.localParticipant
        .unpublishTrack(localScreenVideoTrack)
        .catch(() => {});
    }
    localScreenVideoTrack.stop();
    localScreenVideoTrack = null;
  }
  updateSnapshot({ localScreenVideoTrack: null, loopbackMode: null });
}

async function startDesktopWasapiScreenAudio(params: {
  audioMode: ScreenAudioMode;
  pid?: number | null;
}): Promise<void> {
  await teardownScreenAudioOnly();
  if (!activeRoom || !isTauriRuntime() || params.audioMode === "none") {
    return;
  }

  const targetMode =
    params.audioMode === "include_pid" && params.pid && params.pid > 0
      ? "IncludeProcessTree"
      : "ExcludeProcessTree";
  const targetPid = targetMode === "IncludeProcessTree" ? params.pid! : null;

  const loopbackMode = await startWasapiLoopback({
    targetMode,
    targetPid,
  });

  const handle = await openNativeAudioBridgeStream({
    route: "loopback",
    channels: 2,
  });

  const audioTrack = new LocalAudioTrack(
    handle.mediaStreamTrack,
    undefined,
    false,
  );
  try {
    await activeRoom.localParticipant.publishTrack(audioTrack, {
      source: Track.Source.ScreenShareAudio,
      name: "screen-audio",
      audioPreset: AudioPresets.musicStereo,
      dtx: false,
      red: true,
    });
  } catch (err) {
    handle.stop();
    audioTrack.stop();
    await stopWasapiLoopback().catch(() => {});
    throw err;
  }

  nativeLoopbackHandle = handle;
  localScreenAudioTrack = audioTrack;
  updateSnapshot({ loopbackMode });
}

async function cleanupRoom(): Promise<void> {
  micPublishSeq += 1;
  lastRequestedMicOpts = null;
  setMicRms(0);
  setMicVad(0);
  useVoiceStore.getState().setLocalSpeaking(false);

  if (isTauriRuntime()) {
    await setPushToTalkConfig({
      vkCode: browserPttKey,
      inVoiceCall: false,
    }).catch(() => {});
  }

  await stopLocalMicTest();
  await teardownAllScreenTracks();
  await teardownLocalMic();

  for (const entry of attachedAudio.values()) {
    cleanupAudioEntry(entry);
  }
  attachedAudio.clear();
  remoteVideos.clear();

  if (activeRoom) {
    await activeRoom.disconnect().catch(() => {});
    activeRoom = null;
  }
  activeRoomName = null;

  snapshot = {
    connected: false,
    remoteVideoByUser: {},
    remoteParticipantIds: [],
    localScreenVideoTrack: null,
    audioPlaybackBlocked: false,
    micNotice: null,
    rmsLevel: 0,
    webRnnoiseActive: false,
    nativeRnnoiseActive: false,
    pttActive: false,
    micTesting: false,
    loopbackMode: null,
    connectionQuality: "unknown",
    remoteVideoPaused: remoteVideoPauseReasons.size > 0,
  };
  for (const listener of listeners) {
    listener();
  }
}

export function canBrowserScreenShare(): boolean {
  return (
    typeof navigator !== "undefined" &&
    Boolean(navigator.mediaDevices?.getDisplayMedia)
  );
}

export async function unlockBrowserAudioPlayback(): Promise<void> {
  const ctx = getSharedAudioContext();
  if (ctx && ctx.state === "suspended") {
    await ctx.resume().catch(() => {});
  }
  if (!activeRoom) return;
  await activeRoom.startAudio().catch(() => {});
  for (const entry of attachedAudio.values()) {
    void entry.element.play().catch(() => {});
  }
  const stillBlocked =
    !activeRoom.canPlaybackAudio || ctx?.state === "suspended";
  updateSnapshot({ audioPlaybackBlocked: stillBlocked });
}

export async function listBrowserAudioInputs(): Promise<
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
    .filter((d) => d.kind === "audioinput")
    .map((d, index) => ({
      id: d.deviceId,
      name: d.label || `Microfone ${index + 1}`,
    }));
}

export async function getVoiceConnectionStats(): Promise<VoiceConnectionStats> {
  if (!activeRoom || activeRoom.state !== ConnectionState.Connected) {
    return { rttMs: null, packetLossPct: null, audioCodec: null };
  }
  try {
    const pc = (
      activeRoom as unknown as {
        engine?: {
          pcManager?: {
            publisher?: { pc?: RTCPeerConnection };
            subscriber?: { pc?: RTCPeerConnection };
          };
        };
      }
    ).engine?.pcManager;
    const targetPc = pc?.publisher?.pc ?? pc?.subscriber?.pc;
    if (!targetPc || typeof targetPc.getStats !== "function") {
      return { rttMs: null, packetLossPct: null, audioCodec: null };
    }
    const report = await targetPc.getStats();
    let rttMs: number | null = null;
    let packetsLost = 0;
    let packetsTotal = 0;
    let audioCodec: string | null = null;
    const codecsById = new Map<string, string>();

    report.forEach((stat) => {
      if (stat.type === "codec" && typeof stat.mimeType === "string") {
        codecsById.set(stat.id, stat.mimeType.replace(/^audio\//i, "").toUpperCase());
      }
    });

    report.forEach((stat) => {
      if (
        stat.type === "candidate-pair" &&
        (stat.state === "succeeded" || stat.nominated) &&
        typeof stat.currentRoundTripTime === "number"
      ) {
        rttMs = Math.round(stat.currentRoundTripTime * 1000);
      }
      if (stat.type === "remote-inbound-rtp" && stat.kind === "audio") {
        if (typeof stat.roundTripTime === "number" && rttMs === null) {
          rttMs = Math.round(stat.roundTripTime * 1000);
        }
        if (typeof stat.packetsLost === "number") {
          packetsLost += Math.max(0, stat.packetsLost);
        }
      }
      if (stat.type === "outbound-rtp" && stat.kind === "audio") {
        if (typeof stat.packetsSent === "number") {
          packetsTotal += stat.packetsSent;
        }
        if (typeof stat.codecId === "string" && !audioCodec) {
          audioCodec = codecsById.get(stat.codecId) ?? null;
        }
      }
    });

    const packetLossPct =
      packetsTotal > 0
        ? Math.min(100, Math.round((packetsLost / (packetsTotal + packetsLost)) * 1000) / 10)
        : 0;
    return { rttMs, packetLossPct, audioCodec };
  } catch {
    return { rttMs: null, packetLossPct: null, audioCodec: null };
  }
}

export function useBrowserRemoteMedia(): BrowserMediaSnapshot {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => snapshot,
    () => snapshot,
  );
}

export async function startBrowserScreenShare(params?: {
  targetFps?: number;
  shareAudio?: boolean;
  preset?: ScreenSharePresetId;
  audioMode?: ScreenAudioMode;
  pid?: number;
}): Promise<void> {
  if (!activeRoom) {
    throw new Error("Conecte em uma sala de voz antes de transmitir.");
  }
  if (!canBrowserScreenShare()) {
    throw new Error(
      "Seu navegador não suporta transmissão de tela neste contexto.",
    );
  }

  await teardownAllScreenTracks();

  const presetSpec = SCREEN_SHARE_PRESETS[params?.preset ?? "1080p60"];
  const targetFps = params?.targetFps ?? presetSpec.fps;
  const audioMode: ScreenAudioMode =
    params?.audioMode ?? (params?.shareAudio === false ? "none" : "exclude_self");
  const isDesktop = isTauriRuntime();

  // On Desktop Option B: capture ONLY video via GPU-accelerated getDisplayMedia
  // (`audio: false` so WebView2 never grabs echoey system audio & works on both Windows and Screens),
  // and pair with isolated WASAPI Process Loopback (Include Game PID or Exclude Cafofo PID).
  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: {
      width: { ideal: presetSpec.width },
      height: { ideal: presetSpec.height },
      frameRate: { ideal: targetFps },
    },
    audio: isDesktop ? false : audioMode !== "none",
  });

  const [videoMediaTrack] = stream.getVideoTracks();
  if (videoMediaTrack) {
    try {
      videoMediaTrack.contentHint = presetSpec.contentHint;
    } catch {
      // contentHint is optional on some browsers
    }
    const localVideo = new LocalVideoTrack(videoMediaTrack, undefined, false);
    await activeRoom.localParticipant.publishTrack(localVideo, {
      source: Track.Source.ScreenShare,
      name: "screen-video",
      videoCodec: "h264",
      simulcast: false,
      degradationPreference:
        targetFps >= 45 ? "maintain-framerate" : "maintain-resolution",
      videoEncoding: {
        maxBitrate: presetSpec.maxBitrate,
        maxFramerate: targetFps,
      },
    });
    videoMediaTrack.addEventListener(
      "ended",
      () => {
        if (localScreenVideoTrack === localVideo) {
          void useVoiceStore.getState().stopWindowShare().catch(() => {});
        }
      },
      { once: true },
    );
    localScreenVideoTrack = localVideo;
    updateSnapshot({ localScreenVideoTrack: localVideo });
  }

  if (isDesktop) {
    if (audioMode !== "none") {
      try {
        await startDesktopWasapiScreenAudio({
          audioMode,
          pid: params?.pid ?? null,
        });
      } catch (err) {
        console.warn("[Cafofo] WASAPI screen audio unavailable:", err);
      }
    }
  } else {
    const [audioMediaTrack] = stream.getAudioTracks();
    if (audioMediaTrack) {
      const localAudio = new LocalAudioTrack(audioMediaTrack, undefined, false);
      await activeRoom.localParticipant.publishTrack(localAudio, {
        source: Track.Source.ScreenShareAudio,
        name: "screen-audio",
        audioPreset: AudioPresets.musicStereo,
        dtx: false,
        red: true,
      });
      localScreenAudioTrack = localAudio;
    }
  }
}

export function createBrowserLiveKitTransport(): VoiceTransportAdapter {
  ensureGlobalDesktopBindings();

  return {
    isConnectedToRoom: (roomName: string) => {
      return Boolean(
        activeRoom &&
          activeRoomName === roomName &&
          activeRoom.state === ConnectionState.Connected,
      );
    },

    isParticipantPresent: (userId: string) => {
      if (!activeRoom || activeRoom.state === ConnectionState.Disconnected) {
        return false;
      }
      if (remoteVideos.has(userId)) return true;
      for (const participant of activeRoom.remoteParticipants.values()) {
        if (normalizeParticipantIdentity(participant.identity) === userId) {
          return true;
        }
      }
      for (const entry of attachedAudio.values()) {
        if (entry.participantIdentity === userId) return true;
      }
      return false;
    },

    joinVoiceRoom: async ({
      url,
      token,
      roomName,
      micDeviceId,
      micDeviceLabel,
      outputDeviceId,
      rnnoiseEnabled,
      noiseSuppressionMode,
      vadGateThreshold,
      inputGain,
    }) => {
      const targetRoomName = roomName ?? null;
      if (
        targetRoomName &&
        activeRoom &&
        activeRoomName === targetRoomName &&
        activeRoom.state === ConnectionState.Connected
      ) {
        return;
      }

      const myJoinSeq = ++joinSessionSeq;
      await cleanupRoom();
      if (myJoinSeq !== joinSessionSeq) return;

      if (outputDeviceId !== undefined) {
        await setSharedAudioOutputSink(outputDeviceId ?? null);
      }

      if (noiseSuppressionMode) {
        browserNoiseMode = noiseSuppressionMode;
      } else if (typeof rnnoiseEnabled === "boolean") {
        browserNoiseMode = rnnoiseEnabled ? "native_rnnoise" : "off";
      }
      if (typeof vadGateThreshold === "number") {
        browserVadThreshold = vadGateThreshold;
      }
      if (typeof inputGain === "number") {
        browserInputGain = inputGain;
      }

      const room = new Room({
        adaptiveStream: false,
        // dynacast: true pauses upstream video publishing when 0 peers are watching
        // (e.g. everyone minimized or collapsed the stage), saving streamer CPU + server egress.
        dynacast: true,
        publishDefaults: {
          audioPreset: HIGH_QUALITY_VOICE_PRESET,
          dtx: true,
          red: true,
          videoCodec: "h264",
          simulcast: false,
          degradationPreference: "maintain-framerate",
          screenShareEncoding: {
            maxBitrate: 6_500_000,
            maxFramerate: 60,
          },
        },
      });

      room.on(RoomEvent.ParticipantConnected, () => {
        if (activeRoom !== room) return;
        notifyListeners();
      });

      room.on(RoomEvent.TrackSubscribed, (track, publication, participant) => {
        if (activeRoom !== room) return;
        attachRemoteTrack(track, publication, participant);
        notifyListeners();
      });

      room.on(
        RoomEvent.TrackUnsubscribed,
        (track, publication, participant) => {
          if (activeRoom !== room) return;
          detachRemoteTrack(track, publication, participant);
          notifyListeners();
        },
      );

      room.on(RoomEvent.ParticipantDisconnected, (participant) => {
        if (activeRoom !== room) return;
        const normalizedId = normalizeParticipantIdentity(participant.identity);
        let stillHasSibling = false;
        for (const other of room.remoteParticipants.values()) {
          if (normalizeParticipantIdentity(other.identity) === normalizedId) {
            stillHasSibling = true;
            break;
          }
        }
        if (!stillHasSibling) {
          for (const [sid, entry] of attachedAudio.entries()) {
            if (entry.participantIdentity === normalizedId) {
              cleanupAudioEntry(entry);
              attachedAudio.delete(sid);
            }
          }
          remoteVideos.delete(normalizedId);
          const voiceState = useVoiceStore.getState();
          const existingPeer = voiceState.peers[normalizedId];
          if (existingPeer?.reconnecting) {
            const nextPeers = { ...voiceState.peers };
            delete nextPeers[normalizedId];
            useVoiceStore.setState({ peers: nextPeers });
          }
        }
        notifyListeners();
      });

      room.on(RoomEvent.AudioPlaybackStatusChanged, () => {
        if (activeRoom !== room) return;
        const ctxBlocked =
          hasActiveWebAudioConsumer() &&
          getSharedAudioContext()?.state === "suspended";
        updateSnapshot({
          audioPlaybackBlocked: !room.canPlaybackAudio || ctxBlocked,
        });
      });

      room.on(RoomEvent.ConnectionQualityChanged, (quality, participant) => {
        if (activeRoom !== room) return;
        if (participant.identity === room.localParticipant.identity) {
          updateSnapshot({ connectionQuality: mapConnectionQuality(quality) });
        }
      });

      room.on(RoomEvent.ActiveSpeakersChanged, (speakers) => {
        if (activeRoom !== room) return;
        const speakerIds = new Set(
          speakers.map((p) => normalizeParticipantIdentity(p.identity)),
        );
        const store = useVoiceStore.getState();
        const localId = normalizeParticipantIdentity(
          room.localParticipant.identity,
        );
        // When native Rust mic is active, real-time RMS/VAD directly drives local speaking state.
        if (!nativeMicHandle) {
          const localSpeaker = speakers.find(
            (p) => normalizeParticipantIdentity(p.identity) === localId,
          );
          const localIsSpeaking =
            Boolean(localSpeaker) && !browserMuted && !browserDeafened;
          store.setLocalSpeaking(localIsSpeaking);
          setMicRms(
            localIsSpeaking
              ? Math.max(0.28, Math.min(1, localSpeaker?.audioLevel || 0.35))
              : 0,
          );
        }
        for (const peerId of Object.keys(store.peers)) {
          if (peerId !== localId) {
            store.setPeerSpeaking(peerId, speakerIds.has(peerId));
          }
        }
      });

      room.on(RoomEvent.Reconnected, () => {
        if (activeRoom !== room) return;
        updateSnapshot({ connected: true });
        syncRemoteVideoEnabledState();
        if (!localMicTrack && lastRequestedMicOpts) {
          void createAndPublishBrowserMic(room, lastRequestedMicOpts).catch(
            () => {},
          );
        }
      });

      room.on(RoomEvent.Disconnected, () => {
        if (activeRoom === room) {
          const expectedChannelId = useVoiceStore.getState().activeVoiceChannelId;
          activeRoomName = null;
          setMicRms(0);
          setMicVad(0);
          useVoiceStore.getState().setLocalSpeaking(false);
          updateSnapshot({
            connected: false,
            localScreenVideoTrack: null,
            connectionQuality: "lost",
          });
          if (expectedChannelId) {
            setTimeout(() => {
              const vs = useVoiceStore.getState();
              if (
                vs.activeVoiceChannelId === expectedChannelId &&
                activeRoom === room &&
                vs.signalingClient
              ) {
                if (vs.signalingClient.isOpen()) {
                  vs.signalingClient.requestLiveKitToken(expectedChannelId);
                } else {
                  vs.signalingClient.connect();
                }
              }
            }, 1500);
          }
        }
      });

      await room.connect(url, token, {
        autoSubscribe: true,
        peerConnectionTimeout: 25_000,
      });

      if (myJoinSeq !== joinSessionSeq) {
        await room.disconnect().catch(() => {});
        return;
      }

      activeRoom = room;
      activeRoomName = targetRoomName ?? room.name ?? null;

      for (const participant of room.remoteParticipants.values()) {
        for (const publication of participant.trackPublications.values()) {
          if (publication.isSubscribed && publication.track) {
            attachRemoteTrack(publication.track, publication, participant);
          }
        }
      }

      await room.startAudio().catch(() => {});
      if (myJoinSeq !== joinSessionSeq || activeRoom !== room) return;

      if (isTauriRuntime()) {
        await setPushToTalkConfig({
          vkCode: browserPttKey,
          inVoiceCall: true,
        }).catch(() => {});
      }

      const ctxBlocked =
        hasActiveWebAudioConsumer() &&
        getSharedAudioContext()?.state === "suspended";
      updateSnapshot({
        connected: true,
        remoteParticipantIds: collectRemoteParticipantIds(),
        audioPlaybackBlocked: !room.canPlaybackAudio || ctxBlocked,
        micNotice: null,
        connectionQuality: mapConnectionQuality(
          room.localParticipant.connectionQuality,
        ),
      });

      try {
        await createAndPublishBrowserMic(room, {
          deviceId: micDeviceId,
          label: micDeviceLabel,
          noiseSuppressionMode: browserNoiseMode,
          vadGateThreshold: browserVadThreshold,
          inputGain: browserInputGain,
        });
      } catch (err) {
        if (
          myJoinSeq !== joinSessionSeq ||
          activeRoom !== room ||
          room.state === ConnectionState.Disconnected
        ) {
          return;
        }
        const errName = err instanceof Error ? err.name : "";
        const errMsg = err instanceof Error ? err.message : String(err);
        const notice =
          errName === "NotAllowedError" || errName === "PermissionDeniedError"
            ? "Permissão de microfone negada no navegador; áudio e vídeo da sala continuam ativos."
            : errName === "NotFoundError"
              ? "Nenhum microfone detectado neste dispositivo (modo ouvinte ativo)."
              : isTransientPublishError(err)
                ? "Conexão do microfone oscilou — reconectando automaticamente..."
                : `Falha ao ativar microfone (${errName || "erro"}): ${errMsg}`;
        updateSnapshot({ micNotice: notice });
      }
    },

    leaveVoiceRoom: async () => {
      joinSessionSeq += 1;
      await cleanupRoom();
    },

    setMicDevice: async ({
      deviceId,
      label,
      rnnoiseEnabled,
      noiseSuppressionMode,
      vadGateThreshold,
      inputGain,
    }) => {
      if (noiseSuppressionMode) {
        browserNoiseMode = noiseSuppressionMode;
      } else if (typeof rnnoiseEnabled === "boolean") {
        browserNoiseMode = rnnoiseEnabled ? "native_rnnoise" : "off";
      }
      if (typeof vadGateThreshold === "number") {
        browserVadThreshold = vadGateThreshold;
      }
      if (typeof inputGain === "number") {
        browserInputGain = inputGain;
      }
      if (!activeRoom || activeRoom.state !== ConnectionState.Connected) {
        return;
      }
      await createAndPublishBrowserMic(activeRoom, {
        deviceId,
        label,
        noiseSuppressionMode: browserNoiseMode,
        vadGateThreshold: browserVadThreshold,
        inputGain: browserInputGain,
      });
    },

    setOutputDevice: async (deviceId) => {
      await setSharedAudioOutputSink(deviceId);
    },

    setVoiceControls: async ({
      muted,
      deafened,
      rnnoiseEnabled,
      noiseSuppressionMode,
      vadGateThreshold,
      inputGain,
    }) => {
      const prevNoiseMode = browserNoiseMode;

      if (typeof deafened === "boolean") {
        browserDeafened = deafened;
        if (deafened) {
          browserMuted = true;
        }
        applyPlaybackVolumes();
      }

      if (typeof muted === "boolean") {
        browserMuted = muted;
      }

      if (noiseSuppressionMode) {
        browserNoiseMode = noiseSuppressionMode;
      } else if (typeof rnnoiseEnabled === "boolean") {
        browserNoiseMode = rnnoiseEnabled ? "native_rnnoise" : "off";
      }

      if (typeof vadGateThreshold === "number") {
        browserVadThreshold = vadGateThreshold;
      }
      if (typeof inputGain === "number") {
        browserInputGain = inputGain;
      }

      if (isTauriRuntime()) {
        await updateNativeMicControls({
          muted: browserMuted,
          deafened: browserDeafened,
          rnnoiseEnabled: browserNoiseMode === "native_rnnoise",
          vadGateThreshold: browserVadThreshold,
          inputGain: browserInputGain,
        }).catch(() => {});
      }

      // If noise suppression mode changed while connected (e.g. switching between
      // Native Rust RNNoise <-> WebRTC AEC <-> Raw 48kHz), re-publish mic seamlessly.
      if (
        browserNoiseMode !== prevNoiseMode &&
        activeRoom &&
        activeRoom.state === ConnectionState.Connected &&
        lastRequestedMicOpts
      ) {
        await createAndPublishBrowserMic(activeRoom, {
          ...lastRequestedMicOpts,
          noiseSuppressionMode: browserNoiseMode,
          vadGateThreshold: browserVadThreshold,
          inputGain: browserInputGain,
        }).catch(() => {});
        return;
      }

      if (localMicTrack && !nativeMicHandle) {
        const shouldMute =
          browserMuted ||
          browserDeafened ||
          (browserPttKey !== null && !browserPttPressed);
        if (shouldMute) {
          setMicRms(0);
          await localMicTrack.mute().catch(() => {});
        } else {
          await localMicTrack.unmute().catch(() => {});
        }
      } else if (browserMuted || browserDeafened) {
        setMicRms(0);
        setMicVad(0);
      }
    },

    setPushToTalkKey: async (vkCode) => {
      browserPttKey = vkCode;
      if (vkCode === null) {
        browserPttPressed = false;
        updateSnapshot({ pttActive: false });
      }
      if (isTauriRuntime()) {
        await setPushToTalkConfig({
          vkCode,
          inVoiceCall: Boolean(
            activeRoom && activeRoom.state === ConnectionState.Connected,
          ),
        }).catch(() => {});
      }
      if (localMicTrack && !nativeMicHandle) {
        const shouldMute =
          browserMuted ||
          browserDeafened ||
          (browserPttKey !== null && !browserPttPressed);
        if (shouldMute) {
          await localMicTrack.mute().catch(() => {});
        } else {
          await localMicTrack.unmute().catch(() => {});
        }
      }
    },

    startWindowShare: async ({
      pid,
      targetFps,
      shareAudio = true,
      preset,
      audioMode,
    }) => {
      await startBrowserScreenShare({
        pid,
        targetFps,
        shareAudio,
        preset,
        audioMode,
      });
    },

    switchWindowShareAudio: async ({ audioMode, pid }) => {
      if (!isTauriRuntime()) return;
      await startDesktopWasapiScreenAudio({ audioMode, pid });
    },

    stopWindowShare: async () => {
      await teardownAllScreenTracks();
    },

    playEntrySound: async (url, volume) => {
      if (browserDeafened || typeof Audio === "undefined") return;
      const clampedVol = Math.max(0, Math.min(2, volume));
      const ctx = getSharedAudioContext();
      if (ctx && clampedVol > 1) {
        try {
          if (ctx.state === "suspended") {
            await ctx.resume().catch(() => {});
          }
          const resp = await fetch(url);
          const buf = await resp.arrayBuffer();
          const decoded = await ctx.decodeAudioData(buf);
          const src = ctx.createBufferSource();
          const gain = ctx.createGain();
          src.buffer = decoded;
          gain.gain.value = clampedVol;
          src.connect(gain);
          gain.connect(ctx.destination);
          src.start(0);
          return;
        } catch {
          // Fallback to standard HTMLAudioElement if CORS blocks fetch
        }
      }
      const audio = new Audio(url) as SinkAwareAudioElement;
      const sinkId = getCurrentAudioOutputSinkId();
      if (sinkId && typeof audio.setSinkId === "function") {
        void audio.setSinkId(sinkId).catch(() => {});
      }
      audio.volume = Math.max(0, Math.min(1, clampedVol));
      await audio.play().catch(() => {});
    },

    setPlaybackVolumes: ({ deafened, userVolumes, screenVolumes }) => {
      browserDeafened = deafened;
      currentUserVolumes = userVolumes;
      currentScreenVolumes = screenVolumes;
      applyPlaybackVolumes();
    },
  };
}
