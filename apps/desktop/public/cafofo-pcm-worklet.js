/**
 * Cafofo Zero-GC PCM Ring-Buffer AudioWorkletProcessor
 *
 * Receives interleaved 16-bit signed PCM ArrayBuffers (48 kHz mono or stereo)
 * directly from the dedicated AudioBridge Web Worker over a transferable
 * MessagePort, maintaining a low-latency adaptive jitter ring buffer with
 * click-free underrun fade and clock-drift protection.
 */
class CafofoPcmPlayerProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.channels = Math.max(1, Math.min(2, Number(opts.channels) || 1));
    // 120 ms capacity at 48 kHz (5760 frames)
    this.capacityFrames = Math.max(2048, Number(opts.capacityFrames) || 5760);
    // Target start pre-buffer before playback (20 ms mic = 960, 30 ms loopback = 1440)
    this.targetFrames = Math.max(480, Number(opts.targetFrames) || 960);
    // Max buffered frames before gently dropping excess to prevent clock-drift latency
    this.maxFrames = Math.max(this.targetFrames + 960, Number(opts.maxFrames) || 3360);

    this.ring = new Float32Array(this.capacityFrames * this.channels);
    this.readFrame = 0;
    this.writeFrame = 0;
    this.bufferedFrames = 0;
    this.primed = false;
    this.lastOut = new Float32Array(this.channels);
    this.dataPort = null;

    this.port.onmessage = (event) => {
      const msg = event.data;
      if (msg && msg.type === "attach-port" && event.ports && event.ports[0]) {
        if (this.dataPort) {
          this.dataPort.onmessage = null;
        }
        this.dataPort = event.ports[0];
        this.dataPort.onmessage = (e) => {
          if (e.data instanceof ArrayBuffer) {
            this.enqueueInt16Buffer(e.data);
          }
        };
        return;
      }
      if (msg && msg.type === "reset") {
        this.readFrame = 0;
        this.writeFrame = 0;
        this.bufferedFrames = 0;
        this.primed = false;
        this.lastOut.fill(0);
        return;
      }
      if (msg instanceof ArrayBuffer) {
        this.enqueueInt16Buffer(msg);
      }
    };
  }

  enqueueInt16Buffer(buffer) {
    const view = new Int16Array(buffer);
    const ch = this.channels;
    const frameCount = Math.floor(view.length / ch);
    if (frameCount <= 0) return;

    const cap = this.capacityFrames;
    const ring = this.ring;

    // Clock-drift protection: if buffer grew above maxFrames, skip oldest excess smoothly
    if (this.bufferedFrames + frameCount > this.maxFrames) {
      const targetAfterTrim = this.targetFrames;
      const toDrop = Math.min(
        this.bufferedFrames,
        this.bufferedFrames + frameCount - targetAfterTrim,
      );
      if (toDrop > 0) {
        this.readFrame = (this.readFrame + toDrop) % cap;
        this.bufferedFrames -= toDrop;
      }
    }

    const scale = 1 / 32768;
    let w = this.writeFrame;
    for (let i = 0; i < frameCount; i++) {
      const dstBase = w * ch;
      const srcBase = i * ch;
      ring[dstBase] = view[srcBase] * scale;
      if (ch === 2) {
        ring[dstBase + 1] = view[srcBase + 1] * scale;
      }
      w++;
      if (w === cap) w = 0;
    }

    this.writeFrame = w;
    this.bufferedFrames = Math.min(cap, this.bufferedFrames + frameCount);
    if (!this.primed && this.bufferedFrames >= this.targetFrames) {
      this.primed = true;
    }
  }

  process(_inputs, outputs) {
    const output = outputs[0];
    if (!output || output.length === 0) return true;

    const outLeft = output[0];
    const outRight = output.length > 1 ? output[1] : null;
    const blockSize = outLeft.length;
    const ch = this.channels;

    if (!this.primed || this.bufferedFrames === 0) {
      // Smoothly decay last sample to zero to avoid audible clicks on underrun
      let l = this.lastOut[0];
      let r = ch === 2 ? this.lastOut[1] : l;
      for (let i = 0; i < blockSize; i++) {
        l *= 0.85;
        r *= 0.85;
        outLeft[i] = l;
        if (outRight) outRight[i] = r;
      }
      this.lastOut[0] = Math.abs(l) < 1e-5 ? 0 : l;
      if (ch === 2) this.lastOut[1] = Math.abs(r) < 1e-5 ? 0 : r;
      if (this.bufferedFrames === 0) {
        this.primed = false;
      }
      return true;
    }

    const cap = this.capacityFrames;
    const ring = this.ring;
    const avail = Math.min(blockSize, this.bufferedFrames);
    let rIdx = this.readFrame;

    for (let i = 0; i < avail; i++) {
      const base = rIdx * ch;
      const sL = ring[base];
      const sR = ch === 2 ? ring[base + 1] : sL;
      outLeft[i] = sL;
      if (outRight) outRight[i] = sR;
      rIdx++;
      if (rIdx === cap) rIdx = 0;
    }

    this.readFrame = rIdx;
    this.bufferedFrames -= avail;

    if (avail > 0) {
      this.lastOut[0] = outLeft[avail - 1];
      if (ch === 2 && outRight) {
        this.lastOut[1] = outRight[avail - 1];
      }
    }

    // Soft fade-out if block finished mid-underrun
    if (avail < blockSize) {
      let l = this.lastOut[0];
      let r = ch === 2 ? this.lastOut[1] : l;
      for (let i = avail; i < blockSize; i++) {
        l *= 0.85;
        r *= 0.85;
        outLeft[i] = l;
        if (outRight) outRight[i] = r;
      }
      this.lastOut[0] = Math.abs(l) < 1e-5 ? 0 : l;
      if (ch === 2) this.lastOut[1] = Math.abs(r) < 1e-5 ? 0 : r;
      this.primed = false;
    }

    return true;
  }
}

registerProcessor("cafofo-pcm-player", CafofoPcmPlayerProcessor);
