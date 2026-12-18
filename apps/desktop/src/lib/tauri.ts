import type { GamePresenceUpdate, VoiceTransportAdapter } from "@cafofo/core-logic";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { createBrowserLiveKitTransport } from "./livekitBrowser";

export interface AudioBridgeInfo {
  port: number;
  token: string;
  cafofo_pid: number;
}

export interface AudioDeviceInfo {
  id: string;
  name: string;
  direction: "Input" | "Output";
  is_default: boolean;
  sample_rate: number;
  channels: number;
}

export interface WindowInfo {
  hwnd: number;
  pid: number;
  title: string;
  process_name: string;
  icon_png_base64: string | null;
}

export type LoopbackTargetMode = "IncludeProcessTree" | "ExcludeProcessTree";

export type LoopbackMode =
  | "ProcessTreeIsolated"
  | "ProcessTreeExcluded"
  | "StandardSystemFallback";

export interface PttStateEvent {
  active: boolean;
}

export interface KnownGameEntry {
  game_id: string;
  name: string;
  executables: string[];
  is_custom: boolean;
}

export interface ActiveGameSession {
  game_id: string;
  game_name: string;
  process_name: string;
  pid: number;
  started_at_ms: number;
  is_custom: boolean;
}

export interface DetectedProcess {
  pid: number;
  name: string;
  executable_path: string | null;
}

export function isTauriRuntime(): boolean {
  return (
    isTauri() ||
    (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window)
  );
}

export function getAudioBridgeInfo(): Promise<AudioBridgeInfo> {
  return invoke<AudioBridgeInfo>("get_audio_bridge_info");
}

export function trimDesktopMemory(): Promise<void> {
  if (!isTauriRuntime()) return Promise.resolve();
  return invoke<void>("trim_memory").catch(() => {});
}

export function listAudioInputDevices(): Promise<AudioDeviceInfo[]> {
  return invoke<AudioDeviceInfo[]>("list_audio_input_devices");
}

export function listCaptureWindows(): Promise<WindowInfo[]> {
  return invoke<WindowInfo[]>("list_capture_windows");
}

export function startNativeMic(params: {
  deviceId?: string | null;
  rnnoiseEnabled: boolean;
  vadGateThreshold?: number;
  inputGain?: number;
}): Promise<void> {
  return invoke<void>("start_native_mic", {
    deviceId: params.deviceId ?? null,
    rnnoiseEnabled: params.rnnoiseEnabled,
    vadGateThreshold: params.vadGateThreshold ?? null,
    inputGain: params.inputGain ?? null,
  });
}

export function stopNativeMic(): Promise<void> {
  return invoke<void>("stop_native_mic");
}

export function updateNativeMicControls(params: {
  muted?: boolean;
  deafened?: boolean;
  rnnoiseEnabled?: boolean;
  vadGateThreshold?: number;
  inputGain?: number;
  micTestMode?: boolean;
}): Promise<void> {
  return invoke<void>("update_native_mic_controls", {
    muted: params.muted ?? null,
    deafened: params.deafened ?? null,
    rnnoiseEnabled: params.rnnoiseEnabled ?? null,
    vadGateThreshold: params.vadGateThreshold ?? null,
    inputGain: params.inputGain ?? null,
    micTestMode: params.micTestMode ?? null,
  });
}

export function startWasapiLoopback(params: {
  targetMode: LoopbackTargetMode;
  targetPid?: number | null;
}): Promise<LoopbackMode> {
  return invoke<LoopbackMode>("start_wasapi_loopback", {
    targetMode: params.targetMode,
    targetPid: params.targetPid ?? null,
  });
}

export function stopWasapiLoopback(): Promise<void> {
  return invoke<void>("stop_wasapi_loopback");
}

export function setPushToTalkConfig(params: {
  vkCode: number | null;
  inVoiceCall: boolean;
}): Promise<void> {
  return invoke<void>("set_push_to_talk_config", {
    vkCode: params.vkCode,
    inVoiceCall: params.inVoiceCall,
  });
}

export function listenPttStateChanged(
  handler: (payload: PttStateEvent) => void,
): Promise<UnlistenFn> {
  return listen<PttStateEvent>("ptt-state-changed", (event) => {
    handler(event.payload);
  });
}

export function setGameCatalog(entries: KnownGameEntry[]): Promise<void> {
  return invoke<void>("set_game_catalog", { entries });
}

export function syncCustomGames(
  entries: KnownGameEntry[],
): Promise<KnownGameEntry[]> {
  return invoke<KnownGameEntry[]>("sync_custom_games", { entries });
}

export function extractExeIcon(exePath: string): Promise<string | null> {
  return invoke<string | null>("extract_exe_icon", { exePath });
}

export function listCustomGames(): Promise<KnownGameEntry[]> {
  return invoke<KnownGameEntry[]>("list_custom_games");
}

export function addCustomGame(params: {
  name: string;
  executable: string;
}): Promise<KnownGameEntry[]> {
  return invoke<KnownGameEntry[]>("add_custom_game", params);
}

export function removeCustomGame(gameId: string): Promise<KnownGameEntry[]> {
  return invoke<KnownGameEntry[]>("remove_custom_game", { gameId });
}

export function getActiveGameSession(): Promise<ActiveGameSession | null> {
  return invoke<ActiveGameSession | null>("get_active_game_session");
}

export function listRunningProcesses(): Promise<DetectedProcess[]> {
  return invoke<DetectedProcess[]>("list_running_processes");
}

export function playEntrySound(url: string, volume: number): Promise<void> {
  return invoke<void>("play_entry_sound", { url, volume });
}

export function listenGamePresenceChanged(
  handler: (payload: GamePresenceUpdate) => void,
): Promise<UnlistenFn> {
  return listen<GamePresenceUpdate>("game-presence-changed", (event) => {
    handler(event.payload);
  });
}

export function createTauriVoiceTransport(): VoiceTransportAdapter {
  const webRtcTransport = createBrowserLiveKitTransport();
  if (!isTauriRuntime()) {
    return webRtcTransport;
  }

  // Opção B (Desktop Windows Híbrido Cirúrgico):
  // - LiveKit WebRTC unificado no WebView2 (GPU H.264 NVENC/AMF/QSV + GainNode 0-200%)
  // - Microfone neural nativo em Rust (nnnoiseless + VAD Noise Gate) via LocalAudioBridge -> Worker -> AudioWorklet
  // - Áudio isolado WASAPI (Include Game PID / Exclude Cafofo PID) via LocalAudioBridge -> Worker -> AudioWorklet
  // - Push-to-Talk global com Condvar (0% CPU ocioso) + Game Detector O(1) + som de entrada nativo
  return {
    ...webRtcTransport,
    playEntrySound,
  };
}
