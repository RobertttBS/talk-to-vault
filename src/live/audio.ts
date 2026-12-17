const CAPTURE_SAMPLE_RATE = 16000;
const PLAYBACK_SAMPLE_RATE = 24000;
const CAPTURE_CHUNK_SAMPLES = 1600; // 100 ms at 16 kHz

const WORKLET_PROCESSOR_CODE = `
class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buffer = new Float32Array(${CAPTURE_CHUNK_SAMPLES});
    this._offset = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const channel = input[0];
    if (!channel) return true;

    let pos = 0;
    while (pos < channel.length) {
      const remaining = this._buffer.length - this._offset;
      const take = Math.min(remaining, channel.length - pos);
      this._buffer.set(channel.subarray(pos, pos + take), this._offset);
      this._offset += take;
      pos += take;

      if (this._offset >= this._buffer.length) {
        const out = this._buffer;
        this.port.postMessage(out, [out.buffer]);
        this._buffer = new Float32Array(${CAPTURE_CHUNK_SAMPLES});
        this._offset = 0;
      }
    }
    return true;
  }
}
registerProcessor("pcm-capture-processor", PcmCaptureProcessor);
`;

function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 8192;
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const slice = bytes.subarray(i, Math.min(i + CHUNK_SIZE, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function floatToPcm16Base64(f32: Float32Array): string {
  const bytes = new Uint8Array(f32.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < f32.length; i++) {
    const clamped = Math.max(-1, Math.min(1, f32[i]));
    const int16 =
      clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    view.setInt16(i * 2, int16, true);
  }
  return bytesToBase64(bytes);
}

export function pcm16Base64ToFloat(b64: string): Float32Array {
  const binary = atob(b64);
  const byteLen = binary.length;
  const bytes = new Uint8Array(byteLen);
  for (let i = 0; i < byteLen; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const sampleCount = Math.floor(byteLen / 2);
  const view = new DataView(bytes.buffer);
  const out = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    const int16 = view.getInt16(i * 2, true);
    out[i] = int16 < 0 ? int16 / 32768 : int16 / 32767;
  }
  return out;
}

function resampleLinear(
  input: Float32Array,
  srcRate: number,
  dstRate: number,
): Float32Array {
  if (srcRate === dstRate || input.length === 0) {
    return input;
  }
  const ratio = srcRate / dstRate;
  const outLen = Math.max(1, Math.round(input.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const srcPos = i * ratio;
    const idx = Math.floor(srcPos);
    const frac = srcPos - idx;
    const a = input[idx] ?? 0;
    const b = input[Math.min(idx + 1, input.length - 1)] ?? a;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

interface LegacyProcessorNode extends AudioNode {
  onaudioprocess: ((ev: { inputBuffer: AudioBuffer }) => void) | null;
}

export class VoiceAudio {
  private stream: MediaStream | null = null;
  private captureCtx: AudioContext | null = null;
  private playCtx: AudioContext | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private captureNode: AudioNode | null = null;
  private silentGain: GainNode | null = null;
  private activeSources = new Set<AudioBufferSourceNode>();
  private nextPlayTime = 0;
  private stopped = false;

  private pendingSamples: number[] = [];
  private idleListener: (() => void) | null = null;
  private recoverGen = 0;

  /** Called when queued speech has finished playing or was cut off. */
  setIdleListener(listener: (() => void) | null): void {
    this.idleListener = listener;
  }

  preparePlayback(): void {
    if (!this.playCtx) {
      this.playCtx = new AudioContext({ sampleRate: PLAYBACK_SAMPLE_RATE });
    }
    if (this.playCtx.state !== "running" && this.playCtx.state !== "closed") {
      void this.playCtx.resume().catch(() => {});
    }
  }

  async startCapture(onAudioBase64: (b64: string) => void): Promise<void> {
    this.stopped = false;
    this.pendingSamples = [];
    this.preparePlayback();

    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        channelCount: 1,
      },
    });

    if (this.stopped) {
      this.stopStreamTracks();
      return;
    }

    this.captureCtx = new AudioContext({ sampleRate: CAPTURE_SAMPLE_RATE });
    if (this.captureCtx.state === "suspended") {
      await this.captureCtx.resume();
    }
    if (this.stopped || !this.captureCtx) return;

    const source = this.captureCtx.createMediaStreamSource(this.stream);
    const silentGain = this.captureCtx.createGain();
    silentGain.gain.value = 0;
    silentGain.connect(this.captureCtx.destination);
    this.sourceNode = source;
    this.silentGain = silentGain;

    const emitSamples = (raw: Float32Array): void => {
      if (this.stopped || !this.captureCtx) return;
      const samples = resampleLinear(
        raw,
        this.captureCtx.sampleRate,
        CAPTURE_SAMPLE_RATE,
      );
      if (
        samples.length === CAPTURE_CHUNK_SAMPLES &&
        this.pendingSamples.length === 0
      ) {
        onAudioBase64(floatToPcm16Base64(samples));
        return;
      }
      for (let i = 0; i < samples.length; i++) {
        this.pendingSamples.push(samples[i]);
      }
      while (this.pendingSamples.length >= CAPTURE_CHUNK_SAMPLES) {
        const chunk = new Float32Array(
          this.pendingSamples.splice(0, CAPTURE_CHUNK_SAMPLES),
        );
        onAudioBase64(floatToPcm16Base64(chunk));
      }
    };

    if (typeof AudioWorkletNode !== "undefined" && this.captureCtx.audioWorklet) {
      const blob = new Blob([WORKLET_PROCESSOR_CODE], {
        type: "application/javascript",
      });
      const blobUrl = URL.createObjectURL(blob);
      try {
        await this.captureCtx.audioWorklet.addModule(blobUrl);
        if (this.stopped) return;
        const worklet = new AudioWorkletNode(
          this.captureCtx,
          "pcm-capture-processor",
        );
        worklet.port.onmessage = (ev: MessageEvent<Float32Array>) => {
          if (ev.data instanceof Float32Array) {
            emitSamples(ev.data);
          }
        };
        source.connect(worklet);
        worklet.connect(silentGain);
        this.captureNode = worklet;
        return;
      } catch (err) {
        console.warn(
          "[talk-to-vault] AudioWorklet addModule failed, falling back to ScriptProcessorNode:",
          err,
        );
      } finally {
        URL.revokeObjectURL(blobUrl);
      }
    } else {
      console.warn(
        "[talk-to-vault] AudioWorklet unavailable, falling back to ScriptProcessorNode.",
      );
    }

    if (this.stopped) return;
    const legacyCtx = this.captureCtx as unknown as {
      createScriptProcessor(size: number, inCh: number, outCh: number): LegacyProcessorNode;
    };
    const scriptNode = legacyCtx.createScriptProcessor(2048, 1, 1);
    scriptNode.onaudioprocess = (ev) => {
      const input = ev.inputBuffer.getChannelData(0);
      emitSamples(input);
    };
    source.connect(scriptNode);
    scriptNode.connect(silentGain);
    this.captureNode = scriptNode;
  }

  enqueuePcm16Base64(b64: string): void {
    if (this.stopped) return;
    this.preparePlayback();
    const ctx = this.playCtx;
    if (!ctx) return;

    const samples = pcm16Base64ToFloat(b64);
    if (samples.length === 0) return;

    const audioBuffer = ctx.createBuffer(1, samples.length, PLAYBACK_SAMPLE_RATE);
    audioBuffer.getChannelData(0).set(samples);

    const source = ctx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(ctx.destination);

    const now = ctx.currentTime;
    const startAt = Math.max(now, this.nextPlayTime);
    this.nextPlayTime = startAt + audioBuffer.duration;

    this.activeSources.add(source);
    source.onended = () => {
      this.activeSources.delete(source);
      if (this.activeSources.size === 0) this.idleListener?.();
    };
    source.start(startAt);
  }

  stopPlayback(): void {
    for (const source of this.activeSources) {
      try {
        source.onended = null;
        source.stop();
        source.disconnect();
      } catch {
        // Ignore sources that already finished or stopped.
      }
    }
    const wasPlaying = this.activeSources.size > 0;
    this.activeSources.clear();
    this.nextPlayTime = 0;
    if (wasPlaying && !this.stopped) this.idleListener?.();
  }

  cancelRecover(): void {
    this.recoverGen++;
  }

  async recover(): Promise<boolean> {
    const gen = ++this.recoverGen;
    const deadline = Date.now() + 2000;
    for (;;) {
      // No capture to check, or hidden again while waiting: decide on the next return instead.
      if (!this.stream || document.hidden) return true;
      const tracks = this.stream.getAudioTracks();
      if (tracks.some((t) => t.readyState === "ended")) return false;
      const idle = [this.captureCtx, this.playCtx].filter((c) => c !== null && c.state !== "running");
      // An interrupted microphone can stay "live" but muted, delivering only silence.
      if (idle.length === 0 && !tracks.some((t) => t.muted)) return true;
      if (Date.now() >= deadline) return false;
      // iOS can reject or hang resume() until it releases the interruption, so retry without awaiting.
      for (const c of idle) void c?.resume().catch(() => {});
      await new Promise((r) => window.setTimeout(r, 200));
      if (gen !== this.recoverGen) return true;
    }
  }

  private stopStreamTracks(): void {
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop();
      }
      this.stream = null;
    }
  }

  stop(): void {
    this.stopped = true;
    this.pendingSamples = [];
    this.stopPlayback();

    if (this.captureNode) {
      try {
        this.captureNode.disconnect();
      } catch {
        // Ignore disconnect errors during teardown.
      }
      if ("port" in this.captureNode) {
        (this.captureNode as AudioWorkletNode).port.onmessage = null;
      }
      if ("onaudioprocess" in this.captureNode) {
        (this.captureNode as LegacyProcessorNode).onaudioprocess = null;
      }
      this.captureNode = null;
    }

    if (this.sourceNode) {
      try {
        this.sourceNode.disconnect();
      } catch {
        // Ignore disconnect errors during teardown.
      }
      this.sourceNode = null;
    }

    if (this.silentGain) {
      try {
        this.silentGain.disconnect();
      } catch {
        // Ignore disconnect errors during teardown.
      }
      this.silentGain = null;
    }

    this.stopStreamTracks();

    if (this.captureCtx) {
      const ctx = this.captureCtx;
      this.captureCtx = null;
      void ctx.close().catch(() => {});
    }

    if (this.playCtx) {
      const ctx = this.playCtx;
      this.playCtx = null;
      void ctx.close().catch(() => {});
    }
  }
}
