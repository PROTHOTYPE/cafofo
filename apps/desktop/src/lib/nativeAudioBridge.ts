import { getAudioBridgeInfo, type AudioBridgeInfo } from "./tauri";
import {
  ensureCafofoPcmWorkletLoaded,
  releaseSharedAudioContext,
  retainSharedAudioContext,
} from "./sharedAudioContext";

export interface NativeAudioStreamHandle {
  mediaStreamTrack: MediaStreamTrack;
  setMetricsEnabled: (enabled: boolean) => void;
  setLocalMonitorEnabled: (enabled: boolean) => void;
  stop: () => void;
}

let cachedBridgeInfo: Promise<AudioBridgeInfo> | null = null;

async function resolveBridgeInfo(): Promise<AudioBridgeInfo> {
  if (!cachedBridgeInfo) {
    cachedBridgeInfo = getAudioBridgeInfo().catch((err) => {
      cachedBridgeInfo = null;
      throw err;
    });
  }
  return cachedBridgeInfo;
}

export async function openNativeAudioBridgeStream(params: {
  route: "mic" | "loopback";
  channels: 1 | 2;
  onMetrics?: (metrics: { rms: number; vad: number }) => void;
}): Promise<NativeAudioStreamHandle> {
  const { route, channels, onMetrics } = params;
  const info = await resolveBridgeInfo();
  const ctx = retainSharedAudioContext();
  if (!ctx) {
    throw new Error("AudioContext indisponível para a ponte de áudio nativa.");
  }

  let released = false;
  const releaseOnce = () => {
    if (!released) {
      released = true;
      releaseSharedAudioContext();
    }
  };

  try {
    if (ctx.state === "suspended") {
      await ctx.resume().catch(() => {});
    }
    await ensureCafofoPcmWorkletLoaded(ctx);

    const workletNode = new AudioWorkletNode(ctx, "cafofo-pcm-player", {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [channels],
      processorOptions: {
        channels,
        capacityFrames: 5760, // 120 ms @ 48 kHz
        targetFrames: route === "mic" ? 960 : 1440, // 20 ms mic / 30 ms loopback
        maxFrames: route === "mic" ? 2880 : 3840, // 60 ms / 80 ms drift cap
      },
    });

    const destinationNode = ctx.createMediaStreamDestination();
    workletNode.connect(destinationNode);

    let monitorGain: GainNode | null = null;

    const msgChannel = new MessageChannel();
    workletNode.port.postMessage({ type: "attach-port" }, [msgChannel.port1]);

    const worker = new Worker(
      new URL("./audioBridgeWorker.ts", import.meta.url),
      { type: "module" },
    );

    if (onMetrics) {
      worker.onmessage = (event: MessageEvent) => {
        const msg = event.data as
          | { type: "metrics"; rms: number; vad: number }
          | { type: "connected"; route: string }
          | undefined;
        if (msg?.type === "metrics") {
          onMetrics({ rms: msg.rms, vad: msg.vad });
        }
      };
    }

    const wsUrl = `ws://127.0.0.1:${info.port}/${route}?token=${encodeURIComponent(info.token)}`;
    const initialMetricsEnabled =
      Boolean(onMetrics) &&
      (typeof document === "undefined" || !document.hidden);

    worker.postMessage(
      {
        type: "start",
        url: wsUrl,
        route,
        metricsEnabled: initialMetricsEnabled,
      },
      [msgChannel.port2],
    );

    const [mediaStreamTrack] = destinationNode.stream.getAudioTracks();
    if (!mediaStreamTrack) {
      worker.postMessage({ type: "stop" });
      worker.terminate();
      workletNode.disconnect();
      destinationNode.disconnect();
      throw new Error("Falha ao criar MediaStreamTrack a partir do AudioWorklet.");
    }

    let stopped = false;

    return {
      mediaStreamTrack,
      setMetricsEnabled: (enabled: boolean) => {
        if (stopped) return;
        worker.postMessage({
          type: "metrics-enabled",
          enabled: Boolean(onMetrics) && enabled,
        });
      },
      setLocalMonitorEnabled: (enabled: boolean) => {
        if (stopped) return;
        if (enabled) {
          if (!monitorGain) {
            monitorGain = ctx.createGain();
            monitorGain.gain.value = 0.9;
            workletNode.connect(monitorGain);
            monitorGain.connect(ctx.destination);
          }
        } else if (monitorGain) {
          try {
            workletNode.disconnect(monitorGain);
            monitorGain.disconnect();
          } catch {
            // ignore
          }
          monitorGain = null;
        }
      },
      stop: () => {
        if (stopped) return;
        stopped = true;
        try {
          worker.postMessage({ type: "stop" });
        } catch {
          // ignore
        }
        worker.terminate();
        try {
          if (monitorGain) {
            workletNode.disconnect(monitorGain);
            monitorGain.disconnect();
            monitorGain = null;
          }
        } catch {
          // ignore
        }
        try {
          workletNode.port.postMessage({ type: "reset" });
          workletNode.disconnect();
        } catch {
          // ignore
        }
        try {
          destinationNode.disconnect();
        } catch {
          // ignore
        }
        try {
          mediaStreamTrack.stop();
        } catch {
          // ignore
        }
        releaseOnce();
      },
    };
  } catch (err) {
    releaseOnce();
    throw err;
  }
}
