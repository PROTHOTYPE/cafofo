import { memo, useEffect, useMemo, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import * as Popover from "@radix-ui/react-popover";
import * as Slider from "@radix-ui/react-slider";
import * as Tooltip from "@radix-ui/react-tooltip";
import {
  SCREEN_SHARE_PRESETS,
  useAuthStore,
  useFriendsStore,
  useMusicStore,
  usePresenceStore,
  useServerStore,
  useVoiceStore,
  type NoiseSuppressionMode,
  type PeerState,
  type ScreenAudioMode,
  type ScreenSharePresetId,
  type ServerMemberWithProfile,
  type ServerRoleRow,
} from "@cafofo/core-logic";
import {
  AudioLines,
  Check,
  Cpu,
  Disc3,
  HeadphoneOff,
  Headphones,
  Maximize2,
  MessageSquare,
  Mic,
  MicOff,
  Minimize2,
  MonitorOff,
  MonitorUp,
  PanelLeft,
  PanelTopClose,
  PanelTopOpen,
  PhoneOff,
  Radio,
  RefreshCw,
  RotateCcw,
  Settings2,
  Sparkles,
  Users,
  Volume2,
  VolumeX,
  Wifi,
  X,
} from "lucide-react";
import {
  canBrowserScreenShare,
  getVoiceConnectionStats,
  listBrowserAudioInputs,
  retryBrowserMicPublish,
  setRemoteVideoPaused,
  startLocalMicTest,
  stopLocalMicTest,
  unlockBrowserAudioPlayback,
  useBrowserMicRms,
  useBrowserMicVad,
  useBrowserRemoteMedia,
  type VoiceConnectionQuality,
  type VoiceConnectionStats,
} from "../lib/livekitBrowser";
import {
  listBrowserAudioOutputs,
  supportsAudioOutputSelection,
} from "../lib/sharedAudioContext";
import {
  playVoiceJoinSound,
  useSystemSoundVolume,
} from "../lib/soundEffects";
import {
  isTauriRuntime,
  listAudioInputDevices,
  listCaptureWindows,
  type AudioDeviceInfo,
  type WindowInfo,
} from "../lib/tauri";
import { useLowSpecMode, useWindowActive } from "../lib/lowSpecMode";
import { useTextScramble } from "../lib/useTextScramble";
import { Modal } from "./Modal";
import { MusicBotPanel } from "./MusicBotPanel";
import { StreamStageCard } from "./StreamStageCard";

const PTT_PRESETS: Array<{
  label: string;
  shortLabel: string;
  vk: number | null;
}> = [
  { label: "Detecção de Voz (Sem PTT)", shortLabel: "VAD AUTO", vk: null },
  { label: "Mouse Lateral 4 (XBUTTON1)", shortLabel: "MOUSE 4", vk: 0x05 },
  { label: "Mouse Lateral 5 (XBUTTON2)", shortLabel: "MOUSE 5", vk: 0x06 },
  { label: "Tecla V", shortLabel: "KEY V", vk: 0x56 },
  { label: "Left Alt", shortLabel: "L-ALT", vk: 0xa4 },
  { label: "Left Ctrl", shortLabel: "L-CTRL", vk: 0xa2 },
];

const NOISE_MODE_OPTIONS: Array<{
  id: NoiseSuppressionMode;
  label: string;
  desktopHint: string;
  webHint: string;
}> = [
  {
    id: "native_rnnoise",
    label: "Neural Rust",
    desktopHint: "RNNoise nativo (<1% CPU) — ideal para headsets",
    webHint: "RNNoise WASM sob demanda",
  },
  {
    id: "webrtc_aec",
    label: "WebRTC + Eco",
    desktopHint: "Cancelamento de eco C++ — ideal para caixas de som",
    webHint: "WebRTC AEC + NS nativo do navegador",
  },
  {
    id: "off",
    label: "Bruto",
    desktopHint: "48kHz sem filtros (interface/NVIDIA Broadcast)",
    webHint: "48kHz sem filtros",
  },
];

const SCREEN_PRESET_ORDER: ScreenSharePresetId[] = [
  "720p30",
  "720p60",
  "1080p30",
  "1080p60",
  "1440p60",
];

const EQ_MULTIPLIERS = [0.45, 0.75, 1.0, 0.65, 0.9, 0.55, 0.95, 0.7, 0.5, 0.8];

const EMPTY_MEMBERS: ServerMemberWithProfile[] = [];
const EMPTY_ROLES: ServerRoleRow[] = [];

/**
 * Isolated equalizer component — the ONLY subscriber to `useBrowserMicRms()`
 * so real-time audio meter ticks never re-render the rest of VoiceControlsPanel.
 */
const VoiceEqualizerBar = memo(function VoiceEqualizerBar({
  muted,
  active,
}: {
  muted: boolean;
  active: boolean;
}) {
  const rms = useBrowserMicRms();
  const rmsBase = muted
    ? 0.05
    : active
      ? Math.min(1, Math.max(0.1, rms * 3.4))
      : 0.06;

  return (
    <div
      className="h-9 sm:h-8 px-1.5 sm:px-2.5 rounded-lg bg-[#09090B] hairline-box flex items-end gap-[2px] sm:gap-[3px] py-1.5 shrink-0"
      title="Medidor de voz em tempo real"
    >
      {EQ_MULTIPLIERS.map((mult, idx) => {
        const barHeight = Math.max(
          16,
          Math.min(100, Math.round(rmsBase * mult * 100)),
        );
        const isHot = !muted && barHeight > 45;
        return (
          <span
            key={idx}
            className={`w-[2.5px] sm:w-[3px] rounded-full transition-all duration-100 ${
              idx >= 6 ? "hidden sm:block" : ""
            }`}
            style={{
              height: `${barHeight}%`,
              backgroundColor: muted
                ? "#52525B"
                : isHot
                  ? "#B91C1C"
                  : "rgba(255, 255, 255, 0.28)",
            }}
          />
        );
      })}
    </div>
  );
});

/**
 * Live RMS + Neural VAD meter displayed ONLY while the Audio Settings popover is open.
 */
const MicCalibrationMeter = memo(function MicCalibrationMeter({
  vadThreshold,
}: {
  vadThreshold: number;
}) {
  const rms = useBrowserMicRms();
  const vad = useBrowserMicVad();
  const rmsPct = Math.min(100, Math.round(rms * 350));
  const vadPct = Math.min(100, Math.round(vad * 100));
  const thresholdPct = Math.min(95, Math.round(vadThreshold * 100));

  return (
    <div className="space-y-1.5 p-2 rounded-lg bg-[#09090B] hairline-box">
      <div className="flex items-center justify-between font-mono text-[10px]">
        <span className="text-[#A1A1AA]">NÍVEL / VAD NEURAL</span>
        <span className={vad >= vadThreshold ? "text-emerald-400" : "text-[#71717A]"}>
          VAD {vadPct}%
        </span>
      </div>
      <div className="relative h-2 rounded-full bg-[#16161C] overflow-hidden">
        <div
          className="h-full rounded-full transition-[width] duration-75"
          style={{
            width: `${Math.max(rmsPct, vadPct)}%`,
            backgroundColor: vad >= vadThreshold ? "#10B981" : "#B91C1C",
          }}
        />
        {thresholdPct > 1 && (
          <div
            className="absolute top-0 bottom-0 w-0.5 bg-[#FAFAFA]/85"
            style={{ left: `${thresholdPct}%` }}
            title={`Limiar do Noise Gate: ${thresholdPct}%`}
          />
        )}
      </div>
    </div>
  );
});

/**
 * On-demand connection quality + RTT/loss stats badge (zero background timer).
 */
const VoiceConnectionBadge = memo(function VoiceConnectionBadge({
  quality,
  connected,
}: {
  quality: VoiceConnectionQuality;
  connected: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [stats, setStats] = useState<VoiceConnectionStats | null>(null);

  useEffect(() => {
    if (!open || !connected) return;
    let cancelled = false;
    const poll = () => {
      void getVoiceConnectionStats().then((res) => {
        if (!cancelled) setStats(res);
      });
    };
    poll();
    const id = setInterval(poll, 2000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [open, connected]);

  if (!connected) return null;

  const colorClass =
    quality === "excellent" || quality === "good"
      ? "text-emerald-400"
      : quality === "poor"
        ? "text-amber-400"
        : quality === "lost"
          ? "text-[#F87171]"
          : "text-[#A1A1AA]";

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          className="px-1.5 py-0.5 rounded bg-[#09090B] hover:bg-[#16161C] hairline-box flex items-center gap-1 font-mono text-[10px] transition-colors shrink-0"
          title="Ver latência (ping) e qualidade da conexão"
        >
          <Wifi className={`w-3 h-3 ${colorClass}`} strokeWidth={1.75} />
          {stats?.rttMs !== null && stats?.rttMs !== undefined && (
            <span className={colorClass}>{stats.rttMs}ms</span>
          )}
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          side="top"
          align="start"
          sideOffset={8}
          className="w-52 rounded-xl bg-[#101014]/95 border border-white/10 p-3 shadow-2xl z-[80] text-[11px] font-mono text-[#FAFAFA] space-y-1.5 animate-popover-in"
        >
          <div className="flex items-center justify-between text-[#A1A1AA]">
            <span>CONEXÃO VOZ</span>
            <span className={colorClass}>{quality.toUpperCase()}</span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-[#71717A]">Ping (RTT)</span>
            <span>{stats?.rttMs != null ? `${stats.rttMs} ms` : "—"}</span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-[#71717A]">Perda pacotes</span>
            <span>
              {stats?.packetLossPct != null ? `${stats.packetLossPct}%` : "0%"}
            </span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-[#71717A]">Codec</span>
            <span>{stats?.audioCodec ?? "OPUS"}</span>
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
});

export interface VoiceControlsPanelProps {
  chatCollapsed?: boolean;
  onToggleChatCollapsed?: () => void;
  totalUnreadCount?: number;
  onlineCount?: number;
  onOpenLeftDrawer?: () => void;
  onOpenRightDrawer?: () => void;
}

export function VoiceControlsPanel({
  chatCollapsed = false,
  onToggleChatCollapsed,
  totalUnreadCount = 0,
  onlineCount = 0,
  onOpenLeftDrawer,
  onOpenRightDrawer,
}: VoiceControlsPanelProps = {}) {
  const selfUserId = useAuthStore((s) => s.user?.id);
  const selfProfile = useAuthStore((s) => s.profile);
  const activeServerId = useServerStore((s) => s.activeServerId);
  const servers = useServerStore((s) => s.servers);
  const serverMembers = useServerStore((s) =>
    activeServerId
      ? (s.membersByServer[activeServerId] ?? EMPTY_MEMBERS)
      : EMPTY_MEMBERS,
  );
  const serverRoles = useServerStore((s) =>
    activeServerId
      ? (s.rolesByServer[activeServerId] ?? EMPTY_ROLES)
      : EMPTY_ROLES,
  );
  const activeServer = useMemo(
    () => servers.find((s) => s.id === activeServerId) ?? null,
    [servers, activeServerId],
  );
  const memberByUserId = useMemo(
    () => new Map(serverMembers.map((m) => [m.user_id, m])),
    [serverMembers],
  );
  const rolesById = useMemo(
    () => new Map(serverRoles.map((r) => [r.id, r])),
    [serverRoles],
  );

  const connectionStatus = useVoiceStore((s) => s.connectionStatus);
  const activeVoiceChannelId = useVoiceStore((s) => s.activeVoiceChannelId);
  const activeVoiceChannelName = useVoiceStore((s) => s.activeVoiceChannelName);
  const peers = useVoiceStore((s) => s.peers);
  const muted = useVoiceStore((s) => s.muted);
  const deafened = useVoiceStore((s) => s.deafened);
  const speaking = useVoiceStore((s) => s.speaking);
  const rnnoiseEnabled = useVoiceStore((s) => s.rnnoiseEnabled);
  const noiseSuppressionMode = useVoiceStore((s) => s.noiseSuppressionMode);
  const vadGateThreshold = useVoiceStore((s) => s.vadGateThreshold);
  const inputGain = useVoiceStore((s) => s.inputGain);
  const onlineByServer = usePresenceStore((s) => s.onlineByServer);
  const currentGame = usePresenceStore((s) => s.currentGame);
  const friendsProfileCache = useFriendsStore((s) => s.profileCache);
  const musicCurrent = useMusicStore((s) => s.current);
  const musicIsPlaying = useMusicStore((s) => s.isPlaying);
  const pttKey = useVoiceStore((s) => s.pttKey);
  const selectedMicDeviceId = useVoiceStore((s) => s.selectedMicDeviceId);
  const selectedOutputDeviceId = useVoiceStore((s) => s.selectedOutputDeviceId);
  const screenSharePreset = useVoiceStore((s) => s.screenSharePreset);
  const sharingWindow = useVoiceStore((s) => s.sharingWindow);
  const userVolumes = useVoiceStore((s) => s.userVolumes);
  const screenVolumes = useVoiceStore((s) => s.screenVolumes);
  const error = useVoiceStore((s) => s.error);

  const leaveVoiceChannel = useVoiceStore((s) => s.leaveVoiceChannel);
  const toggleMute = useVoiceStore((s) => s.toggleMute);
  const toggleDeafen = useVoiceStore((s) => s.toggleDeafen);
  const toggleRnnoise = useVoiceStore((s) => s.toggleRnnoise);
  const setNoiseSuppressionMode = useVoiceStore((s) => s.setNoiseSuppressionMode);
  const setVadGateThreshold = useVoiceStore((s) => s.setVadGateThreshold);
  const setInputGain = useVoiceStore((s) => s.setInputGain);
  const setSelectedMicDeviceId = useVoiceStore((s) => s.setSelectedMicDeviceId);
  const setSelectedOutputDeviceId = useVoiceStore(
    (s) => s.setSelectedOutputDeviceId,
  );
  const setScreenSharePreset = useVoiceStore((s) => s.setScreenSharePreset);
  const setPushToTalkKey = useVoiceStore((s) => s.setPushToTalkKey);
  const startWindowShare = useVoiceStore((s) => s.startWindowShare);
  const switchWindowShareAudio = useVoiceStore((s) => s.switchWindowShareAudio);
  const stopWindowShare = useVoiceStore((s) => s.stopWindowShare);
  const setUserVolume = useVoiceStore((s) => s.setUserVolume);
  const setScreenVolume = useVoiceStore((s) => s.setScreenVolume);

  const browserMedia = useBrowserRemoteMedia();
  const isDesktop = isTauriRuntime();
  const browserScreenShareSupported = canBrowserScreenShare();
  const outputSelectionSupported = supportsAudioOutputSelection();
  const [systemSoundVolume, setSystemSoundVolume] = useSystemSoundVolume();
  const [lowSpecMode, setLowSpecMode] = useLowSpecMode();
  const windowActive = useWindowActive();

  const [devices, setDevices] = useState<AudioDeviceInfo[]>([]);
  const [outputDevices, setOutputDevices] = useState<
    Array<{ id: string; name: string }>
  >([]);
  const [windows, setWindows] = useState<WindowInfo[]>([]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [audioSwitchOpen, setAudioSwitchOpen] = useState(false);
  const [settingsPopoverOpen, setSettingsPopoverOpen] = useState(false);
  const [selectedAudioMode, setSelectedAudioMode] = useState<ScreenAudioMode>(
    isDesktop ? "exclude_self" : "exclude_self",
  );
  const [selectedAudioWindow, setSelectedAudioWindow] =
    useState<WindowInfo | null>(null);
  const [pinnedUserId, setPinnedUserId] = useState<string | null>(null);
  const [stageExpanded, setStageExpanded] = useState(true);
  const [layoutResetNotice, setLayoutResetNotice] = useState(false);

  const showVoiceStage = Boolean(
    activeVoiceChannelName &&
      (stageExpanded || chatCollapsed),
  );

  // Automatically pause remote video RTP decoding when user collapses the voice stage!
  useEffect(() => {
    const shouldPause = Boolean(activeVoiceChannelName && !showVoiceStage);
    setRemoteVideoPaused("stage_collapsed", shouldPause);
    return () => {
      setRemoteVideoPaused("stage_collapsed", false);
    };
  }, [activeVoiceChannelName, showVoiceStage]);

  // Stop local mic test whenever the settings popover closes
  useEffect(() => {
    if (!settingsPopoverOpen && browserMedia.micTesting) {
      void stopLocalMicTest();
    }
  }, [settingsPopoverOpen, browserMedia.micTesting]);

  const handleResetLayout = () => {
    if (typeof document !== "undefined" && document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {});
    }
    setPinnedUserId(null);
    setStageExpanded(true);
    setPickerOpen(false);
    setAudioSwitchOpen(false);
    setSettingsPopoverOpen(false);
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("cafofo:reset-layout"));
    }
    setLayoutResetNotice(true);
    setTimeout(() => setLayoutResetNotice(false), 2400);
  };

  useEffect(() => {
    const refreshDevices = () => {
      if (isDesktop && noiseSuppressionMode === "native_rnnoise") {
        void listAudioInputDevices()
          .then(setDevices)
          .catch(() => {});
      } else {
        void listBrowserAudioInputs()
          .then((list) =>
            setDevices(
              list.map((d, idx) => ({
                id: d.id,
                name: d.name,
                direction: "Input",
                is_default: idx === 0,
                sample_rate: 48000,
                channels: 1,
              })),
            ),
          )
          .catch(() => {});
      }
      if (outputSelectionSupported) {
        void listBrowserAudioOutputs()
          .then(setOutputDevices)
          .catch(() => {});
      }
    };

    refreshDevices();
    if (typeof navigator !== "undefined" && navigator.mediaDevices) {
      navigator.mediaDevices.addEventListener?.("devicechange", refreshDevices);
      return () => {
        navigator.mediaDevices.removeEventListener?.(
          "devicechange",
          refreshDevices,
        );
      };
    }
  }, [
    isDesktop,
    noiseSuppressionMode,
    outputSelectionSupported,
    browserMedia.connected,
    settingsPopoverOpen,
  ]);

  const sortWindowsWithActiveGameFirst = (list: WindowInfo[]): WindowInfo[] => {
    const activeGameProc = currentGame?.process_name?.toLowerCase() ?? "";
    const activeGameName = currentGame?.game_name?.toLowerCase() ?? "";
    return [...list].sort((a, b) => {
      const aMatch =
        (activeGameProc && a.process_name.toLowerCase() === activeGameProc) ||
        (activeGameName && a.title.toLowerCase().includes(activeGameName));
      const bMatch =
        (activeGameProc && b.process_name.toLowerCase() === activeGameProc) ||
        (activeGameName && b.title.toLowerCase().includes(activeGameName));
      if (aMatch && !bMatch) return -1;
      if (!aMatch && bMatch) return 1;
      return a.title.localeCompare(b.title);
    });
  };

  const openWindowPicker = async () => {
    if (isDesktop) {
      const list = await listCaptureWindows().catch(() => []);
      const sorted = sortWindowsWithActiveGameFirst(list);
      setWindows(sorted);
      // Pre-select active detected game if present so 1-click game streaming is effortless
      const activeGameProc = currentGame?.process_name?.toLowerCase();
      const matchedGameWin = activeGameProc
        ? sorted.find((w) => w.process_name.toLowerCase() === activeGameProc)
        : null;
      if (matchedGameWin) {
        setSelectedAudioMode("include_pid");
        setSelectedAudioWindow(matchedGameWin);
      } else {
        setSelectedAudioMode("exclude_self");
        setSelectedAudioWindow(null);
      }
      setPickerOpen(true);
      return;
    }
    if (browserScreenShareSupported) {
      setPickerOpen(true);
    }
  };

  const handleConfirmScreenShare = async () => {
    const spec = SCREEN_SHARE_PRESETS[screenSharePreset];
    const effectiveMode: ScreenAudioMode =
      selectedAudioMode === "include_pid" && !selectedAudioWindow
        ? "exclude_self"
        : selectedAudioMode;
    const title =
      effectiveMode === "include_pid" && selectedAudioWindow
        ? selectedAudioWindow.title
        : isDesktop
          ? `Tela (${spec.label})`
          : "Transmissão Web";

    setPickerOpen(false);
    try {
      await startWindowShare({
        hwnd: selectedAudioWindow?.hwnd ?? Date.now(),
        pid:
          effectiveMode === "include_pid"
            ? (selectedAudioWindow?.pid ?? 0)
            : 0,
        title,
        targetFps: spec.fps,
        shareAudio: effectiveMode !== "none",
        preset: screenSharePreset,
        audioMode: effectiveMode,
      });
    } catch (err) {
      const name = err instanceof Error ? err.name : "";
      if (name !== "NotAllowedError" && name !== "AbortError") {
        const msg = err instanceof Error ? err.message : String(err);
        useVoiceStore.setState({ error: msg });
      }
    }
  };

  const peerList = useMemo(() => {
    const byId = new Map<string, PeerState>();
    for (const p of Object.values(peers)) {
      byId.set(p.user_id, p);
    }

    if (activeVoiceChannelId && selfUserId && !byId.has(selfUserId)) {
      const spec = SCREEN_SHARE_PRESETS[sharingWindow?.preset ?? screenSharePreset];
      byId.set(selfUserId, {
        user_id: selfUserId,
        display_name:
          selfProfile?.display_name || selfProfile?.username || "Você",
        muted,
        deafened,
        speaking,
        noise_suppression: rnnoiseEnabled,
        reconnecting: false,
        game_presence: null,
        screen_sharing: sharingWindow
          ? {
              room_id: activeVoiceChannelId,
              user_id: selfUserId,
              stream_id: `win-${sharingWindow.hwnd}`,
              source_title: sharingWindow.title,
              width: spec.width,
              height: spec.height,
              fps: spec.fps,
              has_audio: sharingWindow.audioMode !== "none",
            }
          : null,
      });
    }

    if (activeVoiceChannelId) {
      const serverOnline = activeServerId
        ? (onlineByServer[activeServerId] ?? {})
        : {};
      const liveKitIds = new Set<string>([
        ...browserMedia.remoteParticipantIds,
        ...Object.keys(browserMedia.remoteVideoByUser),
      ]);
      for (const uid of liveKitIds) {
        if (!uid || uid === selfUserId || byId.has(uid)) continue;
        const member = memberByUserId.get(uid);
        const cachedProf = friendsProfileCache[uid];
        const presVoice = serverOnline[uid]?.voice_state;
        const displayName =
          member?.nickname ||
          member?.profile?.display_name ||
          member?.profile?.username ||
          cachedProf?.display_name ||
          cachedProf?.username ||
          presVoice?.display_name ||
          uid.slice(0, 8);
        const hasVideo = Boolean(browserMedia.remoteVideoByUser[uid]);
        byId.set(uid, {
          user_id: uid,
          display_name: displayName,
          muted: Boolean(presVoice?.muted),
          deafened: Boolean(presVoice?.deafened),
          speaking: Boolean(presVoice?.speaking),
          noise_suppression: true,
          reconnecting: false,
          game_presence: serverOnline[uid]?.game_presence ?? null,
          screen_sharing:
            hasVideo || presVoice?.is_streaming
              ? {
                  room_id: activeVoiceChannelId,
                  user_id: uid,
                  stream_id: `livekit-${uid}`,
                  source_title: "Transmissão ao vivo",
                  width: 1920,
                  height: 1080,
                  fps: 60,
                  has_audio: true,
                }
              : null,
        });
      }
    }

    const list = Array.from(byId.values());
    const isPeerStreaming = (uid: string, hasShare: boolean) =>
      Boolean(
        hasShare ||
          (uid === selfUserId
            ? browserMedia.localScreenVideoTrack
            : browserMedia.remoteVideoByUser[uid]),
      );
    return list.sort((a, b) => {
      if (a.user_id === pinnedUserId) return -1;
      if (b.user_id === pinnedUserId) return 1;
      const aStreaming = isPeerStreaming(a.user_id, Boolean(a.screen_sharing));
      const bStreaming = isPeerStreaming(b.user_id, Boolean(b.screen_sharing));
      if (aStreaming && !bStreaming) return -1;
      if (!aStreaming && bStreaming) return 1;
      return a.display_name.localeCompare(b.display_name);
    });
  }, [
    peers,
    activeVoiceChannelId,
    activeServerId,
    onlineByServer,
    friendsProfileCache,
    memberByUserId,
    selfUserId,
    selfProfile?.display_name,
    selfProfile?.username,
    muted,
    deafened,
    speaking,
    rnnoiseEnabled,
    sharingWindow,
    screenSharePreset,
    pinnedUserId,
    browserMedia.remoteParticipantIds,
    browserMedia.remoteVideoByUser,
    browserMedia.localScreenVideoTrack,
  ]);

  const activeStreamCount = useMemo(
    () =>
      peerList.filter((p) =>
        Boolean(
          p.screen_sharing ||
            (p.user_id === selfUserId
              ? browserMedia.localScreenVideoTrack
              : browserMedia.remoteVideoByUser[p.user_id]),
        ),
      ).length,
    [
      peerList,
      selfUserId,
      browserMedia.remoteVideoByUser,
      browserMedia.localScreenVideoTrack,
    ],
  );

  const scrambledChannelStatus = useTextScramble(
    activeVoiceChannelName
      ? activeStreamCount > 0
        ? `${activeVoiceChannelName} • ${activeStreamCount} STREAM`
        : activeVoiceChannelName
      : "STANDBY",
    Boolean(activeVoiceChannelName),
    480,
  );

  const activePttPreset =
    PTT_PRESETS.find((p) => p.vk === pttKey) ?? PTT_PRESETS[0];

  const telemetryNoiseLabel = browserMedia.nativeRnnoiseActive
    ? "RUST RNNOISE"
    : browserMedia.webRnnoiseActive
      ? "RNNOISE WASM"
      : noiseSuppressionMode === "webrtc_aec"
        ? "WEBRTC AEC"
        : noiseSuppressionMode === "native_rnnoise"
          ? isDesktop
            ? "RUST RNNOISE"
            : "WEBRTC NS"
          : "48kHz RAW";

  const loopbackLabel =
    browserMedia.loopbackMode === "ProcessTreeIsolated"
      ? "WASAPI ISOLADO"
      : browserMedia.loopbackMode === "ProcessTreeExcluded"
        ? "WASAPI SEM ECO"
        : browserMedia.loopbackMode === "StandardSystemFallback"
          ? "LOOPBACK PC"
          : null;

  const canShowStagePanel = showVoiceStage && peerList.length > 0;

  return (
    <Tooltip.Provider delayDuration={180}>
      <section
        className={`relative bg-[#101014] hairline-t select-none pb-[env(safe-area-inset-bottom)] flex flex-col ${
          chatCollapsed ? "flex-1 min-h-0" : "shrink-0"
        }`}
      >
        {/* Toast Flutuante de Confirmação de Reset de Layout */}
        {layoutResetNotice && (
          <div className="px-3 py-1.5 bg-[#09090B] hairline-b flex items-center justify-center gap-2 text-[11px] font-mono text-emerald-400 animate-cyber-slide shrink-0">
            <Check className="w-3.5 h-3.5 text-emerald-400" strokeWidth={1.75} />
            <span>Layout e janelas reencaixados no grid principal</span>
          </div>
        )}

        {/* Palco Expandido quando Chat está Recolhido e sem Call Ativa */}
        {chatCollapsed && !canShowStagePanel && (
          <div className="flex-1 min-h-0 flex flex-col bg-[#16161C] hairline-b animate-cyber-slide">
            <header className="h-14 px-3 sm:px-5 crimson-header-glow crimson-header-animated-border hairline-b flex items-center justify-between gap-2 shrink-0">
              <div className="flex items-center gap-2 min-w-0">
                {onOpenLeftDrawer && (
                  <button
                    type="button"
                    onClick={onOpenLeftDrawer}
                    className="md:hidden min-h-[38px] min-w-[38px] rounded-lg bg-[#101014] hairline-box text-[#FAFAFA] flex items-center justify-center shrink-0"
                    aria-label="Abrir servidores e canais"
                  >
                    <PanelLeft className="w-4 h-4" strokeWidth={1.5} />
                  </button>
                )}
                <Radio className="w-4 h-4 text-[#EF4444] shrink-0" strokeWidth={1.5} />
                <span className="text-sm font-semibold text-[#FAFAFA] truncate">
                  Palco de Voz & Transmissões
                </span>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {onToggleChatCollapsed && (
                  <button
                    type="button"
                    onClick={onToggleChatCollapsed}
                    className="relative min-h-[36px] px-3 py-1.5 rounded-lg btn-crimson-vivid text-xs font-medium text-[#FAFAFA] flex items-center gap-1.5"
                  >
                    <MessageSquare className="w-3.5 h-3.5" strokeWidth={1.5} />
                    <span>Abrir Chat</span>
                    {totalUnreadCount > 0 && (
                      <span className="px-1.5 py-0.5 rounded-full bg-[#09090B]/85 border border-white/25 font-mono text-[10px] leading-none text-[#FAFAFA]">
                        {totalUnreadCount > 99 ? "99+" : totalUnreadCount}
                      </span>
                    )}
                  </button>
                )}
                {onOpenRightDrawer && (
                  <button
                    type="button"
                    onClick={onOpenRightDrawer}
                    className="md:hidden min-h-[38px] px-2.5 rounded-lg bg-[#101014] hairline-box text-[#FAFAFA] flex items-center gap-1.5 font-mono text-[11px]"
                    aria-label="Abrir lista de membros"
                  >
                    <Users className="w-4 h-4 text-[#A1A1AA]" strokeWidth={1.5} />
                    <span>{onlineCount}</span>
                  </button>
                )}
              </div>
            </header>

            <div className="flex-1 flex flex-col items-center justify-center p-8 text-center space-y-3">
              <div className="w-12 h-12 rounded-2xl bg-[#101014] hairline-box flex items-center justify-center">
                <Radio className="w-5 h-5 text-[#EF4444]" strokeWidth={1.5} />
              </div>
              <div className="space-y-1">
                <p className="text-sm font-medium text-[#FAFAFA]">
                  Chat recolhido — Palco pronto para foco total
                </p>
                <p className="text-xs text-[#71717A] max-w-sm">
                  Entre em uma sala de voz na barra lateral para ver transmissões em tela ampla ou reabra o chat quando quiser.
                </p>
              </div>
              {onToggleChatCollapsed && (
                <button
                  type="button"
                  onClick={onToggleChatCollapsed}
                  className="min-h-[38px] px-4 py-2 rounded-xl bg-[#101014] hover:bg-[#1E1E26] hairline-box text-xs text-[#FAFAFA] flex items-center gap-2 transition-colors"
                >
                  <PanelTopOpen className="w-3.5 h-3.5 text-[#EF4444]" strokeWidth={1.5} />
                  <span>Mostrar Chat de Texto</span>
                  {totalUnreadCount > 0 && (
                    <span className="px-1.5 py-0.5 rounded-full bg-[#B91C1C] font-mono text-[10px] leading-none text-[#FAFAFA]">
                      {totalUnreadCount}
                    </span>
                  )}
                </button>
              )}
            </div>
          </div>
        )}

        {/* Palco de Voz & Grade de Transmissões Simultâneas */}
        {canShowStagePanel && (
          <div
            className={`relative w-full p-2.5 sm:p-3 bg-[#16161C] hairline-b flex flex-col gap-2.5 overflow-y-auto animate-cyber-slide ${
              chatCollapsed ? "flex-1 min-h-0" : "max-h-[42dvh]"
            }`}
          >
            <div className="flex items-center justify-between text-xs gap-2 shrink-0">
              <div className="flex items-center gap-2 min-w-0">
                {chatCollapsed && onOpenLeftDrawer && (
                  <button
                    type="button"
                    onClick={onOpenLeftDrawer}
                    className="md:hidden min-h-[36px] min-w-[36px] rounded-lg bg-[#101014] hairline-box text-[#FAFAFA] flex items-center justify-center shrink-0"
                    aria-label="Abrir servidores e canais"
                  >
                    <PanelLeft className="w-4 h-4" strokeWidth={1.5} />
                  </button>
                )}
                <Radio
                  className="w-3.5 h-3.5 text-[#EF4444] shrink-0"
                  strokeWidth={1.5}
                />
                <span className="font-semibold tracking-tight text-[#FAFAFA] truncate">
                  Palco de Voz & Transmissões
                </span>
                <span className="font-mono text-[11px] text-[#A1A1AA] shrink-0">
                  ({peerList.length})
                </span>
              </div>
              <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
                {browserMedia.audioPlaybackBlocked && (
                  <button
                    type="button"
                    onClick={() => void unlockBrowserAudioPlayback()}
                    className="min-h-[36px] px-2.5 py-1 rounded-lg btn-crimson-vivid text-[11px] font-medium text-[#FAFAFA]"
                  >
                    Ativar Áudio
                  </button>
                )}
                {onToggleChatCollapsed && (
                  <button
                    type="button"
                    onClick={onToggleChatCollapsed}
                    className={`min-h-[36px] px-2.5 py-1 rounded-lg text-[11px] flex items-center gap-1.5 transition-colors ${
                      chatCollapsed
                        ? "btn-crimson-vivid font-medium text-[#FAFAFA]"
                        : "bg-[#101014] hover:bg-[#1E1E26] hairline-box text-[#A1A1AA] hover:text-[#FAFAFA]"
                    }`}
                    title={
                      chatCollapsed
                        ? "Mostrar chat de texto"
                        : "Recolher chat e expandir palco"
                    }
                  >
                    {chatCollapsed ? (
                      <>
                        <MessageSquare className="w-3.5 h-3.5" strokeWidth={1.5} />
                        <span>Abrir Chat</span>
                        {totalUnreadCount > 0 && (
                          <span className="px-1.5 py-0.5 rounded-full bg-[#09090B]/85 border border-white/25 font-mono text-[10px] leading-none text-[#FAFAFA]">
                            {totalUnreadCount > 99 ? "99+" : totalUnreadCount}
                          </span>
                        )}
                      </>
                    ) : (
                      <>
                        <PanelTopClose
                          className="w-3.5 h-3.5 text-[#EF4444]"
                          strokeWidth={1.5}
                        />
                        <span className="hidden lg:inline">Expandir Palco</span>
                      </>
                    )}
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleResetLayout}
                  className="min-h-[36px] px-2.5 py-1 rounded-lg bg-[#101014] hover:bg-[#1E1E26] hairline-box text-[11px] text-[#A1A1AA] hover:text-[#FAFAFA] flex items-center gap-1 transition-colors"
                  title="Resetar Layout / Encaixar Janelas"
                >
                  <RotateCcw className="w-3 h-3 text-[#EF4444]" strokeWidth={1.5} />
                  <span className="hidden xl:inline">Encaixar Janelas</span>
                </button>
                {!chatCollapsed && (
                  <button
                    type="button"
                    onClick={() => setStageExpanded(false)}
                    className="min-h-[36px] px-2.5 py-1 rounded-lg bg-[#101014] hover:bg-[#1E1E26] hairline-box text-[11px] text-[#A1A1AA] hover:text-[#FAFAFA] flex items-center gap-1 transition-colors"
                    title="Recolher palco (pausa decode de vídeo e economiza GPU)"
                  >
                    <Minimize2 className="w-3 h-3" strokeWidth={1.5} />
                    <span className="hidden sm:inline">Recolher</span>
                  </button>
                )}
                {chatCollapsed && onOpenRightDrawer && (
                  <button
                    type="button"
                    onClick={onOpenRightDrawer}
                    className="md:hidden min-h-[36px] px-2 rounded-lg bg-[#101014] hairline-box text-[#FAFAFA] flex items-center gap-1 font-mono text-[11px]"
                    aria-label="Abrir lista de membros"
                  >
                    <Users className="w-3.5 h-3.5 text-[#A1A1AA]" strokeWidth={1.5} />
                    <span>{onlineCount}</span>
                  </button>
                )}
              </div>
            </div>

            {(() => {
              const pinnedPeer = pinnedUserId
                ? (peerList.find((p) => p.user_id === pinnedUserId) ?? null)
                : null;
              const unpinnedPeers = pinnedPeer
                ? peerList.filter((p) => p.user_id !== pinnedPeer.user_id)
                : peerList;

              const renderPeerCard = (peer: PeerState, isPinned: boolean) => {
                const vol = userVolumes[peer.user_id] ?? 100;
                const streamVol = peer.screen_sharing
                  ? (screenVolumes[peer.screen_sharing.stream_id] ?? 100)
                  : 100;
                const isSelfPeer = peer.user_id === selfUserId;
                const remoteVideoTrack = isSelfPeer
                  ? browserMedia.localScreenVideoTrack
                  : (browserMedia.remoteVideoByUser[peer.user_id] ?? null);
                const member = memberByUserId.get(peer.user_id);
                const peerProfile =
                  member?.profile ??
                  friendsProfileCache[peer.user_id] ??
                  (isSelfPeer ? selfProfile : null);
                const assignedRole =
                  member?.custom_role ??
                  (member?.role_id
                    ? (rolesById.get(member.role_id) ?? null)
                    : null);
                const roleBadge = assignedRole
                  ? {
                      label: assignedRole.name,
                      color: assignedRole.color || "#B91C1C",
                    }
                  : activeServer?.owner_id === peer.user_id ||
                      member?.role === "owner"
                    ? { label: "DONO", color: "#EF4444" }
                    : member?.role === "admin"
                      ? { label: "ADMIN", color: "#EF4444" }
                      : null;

                return (
                  <StreamStageCard
                    key={peer.user_id}
                    peer={peer}
                    profile={peerProfile}
                    roleBadge={roleBadge}
                    isSelf={isSelfPeer}
                    isPinned={isPinned}
                    theaterMode={chatCollapsed}
                    userVolume={vol}
                    streamVolume={streamVol}
                    remoteVideoTrack={remoteVideoTrack}
                    selfPreviewAutoPaused={
                      isSelfPeer &&
                      Boolean(remoteVideoTrack) &&
                      (lowSpecMode || !windowActive || Boolean(currentGame))
                    }
                    onTogglePin={() =>
                      setPinnedUserId(isPinned ? null : peer.user_id)
                    }
                    onUserVolumeChange={(val) => setUserVolume(peer.user_id, val)}
                    onStreamVolumeChange={(val) => {
                      if (peer.screen_sharing) {
                        setScreenVolume(peer.screen_sharing.stream_id, val);
                      }
                    }}
                  />
                );
              };

              if (pinnedPeer) {
                return (
                  <div className="flex flex-col gap-3 w-full">
                    <div
                      className="w-full aspect-video mx-auto shrink-0"
                      style={{
                        maxWidth: chatCollapsed
                          ? "min(100%, calc(60dvh * 16 / 9))"
                          : "min(100%, calc(29dvh * 16 / 9))",
                      }}
                    >
                      {renderPeerCard(pinnedPeer, true)}
                    </div>

                    {unpinnedPeers.length > 0 && (
                      <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-2.5 w-full shrink-0 items-start">
                        {unpinnedPeers.map((peer) => renderPeerCard(peer, false))}
                      </div>
                    )}
                  </div>
                );
              }

              const unpinnedGridClass = chatCollapsed
                ? peerList.length === 1
                  ? "grid-cols-1 max-w-4xl mx-auto"
                  : peerList.length === 2
                    ? "grid-cols-1 md:grid-cols-2 max-w-6xl mx-auto"
                    : "grid-cols-1 sm:grid-cols-2 xl:grid-cols-3"
                : "grid-cols-1 sm:grid-cols-2 xl:grid-cols-3";

              return (
                <div
                  className={`relative w-full grid gap-3 items-start content-start ${unpinnedGridClass}`}
                >
                  {peerList.map((peer) => renderPeerCard(peer, false))}
                </div>
              );
            })()}
          </div>
        )}

        {/* Barra Inferior Compacta de Controle de Voz & Equalizador Isolado */}
        <div className="px-2.5 sm:px-3.5 py-2 flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5 min-w-0">
          {/* Esquerda: Status + Equalizador + Telemetria + Ping */}
          <div className="flex items-center gap-2 xl:gap-3 min-w-[140px] flex-1 overflow-hidden">
            <VoiceEqualizerBar
              muted={muted || deafened}
              active={Boolean(activeVoiceChannelName)}
            />

            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 sm:gap-2 min-w-0">
                <span
                  className={`w-2 h-2 rounded-full shrink-0 ${
                    connectionStatus === "connected"
                      ? "bg-emerald-400 animate-radar-pulse"
                      : connectionStatus === "connecting" ||
                          connectionStatus === "reconnecting"
                        ? "bg-amber-400 animate-pulse"
                        : "bg-[#71717A]"
                  }`}
                />
                <span className="text-xs font-semibold text-[#FAFAFA] truncate">
                  {scrambledChannelStatus}
                </span>
                <VoiceConnectionBadge
                  quality={browserMedia.connectionQuality}
                  connected={browserMedia.connected}
                />
                {activeVoiceChannelName &&
                  !stageExpanded &&
                  peerList.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setStageExpanded(true)}
                      className="min-h-[32px] px-2 py-0.5 rounded bg-[#16161C] hairline-box text-[10px] text-[#A1A1AA] hover:text-[#FAFAFA] flex items-center gap-1 shrink-0"
                    >
                      <Maximize2 className="w-2.5 h-2.5" strokeWidth={1.5} />
                      <span className="hidden sm:inline">
                        Palco ({peerList.length})
                      </span>
                    </button>
                  )}
              </div>

              {/* Telemetria em JetBrains Mono */}
              <div className="hidden xl:flex items-center gap-1.5 font-mono text-[10px] text-[#71717A] mt-0.5 whitespace-nowrap overflow-hidden">
                <span className="truncate">{telemetryNoiseLabel}</span>
                <span className="shrink-0">•</span>
                <span className="shrink-0">48kHz OPUS</span>
                {pttKey !== null && (
                  <>
                    <span className="shrink-0">•</span>
                    <span
                      className={
                        browserMedia.pttActive
                          ? "text-emerald-400 shrink-0"
                          : "text-[#A1A1AA] shrink-0"
                      }
                    >
                      PTT {browserMedia.pttActive ? "ON" : activePttPreset.shortLabel}
                    </span>
                  </>
                )}
                {loopbackLabel && (
                  <>
                    <span className="hidden 2xl:inline shrink-0">•</span>
                    <span className="hidden 2xl:inline text-[#EF4444] truncate">
                      {loopbackLabel}
                    </span>
                  </>
                )}
              </div>
            </div>
          </div>

          {/* Direita: Controles Adaptativos */}
          <div className="flex flex-wrap items-center justify-end gap-1 xl:gap-1.5 shrink-0 max-w-full">
            {browserMedia.audioPlaybackBlocked && (
              <button
                type="button"
                onClick={() => void unlockBrowserAudioPlayback()}
                className="min-h-[38px] px-2.5 rounded-lg btn-crimson-vivid text-[#FAFAFA] text-[11px] font-medium shrink-0"
              >
                Ouvir
              </button>
            )}

            {/* Popover Rápido do Bot de Música */}
            {activeVoiceChannelName && (
              <Popover.Root>
                <Popover.Trigger asChild>
                  <button
                    type="button"
                    className={`min-h-[38px] min-w-[38px] px-2 xl:px-2.5 py-1.5 rounded-lg text-xs font-medium flex items-center justify-center gap-1.5 transition-colors ${
                      musicCurrent
                        ? "bg-[#16161C] text-[#FAFAFA] border border-[#B91C1C]/60"
                        : "bg-[#09090B] hover:bg-[#16161C] hairline-box text-[#A1A1AA] hover:text-[#FAFAFA]"
                    }`}
                    title={
                      musicCurrent
                        ? `Tocando: ${musicCurrent.title}`
                        : "Abrir Bot de Música da Call"
                    }
                    aria-label="Bot de Música"
                  >
                    <Disc3
                      className={`w-4 h-4 sm:w-3.5 sm:h-3.5 shrink-0 ${
                        musicCurrent ? "text-[#EF4444]" : ""
                      } ${musicCurrent && musicIsPlaying ? "animate-spin" : ""}`}
                      style={{ animationDuration: "3.5s" }}
                      strokeWidth={1.6}
                    />
                    <span className="hidden 2xl:inline font-mono text-[11px] max-w-[88px] truncate">
                      {musicCurrent ? musicCurrent.title : "Música"}
                    </span>
                  </button>
                </Popover.Trigger>
                <Popover.Portal>
                  <Popover.Content
                    side="top"
                    align="end"
                    sideOffset={8}
                    collisionPadding={16}
                    avoidCollisions
                    className="w-[min(21rem,calc(100vw-24px))] max-h-[75dvh] overflow-y-auto rounded-2xl scoped-glass shadow-2xl z-[80] animate-popover-in overflow-hidden"
                  >
                    <MusicBotPanel />
                  </Popover.Content>
                </Popover.Portal>
              </Popover.Root>
            )}

            {/* Toggle Rápido Supressor de Ruídos */}
            <Tooltip.Root>
              <Tooltip.Trigger asChild>
                <button
                  type="button"
                  onClick={() => void toggleRnnoise()}
                  className={`min-h-[38px] min-w-[38px] px-2 xl:px-2.5 py-1.5 rounded-lg text-xs font-medium hidden sm:flex items-center justify-center gap-1.5 transition-colors ${
                    rnnoiseEnabled
                      ? "bg-[#16161C] text-[#FAFAFA] border border-[#B91C1C]/60"
                      : "bg-[#09090B] text-[#71717A] hairline-box hover:text-[#A1A1AA]"
                  }`}
                >
                  <AudioLines
                    className={`w-3.5 h-3.5 shrink-0 ${
                      rnnoiseEnabled ? "text-[#EF4444]" : "text-[#71717A]"
                    }`}
                    strokeWidth={1.5}
                  />
                  <span className="hidden 2xl:inline font-mono text-[11px]">
                    {noiseSuppressionMode === "native_rnnoise"
                      ? isDesktop
                        ? "RNNoise"
                        : "Supressor ON"
                      : noiseSuppressionMode === "webrtc_aec"
                        ? "AEC ON"
                        : "Supressor OFF"}
                  </span>
                </button>
              </Tooltip.Trigger>
              <Tooltip.Portal>
                <Tooltip.Content
                  sideOffset={6}
                  className="px-2.5 py-1.5 rounded-lg bg-[#09090B] hairline-box text-[11px] text-[#FAFAFA] shadow-xl z-50 animate-popover-in"
                >
                  {noiseSuppressionMode === "native_rnnoise"
                    ? isDesktop
                      ? "Supressão neural nativa em Rust (nnnoiseless — <1% CPU)"
                      : "Supressão neural de ruído (RNNoise WASM)"
                    : noiseSuppressionMode === "webrtc_aec"
                      ? "WebRTC AEC + Supressão de ruído (ideal para caixa de som)"
                      : "Supressor desligado (Áudio bruto 48kHz)"}
                </Tooltip.Content>
              </Tooltip.Portal>
            </Tooltip.Root>

            {/* Popover Completo de Áudio (Entrada, Saída, 3 Modos NS, Noise Gate, Teste Mic, PTT) */}
            <Popover.Root
              open={settingsPopoverOpen}
              onOpenChange={setSettingsPopoverOpen}
            >
              <Popover.Trigger asChild>
                <button
                  type="button"
                  className="min-h-[38px] min-w-[38px] px-2 xl:px-2.5 py-1.5 rounded-lg bg-[#09090B] hover:bg-[#16161C] hairline-box text-xs text-[#A1A1AA] hover:text-[#FAFAFA] flex items-center justify-center gap-1.5 transition-colors"
                  title={`Configurações de áudio (${activePttPreset.shortLabel})`}
                  aria-label="Configurações de áudio e vídeo"
                >
                  <Settings2
                    className="w-4 h-4 sm:w-3.5 sm:h-3.5 shrink-0"
                    strokeWidth={1.5}
                  />
                  <span className="hidden 2xl:inline font-mono text-[11px]">
                    {activePttPreset.shortLabel}
                  </span>
                </button>
              </Popover.Trigger>
              <Popover.Portal>
                <Popover.Content
                  side="top"
                  align="end"
                  sideOffset={8}
                  collisionPadding={16}
                  avoidCollisions
                  className="w-[min(21rem,calc(100vw-24px))] max-h-[calc(100dvh-28px)] overflow-y-auto rounded-xl scoped-glass p-3.5 shadow-2xl space-y-3 z-[80] text-xs text-[#FAFAFA] animate-popover-in"
                >
                  {/* Dispositivo de Entrada */}
                  <div className="space-y-1.5">
                    <label className="block text-[11px] font-mono uppercase tracking-wider text-[#A1A1AA]">
                      Microfone (Entrada)
                    </label>
                    <select
                      value={selectedMicDeviceId ?? ""}
                      onChange={(e) => {
                        const nextId = e.target.value || null;
                        const matched = nextId
                          ? devices.find((d) => d.id === nextId)
                          : undefined;
                        void setSelectedMicDeviceId(
                          nextId,
                          matched?.name ?? null,
                        );
                      }}
                      className="w-full min-h-[38px] px-2.5 py-1.5 rounded-lg bg-[#09090B] hairline-box text-xs text-[#FAFAFA] focus:outline-none focus:border-[#B91C1C]"
                    >
                      <option value="">Microfone Padrão do Sistema</option>
                      {devices.map((d) => (
                        <option key={d.id} value={d.id}>
                          {d.name}
                        </option>
                      ))}
                    </select>
                  </div>

                  {/* Dispositivo de Saída (Headset vs Caixa de Som via setSinkId) */}
                  {outputSelectionSupported && outputDevices.length > 0 && (
                    <div className="space-y-1.5">
                      <label className="block text-[11px] font-mono uppercase tracking-wider text-[#A1A1AA]">
                        Saída de Áudio (Fone / Caixa)
                      </label>
                      <select
                        value={selectedOutputDeviceId ?? ""}
                        onChange={(e) =>
                          void setSelectedOutputDeviceId(e.target.value || null)
                        }
                        className="w-full min-h-[38px] px-2.5 py-1.5 rounded-lg bg-[#09090B] hairline-box text-xs text-[#FAFAFA] focus:outline-none focus:border-[#B91C1C]"
                      >
                        <option value="">Saída Padrão do Windows</option>
                        {outputDevices.map((d) => (
                          <option key={d.id} value={d.id}>
                            {d.name}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}

                  {/* Modo de Supressão de Ruído (3 Modos — Padrão Discord) */}
                  <div className="space-y-1.5 pt-2 hairline-t">
                    <label className="block text-[11px] font-mono uppercase tracking-wider text-[#A1A1AA]">
                      Redução de Ruído
                    </label>
                    <div className="grid grid-cols-3 gap-1">
                      {NOISE_MODE_OPTIONS.map((opt) => {
                        const active = noiseSuppressionMode === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => void setNoiseSuppressionMode(opt.id)}
                            className={`px-2 py-1.5 rounded-lg text-[11px] font-medium transition-colors text-center ${
                              active
                                ? "bg-[#B91C1C] text-[#FAFAFA]"
                                : "bg-[#09090B] hover:bg-[#16161C] text-[#A1A1AA] hairline-box"
                            }`}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                    <p className="text-[10px] text-[#71717A] leading-snug">
                      {isDesktop
                        ? NOISE_MODE_OPTIONS.find(
                            (o) => o.id === noiseSuppressionMode,
                          )?.desktopHint
                        : NOISE_MODE_OPTIONS.find(
                            (o) => o.id === noiseSuppressionMode,
                          )?.webHint}
                    </p>
                  </div>

                  {/* Noise Gate VAD + Ganho de Entrada (Desktop Neural Nativo) */}
                  {isDesktop && noiseSuppressionMode === "native_rnnoise" && (
                    <div className="space-y-2.5 pt-2 hairline-t">
                      <div className="space-y-1">
                        <div className="flex items-center justify-between text-[11px]">
                          <span className="font-mono uppercase tracking-wider text-[#A1A1AA]">
                            Noise Gate (VAD)
                          </span>
                          <span className="font-mono text-[#FAFAFA]">
                            {vadGateThreshold <= 0.01
                              ? "OFF"
                              : `${Math.round(vadGateThreshold * 100)}%`}
                          </span>
                        </div>
                        <Slider.Root
                          className="relative flex items-center select-none touch-none w-full h-4"
                          value={[Math.round(vadGateThreshold * 100)]}
                          min={0}
                          max={90}
                          step={5}
                          onValueChange={(vals) =>
                            void setVadGateThreshold((vals[0] ?? 35) / 100)
                          }
                        >
                          <Slider.Track className="bg-[#09090B] relative grow rounded-full h-1.5 hairline-box">
                            <Slider.Range className="absolute bg-[#B91C1C] rounded-full h-full" />
                          </Slider.Track>
                          <Slider.Thumb
                            className="block w-3.5 h-3.5 bg-[#FAFAFA] border border-[#B91C1C] rounded-full focus:outline-none"
                            aria-label="Sensibilidade do Noise Gate"
                          />
                        </Slider.Root>
                      </div>

                      <div className="space-y-1">
                        <div className="flex items-center justify-between text-[11px]">
                          <span className="font-mono uppercase tracking-wider text-[#A1A1AA]">
                            Ganho do Microfone
                          </span>
                          <span className="font-mono text-[#FAFAFA]">
                            {Math.round(inputGain * 100)}%
                          </span>
                        </div>
                        <Slider.Root
                          className="relative flex items-center select-none touch-none w-full h-4"
                          value={[Math.round(inputGain * 100)]}
                          min={50}
                          max={200}
                          step={5}
                          onValueChange={(vals) =>
                            void setInputGain((vals[0] ?? 100) / 100)
                          }
                        >
                          <Slider.Track className="bg-[#09090B] relative grow rounded-full h-1.5 hairline-box">
                            <Slider.Range className="absolute bg-[#B91C1C] rounded-full h-full" />
                          </Slider.Track>
                          <Slider.Thumb
                            className="block w-3.5 h-3.5 bg-[#FAFAFA] border border-[#B91C1C] rounded-full focus:outline-none"
                            aria-label="Ganho do microfone"
                          />
                        </Slider.Root>
                      </div>
                    </div>
                  )}

                  {/* Calibração Visual + Teste de Microfone ao Vivo */}
                  <div className="space-y-2 pt-2 hairline-t">
                    {(browserMedia.micTesting ||
                      browserMedia.nativeRnnoiseActive) && (
                      <MicCalibrationMeter vadThreshold={vadGateThreshold} />
                    )}
                    <button
                      type="button"
                      onClick={() =>
                        void (browserMedia.micTesting
                          ? stopLocalMicTest()
                          : startLocalMicTest())
                      }
                      className={`w-full min-h-[36px] px-3 py-1.5 rounded-lg text-xs font-medium flex items-center justify-center gap-2 transition-colors ${
                        browserMedia.micTesting
                          ? "btn-non-destructive-active"
                          : "bg-[#09090B] hover:bg-[#16161C] hairline-box text-[#FAFAFA]"
                      }`}
                    >
                      <Mic className="w-3.5 h-3.5" strokeWidth={1.6} />
                      <span>
                        {browserMedia.micTesting
                          ? "Parar Teste de Microfone"
                          : "Testar Microfone (Ouvir Retorno)"}
                      </span>
                    </button>
                  </div>

                  {/* Controle de Volume de Áudio de Sistema */}
                  <div className="space-y-1.5 pt-2 hairline-t">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="font-mono uppercase tracking-wider text-[#A1A1AA]">
                        Efeitos de Sistema
                      </span>
                      <button
                        type="button"
                        onClick={() => playVoiceJoinSound()}
                        className="font-mono text-[#EF4444] hover:underline"
                        title="Testar bipe de radar"
                      >
                        {systemSoundVolume}% • TESTAR
                      </button>
                    </div>
                    <Slider.Root
                      className="relative flex items-center select-none touch-none w-full h-4"
                      value={[systemSoundVolume]}
                      min={0}
                      max={100}
                      step={5}
                      onValueChange={(vals) =>
                        setSystemSoundVolume(vals[0] ?? 75)
                      }
                    >
                      <Slider.Track className="bg-[#09090B] relative grow rounded-full h-1.5 hairline-box">
                        <Slider.Range className="absolute bg-[#B91C1C] rounded-full h-full" />
                      </Slider.Track>
                      <Slider.Thumb
                        className="block w-3.5 h-3.5 bg-[#FAFAFA] border border-[#B91C1C] rounded-full focus:outline-none"
                        aria-label="Volume de efeitos do sistema"
                      />
                    </Slider.Root>
                  </div>

                  {/* Push-to-Talk Global Nativo (Desktop Windows — Condvar 0% CPU ocioso) */}
                  {isDesktop && (
                    <div className="space-y-1.5 pt-2 hairline-t">
                      <label className="block text-[11px] font-mono uppercase tracking-wider text-[#A1A1AA]">
                        Push-to-Talk Global (Jogos Fullscreen)
                      </label>
                      <div className="space-y-1">
                        {PTT_PRESETS.map((p) => {
                          const active = p.vk === pttKey;
                          return (
                            <button
                              key={p.label}
                              type="button"
                              onClick={() => void setPushToTalkKey(p.vk)}
                              className={`w-full min-h-[34px] px-2.5 py-1 rounded-lg text-left flex items-center justify-between transition-colors ${
                                active
                                  ? "bg-[#16161C] text-[#FAFAFA] border border-[#B91C1C]/50"
                                  : "hover:bg-[#16161C]/60 text-[#A1A1AA]"
                              }`}
                            >
                              <span>{p.label}</span>
                              {active && (
                                <Check
                                  className="w-3.5 h-3.5 text-[#EF4444]"
                                  strokeWidth={1.75}
                                />
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* Toggle: Modo PC Fraco (Desempenho Máximo) */}
                  <div className="pt-2 hairline-t">
                    <button
                      type="button"
                      onClick={() => setLowSpecMode(!lowSpecMode)}
                      className={`w-full px-2.5 py-2 rounded-xl text-left flex items-center justify-between gap-2 transition-colors ${
                        lowSpecMode
                          ? "bg-[#7F1D1D]/45 border border-[#EF4444] text-[#FAFAFA]"
                          : "bg-[#09090B] hover:bg-[#16161C] hairline-box text-[#A1A1AA]"
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="text-[11px] font-semibold text-[#FAFAFA] flex items-center gap-1.5">
                          <Cpu className="w-3.5 h-3.5 text-[#EF4444] shrink-0" strokeWidth={1.6} />
                          <span>Modo PC Fraco</span>
                        </div>
                        <p className="text-[10px] text-[#71717A] leading-snug mt-0.5">
                          Desliga vidro fosco, animações e pausa prévia local
                        </p>
                      </div>
                      <span
                        className={`px-1.5 py-0.5 rounded font-mono text-[10px] shrink-0 ${
                          lowSpecMode
                            ? "bg-[#B91C1C] text-[#FAFAFA]"
                            : "bg-[#16161C] text-[#71717A]"
                        }`}
                      >
                        {lowSpecMode ? "ON" : "OFF"}
                      </span>
                    </button>
                  </div>

                  {/* Botão Rápido: Resetar Layout */}
                  <div className="pt-2 hairline-t">
                    <button
                      type="button"
                      onClick={handleResetLayout}
                      className="w-full min-h-[36px] px-3 py-1.5 rounded-xl bg-[#16161C] hover:bg-[#1E1E26] border border-[#B91C1C]/45 text-xs font-medium text-[#FAFAFA] flex items-center justify-center gap-2 transition-all hover:shadow-[0_0_16px_rgba(185,28,28,0.28)]"
                    >
                      <RotateCcw
                        className="w-3.5 h-3.5 text-[#EF4444]"
                        strokeWidth={1.75}
                      />
                      <span>Resetar Layout / Encaixar Janelas</span>
                    </button>
                  </div>
                </Popover.Content>
              </Popover.Portal>
            </Popover.Root>

            {/* Botão Mute */}
            <button
              type="button"
              onClick={() => void toggleMute()}
              className={`min-h-[38px] min-w-[38px] px-2 xl:px-3 py-1.5 rounded-lg text-xs font-medium flex items-center justify-center gap-1.5 transition-colors ${
                muted
                  ? "btn-non-destructive-active"
                  : "bg-[#16161C] hover:bg-[#1E1E26] text-[#FAFAFA] hairline-box"
              }`}
              title={muted ? "Desmutar microfone" : "Mutar microfone"}
              aria-label={muted ? "Desmutar microfone" : "Mutar microfone"}
            >
              {muted ? (
                <MicOff
                  className="w-4 h-4 sm:w-3.5 sm:h-3.5 text-[#F87171] shrink-0"
                  strokeWidth={1.5}
                />
              ) : (
                <Mic className="w-4 h-4 sm:w-3.5 sm:h-3.5 shrink-0" strokeWidth={1.5} />
              )}
              <span className="hidden xl:inline">{muted ? "Mutado" : "Mutar"}</span>
            </button>

            {/* Botão Ensurdecer */}
            <button
              type="button"
              onClick={() => void toggleDeafen()}
              className={`min-h-[38px] min-w-[38px] px-2 xl:px-3 py-1.5 rounded-lg text-xs font-medium flex items-center justify-center gap-1.5 transition-colors ${
                deafened
                  ? "btn-non-destructive-active"
                  : "bg-[#16161C] hover:bg-[#1E1E26] text-[#FAFAFA] hairline-box"
              }`}
              title={deafened ? "Reativar áudio" : "Ensurdecer"}
              aria-label={deafened ? "Reativar áudio" : "Ensurdecer"}
            >
              {deafened ? (
                <HeadphoneOff
                  className="w-4 h-4 sm:w-3.5 sm:h-3.5 text-[#F87171] shrink-0"
                  strokeWidth={1.5}
                />
              ) : (
                <Headphones
                  className="w-4 h-4 sm:w-3.5 sm:h-3.5 shrink-0"
                  strokeWidth={1.5}
                />
              )}
              <span className="hidden xl:inline">{deafened ? "Surdo" : "Áudio"}</span>
            </button>

            {/* Ações exclusivas quando conectado em canal de voz */}
            {activeVoiceChannelName && (
              <>
                {(isDesktop || browserScreenShareSupported) &&
                  (sharingWindow ? (
                    <div className="flex items-center gap-1">
                      {/* Trocar fonte de áudio WASAPI ao vivo sem derrubar o vídeo */}
                      {isDesktop && (
                        <Popover.Root
                          open={audioSwitchOpen}
                          onOpenChange={(open) => {
                            setAudioSwitchOpen(open);
                            if (open) {
                              void listCaptureWindows()
                                .then((list) =>
                                  setWindows(sortWindowsWithActiveGameFirst(list)),
                                )
                                .catch(() => {});
                            }
                          }}
                        >
                          <Popover.Trigger asChild>
                            <button
                              type="button"
                              className="min-h-[38px] min-w-[38px] px-2 py-1.5 rounded-lg bg-[#16161C] hover:bg-[#1E1E26] border border-[#B91C1C]/50 text-xs text-[#FAFAFA] flex items-center justify-center gap-1 transition-colors"
                              title="Trocar fonte de áudio WASAPI ao vivo (sem interromper o vídeo)"
                            >
                              {sharingWindow.audioMode === "none" ? (
                                <VolumeX
                                  className="w-3.5 h-3.5 text-[#71717A]"
                                  strokeWidth={1.6}
                                />
                              ) : (
                                <Volume2
                                  className="w-3.5 h-3.5 text-[#EF4444]"
                                  strokeWidth={1.6}
                                />
                              )}
                            </button>
                          </Popover.Trigger>
                          <Popover.Portal>
                            <Popover.Content
                              side="top"
                              align="end"
                              sideOffset={8}
                              className="w-72 max-h-80 overflow-y-auto rounded-xl scoped-glass p-3 shadow-2xl z-[80] text-xs text-[#FAFAFA] space-y-2 animate-popover-in"
                            >
                              <div className="font-mono text-[10px] uppercase tracking-wider text-[#A1A1AA]">
                                Áudio da Transmissão (Ao Vivo)
                              </div>
                              <button
                                type="button"
                                onClick={async () => {
                                  await switchWindowShareAudio({
                                    audioMode: "exclude_self",
                                    pid: 0,
                                  });
                                  setAudioSwitchOpen(false);
                                }}
                                className={`w-full px-2.5 py-2 rounded-lg text-left flex items-center justify-between ${
                                  sharingWindow.audioMode === "exclude_self"
                                    ? "bg-[#7F1D1D]/50 border border-[#EF4444]"
                                    : "bg-[#09090B] hover:bg-[#16161C] hairline-box"
                                }`}
                              >
                                <span>Áudio do PC (Sem Eco da Call)</span>
                                {sharingWindow.audioMode === "exclude_self" && (
                                  <Check className="w-3.5 h-3.5 text-[#EF4444]" />
                                )}
                              </button>
                              <button
                                type="button"
                                onClick={async () => {
                                  await switchWindowShareAudio({
                                    audioMode: "none",
                                    pid: 0,
                                  });
                                  setAudioSwitchOpen(false);
                                }}
                                className={`w-full px-2.5 py-2 rounded-lg text-left flex items-center justify-between ${
                                  sharingWindow.audioMode === "none"
                                    ? "bg-[#1E1E26] border border-[#F87171]/60"
                                    : "bg-[#09090B] hover:bg-[#16161C] hairline-box"
                                }`}
                              >
                                <span>Sem Áudio (Somente Vídeo)</span>
                                {sharingWindow.audioMode === "none" && (
                                  <Check className="w-3.5 h-3.5 text-[#F87171]" />
                                )}
                              </button>
                              {windows.length > 0 && (
                                <div className="pt-1.5 hairline-t space-y-1">
                                  <div className="font-mono text-[10px] text-[#71717A]">
                                    ISOLAR APENAS UM APP/JOGO:
                                  </div>
                                  {windows.map((w) => {
                                    const active =
                                      sharingWindow.audioMode === "include_pid" &&
                                      sharingWindow.pid === w.pid;
                                    return (
                                      <button
                                        key={w.hwnd}
                                        type="button"
                                        onClick={async () => {
                                          await switchWindowShareAudio({
                                            audioMode: "include_pid",
                                            pid: w.pid,
                                            title: w.title,
                                          });
                                          setAudioSwitchOpen(false);
                                        }}
                                        className={`w-full px-2 py-1.5 rounded-lg text-left flex items-center gap-2 ${
                                          active
                                            ? "bg-[#7F1D1D]/50 border border-[#EF4444]"
                                            : "bg-[#09090B] hover:bg-[#16161C] hairline-box"
                                        }`}
                                      >
                                        {w.icon_png_base64 && (
                                          <img
                                            src={`data:image/png;base64,${w.icon_png_base64}`}
                                            alt=""
                                            className="w-3.5 h-3.5 shrink-0"
                                          />
                                        )}
                                        <span className="truncate flex-1">
                                          {w.title}
                                        </span>
                                      </button>
                                    );
                                  })}
                                </div>
                              )}
                            </Popover.Content>
                          </Popover.Portal>
                        </Popover.Root>
                      )}

                      <button
                        type="button"
                        onClick={() => void stopWindowShare()}
                        className="btn-non-destructive-active min-h-[38px] min-w-[38px] px-2 xl:px-3 py-1.5 rounded-lg text-xs font-medium flex items-center justify-center gap-1.5"
                        title={`Parar transmissão (${sharingWindow.title})`}
                        aria-label="Parar transmissão"
                      >
                        <MonitorOff
                          className="w-4 h-4 sm:w-3.5 sm:h-3.5 shrink-0"
                          strokeWidth={1.5}
                        />
                        <span className="hidden xl:inline max-w-[110px] truncate">
                          Parar ({sharingWindow.title})
                        </span>
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void openWindowPicker()}
                      className="min-h-[38px] min-w-[38px] px-2 xl:px-3 py-1.5 rounded-lg btn-crimson-vivid text-[#FAFAFA] text-xs font-medium flex items-center justify-center gap-1.5"
                      title="Compartilhar Tela / Jogo"
                      aria-label="Compartilhar Tela"
                    >
                      <MonitorUp
                        className="w-4 h-4 sm:w-3.5 sm:h-3.5 shrink-0"
                        strokeWidth={1.5}
                      />
                      <span className="hidden xl:inline">Compartilhar</span>
                    </button>
                  ))}

                {/* Botão Desconectar */}
                <button
                  type="button"
                  onClick={() => void leaveVoiceChannel()}
                  className="btn-non-destructive-active min-h-[38px] min-w-[38px] px-2 xl:px-3 py-1.5 rounded-lg text-xs font-medium flex items-center justify-center gap-1.5 hover:opacity-90 transition-opacity"
                  title="Desconectar da sala de voz"
                  aria-label="Desconectar da sala de voz"
                >
                  <PhoneOff
                    className="w-4 h-4 sm:w-3.5 sm:h-3.5 shrink-0"
                    strokeWidth={1.5}
                  />
                  <span className="hidden xl:inline">Desconectar</span>
                </button>
              </>
            )}
          </div>
        </div>

        {(error ||
          browserMedia.micNotice ||
          (activeVoiceChannelName && !isDesktop && !browserScreenShareSupported)) && (
          <div className="px-3 sm:px-4 pb-2 flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono shrink-0">
            {(error || browserMedia.micNotice) && (
              <div className="flex items-center gap-2 min-w-0">
                <span className="text-[#F87171] truncate">
                  {error ?? browserMedia.micNotice}
                </span>
                {browserMedia.micNotice && activeVoiceChannelName && (
                  <button
                    type="button"
                    onClick={() => void retryBrowserMicPublish()}
                    className="px-2 py-0.5 rounded bg-[#16161C] hover:bg-[#1E1E26] hairline-box text-[10px] text-[#FAFAFA] flex items-center gap-1 shrink-0 transition-colors"
                  >
                    <RefreshCw
                      className="w-2.5 h-2.5 text-[#EF4444]"
                      strokeWidth={1.75}
                    />
                    <span>Tentar novamente</span>
                  </button>
                )}
              </div>
            )}
            {activeVoiceChannelName && !isDesktop && !browserScreenShareSupported && (
              <span className="text-[#71717A] ml-auto">
                Compartilhar tela: disponível via HTTPS ou App Nativo
              </span>
            )}
          </div>
        )}

        {/* Modal Unificado de Transmissão (Qualidade 720p–1440p60 + WASAPI Isolado / Sem Eco) */}
        <Modal
          open={pickerOpen}
          onOpenChange={setPickerOpen}
          overlayZIndexClass="z-[75]"
          contentClassName="w-[92vw] max-w-2xl rounded-2xl bg-[#101014] hairline-box shadow-2xl overflow-hidden flex flex-col max-h-[85dvh]"
        >
          <div className="px-6 py-4 crimson-header-glow crimson-header-animated-border hairline-b flex items-center justify-between shrink-0">
            <div className="flex items-center gap-3">
              <div className="w-9 h-9 rounded-xl bg-[#16161C] border border-[#B91C1C]/50 flex items-center justify-center">
                <MonitorUp
                  className="w-4 h-4 text-[#EF4444]"
                  strokeWidth={1.5}
                />
              </div>
              <div>
                <Dialog.Title className="text-sm font-semibold text-[#FAFAFA]">
                  Transmitir Tela ou Jogo
                </Dialog.Title>
                <Dialog.Description className="text-xs text-[#A1A1AA]">
                  {isDesktop
                    ? "Encode GPU H.264 + Áudio WASAPI Nativo sem eco das vozes da call"
                    : "Escolha a qualidade da transmissão antes de selecionar a tela"}
                </Dialog.Description>
              </div>
            </div>

            <Dialog.Close asChild>
              <button
                type="button"
                className="p-1.5 rounded-lg bg-[#16161C] hairline-box text-[#A1A1AA] hover:text-[#FAFAFA]"
              >
                <X className="w-4 h-4" strokeWidth={1.5} />
              </button>
            </Dialog.Close>
          </div>

          <div className="p-5 overflow-y-auto space-y-5">
            {/* Presets de Resolução & FPS */}
            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-mono uppercase tracking-wider text-[#A1A1AA]">
                  Qualidade de Vídeo (GPU H.264)
                </span>
                <span className="font-mono text-[11px] text-[#EF4444]">
                  {(
                    SCREEN_SHARE_PRESETS[screenSharePreset].maxBitrate /
                    1_000_000
                  ).toFixed(1)}{" "}
                  Mbps
                </span>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
                {SCREEN_PRESET_ORDER.map((presetId) => {
                  const spec = SCREEN_SHARE_PRESETS[presetId];
                  const active = screenSharePreset === presetId;
                  return (
                    <button
                      key={presetId}
                      type="button"
                      onClick={() => setScreenSharePreset(presetId)}
                      className={`px-2.5 py-2 rounded-xl text-center transition-all ${
                        active
                          ? "bg-[#B91C1C] text-[#FAFAFA] shadow-[0_0_16px_rgba(185,28,28,0.35)]"
                          : "bg-[#16161C] hover:bg-[#1E1E26] text-[#A1A1AA] hairline-box"
                      }`}
                    >
                      <div className="text-xs font-semibold">
                        {spec.height}p
                      </div>
                      <div className="font-mono text-[10px] opacity-85">
                        {spec.fps} FPS
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Fonte de Áudio (WASAPI Nativo no Desktop) */}
            <div className="space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="font-mono text-xs uppercase tracking-wider text-[#A1A1AA]">
                  Fonte de Áudio da Transmissão
                </span>
                {isDesktop && selectedAudioMode !== "none" && (
                  <span className="px-2 py-0.5 rounded-full bg-[#7F1D1D] border border-[#EF4444] font-mono text-[10px] text-[#FAFAFA] flex items-center gap-1">
                    <Sparkles className="w-2.5 h-2.5" strokeWidth={1.75} />
                    WASAPI SEM ECO
                  </span>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                {isDesktop && (
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedAudioMode("include_pid");
                      if (!selectedAudioWindow && windows.length > 0) {
                        setSelectedAudioWindow(windows[0] ?? null);
                      }
                    }}
                    className={`p-3 rounded-xl text-left transition-all ${
                      selectedAudioMode === "include_pid"
                        ? "bg-[#1E1E26] border border-[#EF4444] text-[#FAFAFA]"
                        : "bg-[#16161C] hover:bg-[#1E1E26] hairline-box text-[#A1A1AA]"
                    }`}
                  >
                    <div className="text-xs font-semibold">
                      Áudio Isolado do Jogo
                    </div>
                    <div className="text-[10px] text-[#71717A] mt-0.5">
                      Captura apenas o app/jogo escolhido (por PID)
                    </div>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => {
                    setSelectedAudioMode("exclude_self");
                    setSelectedAudioWindow(null);
                  }}
                  className={`p-3 rounded-xl text-left transition-all ${
                    selectedAudioMode === "exclude_self"
                      ? "bg-[#1E1E26] border border-[#EF4444] text-[#FAFAFA]"
                      : "bg-[#16161C] hover:bg-[#1E1E26] hairline-box text-[#A1A1AA]"
                  }`}
                >
                  <div className="text-xs font-semibold">
                    {isDesktop ? "Áudio do PC (Sem Eco)" : "Compartilhar Áudio"}
                  </div>
                  <div className="text-[10px] text-[#71717A] mt-0.5">
                    {isDesktop
                      ? "Todo áudio do Windows exceto vozes do Cafofo"
                      : "Áudio da aba ou tela selecionada"}
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setSelectedAudioMode("none");
                    setSelectedAudioWindow(null);
                  }}
                  className={`p-3 rounded-xl text-left transition-all ${
                    selectedAudioMode === "none"
                      ? "bg-[#1E1E26] border border-[#EF4444] text-[#FAFAFA]"
                      : "bg-[#16161C] hover:bg-[#1E1E26] hairline-box text-[#A1A1AA]"
                  }`}
                >
                  <div className="text-xs font-semibold">Sem Áudio</div>
                  <div className="text-[10px] text-[#71717A] mt-0.5">
                    Transmite somente imagem (menor uso de banda)
                  </div>
                </button>
              </div>
            </div>

            {/* Grade de Apps/Jogos para Isolamento por PID (Desktop) */}
            {isDesktop && selectedAudioMode === "include_pid" && (
              <div className="space-y-2">
                <div className="flex items-center justify-between text-[11px] font-mono text-[#A1A1AA]">
                  <span>SELECIONE O JOGO / APP PARA ISOLAR O ÁUDIO</span>
                  <button
                    type="button"
                    onClick={() =>
                      void listCaptureWindows()
                        .then((list) =>
                          setWindows(sortWindowsWithActiveGameFirst(list)),
                        )
                        .catch(() => {})
                    }
                    className="text-[#EF4444] hover:underline flex items-center gap-1"
                  >
                    <RefreshCw className="w-3 h-3" />
                    Atualizar
                  </button>
                </div>

                {windows.length === 0 ? (
                  <div className="py-6 text-center space-y-1 bg-[#09090B] rounded-xl hairline-box">
                    <Cpu className="w-6 h-6 text-[#71717A] mx-auto" />
                    <p className="text-xs text-[#A1A1AA]">
                      Nenhuma janela gráfica detectada no momento.
                    </p>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-56 overflow-y-auto pr-1">
                    {windows.map((w) => {
                      const isSelected = selectedAudioWindow?.hwnd === w.hwnd;
                      const isActiveGame =
                        Boolean(currentGame?.process_name) &&
                        w.process_name.toLowerCase() ===
                          currentGame?.process_name?.toLowerCase();
                      return (
                        <button
                          key={w.hwnd}
                          type="button"
                          onClick={() => setSelectedAudioWindow(w)}
                          className={`p-2.5 rounded-xl text-left flex items-center gap-2.5 transition-all ${
                            isSelected
                              ? "bg-[#7F1D1D]/40 border border-[#EF4444]"
                              : "bg-[#16161C] hover:bg-[#1E1E26] hairline-box"
                          }`}
                        >
                          {w.icon_png_base64 ? (
                            <img
                              src={`data:image/png;base64,${w.icon_png_base64}`}
                              alt=""
                              className="w-7 h-7 object-contain shrink-0"
                            />
                          ) : (
                            <MonitorUp className="w-6 h-6 text-[#71717A] shrink-0" />
                          )}
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span className="text-xs font-medium text-[#FAFAFA] truncate">
                                {w.title}
                              </span>
                              {isActiveGame && (
                                <span className="px-1.5 py-0.5 rounded bg-[#B91C1C] font-mono text-[8px] text-white shrink-0">
                                  JOGO ATIVO
                                </span>
                              )}
                            </div>
                            <div className="text-[10px] font-mono text-[#71717A] truncate">
                              {w.process_name} • PID {w.pid}
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Rodapé do Modal de Transmissão */}
          <div className="px-6 py-3.5 bg-[#09090B] hairline-t flex items-center justify-between gap-3 shrink-0">
            <span className="text-[11px] font-mono text-[#71717A] truncate">
              {SCREEN_SHARE_PRESETS[screenSharePreset].label} •{" "}
              {selectedAudioMode === "include_pid"
                ? selectedAudioWindow
                  ? `Áudio: ${selectedAudioWindow.process_name}`
                  : "Selecione um app"
                : selectedAudioMode === "exclude_self"
                  ? isDesktop
                    ? "Áudio: PC sem eco do Cafofo"
                    : "Áudio: Ativo"
                  : "Sem áudio"}
            </span>
            <div className="flex items-center gap-2 shrink-0">
              <Dialog.Close asChild>
                <button
                  type="button"
                  className="px-3.5 py-2 rounded-xl bg-[#16161C] hover:bg-[#1E1E26] hairline-box text-xs text-[#A1A1AA] hover:text-[#FAFAFA]"
                >
                  Cancelar
                </button>
              </Dialog.Close>
              <button
                type="button"
                disabled={
                  isDesktop &&
                  selectedAudioMode === "include_pid" &&
                  !selectedAudioWindow
                }
                onClick={() => void handleConfirmScreenShare()}
                className="px-4 py-2 rounded-xl btn-crimson-vivid disabled:opacity-40 text-xs font-semibold text-[#FAFAFA] flex items-center gap-1.5"
              >
                <MonitorUp className="w-3.5 h-3.5" strokeWidth={1.75} />
                <span>Escolher Tela e Transmitir</span>
              </button>
            </div>
          </div>
        </Modal>
      </section>
    </Tooltip.Provider>
  );
}
