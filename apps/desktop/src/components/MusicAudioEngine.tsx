import { useEffect, useRef } from "react";
import {
  musicVolumePercentToGain,
  useAuthStore,
  useMusicStore,
  useVoiceStore,
} from "@cafofo/core-logic";
import {
  getCurrentAudioOutputSinkId,
  getSharedAudioContext,
  releaseSharedAudioContext,
  retainSharedAudioContext,
  subscribeAudioOutputSink,
} from "../lib/sharedAudioContext";

type SinkAwareAudioElement = HTMLAudioElement & {
  setSinkId?: (sinkId: string) => Promise<void>;
};

export const UNLOCK_MUSIC_AUDIO_EVENT = "cafofo:unlock-music-audio";

export function MusicAudioEngine() {
  const boundRoomId = useMusicStore((s) => s.boundRoomId);
  const current = useMusicStore((s) => s.current);
  const isPlaying = useMusicStore((s) => s.isPlaying);
  const seekNonce = useMusicStore((s) => s.seekNonce);
  const retryNonce = useMusicStore((s) => s.retryNonce);
  const volume = useMusicStore((s) => s.volume);
  const getStreamUrl = useMusicStore((s) => s.getStreamUrl);
  const getEstimatedPositionSec = useMusicStore(
    (s) => s.getEstimatedPositionSec,
  );
  const setPlaybackMetrics = useMusicStore((s) => s.setPlaybackMetrics);
  const skipTrack = useMusicStore((s) => s.skipTrack);
  const deafened = useVoiceStore((s) => s.deafened);

  const audioRef = useRef<SinkAwareAudioElement | null>(null);
  const sourceNodeRef = useRef<MediaElementAudioSourceNode | null>(null);
  const gainNodeRef = useRef<GainNode | null>(null);
  const retainedCtxRef = useRef(false);
  const loadedTrackKeyRef = useRef<string | null>(null);
  const pendingSeekAppliedRef = useRef(false);
  const postPlaySyncDoneRef = useRef(false);
  const retryCountRef = useRef(0);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const endedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const ensureAudioElement = (): SinkAwareAudioElement => {
    if (!audioRef.current) {
      const el = new Audio() as SinkAwareAudioElement;
      el.crossOrigin = "anonymous";
      el.preload = "auto";
      const sinkId = getCurrentAudioOutputSinkId();
      if (sinkId && typeof el.setSinkId === "function") {
        void el.setSinkId(sinkId).catch(() => {});
      }
      audioRef.current = el;
    }
    return audioRef.current;
  };

  useEffect(() => {
    return subscribeAudioOutputSink((sinkId) => {
      const el = audioRef.current;
      if (el && typeof el.setSinkId === "function") {
        void el.setSinkId(sinkId).catch(() => {});
      }
    });
  }, []);

  // Só ativa GainNode (Web Audio compartilhado) quando o usuário pede ganho > 100%,
  // evitando que um AudioContext suspenso silencie o <audio> nativo em 0%-100%.
  const maybeAttachBoostGraph = (el: HTMLAudioElement, targetGain: number) => {
    const sharedCtx = getSharedAudioContext();
    if (gainNodeRef.current && sharedCtx) {
      if (sharedCtx.state === "suspended") {
        void sharedCtx.resume().catch(() => {});
      }
      try {
        gainNodeRef.current.gain.setTargetAtTime(
          targetGain,
          sharedCtx.currentTime,
          0.02,
        );
      } catch {
        gainNodeRef.current.gain.value = targetGain;
      }
      el.volume = 1;
      el.muted = deafened || targetGain === 0;
      return true;
    }

    if (targetGain > 1.01 && sharedCtx) {
      try {
        if (!retainedCtxRef.current) {
          retainSharedAudioContext();
          retainedCtxRef.current = true;
        }
        if (sharedCtx.state === "suspended") {
          void sharedCtx.resume().catch(() => {});
        }
        if (sharedCtx.state === "running") {
          const source = sharedCtx.createMediaElementSource(el);
          const gain = sharedCtx.createGain();
          gain.gain.value = targetGain;
          source.connect(gain);
          gain.connect(sharedCtx.destination);
          sourceNodeRef.current = source;
          gainNodeRef.current = gain;
          el.volume = 1;
          el.muted = deafened;
          return true;
        }
      } catch {
        // Mantém volume nativo 0-100%
      }
    }

    el.volume = Math.max(0, Math.min(1, targetGain));
    el.muted = deafened || targetGain === 0;
    return false;
  };

  // Aplica curva perceptual de volume (0%-100% nativo) e estado deafen ao vivo
  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    const target = deafened ? 0 : musicVolumePercentToGain(volume);
    maybeAttachBoostGraph(el, target);
  }, [volume, deafened, current?.track_uid, isPlaying]);

  // Desbloqueio síncrono de áudio ao clicar/teclar ou ao apertar "Ativar Som"
  useEffect(() => {
    const tryPlayNow = () => {
      const sharedCtx = getSharedAudioContext();
      if (sharedCtx && sharedCtx.state === "suspended") {
        void sharedCtx.resume().catch(() => {});
      }
      const el = audioRef.current;
      const state = useMusicStore.getState();
      if (
        el &&
        el.src &&
        state.boundRoomId &&
        state.current &&
        state.isPlaying &&
        (el.paused || state.playbackStatus === "autoplay_blocked")
      ) {
        const targetPos = state.getEstimatedPositionSec();
        if (
          Number.isFinite(el.duration) &&
          el.duration > 1 &&
          Math.abs(el.currentTime - targetPos) > 2
        ) {
          try {
            el.currentTime = Math.min(el.duration - 0.5, Math.max(0, targetPos));
          } catch {
            // ignore seek before ready
          }
        }
        void el
          .play()
          .then(() => {
            useMusicStore.getState().setPlaybackMetrics({
              status: "playing",
              error: null,
            });
          })
          .catch(() => {});
      }
    };

    window.addEventListener(UNLOCK_MUSIC_AUDIO_EVENT, tryPlayNow);
    window.addEventListener("pointerdown", tryPlayNow, { passive: true });
    window.addEventListener("keydown", tryPlayNow, { passive: true });
    return () => {
      window.removeEventListener(UNLOCK_MUSIC_AUDIO_EVENT, tryPlayNow);
      window.removeEventListener("pointerdown", tryPlayNow);
      window.removeEventListener("keydown", tryPlayNow);
    };
  }, []);

  // Carrega a faixa apenas quando mudar sala, track_uid ou retryNonce (NUNCA ao adicionar item na fila)
  useEffect(() => {
    const el = ensureAudioElement();
    const targetVol = deafened ? 0 : musicVolumePercentToGain(volume);
    maybeAttachBoostGraph(el, targetVol);

    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    if (endedTimerRef.current) {
      clearTimeout(endedTimerRef.current);
      endedTimerRef.current = null;
    }

    if (!boundRoomId || !current) {
      loadedTrackKeyRef.current = null;
      pendingSeekAppliedRef.current = false;
      el.pause();
      el.onloadedmetadata = null;
      el.oncanplay = null;
      el.onplaying = null;
      el.onwaiting = null;
      el.ontimeupdate = null;
      el.onended = null;
      el.onerror = null;
      if (el.src) {
        el.removeAttribute("src");
        el.load();
      }
      setPlaybackMetrics({ status: "idle", positionSec: 0, durationSec: 0 });
      return;
    }

    const trackKey = `${boundRoomId}:${current.track_uid}:${retryNonce}`;
    if (loadedTrackKeyRef.current === trackKey) {
      return;
    }

    loadedTrackKeyRef.current = trackKey;
    pendingSeekAppliedRef.current = false;
    postPlaySyncDoneRef.current = false;
    retryCountRef.current = 0;

    const loadAndPlay = () => {
      const streamUrl = getStreamUrl(current.video_id);
      setPlaybackMetrics({
        status: useMusicStore.getState().isPlaying ? "buffering" : "paused",
        error: null,
      });

      const applyInitialSeek = () => {
        if (pendingSeekAppliedRef.current) return;
        if (!Number.isFinite(el.duration) || el.duration <= 0) return;
        pendingSeekAppliedRef.current = true;
        const est = getEstimatedPositionSec();
        setPlaybackMetrics({ durationSec: el.duration });
        if (est >= 0.35 && est < el.duration - 0.8) {
          try {
            el.currentTime = est;
          } catch {
            // ignore seek error
          }
        }
      };

      el.onloadedmetadata = () => {
        applyInitialSeek();
      };

      el.oncanplay = () => {
        applyInitialSeek();
        if (useMusicStore.getState().isPlaying && el.paused) {
          void el.play().catch((err) => {
            if (err && (err as { name?: string }).name === "NotAllowedError") {
              setPlaybackMetrics({
                status: "autoplay_blocked",
                error: null,
              });
            }
          });
        }
      };

      el.onplaying = () => {
        retryCountRef.current = 0;
        // Compensação única pós-buffer: se o carregamento inicial demorou (ex.: latência
        // entre regiões diferentes), encaixa o player exatamente na posição sincronizada da sala.
        if (
          !postPlaySyncDoneRef.current &&
          Number.isFinite(el.duration) &&
          el.duration > 1
        ) {
          postPlaySyncDoneRef.current = true;
          const est = getEstimatedPositionSec();
          const target = Math.min(el.duration - 0.6, Math.max(0, est));
          if (Math.abs(el.currentTime - target) > 1.0) {
            try {
              el.currentTime = target;
            } catch {
              // ignore seek error
            }
          }
        }
        setPlaybackMetrics({
          status: "playing",
          positionSec: el.currentTime,
          durationSec: Number.isFinite(el.duration) ? el.duration : undefined,
          error: null,
        });
      };

      el.onwaiting = () => {
        if (useMusicStore.getState().isPlaying) {
          setPlaybackMetrics({ status: "buffering" });
        }
      };

      el.ontimeupdate = () => {
        if (!el.paused) {
          setPlaybackMetrics({
            positionSec: el.currentTime,
            durationSec: Number.isFinite(el.duration) ? el.duration : undefined,
          });
        }
      };

      el.onerror = () => {
        const latest = useMusicStore.getState();
        if (
          latest.boundRoomId !== boundRoomId ||
          latest.current?.track_uid !== current.track_uid
        ) {
          return;
        }
        if (retryCountRef.current < 2) {
          retryCountRef.current += 1;
          setPlaybackMetrics({
            status: "buffering",
            error: null,
          });
          retryTimerRef.current = setTimeout(() => {
            const check = useMusicStore.getState();
            if (
              check.boundRoomId !== boundRoomId ||
              check.current?.track_uid !== current.track_uid
            ) {
              return;
            }
            const freshStreamUrl = getStreamUrl(current.video_id);
            const sep = freshStreamUrl.includes("?") ? "&" : "?";
            el.src = `${freshStreamUrl}${sep}r=${retryCountRef.current}`;
            el.load();
            if (check.isPlaying) {
              void el.play().catch(() => {});
            }
          }, 2500);
        } else {
          setPlaybackMetrics({
            status: "error",
            error:
              "Não foi possível carregar o áudio desta faixa. Clique em Tentar novamente ou pule para a próxima.",
          });
        }
      };

      el.onended = () => {
        const latest = useMusicStore.getState();
        if (
          latest.boundRoomId === boundRoomId &&
          latest.current?.track_uid === current.track_uid &&
          latest.isPlaying
        ) {
          // Proteção contra corte prematuro: se o relógio sincronizado da sala ainda
          // indica muito tempo restante na faixa, não deixa um cliente adiantado pular
          // a música pela metade para os outros participantes.
          const expectedDur = Math.max(
            Number.isFinite(el.duration) ? el.duration : 0,
            current.duration_sec || 0,
          );
          const syncedPos = getEstimatedPositionSec();
          if (expectedDur > 15 && syncedPos < expectedDur - 6) {
            return;
          }

          const selfId = useAuthStore.getState().user?.id ?? null;
          const activePeerIds = Object.values(useVoiceStore.getState().peers)
            .filter((p) => !p.reconnecting)
            .map((p) => p.user_id)
            .sort();
          const leaderId =
            current.requested_by_id &&
            activePeerIds.includes(current.requested_by_id)
              ? current.requested_by_id
              : (activePeerIds[0] ?? selfId);
          const isLeader = Boolean(selfId && leaderId === selfId);
          // Líder determinístico aguarda 350ms (para o último compasso terminar em todos);
          // demais peers aguardam 3.5-4.5s como fallback caso o líder desconecte.
          const delayMs = isLeader
            ? 350
            : 3500 + Math.floor(Math.random() * 1000);

          if (endedTimerRef.current) {
            clearTimeout(endedTimerRef.current);
          }
          endedTimerRef.current = setTimeout(() => {
            endedTimerRef.current = null;
            const check = useMusicStore.getState();
            if (
              check.boundRoomId === boundRoomId &&
              check.current?.track_uid === current.track_uid &&
              check.isPlaying
            ) {
              void skipTrack(current.track_uid);
            }
          }, delayMs);
        }
      };

      el.src = streamUrl;
      el.load();

      if (useMusicStore.getState().isPlaying) {
        void el.play().catch((err) => {
          if (err && (err as { name?: string }).name === "NotAllowedError") {
            setPlaybackMetrics({
              status: "autoplay_blocked",
              error: null,
            });
          }
        });
      }
    };

    loadAndPlay();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [boundRoomId, current?.track_uid, retryNonce]);

  // Play / Pause sem recarregar o arquivo de áudio.
  // IMPORTANTE: depende de `current?.track_uid` (e NÃO do objeto `current`), para que
  // adicionar/remover faixas na fila nunca dispare re-seek ou retroceda a música atual.
  const currentTrackUid = current?.track_uid ?? null;
  useEffect(() => {
    const el = audioRef.current;
    if (!el || !boundRoomId || !currentTrackUid || !el.src) return;

    if (!isPlaying) {
      el.pause();
      setPlaybackMetrics({ status: "paused" });
      return;
    }

    const sharedCtx = getSharedAudioContext();
    if (sharedCtx && sharedCtx.state === "suspended") {
      void sharedCtx.resume().catch(() => {});
    }

    const est = getEstimatedPositionSec();
    if (
      Number.isFinite(el.duration) &&
      el.duration > 1 &&
      Math.abs(el.currentTime - est) > 2.5
    ) {
      try {
        el.currentTime = Math.min(el.duration - 0.5, Math.max(0, est));
      } catch {
        // ignore seek error before metadata
      }
    }

    if (el.paused) {
      void el.play().catch((err) => {
        if (err && (err as { name?: string }).name === "NotAllowedError") {
          setPlaybackMetrics({
            status: "autoplay_blocked",
            error: null,
          });
        }
      });
    }
  }, [
    boundRoomId,
    currentTrackUid,
    isPlaying,
    getEstimatedPositionSec,
    setPlaybackMetrics,
  ]);

  // Seek instantâneo (quando alguém arrasta/clica na barra de progresso ou após calibração de relógio)
  useEffect(() => {
    const el = audioRef.current;
    if (!el || !boundRoomId || !currentTrackUid || seekNonce === 0) return;
    if (!Number.isFinite(el.duration) || el.duration <= 0) return;

    const target = getEstimatedPositionSec();
    const clamped = Math.min(el.duration - 0.5, Math.max(0, target));
    if (Math.abs(el.currentTime - clamped) > 0.75) {
      try {
        el.currentTime = clamped;
        setPlaybackMetrics({ positionSec: clamped });
      } catch {
        // ignore
      }
    }
  }, [
    seekNonce,
    boundRoomId,
    currentTrackUid,
    getEstimatedPositionSec,
    setPlaybackMetrics,
  ]);

  // Limpeza ao desmontar
  useEffect(() => {
    return () => {
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      if (endedTimerRef.current) {
        clearTimeout(endedTimerRef.current);
        endedTimerRef.current = null;
      }
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current.removeAttribute("src");
        audioRef.current.load();
      }
      if (sourceNodeRef.current) {
        try {
          sourceNodeRef.current.disconnect();
        } catch {
          // ignore
        }
        sourceNodeRef.current = null;
      }
      if (gainNodeRef.current) {
        try {
          gainNodeRef.current.disconnect();
        } catch {
          // ignore
        }
        gainNodeRef.current = null;
      }
      if (retainedCtxRef.current) {
        retainedCtxRef.current = false;
        releaseSharedAudioContext();
      }
    };
  }, []);

  return null;
}
