/// <reference lib="webworker" />

type StartMessage = {
  type: "start";
  url: string;
  route: "mic" | "loopback";
  metricsEnabled: boolean;
};

type MetricsToggleMessage = {
  type: "metrics-enabled";
  enabled: boolean;
};

type StopMessage = {
  type: "stop";
};

type IncomingWorkerMsg = StartMessage | MetricsToggleMessage | StopMessage;

let ws: WebSocket | null = null;
let workletPort: MessagePort | null = null;
let stopped = false;
let routeKind: "mic" | "loopback" = "mic";
let wsUrl = "";
let metricsEnabled = true;
let lastMetricsSentAt = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

const METRICS_INTERVAL_MS = 65; // ~15 Hz when window is focused; 0 Hz when hidden/unfocused

function clearReconnect(): void {
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function closeSocket(): void {
  clearReconnect();
  if (ws) {
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;
    try {
      ws.close();
    } catch {
      // ignore
    }
    ws = null;
  }
}

function connect(): void {
  if (stopped || !wsUrl) return;
  closeSocket();

  const socket = new WebSocket(wsUrl);
  socket.binaryType = "arraybuffer";
  ws = socket;

  socket.onopen = () => {
    if (ws !== socket) return;
    self.postMessage({ type: "connected", route: routeKind });
  };

  socket.onmessage = (event: MessageEvent) => {
    if (ws !== socket || stopped) return;
    const raw = event.data;
    if (!(raw instanceof ArrayBuffer)) return;

    if (routeKind === "mic") {
      if (raw.byteLength <= 12) return;
      if (metricsEnabled) {
        const now = performance.now();
        if (now - lastMetricsSentAt >= METRICS_INTERVAL_MS) {
          lastMetricsSentAt = now;
          const header = new DataView(raw, 0, 12);
          const rms = header.getFloat32(4, true);
          const vad = header.getFloat32(8, true);
          self.postMessage({ type: "metrics", rms, vad });
        }
      }
      if (workletPort) {
        const pcm = raw.slice(12);
        workletPort.postMessage(pcm, [pcm]);
      }
    } else {
      if (raw.byteLength <= 4) return;
      if (workletPort) {
        const pcm = raw.slice(4);
        workletPort.postMessage(pcm, [pcm]);
      }
    }
  };

  socket.onerror = () => {
    // onclose will handle reconnect
  };

  socket.onclose = () => {
    if (ws !== socket) return;
    ws = null;
    if (!stopped) {
      clearReconnect();
      reconnectTimer = setTimeout(() => {
        if (!stopped) connect();
      }, 300);
    }
  };
}

self.onmessage = (event: MessageEvent<IncomingWorkerMsg>) => {
  const msg = event.data;
  if (!msg) return;

  if (msg.type === "start") {
    stopped = false;
    wsUrl = msg.url;
    routeKind = msg.route;
    metricsEnabled = msg.metricsEnabled;
    if (event.ports && event.ports[0]) {
      workletPort = event.ports[0];
    }
    connect();
    return;
  }

  if (msg.type === "metrics-enabled") {
    metricsEnabled = msg.enabled;
    return;
  }

  if (msg.type === "stop") {
    stopped = true;
    closeSocket();
    if (workletPort) {
      try {
        workletPort.close();
      } catch {
        // ignore
      }
      workletPort = null;
    }
  }
};
