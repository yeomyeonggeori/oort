import type {
  AudioProcessorOptions,
  Track,
  TrackProcessor,
} from "livekit-client";

function clamp01(gain01: number): number {
  if (!Number.isFinite(gain01)) return 1;
  return Math.min(1, Math.max(0, gain01));
}

/** 소리 크기를 재는 분석 창(표본 수). 두 프레임 길이쯤이면 띠가 따라간다. */
const LEVEL_FFT_SIZE = 1024;

export function clampGainPercent(gainPercent: number): number {
  if (!Number.isFinite(gainPercent)) return 100;
  return Math.min(100, Math.max(0, Math.round(gainPercent)));
}

export function gainPercentTo01(gainPercent: number): number {
  return clampGainPercent(gainPercent) / 100;
}

/**
 * livekit-client 2.21.0 LocalTrack.restart calls processor.restart with
 * { track, kind, element, localTrack } and never passes audioContext
 * (esm.mjs processor.restart). AudioProcessorOptions claims it is required.
 * Cache the context from init / setAudioContext, the same way livekit's own
 * track-processors do, and ignore a missing opts.audioContext on restart.
 */
export type MicGainRestartOptions = {
  track: MediaStreamTrack;
  kind: Track.Kind;
  element?: HTMLMediaElement;
  localTrack?: unknown;
  audioContext?: AudioContext;
};

/**
 * Capture-side gain via a WebAudio GainNode. LiveKit has no first-class
 * microphone volume API; LocalAudioTrack.setProcessor is the supported
 * insertion point and restarts this graph when the device changes.
 */
export class MicGainProcessor
  implements TrackProcessor<Track.Kind.Audio, AudioProcessorOptions>
{
  readonly name = "momo-mic-gain";
  processedTrack?: MediaStreamTrack;
  private source: MediaStreamAudioSourceNode | null = null;
  private gain: GainNode | null = null;
  private dest: MediaStreamAudioDestinationNode | null = null;
  private analyser: AnalyserNode | null = null;
  private levelBuffer: Float32Array<ArrayBuffer> | null = null;
  private audioContext: AudioContext | null = null;
  private value: number;

  constructor(initialGain01: number) {
    this.value = clamp01(initialGain01);
  }

  setAudioContext(audioContext: AudioContext): void {
    this.audioContext = audioContext;
  }

  async init(opts: AudioProcessorOptions): Promise<void> {
    this.cacheAudioContext(opts.audioContext);
    await this.build(opts.track);
  }

  async restart(opts: MicGainRestartOptions): Promise<void> {
    this.cacheAudioContext(opts.audioContext);
    this.teardownGraph();
    await this.build(opts.track);
  }

  async destroy(): Promise<void> {
    this.teardownGraph();
    this.processedTrack = undefined;
    this.audioContext = null;
  }

  /**
   * 지금 마이크가 싣는 소리의 크기 0-1(RMS). 참가자 판의 「내 소리」 띠가 프레임마다 읽는다. 그래프가 없으면 0.
   * 소리 크기는 부가 기능이라 분석 노드를 만들 수 없는 환경에서도 참가 · 음량 조절은 그대로 된다.
   */
  readLevel(): number {
    const analyser = this.analyser;
    const buffer = this.levelBuffer;
    if (!analyser || !buffer) return 0;
    analyser.getFloatTimeDomainData(buffer);
    let sum = 0;
    for (const sample of buffer) sum += sample * sample;
    return Math.min(1, Math.sqrt(sum / buffer.length));
  }

  setGain(gain01: number): void {
    this.value = clamp01(gain01);
    if (this.gain) this.gain.gain.value = this.value;
  }

  private cacheAudioContext(audioContext: AudioContext | undefined): void {
    if (audioContext) this.audioContext = audioContext;
  }

  private async build(track: MediaStreamTrack): Promise<void> {
    const context = this.audioContext;
    if (!context) {
      throw new Error("MicGainProcessor has no AudioContext");
    }
    if (context.state === "suspended") {
      await context.resume();
    }
    this.source = context.createMediaStreamSource(new MediaStream([track]));
    this.gain = context.createGain();
    this.gain.gain.value = this.value;
    this.dest = context.createMediaStreamDestination();
    this.source.connect(this.gain);
    this.gain.connect(this.dest);
    try {
      this.analyser = context.createAnalyser();
      this.analyser.fftSize = LEVEL_FFT_SIZE;
      this.levelBuffer = new Float32Array(this.analyser.fftSize);
      this.gain.connect(this.analyser);
    } catch {
      this.analyser = null;
      this.levelBuffer = null;
    }
    this.processedTrack = this.dest.stream.getAudioTracks()[0];
  }

  private teardownGraph(): void {
    this.source?.disconnect();
    this.gain?.disconnect();
    this.dest?.disconnect?.();
    this.analyser?.disconnect?.();
    this.analyser = null;
    this.levelBuffer = null;
    this.source = null;
    this.gain = null;
    this.dest = null;
  }
}

export function tryCreateAudioContext(): AudioContext | null {
  const Candidate =
    globalThis.AudioContext ??
    (globalThis as unknown as { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext;
  if (typeof Candidate !== "function") return null;
  try {
    return new Candidate();
  } catch {
    return null;
  }
}
