import { log } from "@livekit/agents";
import {
  AudioFrame,
  AudioSource,
  LocalAudioTrack,
  TrackPublishOptions,
  TrackSource,
  type LocalParticipant,
} from "@livekit/rtc-node";

import {
  DICTATION_TTS_TARGET_SAMPLE_RATE,
  isLocalTtsStreamUnsupportedError,
  type LocalTTSSynthesizeFn,
  type LocalTTSSynthesizeOutput,
  type LocalTTSSynthesizeStreamFn,
} from "./local-tts.js";
import {
  capLongSilences,
  ensureLeadingReplySilence,
  LongSilenceCapper,
  remainingInterSegmentPauseMs,
} from "./tts-silence.js";
import {
  chunkSpeechText,
  interSegmentPauseMs,
  isFrameStreamingAutoregressiveTts,
  localSpeechSpeed,
  sanitizeTextForSpeech,
  softenAutoregressiveTtsPunctuation,
  weightedSpeechLength,
} from "./tts-text.js";
import type {
  SpeechActivity,
  SpeechActivityDetector,
} from "./voice-activity.js";

export const dictationTtsTopic = "linger.voice.dictation.tts";
export const dictationTtsReplyTrackName = "linger-dictation-reply";

const replySampleRate = DICTATION_TTS_TARGET_SAMPLE_RATE;
const replyFrameSamples = 480; // 20 ms at 24 kHz
const replyFrameDurationMs = 20;
// Buffer up to 5 s of 20 ms PCM frames ahead of LiveKit playout so the
// streaming producer can seamlessly open and synthesize the next clause while
// the current clause plays, keeping both frame-streaming and sentence-streaming
// models gapless with bounded memory and instant barge-in cancellation.
const maxBufferedReplyFrames = 250;
// Retain ~1.2 s of recently captured frames (more than AudioSource's ~1 s
// queue) so a tentative pause that turns out to be speaker echo resumes
// without dropping any unheard words.
const maxReplayHistoryFrames = 60;
const maximumClientPacketBytes = 64 * 1024;
const maximumSpeakTextChars = 16_000;
const modelIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u;
const voiceIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;
const messageIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

// Silero barge-in gating constants aligned with live-worker.ts so non-Live
// speaker playback rejects echo via two-stage pause + echo-RTT confirmation
// while opening quickly for real foreground speech without clipping the first
// word.
const inputSampleRate = 16_000;
const detectorWindowSamples = 512; // 32 ms at 16 kHz
// Hold enough pre-roll to cover initial detection (256 ms), echo-RTT guard
// (320 ms), and paused confirmation (96 ms) so opening syllables are never
// clipped when a real user interruption confirms.
const preRollSamples = Math.round(inputSampleRate * 0.8); // 800 ms
const bargeInSpeechSamples = Math.round(inputSampleRate * 0.256); // 256 ms
const shortBargeInSpeechSamples = Math.round(inputSampleRate * 0.224); // 224 ms
const pauseEchoGuardSamples = Math.round(inputSampleRate * 0.256); // 256 ms
const confirmPausedSpeechSamples = Math.round(inputSampleRate * 0.096); // 96 ms
const resumeQuietSamples = Math.round(inputSampleRate * 0.32); // 320 ms
const rearmQuietWindows = 10; // 320 ms quiet after resume before pausing again
const interruptionMaxGapWindows = 2; // tolerate 64 ms unvoiced stop-consonants
const playbackVadStart = 0.65;
const playbackVadStay = 0.45;
const otherSpeakerDb = 10;
const faintestSpeechDb = -50;
const playbackFloorDb = -38;
const uncalibratedPlaybackFloorDb = -32;
const minCalibratedUserLevelDb = -36;
const maxTurnLevelShiftDb = 4;
const levelHysteresisDb = 6;
const nearVoiceMarginDb = 6;
const nearVoiceBaseSpeechSamples = Math.round(inputSampleRate * 0.064);
const maxLevelSamples = 64;
const levelEstimatePercentile = 0.55;
const initialCalibrationWindows = 3;
const quietTurnResetSamples = Math.round(inputSampleRate * 0.48); // 480 ms
const postPlaybackEchoGuardSamples = Math.round(inputSampleRate * 0.16);
// The warm-up only needs the model loaded and its first inference done; a
// one-word utterance keeps it to a few hundred milliseconds of CPU.
const warmUpText = "Hi.";
// A synthesis this recent means the sidecar still holds the model (it keeps
// models resident for minutes), so a warm-up would only add CPU load.
const warmUpFreshMs = 120_000;

export type ClientDictationTtsPacket =
  | {
      readonly type: "tts_speak";
      readonly messageId: string;
      readonly text: string;
      readonly modelId?: string;
      readonly voice?: string;
      readonly speed?: number;
    }
  | {
      readonly type: "tts_cancel";
      readonly reason?: string;
    };

export interface DictationTtsDefaults {
  readonly modelId?: string;
  readonly voice?: string;
  readonly speed?: number;
  readonly useGpu?: boolean;
  readonly keepLoadedSeconds?: number;
}

export interface DictationTtsAudioSink {
  /** Milliseconds of audio still queued for playout, as rtc-node reports it. */
  readonly queuedDuration: number;
  captureFrame(frame: AudioFrame): Promise<void>;
  waitForPlayout(): Promise<void>;
  clearQueue(): void;
  close(): Promise<void>;
}

export interface DictationTtsControllerOptions {
  readonly synthesize: LocalTTSSynthesizeFn;
  readonly synthesizeStream?: LocalTTSSynthesizeStreamFn;
  readonly defaults?: DictationTtsDefaults;
  readonly publishTrack?: () => Promise<DictationTtsAudioSink>;
  readonly publishStatus?: (payload: {
    readonly type: "tts_state";
    readonly state: "speaking" | "idle" | "interrupted";
    readonly message_id?: string;
    readonly reason?: string;
  }) => void;
  readonly voiceSessionId?: string;
}

export function parseClientDictationTtsPacket(
  payload: Uint8Array,
  participantIdentity: string | undefined,
  expectedPublisherIdentity: string,
  topic?: string,
): ClientDictationTtsPacket | undefined {
  if (
    topic !== dictationTtsTopic ||
    participantIdentity !== expectedPublisherIdentity ||
    payload.byteLength === 0 ||
    payload.byteLength > maximumClientPacketBytes
  ) {
    return undefined;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(payload));
  } catch {
    return undefined;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const record = raw as Record<string, unknown>;
  if (record.type === "tts_cancel") {
    const reason =
      typeof record.reason === "string" && record.reason.length <= 64
        ? record.reason
        : undefined;
    return { type: "tts_cancel", reason };
  }
  if (record.type === "tts_speak") {
    if (
      typeof record.message_id !== "string" ||
      !messageIdPattern.test(record.message_id) ||
      typeof record.text !== "string" ||
      record.text.trim().length === 0 ||
      record.text.length > maximumSpeakTextChars
    ) {
      return undefined;
    }
    const modelId =
      typeof record.model_id === "string" &&
      modelIdPattern.test(record.model_id)
        ? record.model_id
        : undefined;
    const voice =
      typeof record.voice === "string" && voiceIdPattern.test(record.voice)
        ? record.voice
        : undefined;
    const speed =
      typeof record.speed === "number" &&
      Number.isFinite(record.speed) &&
      record.speed >= 0.5 &&
      record.speed <= 2.0
        ? record.speed
        : undefined;
    return {
      type: "tts_speak",
      messageId: record.message_id,
      text: record.text,
      ...(modelId ? { modelId } : {}),
      ...(voice ? { voice } : {}),
      ...(speed !== undefined ? { speed } : {}),
    };
  }
  return undefined;
}

/**
 * Creates a LiveKit AudioSource + published LocalAudioTrack for dictation TTS.
 */
export function createLiveKitDictationAudioPublisher(
  getParticipant: () => LocalParticipant | undefined,
): () => Promise<DictationTtsAudioSink> {
  return async () => {
    const participant = getParticipant();
    if (!participant) {
      throw new Error("Voice Runtime participant is unavailable");
    }
    const source = new AudioSource(replySampleRate, 1);
    const track = LocalAudioTrack.createAudioTrack(
      dictationTtsReplyTrackName,
      source,
    );
    const options = new TrackPublishOptions();
    options.source = TrackSource.SOURCE_MICROPHONE;
    options.dtx = false;
    options.red = true;
    await participant.publishTrack(track, options);
    return {
      get queuedDuration() {
        return source.queuedDuration;
      },
      captureFrame: (frame) => source.captureFrame(frame),
      waitForPlayout: () => source.waitForPlayout(),
      clearQueue: () => source.clearQueue(),
      close: async () => {
        source.clearQueue();
        await source.close();
      },
    };
  };
}

function logDictationTts(
  level: "info" | "warn",
  fields: Record<string, unknown>,
  message: string,
): void {
  try {
    log()[level](fields, message);
  } catch {
    // LiveKit's logger is initialized only inside worker processes.
  }
}

/**
 * Streams synthesized Local TTS replies onto a LiveKit audio track with
 * generation-scoped cancellation, streaming PCM (with chunked WAV fallback),
 * eager track pre-publishing, and two-stage echo-safe barge-in.
 */
export class DictationTtsController {
  readonly #synthesize: LocalTTSSynthesizeFn;
  readonly #synthesizeStream?: LocalTTSSynthesizeStreamFn;
  readonly #defaults: DictationTtsDefaults;
  readonly #publishTrack?: () => Promise<DictationTtsAudioSink>;
  readonly #publishStatus?: DictationTtsControllerOptions["publishStatus"];
  readonly #voiceSessionId?: string;
  #sink?: DictationTtsAudioSink;
  #publishing?: Promise<DictationTtsAudioSink>;
  #generation = 0;
  #activeController?: AbortController;
  #activeMessageId?: string;
  #activeTask?: Promise<void>;
  #playing = false;
  #audible = false;
  #paused = false;
  #resumeWaiter?: () => void;
  readonly #sentHistory: Int16Array[] = [];
  readonly #replayQueue: Int16Array[] = [];
  #closed = false;
  #streamSupported = true;
  #lastVoiceRequest?: {
    readonly modelId?: string;
    readonly voice?: string;
    readonly speed?: number;
  };
  #warming?: Promise<void>;
  #warmController?: AbortController;
  #lastSynthesisAt = 0;

  constructor(options: DictationTtsControllerOptions) {
    this.#synthesize = options.synthesize;
    this.#synthesizeStream = options.synthesizeStream;
    this.#defaults = options.defaults ?? {};
    this.#publishTrack = options.publishTrack;
    this.#publishStatus = options.publishStatus;
    this.#voiceSessionId = options.voiceSessionId;
  }

  get isPlaying(): boolean {
    return (
      !this.#closed && (this.#playing || (this.#sink?.queuedDuration ?? 0) > 0)
    );
  }

  /**
   * True only once audio frames have actually been pushed to the LiveKit track
   * (or remain queued in the AudioSource). While synthesizing chunk 0 before
   * any audio leaves the speaker, no speaker echo exists so the barge-in gate
   * stays open.
   */
  get isAudioActive(): boolean {
    return (
      !this.#closed && (this.#audible || (this.#sink?.queuedDuration ?? 0) > 0)
    );
  }

  get isPaused(): boolean {
    return !this.#closed && this.#paused;
  }

  get generation(): number {
    return this.#generation;
  }

  /**
   * Tentatively pauses playout while preserving any unheard frames queued in
   * the AudioSource and keeping upstream synthesis alive. Used by two-stage
   * barge-in to let speaker echo clear before deciding whether to cancel or
   * resume seamlessly.
   */
  pause(): boolean {
    if (this.#closed || !this.#audible || this.#paused) return false;
    const queuedMs = this.#sink?.queuedDuration ?? 0;
    const queuedFrames = Math.min(
      this.#sentHistory.length,
      Math.ceil(queuedMs / replyFrameDurationMs),
    );
    if (queuedFrames > 0) {
      const unheard = this.#sentHistory.splice(
        this.#sentHistory.length - queuedFrames,
        queuedFrames,
      );
      this.#replayQueue.unshift(...unheard);
    }
    this.#paused = true;
    this.#sink?.clearQueue();
    logDictationTts(
      "info",
      {
        voiceSessionId: this.#voiceSessionId,
        messageId: this.#activeMessageId,
        requeuedFrames: queuedFrames,
      },
      "Dictation TTS playback paused for barge-in verification",
    );
    return true;
  }

  /** Resumes a tentatively paused reply once the echo guard confirms quiet. */
  resume(): void {
    if (this.#closed || !this.#paused) return;
    this.#paused = false;
    const wake = this.#resumeWaiter;
    this.#resumeWaiter = undefined;
    wake?.();
    logDictationTts(
      "info",
      {
        voiceSessionId: this.#voiceSessionId,
        messageId: this.#activeMessageId,
        requeuedFrames: this.#replayQueue.length,
      },
      "Dictation TTS playback resumed after echo guard",
    );
  }

  /**
   * Publishes the reply audio track eagerly on room join so the first reply
   * does not wait for track publish and WebRTC subscription negotiation.
   */
  async prepublish(): Promise<void> {
    if (this.#closed || !this.#publishTrack) return;
    await this.#ensureSink();
  }

  speak(request: {
    readonly messageId: string;
    readonly text: string;
    readonly modelId?: string;
    readonly voice?: string;
    readonly speed?: number;
  }): Promise<void> {
    if (this.#closed) return Promise.resolve();
    const spoken = sanitizeTextForSpeech(request.text);
    if (!spoken) return Promise.resolve();
    const modelId = request.modelId ?? this.#defaults.modelId;
    const speed = localSpeechSpeed(
      modelId,
      request.speed ?? this.#defaults.speed,
    );

    const generation = ++this.#generation;
    this.#abortActive(undefined);
    const controller = new AbortController();
    this.#activeController = controller;
    this.#activeMessageId = request.messageId;
    this.#playing = true;
    this.#audible = false;
    this.#paused = false;
    this.#sentHistory.length = 0;
    this.#replayQueue.length = 0;

    // A voice belongs to a model. Without one the client cannot know which
    // model TeamHub picked, so its voice yields to the dispatched default.
    const voice =
      request.modelId === undefined
        ? this.#defaults.voice
        : (request.voice ?? this.#defaults.voice);
    this.#lastVoiceRequest = { modelId, voice, speed };

    const task = this.#runSpeak({
      generation,
      messageId: request.messageId,
      spoken,
      modelId,
      voice,
      speed,
      requestedAt: Date.now(),
      warmUpPending: this.#warming !== undefined,
      signal: controller.signal,
    });
    this.#activeTask = task;
    return task;
  }

  cancel(reason = "client_cancel"): void {
    const wasActive = this.#playing || this.#activeController !== undefined;
    const wasAudible = this.#audible;
    const previousMessageId = this.#activeMessageId;
    this.#generation += 1;
    this.#paused = false;
    const wake = this.#resumeWaiter;
    this.#resumeWaiter = undefined;
    wake?.();
    this.#sentHistory.length = 0;
    this.#replayQueue.length = 0;
    this.#abortActive(reason);
    this.#playing = false;
    this.#audible = false;
    this.#activeMessageId = undefined;
    if (wasActive) {
      logDictationTts(
        "info",
        {
          voiceSessionId: this.#voiceSessionId,
          messageId: previousMessageId,
          reason,
          audible: wasAudible,
        },
        "Dictation TTS playback canceled",
      );
      this.#publishStatus?.({
        type: "tts_state",
        state: "interrupted",
        ...(previousMessageId ? { message_id: previousMessageId } : {}),
        reason,
      });
    }
  }

  /**
   * Loads the local TTS model ahead of the next reply by synthesizing a tiny
   * discarded utterance. The sidecar keeps one model resident and evicts it
   * when idle or when another model is requested, so the first reply after
   * join or after a long silence would otherwise pay the model load and first
   * inference while the user waits. Skipped while a reply plays and while a
   * recent synthesis shows the model is still resident.
   */
  warm(): void {
    if (
      this.#closed ||
      this.#warming ||
      this.#playing ||
      this.#defaults.keepLoadedSeconds === 0 ||
      Date.now() - this.#lastSynthesisAt < warmUpFreshMs
    ) {
      return;
    }
    const request = this.#lastVoiceRequest ?? {
      modelId: this.#defaults.modelId,
      voice: this.#defaults.voice,
      speed: this.#defaults.speed,
    };
    const controller = new AbortController();
    this.#warmController = controller;
    this.#warming = (async () => {
      const startedAt = Date.now();
      let outcome: "ok" | "aborted" | "failed" = "ok";
      let failure: unknown;
      try {
        await this.#runWarmUp(request, controller.signal);
        this.#lastSynthesisAt = Date.now();
      } catch (error) {
        outcome = controller.signal.aborted ? "aborted" : "failed";
        failure = error;
      }
      logDictationTts(
        outcome === "failed" ? "warn" : "info",
        {
          voiceSessionId: this.#voiceSessionId,
          modelId: request.modelId,
          durationMs: Date.now() - startedAt,
          outcome,
          ...(outcome === "failed"
            ? {
                errorClass: failure instanceof Error ? failure.name : "Error",
                errorMessage:
                  failure instanceof Error ? failure.message : String(failure),
              }
            : {}),
        },
        "Dictation TTS warm-up finished",
      );
    })().finally(() => {
      if (this.#warmController === controller) {
        this.#warmController = undefined;
      }
      this.#warming = undefined;
    });
  }

  async #runWarmUp(
    request: {
      readonly modelId?: string;
      readonly voice?: string;
      readonly speed?: number;
    },
    signal: AbortSignal,
  ): Promise<void> {
    const input = {
      text: warmUpText,
      modelId: request.modelId,
      voice: request.voice,
      speed: request.speed,
      useGpu: this.#defaults.useGpu,
      keepLoadedSeconds: this.#defaults.keepLoadedSeconds,
      signal,
    };
    if (this.#synthesizeStream && this.#streamSupported) {
      try {
        for await (const chunk of this.#synthesizeStream(input)) {
          void chunk;
        }
        return;
      } catch (error) {
        if (signal.aborted || !isLocalTtsStreamUnsupportedError(error)) {
          throw error;
        }
        this.#streamSupported = false;
      }
    }
    await this.#synthesize(input);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.cancel("shutdown");
    this.#warmController?.abort("shutdown");
    await this.#activeTask?.catch(() => undefined);
    await this.#warming;
    const sink = this.#sink;
    this.#sink = undefined;
    if (sink) {
      await sink.close().catch(() => undefined);
    }
  }

  #abortActive(reason: string | undefined): void {
    const active = this.#activeController;
    this.#activeController = undefined;
    active?.abort(reason);
    this.#sink?.clearQueue();
  }

  async #ensureSink(): Promise<DictationTtsAudioSink> {
    if (this.#sink) return this.#sink;
    if (!this.#publishTrack) {
      throw new Error("Dictation TTS audio publisher is not configured");
    }
    this.#publishing ??= this.#publishTrack()
      .then((sink) => {
        if (this.#closed) {
          void sink.close().catch(() => undefined);
          throw new Error("Dictation TTS controller is closed");
        }
        this.#sink = sink;
        return sink;
      })
      .finally(() => {
        this.#publishing = undefined;
      });
    return this.#publishing;
  }

  async #waitWhilePaused(signal: AbortSignal): Promise<void> {
    while (this.#paused && !this.#closed && !signal.aborted) {
      await new Promise<void>((resolve) => {
        const onAbort = () => {
          if (this.#resumeWaiter === done) this.#resumeWaiter = undefined;
          resolve();
        };
        const done = () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        };
        this.#resumeWaiter = done;
        signal.addEventListener("abort", onAbort, { once: true });
      });
    }
  }

  async #captureFrameWithHistory(
    sink: DictationTtsAudioSink,
    frameData: Int16Array,
    isCurrent: () => boolean,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (this.#paused) {
      await this.#waitWhilePaused(signal);
      if (!isCurrent()) {
        sink.clearQueue();
        return false;
      }
    }
    this.#sentHistory.push(frameData);
    if (this.#sentHistory.length > maxReplayHistoryFrames) {
      this.#sentHistory.shift();
    }
    await sink.captureFrame(
      new AudioFrame(frameData, replySampleRate, 1, frameData.length),
    );
    if (!isCurrent()) {
      sink.clearQueue();
      return false;
    }
    return true;
  }

  async #drainReplayQueue(
    sink: DictationTtsAudioSink,
    isCurrent: () => boolean,
    signal: AbortSignal,
  ): Promise<boolean> {
    while (this.#replayQueue.length > 0) {
      if (this.#paused) await this.#waitWhilePaused(signal);
      if (!isCurrent()) {
        sink.clearQueue();
        return false;
      }
      const next = this.#replayQueue.shift();
      if (!next) break;
      const ok = await this.#captureFrameWithHistory(
        sink,
        next,
        isCurrent,
        signal,
      );
      if (!ok) return false;
    }
    return true;
  }

  /**
   * Captures a newly produced frame behind the frames a pause took back from
   * the track, so a pause that lands while the next frame is being produced
   * still replays the interrupted audio first.
   */
  #captureInOrder(
    sink: DictationTtsAudioSink,
    frameData: Int16Array,
    isCurrent: () => boolean,
    signal: AbortSignal,
  ): Promise<boolean> {
    this.#replayQueue.push(frameData);
    return this.#drainReplayQueue(sink, isCurrent, signal);
  }

  async #waitForPlayoutWithPause(
    sink: DictationTtsAudioSink,
    isCurrent: () => boolean,
    signal: AbortSignal,
  ): Promise<void> {
    while (isCurrent()) {
      await this.#waitWhilePaused(signal);
      if (!isCurrent()) return;
      if (this.#replayQueue.length > 0) {
        const ok = await this.#drainReplayQueue(sink, isCurrent, signal);
        if (!ok) return;
        continue;
      }
      await sink.waitForPlayout();
      if (!isCurrent()) return;
      if (!this.#paused && this.#replayQueue.length === 0) return;
    }
  }

  async #runSpeak(input: {
    readonly generation: number;
    readonly messageId: string;
    readonly spoken: string;
    readonly modelId?: string;
    readonly voice?: string;
    readonly speed?: number;
    readonly requestedAt: number;
    readonly warmUpPending: boolean;
    readonly signal: AbortSignal;
  }): Promise<void> {
    const isCurrent = () =>
      !this.#closed &&
      !input.signal.aborted &&
      this.#generation === input.generation;

    const autoregressiveTts = isFrameStreamingAutoregressiveTts(input.modelId);
    const spokenForSynthesis = autoregressiveTts
      ? softenAutoregressiveTtsPunctuation(input.spoken)
      : input.spoken;
    const ttsContextId = autoregressiveTts
      ? `${this.#voiceSessionId ?? "dictation"}:${input.messageId}:${input.generation}`.slice(
          0,
          128,
        )
      : undefined;

    const synthesizeChunk = (chunkText: string) =>
      this.#synthesize({
        text: chunkText,
        modelId: input.modelId,
        voice: input.voice,
        speed: input.speed,
        useGpu: this.#defaults.useGpu,
        keepLoadedSeconds: this.#defaults.keepLoadedSeconds,
        ...(ttsContextId ? { contextId: ttsContextId } : {}),
        signal: input.signal,
      });

    let notifiedSpeaking = false;
    let synthesisPath: "stream" | "wav" = "stream";
    let chunkCount = 0;
    let firstChunkWeight = 0;
    let firstPcmAt: number | undefined;
    let silenceTrimmedSamples = 0;
    const noteChunks = (chunks: readonly string[]): void => {
      chunkCount = chunks.length;
      firstChunkWeight = chunks[0] ? weightedSpeechLength(chunks[0]) : 0;
    };
    const markSpeaking = (): void => {
      if (notifiedSpeaking) return;
      notifiedSpeaking = true;
      this.#audible = true;
      const now = Date.now();
      this.#lastSynthesisAt = now;
      logDictationTts(
        "info",
        {
          voiceSessionId: this.#voiceSessionId,
          messageId: input.messageId,
          modelId: input.modelId,
          path: synthesisPath,
          chunks: chunkCount,
          firstChunkWeight: Math.round(firstChunkWeight),
          firstPcmMs:
            firstPcmAt === undefined
              ? undefined
              : firstPcmAt - input.requestedAt,
          firstFrameMs: now - input.requestedAt,
          warmUpPending: input.warmUpPending,
        },
        "Dictation TTS first audio",
      );
      this.#publishStatus?.({
        type: "tts_state",
        state: "speaking",
        message_id: input.messageId,
      });
    };

    try {
      const sinkPromise = this.#ensureSink();
      // The stream path awaits the sink only once the first frame arrives, and
      // a failed stream may never await it; the later awaits still see the
      // failure, but an early publish rejection must not go unhandled.
      sinkPromise.catch(() => undefined);
      let streamed = false;

      if (this.#synthesizeStream && this.#streamSupported) {
        const streamFn = this.#synthesizeStream;
        const streamChunks = chunkSpeechText(spokenForSynthesis, {
          speed: input.speed,
          streaming: true,
          frameStreaming: autoregressiveTts,
        });
        noteChunks(streamChunks);
        let emittedAnyAudio = false;
        const streamController = new AbortController();
        const onReplyAbort = () => streamController.abort(input.signal.reason);
        if (input.signal.aborted) {
          streamController.abort(input.signal.reason);
        } else {
          input.signal.addEventListener("abort", onReplyAbort, { once: true });
        }
        const frameQueue = new BoundedFrameQueue(
          maxBufferedReplyFrames,
          streamController.signal,
        );
        const producer = (async () => {
          const stage = new Int16Array(replyFrameSamples);
          let staged = 0;
          // Packs samples into 20 ms frames; false once the reply is stale.
          const stagePcm = async (pcm: Int16Array): Promise<boolean> => {
            let offset = 0;
            while (offset < pcm.length) {
              const take = Math.min(
                replyFrameSamples - staged,
                pcm.length - offset,
              );
              stage.set(pcm.subarray(offset, offset + take), staged);
              staged += take;
              offset += take;
              if (staged === replyFrameSamples) {
                // AudioFrame hands rtc-node its whole backing buffer and
                // ignores the view offset, so each frame gets its own copy.
                const frameData = stage.slice();
                staged = 0;
                await frameQueue.push(frameData);
                if (!isCurrent()) return false;
              }
            }
            return true;
          };
          try {
            for (
              let segmentIndex = 0;
              segmentIndex < streamChunks.length;
              segmentIndex += 1
            ) {
              if (!isCurrent()) return;
              const segment = streamChunks[segmentIndex]!;
              let segmentEmittedSamples = false;
              let leadingSilenceEnsured =
                segmentIndex > 0 || !autoregressiveTts;
              const silenceCapper = new LongSilenceCapper(replySampleRate);
              const pcmStream = streamFn({
                text: segment,
                modelId: input.modelId,
                voice: input.voice,
                speed: input.speed,
                useGpu: this.#defaults.useGpu,
                keepLoadedSeconds: this.#defaults.keepLoadedSeconds,
                ...(ttsContextId ? { contextId: ttsContextId } : {}),
                signal: streamController.signal,
              });
              for await (const chunk of pcmStream) {
                if (!isCurrent()) return;
                if (chunk.pcm.length === 0) continue;
                firstPcmAt ??= Date.now();
                segmentEmittedSamples = true;
                let cappedPcm = silenceCapper.push(chunk.pcm);
                if (!leadingSilenceEnsured && cappedPcm.length > 0) {
                  leadingSilenceEnsured = true;
                  cappedPcm = ensureLeadingReplySilence(
                    cappedPcm,
                    replySampleRate,
                  );
                }
                if (!(await stagePcm(cappedPcm))) return;
              }
              let flushedPcm = silenceCapper.flush();
              if (!leadingSilenceEnsured && flushedPcm.length > 0) {
                leadingSilenceEnsured = true;
                flushedPcm = ensureLeadingReplySilence(
                  flushedPcm,
                  replySampleRate,
                );
              }
              if (!(await stagePcm(flushedPcm))) return;
              silenceTrimmedSamples += silenceCapper.trimmedSamples;
              const hasNextSegment = segmentIndex + 1 < streamChunks.length;
              if (staged > 0 && isCurrent()) {
                if (hasNextSegment) {
                  // Pad the trailing partial frame of this segment with silence
                  // instead of packing the next segment's opening samples into
                  // the same 20 ms frame.
                  stage.fill(0, staged);
                  staged = 0;
                  await frameQueue.push(stage.slice());
                } else {
                  const tail = stage.slice(0, staged);
                  staged = 0;
                  await frameQueue.push(tail);
                }
                if (!isCurrent()) return;
              }
              if (hasNextSegment && segmentEmittedSamples && isCurrent()) {
                const pauseMs = remainingInterSegmentPauseMs(
                  interSegmentPauseMs(
                    segment,
                    autoregressiveTts
                      ? Math.min(1, input.speed ?? 1)
                      : input.speed,
                  ),
                  silenceCapper.emittedTrailingQuietSamples,
                  replySampleRate,
                );
                const pauseFrames = Math.round(pauseMs / replyFrameDurationMs);
                for (let p = 0; p < pauseFrames; p += 1) {
                  await frameQueue.push(new Int16Array(replyFrameSamples));
                  if (!isCurrent()) return;
                }
              }
            }
            frameQueue.close();
          } catch (error) {
            frameQueue.fail(error);
          }
        })();

        try {
          let sink: DictationTtsAudioSink | undefined;
          while (true) {
            await this.#waitWhilePaused(input.signal);
            if (!isCurrent()) {
              sink?.clearQueue();
              break;
            }
            const frameData = await frameQueue.shift();
            if (!frameData) break;
            if (!isCurrent()) {
              sink?.clearQueue();
              break;
            }
            sink ??= await sinkPromise;
            if (!isCurrent()) {
              sink.clearQueue();
              break;
            }
            emittedAnyAudio = true;
            markSpeaking();
            const ok = await this.#captureInOrder(
              sink,
              frameData,
              isCurrent,
              input.signal,
            );
            if (!ok) break;
          }
          await producer;
          if (isCurrent() && sink) {
            await this.#waitForPlayoutWithPause(sink, isCurrent, input.signal);
          }
          streamed = true;
        } catch (error) {
          streamController.abort(error);
          frameQueue.close();
          await producer.catch(() => undefined);
          if (
            !emittedAnyAudio &&
            isCurrent() &&
            isLocalTtsStreamUnsupportedError(error)
          ) {
            this.#streamSupported = false;
          } else {
            throw error;
          }
        } finally {
          input.signal.removeEventListener("abort", onReplyAbort);
        }
      }

      if (!streamed) {
        const batchChunks = chunkSpeechText(spokenForSynthesis, {
          speed: input.speed,
        });
        if (batchChunks.length === 0) return;
        synthesisPath = "wav";
        noteChunks(batchChunks);

        // Start chunk 0 synthesis concurrently with lazy track publish.
        let currentPromise: Promise<LocalTTSSynthesizeOutput> = synthesizeChunk(
          batchChunks[0]!,
        );
        // A failed publish or a stale reply returns before awaiting chunk 0.
        currentPromise.catch(() => undefined);
        const sink = await sinkPromise;
        if (!isCurrent()) return;

        for (let i = 0; i < batchChunks.length; i += 1) {
          if (!isCurrent()) return;
          const synthesized = await currentPromise;
          if (!isCurrent()) return;
          if (synthesized.pcm.length > 0) firstPcmAt ??= Date.now();

          // Prefetch the next chunk while streaming the current chunk's PCM.
          const nextPromise =
            i + 1 < batchChunks.length
              ? synthesizeChunk(batchChunks[i + 1]!)
              : undefined;
          // Prevent unhandled rejection if canceled before next iteration awaits it.
          nextPromise?.catch(() => undefined);

          markSpeaking();

          const capped = capLongSilences(synthesized.pcm, replySampleRate);
          silenceTrimmedSamples += capped.trimmedSamples;
          const pcm =
            i === 0 && autoregressiveTts
              ? ensureLeadingReplySilence(capped.pcm, replySampleRate)
              : capped.pcm;
          for (
            let offset = 0;
            offset < pcm.length;
            offset += replyFrameSamples
          ) {
            if (!isCurrent()) {
              sink.clearQueue();
              return;
            }
            // AudioFrame hands rtc-node its whole backing buffer and ignores the
            // view offset, so each frame needs its own buffer.
            const slice = pcm.slice(
              offset,
              Math.min(pcm.length, offset + replyFrameSamples),
            );
            const ok = await this.#captureInOrder(
              sink,
              slice,
              isCurrent,
              input.signal,
            );
            if (!ok) return;
          }

          if (i + 1 < batchChunks.length && pcm.length > 0 && isCurrent()) {
            const pauseMs = remainingInterSegmentPauseMs(
              interSegmentPauseMs(
                batchChunks[i]!,
                autoregressiveTts ? Math.min(1, input.speed ?? 1) : input.speed,
              ),
              capped.trailingQuietSamples,
              replySampleRate,
            );
            const pauseFrames = Math.round(pauseMs / replyFrameDurationMs);
            for (let p = 0; p < pauseFrames; p += 1) {
              const ok = await this.#captureInOrder(
                sink,
                new Int16Array(replyFrameSamples),
                isCurrent,
                input.signal,
              );
              if (!ok) return;
            }
          }

          if (nextPromise) {
            currentPromise = nextPromise;
          }
        }

        if (isCurrent()) {
          await this.#waitForPlayoutWithPause(sink, isCurrent, input.signal);
        }
      }
    } catch (error) {
      if (isCurrent()) {
        logDictationTts(
          "warn",
          {
            voiceSessionId: this.#voiceSessionId,
            messageId: input.messageId,
            errorClass: error instanceof Error ? error.name : "Error",
            errorMessage:
              error instanceof Error ? error.message : String(error),
          },
          "Dictation TTS playback failed",
        );
      }
    } finally {
      if (silenceTrimmedSamples > 0) {
        logDictationTts(
          "info",
          {
            voiceSessionId: this.#voiceSessionId,
            messageId: input.messageId,
            modelId: input.modelId,
            silenceTrimmedMs: Math.round(
              (silenceTrimmedSamples / replySampleRate) * 1_000,
            ),
          },
          "Dictation TTS long silences trimmed",
        );
      }
      if (notifiedSpeaking) this.#lastSynthesisAt = Date.now();
      if (this.#generation === input.generation) {
        this.#playing = false;
        this.#audible = false;
        this.#paused = false;
        this.#sentHistory.length = 0;
        this.#replayQueue.length = 0;
        this.#activeController = undefined;
        this.#activeMessageId = undefined;
        this.#publishStatus?.({
          type: "tts_state",
          state: "idle",
          message_id: input.messageId,
        });
      }
    }
  }
}

/**
 * Bounded async FIFO bridging streaming PCM production and WebRTC playout
 * consumption, waking both sides immediately on completion, error, or abort.
 */
class BoundedFrameQueue {
  readonly #capacity: number;
  readonly #signal: AbortSignal;
  readonly #items: Int16Array[] = [];
  #closed = false;
  #hasError = false;
  #error: unknown;
  #pushWaiter?: () => void;
  #shiftWaiter?: () => void;
  readonly #onAbort: () => void;

  constructor(capacity: number, signal: AbortSignal) {
    this.#capacity = capacity;
    this.#signal = signal;
    this.#onAbort = () => {
      this.#items.length = 0;
      this.close();
    };
    signal.addEventListener("abort", this.#onAbort, { once: true });
  }

  async push(frame: Int16Array): Promise<void> {
    while (
      !this.#closed &&
      !this.#signal.aborted &&
      this.#items.length >= this.#capacity
    ) {
      await new Promise<void>((resolve) => {
        this.#pushWaiter = resolve;
      });
    }
    if (this.#closed || this.#signal.aborted) return;
    this.#items.push(frame);
    const wake = this.#shiftWaiter;
    this.#shiftWaiter = undefined;
    wake?.();
  }

  async shift(): Promise<Int16Array | undefined> {
    while (this.#items.length === 0) {
      if (this.#hasError) {
        this.#detach();
        throw this.#error;
      }
      if (this.#closed || this.#signal.aborted) {
        this.#detach();
        return undefined;
      }
      await new Promise<void>((resolve) => {
        this.#shiftWaiter = resolve;
      });
    }
    const next = this.#items.shift();
    const wake = this.#pushWaiter;
    this.#pushWaiter = undefined;
    wake?.();
    return next;
  }

  close(): void {
    this.#closed = true;
    this.#detach();
    this.#wakeAll();
  }

  fail(error: unknown): void {
    if (!this.#hasError) {
      this.#hasError = true;
      this.#error = error;
    }
    this.#closed = true;
    this.#detach();
    this.#wakeAll();
  }

  #detach(): void {
    this.#signal.removeEventListener("abort", this.#onAbort);
  }

  #wakeAll(): void {
    const pushWake = this.#pushWaiter;
    const shiftWake = this.#shiftWaiter;
    this.#pushWaiter = undefined;
    this.#shiftWaiter = undefined;
    pushWake?.();
    shiftWake?.();
  }
}

/**
 * Silero VAD playback gate for non-Live Voice Mode.
 *
 * When TTS is idle, frames pass directly to ASR with zero latency while
 * calibrating the user's foreground speaking level across turns. When TTS
 * audio is actively playing, microphone frames are held in an 800 ms sliding
 * pre-roll (emitting matching silence frames for evicted audio so ASR sample
 * counts stay exact).
 *
 * When `onPause` and `onResume` are supplied, barge-in uses two-stage
 * confirmation matching `live-worker.ts`: sustained speech first pauses
 * playout so in-flight speaker echo clears for 320 ms; only speech continuing
 * after the echo guard permanently cancels TTS and flushes the pre-roll to
 * ASR. If the microphone goes quiet once playout pauses (speaker echo or a
 * brief transient), playback resumes seamlessly and pre-roll is discarded as
 * silence.
 */
export class DictationBargeInGate {
  #detector?: SpeechActivityDetector;
  readonly #isPlaybackActive: () => boolean;
  readonly #onPause?: () => boolean | void;
  readonly #onResume?: () => void;
  readonly #onBargeIn: () => void;

  #preRoll: Int16Array[] = [];
  #preRollSamples = 0;
  #turnLevels: number[] = [];
  #quietListeningSamples = 0;
  #userLevelDb?: number;
  #trackCalibrated = false;
  #userSpeaking = false;
  #vadSpeech = false;
  #interruptionSamples = 0;
  #interruptionGapWindows = 0;
  #baseSpeechSamples = 0;
  #baseSpeechGapWindows = 0;
  #nearVoicePeak = false;
  #nearVoiceOnset = false;
  #paused = false;
  #pauseEchoGuardRemaining = 0;
  #pausedSpeechSamples = 0;
  #pausedSpeechGapWindows = 0;
  #pausedQuietSamples = 0;
  #rearmQuietWindows = 0;
  #wasPlaying = false;
  #bargedInThisReply = false;
  #echoGuardRemaining = 0;

  constructor(options: {
    readonly detector?: SpeechActivityDetector;
    readonly isPlaybackActive: () => boolean;
    readonly onPause?: () => boolean | void;
    readonly onResume?: () => void;
    readonly onBargeIn: () => void;
  }) {
    this.#detector = options.detector;
    this.#isPlaybackActive = options.isPlaybackActive;
    this.#onPause = options.onPause;
    this.#onResume = options.onResume;
    this.#onBargeIn = options.onBargeIn;
  }

  /**
   * Processes one 16 kHz mono microphone frame and returns the ordered PCM
   * frames to forward to ASR (preserving exact sample count accounting).
   */
  async processFrame(frame: Int16Array): Promise<Int16Array[]> {
    const playing = this.#isPlaybackActive();
    if (playing && !this.#wasPlaying) {
      this.#resetPlaybackTracking();
      this.#resetPausedState();
      this.#rearmQuietWindows = 0;
      this.#wasPlaying = true;
      this.#bargedInThisReply = false;
      this.#echoGuardRemaining = 0;
    } else if (!playing && this.#wasPlaying) {
      this.#wasPlaying = false;
      this.#resetPlaybackTracking();
      this.#resetPausedState();
      this.#rearmQuietWindows = 0;
      // When TTS ends naturally (not via barge-in), hold a brief echo-tail
      // guard while flushing any pre-roll as silence.
      if (!this.#bargedInThisReply) {
        this.#echoGuardRemaining = postPlaybackEchoGuardSamples;
      }
    }

    const gated = playing || this.#echoGuardRemaining > 0;
    if (!this.#detector) {
      if (!gated) return [frame];
      if (this.#echoGuardRemaining > 0) {
        this.#echoGuardRemaining = Math.max(
          0,
          this.#echoGuardRemaining - frame.length,
        );
      }
      return [new Int16Array(frame.length)];
    }

    let activity: SpeechActivity[];
    try {
      activity = await this.#detector.pushPCM(frame);
    } catch {
      this.#detector.close();
      this.#detector = undefined;
      return this.#flushPreRollAsReal(frame);
    }

    if (!gated) {
      this.#calibrateListening(activity);
      if (this.#preRoll.length > 0) {
        const flushed = this.#flushPreRollAsSilence();
        flushed.push(frame);
        return flushed;
      }
      return [frame];
    }

    if (!playing && this.#echoGuardRemaining > 0) {
      this.#echoGuardRemaining = Math.max(
        0,
        this.#echoGuardRemaining - frame.length,
      );
      const out = this.#flushPreRollAsSilence();
      out.push(new Int16Array(frame.length));
      return out;
    }

    let rejected = false;
    let triggeredBargeIn = false;
    let resumedFromPause = false;

    for (const window of activity) {
      // Once paused playback has cleared its echo-RTT guard, the speaker is
      // silent and normal listening VAD sensitivity applies.
      const strictPlaybackVad = !(
        this.#paused && this.#pauseEchoGuardRemaining === 0
      );
      const vadSpeech =
        strictPlaybackVad && window.probability !== undefined
          ? window.probability >=
            (this.#vadSpeech ? playbackVadStay : playbackVadStart)
          : window.speech;
      this.#vadSpeech = vadSpeech;
      const { speech, baseSpeech } = this.#evaluateUserSpeech(
        { ...window, speech: vadSpeech },
        true,
      );
      const windowRejected = window.speech && !speech;
      if (windowRejected) rejected = true;

      if (this.#paused) {
        if (baseSpeech) {
          this.#pausedQuietSamples = 0;
        } else {
          this.#pausedQuietSamples += detectorWindowSamples;
        }
        if (this.#pauseEchoGuardRemaining > 0) {
          this.#pauseEchoGuardRemaining = Math.max(
            0,
            this.#pauseEchoGuardRemaining - detectorWindowSamples,
          );
          continue;
        }
        if (baseSpeech) {
          this.#pausedSpeechGapWindows = 0;
          this.#pausedSpeechSamples += detectorWindowSamples;
          if (this.#pausedSpeechSamples >= confirmPausedSpeechSamples) {
            triggeredBargeIn = true;
            break;
          }
        } else {
          if (
            windowRejected ||
            this.#pausedSpeechSamples === 0 ||
            this.#pausedSpeechGapWindows + 1 > interruptionMaxGapWindows
          ) {
            this.#pausedSpeechSamples = 0;
            this.#pausedSpeechGapWindows = 0;
          } else {
            this.#pausedSpeechGapWindows += 1;
          }
          if (this.#pausedQuietSamples >= resumeQuietSamples) {
            resumedFromPause = true;
            break;
          }
        }
        continue;
      }

      if (this.#rearmQuietWindows > 0) {
        if (speech) {
          this.#rearmQuietWindows = rearmQuietWindows;
        } else {
          this.#rearmQuietWindows -= 1;
        }
        this.#resetPlaybackTracking();
        continue;
      }

      if (speech) {
        this.#interruptionGapWindows = 0;
        this.#interruptionSamples += detectorWindowSamples;
      } else if (
        windowRejected ||
        this.#interruptionSamples === 0 ||
        this.#interruptionGapWindows + 1 > interruptionMaxGapWindows
      ) {
        this.#interruptionSamples = 0;
        this.#interruptionGapWindows = 0;
        this.#nearVoiceOnset = false;
        this.#nearVoicePeak = false;
      } else {
        this.#interruptionGapWindows += 1;
      }

      if (baseSpeech) {
        this.#baseSpeechGapWindows = 0;
        this.#baseSpeechSamples += detectorWindowSamples;
        if (
          this.#userLevelDb !== undefined &&
          window.levelDb >= this.#userLevelDb - nearVoiceMarginDb
        ) {
          this.#nearVoicePeak = true;
        }
        if (
          this.#nearVoicePeak &&
          this.#baseSpeechSamples >= nearVoiceBaseSpeechSamples
        ) {
          this.#nearVoiceOnset = true;
        }
      } else if (
        windowRejected ||
        this.#baseSpeechSamples === 0 ||
        this.#baseSpeechGapWindows + 1 > interruptionMaxGapWindows
      ) {
        this.#baseSpeechSamples = 0;
        this.#baseSpeechGapWindows = 0;
      } else {
        this.#baseSpeechGapWindows += 1;
      }

      const threshold = this.#nearVoiceOnset
        ? shortBargeInSpeechSamples
        : bargeInSpeechSamples;
      if (
        baseSpeech &&
        this.#interruptionSamples >= threshold &&
        this.#baseSpeechSamples >= nearVoiceBaseSpeechSamples
      ) {
        if (this.#onPause) {
          const paused = this.#onPause();
          if (paused !== false) {
            this.#paused = true;
            this.#pauseEchoGuardRemaining = pauseEchoGuardSamples;
            this.#pausedSpeechSamples = 0;
            this.#pausedSpeechGapWindows = 0;
            this.#pausedQuietSamples = 0;
            this.#resetPlaybackTracking();
          }
        } else {
          triggeredBargeIn = true;
          break;
        }
      }
    }

    if (triggeredBargeIn) {
      this.#bargedInThisReply = true;
      this.#wasPlaying = false;
      this.#echoGuardRemaining = 0;
      this.#rearmQuietWindows = 0;
      this.#resetPlaybackTracking();
      this.#resetPausedState();
      this.#onBargeIn();
      return this.#flushPreRollAsReal(frame);
    }

    if (resumedFromPause) {
      this.#resetPausedState();
      this.#resetPlaybackTracking();
      this.#rearmQuietWindows = rearmQuietWindows;
      this.#onResume?.();
      const out = this.#flushPreRollAsSilence();
      out.push(new Int16Array(frame.length));
      return out;
    }

    if (rejected && !this.#paused) {
      const out = this.#flushPreRollAsSilence();
      out.push(new Int16Array(frame.length));
      return out;
    }

    // Hold frame in sliding 800 ms pre-roll; emit silence for any evicted head
    // so downstream ASR sample counts remain 1:1 with microphone input.
    this.#preRoll.push(frame.slice());
    this.#preRollSamples += frame.length;
    const evicted: Int16Array[] = [];
    while (
      this.#preRoll.length > 0 &&
      this.#preRollSamples - this.#preRoll[0]!.length >= preRollSamples
    ) {
      const oldest = this.#preRoll.shift()!;
      this.#preRollSamples -= oldest.length;
      evicted.push(new Int16Array(oldest.length));
    }
    return evicted;
  }

  /** Drains any held pre-roll as silence when the microphone track stops. */
  drainTrailing(): Int16Array[] {
    return this.#flushPreRollAsSilence();
  }

  close(): void {
    this.#preRoll.length = 0;
    this.#preRollSamples = 0;
    this.#detector?.close();
    this.#detector = undefined;
  }

  #calibrateListening(activity: readonly SpeechActivity[]): void {
    for (const window of activity) {
      const { baseSpeech } = this.#evaluateUserSpeech(window, false);
      if (baseSpeech) {
        this.#quietListeningSamples = 0;
        continue;
      }
      this.#quietListeningSamples += detectorWindowSamples;
      if (
        !this.#trackCalibrated &&
        this.#turnLevels.length >= initialCalibrationWindows
      ) {
        this.#userLevelDb = this.#estimateTurnLevel();
        this.#trackCalibrated = true;
      }
      if (
        this.#quietListeningSamples >= quietTurnResetSamples &&
        this.#turnLevels.length >= initialCalibrationWindows
      ) {
        const estimate = this.#estimateTurnLevel();
        if (this.#userLevelDb === undefined) {
          this.#userLevelDb = estimate;
        } else {
          const delta = Math.max(
            -maxTurnLevelShiftDb,
            Math.min(
              maxTurnLevelShiftDb,
              (estimate - this.#userLevelDb) * 0.35,
            ),
          );
          this.#userLevelDb = Math.max(
            minCalibratedUserLevelDb,
            this.#userLevelDb + delta,
          );
        }
        this.#turnLevels.length = 0;
      }
    }
  }

  #estimateTurnLevel(): number {
    const sorted = this.#turnLevels.slice().sort((a, b) => a - b);
    const estimate =
      sorted[Math.floor((sorted.length - 1) * levelEstimatePercentile)]!;
    return Math.max(minCalibratedUserLevelDb, estimate);
  }

  #evaluateUserSpeech(
    { speech, levelDb }: SpeechActivity,
    duringPlayback: boolean,
  ): { speech: boolean; baseSpeech: boolean } {
    const learned = this.#userLevelDb;
    const useRelativeThreshold = learned !== undefined && this.#trackCalibrated;
    const baseThreshold = duringPlayback
      ? useRelativeThreshold
        ? Math.max(playbackFloorDb, learned - otherSpeakerDb)
        : uncalibratedPlaybackFloorDb
      : Math.max(
          faintestSpeechDb,
          useRelativeThreshold ? learned - otherSpeakerDb : faintestSpeechDb,
        );
    const followTail =
      this.#userSpeaking && (!duringPlayback || this.#nearVoiceOnset);
    const threshold = baseThreshold - (followTail ? levelHysteresisDb : 0);
    this.#userSpeaking = speech && levelDb >= threshold;
    const baseSpeech = speech && levelDb >= baseThreshold;
    if (baseSpeech && !duringPlayback) {
      if (this.#turnLevels.length >= maxLevelSamples) {
        this.#turnLevels.shift();
      }
      this.#turnLevels.push(levelDb);
      if (
        (learned === undefined || !this.#trackCalibrated) &&
        this.#turnLevels.length >= initialCalibrationWindows
      ) {
        this.#userLevelDb = this.#estimateTurnLevel();
      }
    }
    return { speech: this.#userSpeaking, baseSpeech };
  }

  #resetPlaybackTracking(): void {
    this.#vadSpeech = false;
    this.#interruptionSamples = 0;
    this.#interruptionGapWindows = 0;
    this.#baseSpeechSamples = 0;
    this.#baseSpeechGapWindows = 0;
    this.#nearVoicePeak = false;
    this.#nearVoiceOnset = false;
  }

  #resetPausedState(): void {
    this.#paused = false;
    this.#pauseEchoGuardRemaining = 0;
    this.#pausedSpeechSamples = 0;
    this.#pausedSpeechGapWindows = 0;
    this.#pausedQuietSamples = 0;
  }

  #flushPreRollAsReal(currentFrame: Int16Array): Int16Array[] {
    const out = this.#preRoll.splice(0);
    this.#preRollSamples = 0;
    out.push(currentFrame);
    return out;
  }

  #flushPreRollAsSilence(): Int16Array[] {
    if (this.#preRoll.length === 0) return [];
    const out = this.#preRoll
      .splice(0)
      .map((held) => new Int16Array(held.length));
    this.#preRollSamples = 0;
    return out;
  }
}
