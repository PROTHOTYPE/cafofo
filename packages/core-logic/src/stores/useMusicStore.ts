import type { RealtimeChannel } from "@supabase/supabase-js";
import { create } from "zustand";
import type { Json } from "../supabase/types";
import { getSupabaseClientOrThrow, useAuthStore } from "./useAuthStore";
import { useVoiceStore } from "./useVoiceStore";

const MUSIC_VOLUME_STORAGE_KEY = "cafofo:music-volume:v2";
const DEFAULT_MUSIC_VOLUME = 40;
// Curva logarítmica perceptual (~-54 dB em 10% até 0 dB em 100%) para que
// volumes baixos sejam realmente suaves como música de fundo em calls e jogos.
const MUSIC_VOLUME_LOG_BASE = 400;
const MAX_QUEUE_LEN = 50;

export function musicVolumePercentToGain(volumePercent: number): number {
  if (!Number.isFinite(volumePercent) || volumePercent <= 0) return 0;
  const clamped = Math.min(100, Math.max(0, volumePercent));
  if (clamped >= 100) return 1;
  const x = clamped / 100;
  return (Math.pow(MUSIC_VOLUME_LOG_BASE, x) - 1) / (MUSIC_VOLUME_LOG_BASE - 1);
}

export type MusicPlaybackStatus =
  | "idle"
  | "buffering"
  | "playing"
  | "paused"
  | "autoplay_blocked"
  | "error";

export interface MusicSearchResult {
  video_id: string;
  title: string;
  author: string;
  duration_sec: number;
  thumbnail_url: string;
  url: string;
}

export interface MusicTrack {
  track_uid: string;
  video_id: string;
  title: string;
  author: string;
  duration_sec: number;
  thumbnail_url: string;
  url: string;
  requested_by_id: string;
  requested_by_name: string;
}

export interface MusicRoomSnapshot {
  room_id: string;
  current: MusicTrack | null;
  queue: MusicTrack[];
  is_playing: boolean;
  started_at_ms: number;
  paused_offset_sec: number;
  server_now_ms: number;
  version: number;
}

interface RoomMusicRow {
  room_id: string;
  current_track: MusicTrack | null;
  queue: MusicTrack[] | null;
  is_playing: boolean;
  started_at_ms: number | string;
  paused_offset_sec: number;
  version: number | string;
}

function loadMusicVolume(): number {
  if (typeof localStorage === "undefined") return DEFAULT_MUSIC_VOLUME;
  try {
    const raw = localStorage.getItem(MUSIC_VOLUME_STORAGE_KEY);
    if (!raw) return DEFAULT_MUSIC_VOLUME;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return DEFAULT_MUSIC_VOLUME;
    return Math.max(0, Math.min(100, Math.round(parsed)));
  } catch {
    return DEFAULT_MUSIC_VOLUME;
  }
}

function saveMusicVolume(vol: number): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(MUSIC_VOLUME_STORAGE_KEY, String(vol));
  } catch {
    // ignore storage quota errors
  }
}

function generateTrackUid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `trk-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function resolveMusicApiBaseUrl(signalingUrl?: string): string {
  const raw = (signalingUrl ?? useVoiceStore.getState().signalingUrl ?? "").trim();
  if (!raw) return "http://127.0.0.1:3001";
  try {
    const u = new URL(raw);
    const protocol =
      u.protocol === "wss:"
        ? "https:"
        : u.protocol === "ws:"
          ? "http:"
          : u.protocol;
    return `${protocol}//${u.host}`;
  } catch {
    return raw
      .replace(/^wss:/i, "https:")
      .replace(/^ws:/i, "http:")
      .replace(/\/ws\/?$/i, "");
  }
}

let activeMusicChannel: RealtimeChannel | null = null;
let activeMusicChannelRoomId: string | null = null;

// Sincronização NTP simplificada com o relógio do cafofo-server (/health).
// Impede dessincronia quando o relógio do Windows de dois usuários difere em segundos/minutos.
const CLOCK_SYNC_REFRESH_MS = 5 * 60 * 1000;
let serverClockOffsetMs = 0;
let serverClockSyncedAtMs = 0;
let serverClockSyncedBaseUrl = "";
let serverClockSyncInFlight: Promise<number> | null = null;
let clockRefreshTimer: ReturnType<typeof setInterval> | null = null;

export function getSyncedMusicNowMs(): number {
  return Math.round(Date.now() + serverClockOffsetMs);
}

async function probeServerTimeOffsetOnce(
  baseUrl: string,
): Promise<{ offsetMs: number; rttMs: number } | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3500);
  try {
    const t0 = Date.now();
    const resp = await fetch(`${baseUrl}/health`, {
      method: "GET",
      cache: "no-store",
      signal: controller.signal,
    });
    const t1 = Date.now();
    if (!resp.ok) return null;
    const rttMs = Math.max(0, t1 - t0);

    let serverTimeMs: number | null = null;
    try {
      const json = (await resp.json()) as { server_time_ms?: unknown };
      if (
        typeof json?.server_time_ms === "number" &&
        Number.isFinite(json.server_time_ms) &&
        json.server_time_ms > 1_600_000_000_000
      ) {
        serverTimeMs = json.server_time_ms;
      }
    } catch {
      // Fallback para header HTTP Date abaixo
    }

    if (serverTimeMs === null) {
      const dateHeader = resp.headers.get("date");
      if (dateHeader) {
        const parsed = Date.parse(dateHeader);
        if (Number.isFinite(parsed) && parsed > 1_600_000_000_000) {
          serverTimeMs = parsed;
        }
      }
    }

    if (serverTimeMs === null) return null;
    const midpointLocal = t0 + rttMs / 2;
    return { offsetMs: serverTimeMs - midpointLocal, rttMs };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function syncServerClock(force = false): Promise<number> {
  const baseUrl = resolveMusicApiBaseUrl();
  const now = Date.now();
  if (
    !force &&
    serverClockSyncedAtMs > 0 &&
    serverClockSyncedBaseUrl === baseUrl &&
    now - serverClockSyncedAtMs < CLOCK_SYNC_REFRESH_MS
  ) {
    return serverClockOffsetMs;
  }
  if (serverClockSyncInFlight) {
    return serverClockSyncInFlight;
  }

  serverClockSyncInFlight = (async () => {
    try {
      // 3 amostras sequenciais: a 1ª aquece TLS/TCP; escolhemos a de menor RTT
      // (algoritmo de Cristian) para precisão típica de ~10-20 ms mesmo entre RN e SP.
      let best: { offsetMs: number; rttMs: number } | null = null;
      for (let i = 0; i < 3; i += 1) {
        const sample = await probeServerTimeOffsetOnce(baseUrl);
        if (sample && (!best || sample.rttMs < best.rttMs)) {
          best = sample;
        }
      }

      if (best) {
        const prevOffset = serverClockOffsetMs;
        const nextOffset = Math.round(best.offsetMs);
        serverClockOffsetMs = nextOffset;
        serverClockSyncedAtMs = Date.now();
        serverClockSyncedBaseUrl = baseUrl;
        const deltaMs = Math.abs(nextOffset - prevOffset);
        useMusicStore.setState((prev) => ({
          clockSkewMs: nextOffset,
          seekNonce:
            prev.current && prev.isPlaying && deltaMs > 1200
              ? prev.seekNonce + 1
              : prev.seekNonce,
        }));
      }
      return serverClockOffsetMs;
    } finally {
      serverClockSyncInFlight = null;
    }
  })();

  return serverClockSyncInFlight;
}

async function musicApiFetch<T>(
  path: string,
  options?: { method?: "GET" | "POST"; body?: unknown },
): Promise<T> {
  const token = useAuthStore.getState().session?.access_token;
  if (!token) {
    throw new Error("Faça login para usar o Bot de Música.");
  }
  const base = resolveMusicApiBaseUrl();
  const resp = await fetch(`${base}${path}`, {
    method: options?.method ?? "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      ...(options?.body !== undefined
        ? { "Content-Type": "application/json" }
        : {}),
    },
    body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  if (!resp.ok) {
    let errText = `HTTP ${resp.status}`;
    try {
      const json = (await resp.json()) as { error?: string };
      if (json?.error) errText = json.error;
    } catch {
      // ignore json parse failure
    }
    throw new Error(errText);
  }
  return (await resp.json()) as T;
}

async function prepareVideoAudio(videoId: string, wait = true): Promise<void> {
  const token = useAuthStore.getState().session?.access_token;
  if (!token || !videoId) return;
  const base = resolveMusicApiBaseUrl();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  const query = wait ? "?wait=1" : "";
  try {
    await fetch(
      `${base}/api/music/prepare/${encodeURIComponent(videoId)}${query}`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        signal: controller.signal,
      },
    );
  } catch {
    // Mesmo se falhar/timeout, deixa o <audio> tentar o stream direto
  } finally {
    clearTimeout(timer);
  }
}

function prewarmVideoAudio(videoId: string): void {
  void prepareVideoAudio(videoId, false);
}

function broadcastMusicSnapshot(snapshot: MusicRoomSnapshot): void {
  if (
    !activeMusicChannel ||
    activeMusicChannelRoomId !== snapshot.room_id ||
    activeMusicChannel.state !== "joined"
  ) {
    return;
  }
  void activeMusicChannel
    .send({
      type: "broadcast",
      event: "music_state_sync",
      payload: snapshot as unknown as Record<string, unknown>,
    })
    .catch(() => {});
}

function rowToSnapshot(
  row: RoomMusicRow,
  now = getSyncedMusicNowMs(),
): MusicRoomSnapshot {
  return {
    room_id: row.room_id,
    current: row.current_track ?? null,
    queue: Array.isArray(row.queue) ? row.queue : [],
    is_playing: Boolean(row.is_playing),
    started_at_ms: Number(row.started_at_ms) || 0,
    paused_offset_sec: Number(row.paused_offset_sec) || 0,
    server_now_ms: now,
    version: Number(row.version) || 1,
  };
}

function advanceExpiredTracks(
  snap: MusicRoomSnapshot,
  now = getSyncedMusicNowMs(),
): {
  snapshot: MusicRoomSnapshot;
  changed: boolean;
} {
  let current = snap.current;
  let queue = [...snap.queue];
  let isPlaying = snap.is_playing;
  let startedAtMs = snap.started_at_ms;
  let pausedOffsetSec = snap.paused_offset_sec;
  let version = snap.version;
  let changed = false;

  while (isPlaying && current && current.duration_sec > 0) {
    const elapsedSec = Math.max(0, (now - startedAtMs) / 1000);
    if (elapsedSec < current.duration_sec + 4) {
      break;
    }
    changed = true;
    const next = queue.shift() ?? null;
    if (next) {
      const overflowMs = Math.min(
        2000,
        Math.max(0, Math.round((elapsedSec - current.duration_sec) * 1000)),
      );
      current = next;
      startedAtMs = now - overflowMs;
      pausedOffsetSec = 0;
      version += 1;
    } else {
      current = null;
      isPlaying = false;
      startedAtMs = 0;
      pausedOffsetSec = 0;
      version += 1;
      break;
    }
  }

  return {
    changed,
    snapshot: {
      ...snap,
      current,
      queue,
      is_playing: isPlaying,
      started_at_ms: startedAtMs,
      paused_offset_sec: pausedOffsetSec,
      server_now_ms: now,
      version,
    },
  };
}

async function persistRoomSnapshot(
  snapshot: MusicRoomSnapshot,
  expectedPrevVersion?: number,
): Promise<MusicRoomSnapshot | null> {
  const supabase = getSupabaseClientOrThrow();
  const userId = useAuthStore.getState().user?.id ?? null;
  const rowPayload = {
    current_track: snapshot.current as unknown as Json | null,
    queue: snapshot.queue as unknown as Json,
    is_playing: snapshot.is_playing,
    started_at_ms: Math.round(snapshot.started_at_ms),
    paused_offset_sec: snapshot.paused_offset_sec,
    version: snapshot.version,
    updated_by: userId,
    updated_at: new Date().toISOString(),
  };

  if (expectedPrevVersion !== undefined && expectedPrevVersion > 0) {
    const { data: updated, error: updateError } = await supabase
      .from("room_music_state")
      .update(rowPayload)
      .eq("room_id", snapshot.room_id)
      .eq("version", expectedPrevVersion)
      .select("room_id")
      .maybeSingle();

    if (updateError) {
      throw new Error(
        updateError.message || "Falha ao salvar estado da fila de música.",
      );
    }
    if (updated) {
      return null;
    }

    const { data: existing, error: fetchError } = await supabase
      .from("room_music_state")
      .select(
        "room_id, current_track, queue, is_playing, started_at_ms, paused_offset_sec, version",
      )
      .eq("room_id", snapshot.room_id)
      .maybeSingle();

    if (fetchError) {
      throw new Error(
        fetchError.message || "Falha ao sincronizar estado da fila de música.",
      );
    }
    if (existing) {
      return rowToSnapshot(existing as RoomMusicRow);
    }
  }

  const { error } = await supabase.from("room_music_state").upsert(
    {
      room_id: snapshot.room_id,
      ...rowPayload,
    },
    { onConflict: "room_id" },
  );
  if (error) {
    throw new Error(error.message || "Falha ao salvar estado da fila de música.");
  }
  return null;
}

function buildSnapshotFromState(
  state: Pick<
    MusicState,
    "current" | "queue" | "isPlaying" | "startedAtMs" | "pausedOffsetSec" | "version"
  >,
  roomId: string,
  now = getSyncedMusicNowMs(),
): MusicRoomSnapshot {
  return {
    room_id: roomId,
    current: state.current,
    queue: [...state.queue],
    is_playing: state.isPlaying,
    started_at_ms: state.startedAtMs,
    paused_offset_sec: state.pausedOffsetSec,
    server_now_ms: now,
    version: state.version,
  };
}

interface MusicState {
  boundRoomId: string | null;
  current: MusicTrack | null;
  queue: MusicTrack[];
  isPlaying: boolean;
  startedAtMs: number;
  pausedOffsetSec: number;
  clockSkewMs: number;
  version: number;
  seekNonce: number;
  retryNonce: number;
  volume: number;
  playbackStatus: MusicPlaybackStatus;
  actualPositionSec: number;
  actualDurationSec: number;
  searchResults: MusicSearchResult[];
  searching: boolean;
  loadingAction: boolean;
  error: string | null;

  bindRoom: (roomId: string | null) => Promise<void>;
  applySnapshot: (snapshot: MusicRoomSnapshot, options?: { forceSeek?: boolean }) => void;
  refreshRoomState: () => Promise<void>;
  searchYouTube: (query: string) => Promise<MusicSearchResult[]>;
  clearSearch: () => void;
  enqueueTrack: (track: MusicSearchResult) => Promise<void>;
  togglePlayPause: () => Promise<void>;
  skipTrack: (expectedTrackUid?: string) => Promise<void>;
  seekTo: (targetSec: number) => Promise<void>;
  removeFromQueue: (trackUid: string) => Promise<void>;
  clearQueue: () => Promise<void>;
  setVolume: (volumePercent: number) => void;
  setPlaybackMetrics: (metrics: {
    status?: MusicPlaybackStatus;
    positionSec?: number;
    durationSec?: number;
    error?: string | null;
  }) => void;
  retryPlayback: () => void;
  getStreamUrl: (videoId: string) => string;
  getEstimatedPositionSec: () => number;
}

export const useMusicStore = create<MusicState>((set, get) => ({
  boundRoomId: null,
  current: null,
  queue: [],
  isPlaying: false,
  startedAtMs: 0,
  pausedOffsetSec: 0,
  clockSkewMs: 0,
  version: 0,
  seekNonce: 0,
  retryNonce: 0,
  volume: loadMusicVolume(),
  playbackStatus: "idle",
  actualPositionSec: 0,
  actualDurationSec: 0,
  searchResults: [],
  searching: false,
  loadingAction: false,
  error: null,

  applySnapshot: (snapshot, options) => {
    set((prev) => {
      if (prev.boundRoomId !== snapshot.room_id) return prev;
      if (snapshot.version < prev.version) return prev;
      const trackChanged =
        (prev.current?.track_uid ?? null) !== (snapshot.current?.track_uid ?? null);
      const startedChanged =
        !trackChanged &&
        snapshot.is_playing &&
        Math.abs(snapshot.started_at_ms - prev.startedAtMs) > 1500;
      const pausedSeekChanged =
        !trackChanged &&
        !snapshot.is_playing &&
        Math.abs(snapshot.paused_offset_sec - prev.pausedOffsetSec) > 1.0;

      const shouldSeek = Boolean(
        options?.forceSeek || startedChanged || pausedSeekChanged,
      );

      return {
        current: snapshot.current,
        queue: snapshot.queue,
        isPlaying: snapshot.is_playing,
        startedAtMs: snapshot.started_at_ms,
        pausedOffsetSec: snapshot.paused_offset_sec,
        clockSkewMs: serverClockOffsetMs,
        version: snapshot.version,
        seekNonce: shouldSeek ? prev.seekNonce + 1 : prev.seekNonce,
        playbackStatus: !snapshot.current
          ? "idle"
          : !snapshot.is_playing
            ? "paused"
            : trackChanged
              ? "buffering"
              : prev.playbackStatus,
        actualPositionSec: trackChanged
          ? 0
          : shouldSeek
            ? snapshot.is_playing
              ? Math.max(0, (getSyncedMusicNowMs() - snapshot.started_at_ms) / 1000)
              : snapshot.paused_offset_sec
            : prev.actualPositionSec,
        actualDurationSec: trackChanged
          ? snapshot.current?.duration_sec ?? 0
          : prev.actualDurationSec,
        error: trackChanged ? null : prev.error,
      };
    });

    if (snapshot.current?.video_id) {
      prewarmVideoAudio(snapshot.current.video_id);
    }
    if (snapshot.queue[0]?.video_id) {
      prewarmVideoAudio(snapshot.queue[0].video_id);
    }
  },

  bindRoom: async (roomId) => {
    if (get().boundRoomId === roomId) return;

    const prevCh = activeMusicChannel;
    activeMusicChannel = null;
    activeMusicChannelRoomId = null;

    if (prevCh) {
      try {
        const supabase = getSupabaseClientOrThrow();
        await supabase.removeChannel(prevCh).catch(() => {});
      } catch {
        // ignore
      }
    }

    set({
      boundRoomId: roomId,
      current: null,
      queue: [],
      isPlaying: false,
      startedAtMs: 0,
      pausedOffsetSec: 0,
      version: 0,
      seekNonce: 0,
      playbackStatus: "idle",
      actualPositionSec: 0,
      actualDurationSec: 0,
      error: null,
    });

    if (clockRefreshTimer) {
      clearInterval(clockRefreshTimer);
      clockRefreshTimer = null;
    }

    if (!roomId) return;

    // Sincroniza relógio com o servidor antes de aplicar o estado da sala
    await syncServerClock(true);
    if (get().boundRoomId !== roomId) return;

    clockRefreshTimer = setInterval(() => {
      if (get().boundRoomId) {
        void syncServerClock(true);
      }
    }, CLOCK_SYNC_REFRESH_MS);

    try {
      const supabase = getSupabaseClientOrThrow();
      const ch = supabase
        .channel(`cafofo-music-room:${roomId}`, {
          config: { broadcast: { self: false, ack: false } },
        })
        .on("broadcast", { event: "music_state_sync" }, ({ payload }) => {
          const snap = payload as MusicRoomSnapshot | null;
          if (!snap || snap.room_id !== roomId) return;
          get().applySnapshot(snap);
        })
        .on(
          "postgres_changes",
          {
            event: "*",
            schema: "public",
            table: "room_music_state",
            filter: `room_id=eq.${roomId}`,
          },
          (payload) => {
            const row = payload.new as RoomMusicRow | null;
            if (!row || row.room_id !== roomId) return;
            get().applySnapshot(rowToSnapshot(row));
          },
        );
      ch.subscribe();
      activeMusicChannel = ch;
      activeMusicChannelRoomId = roomId;
    } catch {
      // Realtime optional fallback
    }

    await get().refreshRoomState().catch(() => {});
  },

  refreshRoomState: async () => {
    const roomId = get().boundRoomId;
    if (!roomId) return;
    const supabase = getSupabaseClientOrThrow();
    const { data, error } = await supabase
      .from("room_music_state")
      .select(
        "room_id, current_track, queue, is_playing, started_at_ms, paused_offset_sec, version",
      )
      .eq("room_id", roomId)
      .maybeSingle();

    if (error || !data) return;

    const rawSnap = rowToSnapshot(data as RoomMusicRow);
    const { snapshot, changed } = advanceExpiredTracks(rawSnap);
    get().applySnapshot(snapshot);
    if (changed) {
      void persistRoomSnapshot(snapshot).catch(() => {});
      broadcastMusicSnapshot(snapshot);
    }
  },

  searchYouTube: async (query) => {
    const clean = query.trim();
    if (!clean) {
      set({ searchResults: [], error: null });
      return [];
    }
    set({ searching: true, error: null });
    try {
      const results = await musicApiFetch<MusicSearchResult[]>(
        `/api/music/search?q=${encodeURIComponent(clean)}`,
      );
      set({ searchResults: results });
      return results;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      set({ error: msg });
      throw err;
    } finally {
      set({ searching: false });
    }
  },

  clearSearch: () => {
    set({ searchResults: [], error: null });
  },

  enqueueTrack: async (track) => {
    const state = get();
    const roomId = state.boundRoomId;
    if (!roomId) {
      throw new Error("Entre em uma sala de voz antes de tocar música.");
    }
    const auth = useAuthStore.getState();
    const requesterId = auth.user?.id ?? "unknown";
    const requesterName =
      auth.profile?.display_name || auth.profile?.username || "Membro";

    const nextTrack: MusicTrack = {
      track_uid: generateTrackUid(),
      video_id: track.video_id,
      title: track.title.trim().slice(0, 160),
      author: track.author.trim().slice(0, 80),
      duration_sec: Math.max(0, Math.round(track.duration_sec || 0)),
      thumbnail_url: track.thumbnail_url,
      url: track.url,
      requested_by_id: requesterId,
      requested_by_name: requesterName.slice(0, 48),
    };

    const initialAdvanced = advanceExpiredTracks(
      buildSnapshotFromState(state, roomId),
    ).snapshot;
    const likelyStartsImmediately = !initialAdvanced.current;
    if (!likelyStartsImmediately && initialAdvanced.queue.length >= MAX_QUEUE_LEN) {
      throw new Error(`Fila cheia (máximo de ${MAX_QUEUE_LEN} músicas).`);
    }

    set({ loadingAction: true, error: null });
    try {
      // Aguarda o áudio ficar pronto em cache no servidor ANTES de iniciar o
      // relógio (started_at_ms), garantindo que todos comecem juntos do 0:00.
      // Em paralelo garante que o relógio local está calibrado com o servidor.
      if (likelyStartsImmediately) {
        await Promise.all([prepareVideoAudio(nextTrack.video_id), syncServerClock()]);
      } else {
        prewarmVideoAudio(nextTrack.video_id);
        await syncServerClock();
      }

      // Relê o estado mais recente após o download para nunca sobrescrever
      // adições/remoções/pulos feitos por outros colegas enquanto preparava.
      const latest = get();
      if (latest.boundRoomId !== roomId) {
        return;
      }

      const buildEnqueuedSnapshot = (
        base: MusicRoomSnapshot,
        baseDbVersion: number,
      ): { snapshot: MusicRoomSnapshot; startedNow: boolean } => {
        const readyNow = getSyncedMusicNowMs();
        const freshAdvanced = advanceExpiredTracks(base, readyNow).snapshot;
        const startsNow = !freshAdvanced.current;
        if (!startsNow && freshAdvanced.queue.length >= MAX_QUEUE_LEN) {
          throw new Error(`Fila cheia (máximo de ${MAX_QUEUE_LEN} músicas).`);
        }
        const nextVersion = Math.max(baseDbVersion, freshAdvanced.version) + 1;
        return {
          startedNow: startsNow,
          snapshot: startsNow
            ? {
                ...freshAdvanced,
                current: nextTrack,
                is_playing: true,
                started_at_ms: readyNow,
                paused_offset_sec: 0,
                server_now_ms: readyNow,
                version: nextVersion,
              }
            : {
                ...freshAdvanced,
                queue: [...freshAdvanced.queue, nextTrack],
                server_now_ms: readyNow,
                version: nextVersion,
              },
        };
      };

      const prevDbVersion = latest.version;
      const firstAttempt = buildEnqueuedSnapshot(
        buildSnapshotFromState(latest, roomId),
        prevDbVersion,
      );

      get().applySnapshot(firstAttempt.snapshot, {
        forceSeek: firstAttempt.startedNow,
      });
      broadcastMusicSnapshot(firstAttempt.snapshot);

      const conflict = await persistRoomSnapshot(
        firstAttempt.snapshot,
        prevDbVersion,
      );
      if (conflict) {
        const alreadyPresent =
          conflict.current?.track_uid === nextTrack.track_uid ||
          conflict.queue.some((t) => t.track_uid === nextTrack.track_uid);
        if (alreadyPresent) {
          get().applySnapshot(conflict);
        } else {
          const retry = buildEnqueuedSnapshot(conflict, conflict.version);
          get().applySnapshot(retry.snapshot, { forceSeek: retry.startedNow });
          broadcastMusicSnapshot(retry.snapshot);
          const secondConflict = await persistRoomSnapshot(
            retry.snapshot,
            conflict.version,
          );
          if (secondConflict) {
            get().applySnapshot(secondConflict);
          }
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      set({ error: msg });
      throw err;
    } finally {
      set({ loadingAction: false });
    }
  },

  togglePlayPause: async () => {
    await syncServerClock();
    const state = get();
    const roomId = state.boundRoomId;
    if (!roomId || !state.current) return;

    const prevDbVersion = state.version;
    const now = getSyncedMusicNowMs();
    const curPos = state.getEstimatedPositionSec();
    const nextPlaying = !state.isPlaying;
    const nextSnapshot: MusicRoomSnapshot = {
      room_id: roomId,
      current: state.current,
      queue: state.queue,
      is_playing: nextPlaying,
      started_at_ms: nextPlaying
        ? Math.round(now - curPos * 1000)
        : state.startedAtMs,
      paused_offset_sec: nextPlaying ? state.pausedOffsetSec : curPos,
      server_now_ms: now,
      version: prevDbVersion + 1,
    };

    set({ loadingAction: true, error: null });
    try {
      get().applySnapshot(nextSnapshot);
      broadcastMusicSnapshot(nextSnapshot);
      const conflict = await persistRoomSnapshot(nextSnapshot, prevDbVersion);
      if (conflict) {
        get().applySnapshot(conflict, { forceSeek: true });
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      set({ loadingAction: false });
    }
  },

  skipTrack: async (expectedTrackUid) => {
    const state = get();
    const roomId = state.boundRoomId;
    if (!roomId) return;

    const targetTrackUid = expectedTrackUid ?? state.current?.track_uid ?? null;
    if (expectedTrackUid && state.current?.track_uid !== expectedTrackUid) {
      return;
    }

    const candidateNext = state.queue[0] ?? null;

    set({ loadingAction: true, error: null });
    try {
      if (candidateNext) {
        await Promise.all([prepareVideoAudio(candidateNext.video_id), syncServerClock()]);
      } else {
        await syncServerClock();
      }

      // Relê o estado após o prepare para impedir pulos duplicados (stampede)
      let latest = get();
      if (latest.boundRoomId !== roomId) return;
      if (
        targetTrackUid !== null &&
        latest.current?.track_uid !== targetTrackUid
      ) {
        return;
      }

      const actualNext = latest.queue[0] ?? null;
      if (actualNext && actualNext.video_id !== candidateNext?.video_id) {
        await prepareVideoAudio(actualNext.video_id);
        latest = get();
        if (latest.boundRoomId !== roomId) return;
        if (
          targetTrackUid !== null &&
          latest.current?.track_uid !== targetTrackUid
        ) {
          return;
        }
      }

      const prevDbVersion = latest.version;
      const nextQueue = [...latest.queue];
      const nextTrack = nextQueue.shift() ?? null;
      const readyNow = getSyncedMusicNowMs();
      const nextSnapshot: MusicRoomSnapshot = {
        room_id: roomId,
        current: nextTrack,
        queue: nextQueue,
        is_playing: Boolean(nextTrack),
        started_at_ms: nextTrack ? readyNow : 0,
        paused_offset_sec: 0,
        server_now_ms: readyNow,
        version: prevDbVersion + 1,
      };

      get().applySnapshot(nextSnapshot, { forceSeek: true });
      broadcastMusicSnapshot(nextSnapshot);
      const conflict = await persistRoomSnapshot(nextSnapshot, prevDbVersion);
      if (conflict) {
        get().applySnapshot(conflict, { forceSeek: true });
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      set({ loadingAction: false });
    }
  },

  seekTo: async (targetSec) => {
    await syncServerClock();
    const state = get();
    const roomId = state.boundRoomId;
    if (!roomId || !state.current) return;

    const prevDbVersion = state.version;
    const maxDur = Math.max(
      state.actualDurationSec || 0,
      state.current.duration_sec || 0,
    );
    const clamped = Math.max(
      0,
      maxDur > 0 ? Math.min(maxDur - 0.5, targetSec) : targetSec,
    );
    const now = getSyncedMusicNowMs();
    const nextSnapshot: MusicRoomSnapshot = {
      room_id: roomId,
      current: state.current,
      queue: state.queue,
      is_playing: state.isPlaying,
      started_at_ms: state.isPlaying
        ? Math.round(now - clamped * 1000)
        : state.startedAtMs,
      paused_offset_sec: clamped,
      server_now_ms: now,
      version: prevDbVersion + 1,
    };

    set({ error: null });
    try {
      get().applySnapshot(nextSnapshot, { forceSeek: true });
      broadcastMusicSnapshot(nextSnapshot);
      const conflict = await persistRoomSnapshot(nextSnapshot, prevDbVersion);
      if (conflict) {
        get().applySnapshot(conflict, { forceSeek: true });
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    }
  },

  removeFromQueue: async (trackUid) => {
    const state = get();
    const roomId = state.boundRoomId;
    if (!roomId) return;

    const prevDbVersion = state.version;
    const nextQueue = state.queue.filter((t) => t.track_uid !== trackUid);
    if (nextQueue.length === state.queue.length) return;

    const now = getSyncedMusicNowMs();
    const nextSnapshot: MusicRoomSnapshot = {
      room_id: roomId,
      current: state.current,
      queue: nextQueue,
      is_playing: state.isPlaying,
      started_at_ms: state.startedAtMs,
      paused_offset_sec: state.pausedOffsetSec,
      server_now_ms: now,
      version: prevDbVersion + 1,
    };

    set({ loadingAction: true, error: null });
    try {
      get().applySnapshot(nextSnapshot);
      broadcastMusicSnapshot(nextSnapshot);
      const conflict = await persistRoomSnapshot(nextSnapshot, prevDbVersion);
      if (conflict) {
        get().applySnapshot(conflict);
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      set({ loadingAction: false });
    }
  },

  clearQueue: async () => {
    const state = get();
    const roomId = state.boundRoomId;
    if (!roomId) return;

    const prevDbVersion = state.version;
    const now = getSyncedMusicNowMs();
    const nextSnapshot: MusicRoomSnapshot = {
      room_id: roomId,
      current: null,
      queue: [],
      is_playing: false,
      started_at_ms: 0,
      paused_offset_sec: 0,
      server_now_ms: now,
      version: prevDbVersion + 1,
    };

    set({ loadingAction: true, error: null });
    try {
      get().applySnapshot(nextSnapshot);
      broadcastMusicSnapshot(nextSnapshot);
      const conflict = await persistRoomSnapshot(nextSnapshot, prevDbVersion);
      if (conflict) {
        get().applySnapshot(conflict, { forceSeek: true });
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      set({ loadingAction: false });
    }
  },

  setVolume: (volumePercent) => {
    const clamped = Math.max(0, Math.min(100, Math.round(volumePercent)));
    saveMusicVolume(clamped);
    set({ volume: clamped });
  },

  setPlaybackMetrics: ({ status, positionSec, durationSec, error }) => {
    set((prev) => ({
      playbackStatus: status ?? prev.playbackStatus,
      actualPositionSec:
        positionSec !== undefined && Number.isFinite(positionSec)
          ? Math.max(0, positionSec)
          : prev.actualPositionSec,
      actualDurationSec:
        durationSec !== undefined && Number.isFinite(durationSec) && durationSec > 0
          ? durationSec
          : prev.actualDurationSec,
      error: error !== undefined ? error : prev.error,
    }));
  },

  retryPlayback: () => {
    set((prev) => ({
      retryNonce: prev.retryNonce + 1,
      playbackStatus: prev.current ? "buffering" : "idle",
      error: null,
    }));
  },

  getStreamUrl: (videoId) => {
    const base = resolveMusicApiBaseUrl();
    const token = useAuthStore.getState().session?.access_token;
    const query = token ? `?token=${encodeURIComponent(token)}` : "";
    return `${base}/api/music/stream/${encodeURIComponent(videoId)}${query}`;
  },

  getEstimatedPositionSec: () => {
    const s = get();
    if (!s.current) return 0;
    if (!s.isPlaying) return Math.max(0, s.pausedOffsetSec);
    const elapsed = Math.max(0, (getSyncedMusicNowMs() - s.startedAtMs) / 1000);
    const maxDur = s.actualDurationSec || s.current.duration_sec;
    if (maxDur > 0) {
      return Math.min(maxDur, elapsed);
    }
    return elapsed;
  },
}));

// Automatically bind/unbind music room state when user joins/switches/leaves voice channels
useVoiceStore.subscribe((voiceState, prevVoiceState) => {
  if (voiceState.activeVoiceChannelId !== prevVoiceState.activeVoiceChannelId) {
    void useMusicStore.getState().bindRoom(voiceState.activeVoiceChannelId);
  }
});
