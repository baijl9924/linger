import { TtsTempo } from "./tts-tempo.js";
import { isFrameStreamingAutoregressiveTts } from "./tts-text.js";
import { VoiceFailure } from "./voice-failure.js";

export const LOCAL_TTS_FAILURE_PREFIX = "local_tts_";
export const DICTATION_TTS_TARGET_SAMPLE_RATE = 24_000;
const DEFAULT_SYNTHESIZE_TIMEOUT_MS = 30_000;
const DEFAULT_STREAM_FIRST_CHUNK_TIMEOUT_MS = 60_000;
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 30_000;
const DEFAULT_STREAM_ERROR_BODY_TIMEOUT_MS = 2_000;

export interface LocalTTSRelayTarget {
  readonly url: string;
  readonly token: string;
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly computerId: string;
}

export interface LocalTTSSynthesizeInput {
  readonly text: string;
  readonly modelId?: string;
  readonly voice?: string;
  readonly speed?: number;
  readonly useGpu?: boolean;
  readonly keepLoadedSeconds?: number;
  readonly contextId?: string;
  readonly signal: AbortSignal;
}

export interface LocalTTSSynthesizeOutput {
  readonly pcm: Int16Array;
  readonly sampleRate: number;
  readonly durationSeconds?: number;
  readonly model?: string;
}

export type LocalTTSSynthesizeFn = (
  input: LocalTTSSynthesizeInput,
) => Promise<LocalTTSSynthesizeOutput>;

export type LocalTTSSynthesizeStreamFn = (
  input: LocalTTSSynthesizeInput,
) => AsyncIterable<LocalTTSSynthesizeOutput>;

// MOSS generates fixed-rate audio. Ask for unmodified PCM so the
// streaming and WAV paths apply the requested tempo exactly once.
function speechTempo(
  input: LocalTTSSynthesizeInput,
  sampleRate: number,
): TtsTempo | undefined {
  if (
    !isFrameStreamingAutoregressiveTts(input.modelId) ||
    input.speed === undefined ||
    input.speed === 1
  )
    return undefined;
  return new TtsTempo(sampleRate, input.speed);
}

export function isLocalTtsStreamUnsupportedError(error: unknown): boolean {
  if (!(error instanceof VoiceFailure)) return false;
  return (
    error.code === "local_tts_stream_unsupported" ||
    error.code === "local_tts_http_404" ||
    error.code === "local_tts_http_501" ||
    error.code === "local_tts_not_found"
  );
}

export interface DecodedWavAudio {
  readonly pcm: Int16Array;
  readonly sampleRate: number;
}

/**
 * Decodes a RIFF/WAVE buffer (PCM16 or IEEE float32, mono or multi-channel)
 * into mono 16-bit signed little-endian PCM.
 */
export function decodeWavToMonoPcm16(wav: Buffer): DecodedWavAudio {
  if (
    wav.byteLength < 44 ||
    wav.toString("ascii", 0, 4) !== "RIFF" ||
    wav.toString("ascii", 8, 12) !== "WAVE"
  ) {
    throw new VoiceFailure("local_tts_invalid_wav", "Invalid WAV header");
  }

  let audioFormat = 0;
  let numChannels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataOffset = -1;
  let dataSize = 0;

  let offset = 12;
  while (offset + 8 <= wav.byteLength) {
    const chunkId = wav.toString("ascii", offset, offset + 4);
    const chunkSize = wav.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    const bodyEnd = Math.min(wav.byteLength, bodyStart + chunkSize);

    if (chunkId === "fmt " && bodyEnd - bodyStart >= 16) {
      audioFormat = wav.readUInt16LE(bodyStart);
      numChannels = wav.readUInt16LE(bodyStart + 2);
      sampleRate = wav.readUInt32LE(bodyStart + 4);
      bitsPerSample = wav.readUInt16LE(bodyStart + 14);
    } else if (chunkId === "data") {
      dataOffset = bodyStart;
      dataSize = bodyEnd - bodyStart;
      break;
    }

    // RIFF chunks are word-aligned (padded to an even byte boundary).
    const nextOffset = bodyStart + chunkSize + (chunkSize & 1);
    if (nextOffset <= offset) break;
    offset = nextOffset;
  }

  if (
    dataOffset < 0 ||
    sampleRate <= 0 ||
    numChannels <= 0 ||
    (audioFormat !== 1 && audioFormat !== 3)
  ) {
    throw new VoiceFailure(
      "local_tts_unsupported_wav",
      "Unsupported WAV audio format",
    );
  }

  const bytesPerSample = bitsPerSample / 8;
  if (
    (audioFormat === 1 && bitsPerSample !== 16) ||
    (audioFormat === 3 && bitsPerSample !== 32)
  ) {
    throw new VoiceFailure(
      "local_tts_unsupported_wav",
      "Unsupported WAV bit depth",
    );
  }

  const frameStride = bytesPerSample * numChannels;
  const frameCount = Math.floor(dataSize / frameStride);
  const pcm = new Int16Array(frameCount);

  if (audioFormat === 1 && numChannels === 1) {
    for (let i = 0; i < frameCount; i += 1) {
      pcm[i] = wav.readInt16LE(dataOffset + i * 2);
    }
    return { pcm, sampleRate };
  }

  if (audioFormat === 1) {
    for (let i = 0; i < frameCount; i += 1) {
      let sum = 0;
      const frameBase = dataOffset + i * frameStride;
      for (let ch = 0; ch < numChannels; ch += 1) {
        sum += wav.readInt16LE(frameBase + ch * 2);
      }
      pcm[i] = Math.round(sum / numChannels);
    }
    return { pcm, sampleRate };
  }

  // IEEE float32
  for (let i = 0; i < frameCount; i += 1) {
    let sum = 0;
    const frameBase = dataOffset + i * frameStride;
    for (let ch = 0; ch < numChannels; ch += 1) {
      sum += wav.readFloatLE(frameBase + ch * 4);
    }
    const mixed = Math.max(-1, Math.min(1, sum / numChannels));
    pcm[i] = Math.round(mixed * 32_767);
  }
  return { pcm, sampleRate };
}

/**
 * Resamples mono PCM16 to `toRate`. Uses a 3-tap anti-aliasing filter for exact
 * 2:1 downsampling (e.g. 48 kHz -> 24 kHz) and linear interpolation otherwise.
 */
export function resamplePcm16(
  samples: Int16Array,
  fromRate: number,
  toRate: number,
): Int16Array {
  if (fromRate <= 0 || toRate <= 0) {
    throw new VoiceFailure(
      "local_tts_invalid_rate",
      "Invalid audio sample rate",
    );
  }
  if (fromRate === toRate || samples.length === 0) {
    return samples;
  }

  // Exact 2:1 decimation (MOSS-TTS-Nano-100M outputs 48 kHz; LiveKit track is 24 kHz).
  if (fromRate === toRate * 2) {
    const outLength = Math.floor(samples.length / 2);
    const out = new Int16Array(outLength);
    for (let i = 0; i < outLength; i += 1) {
      const center = i * 2;
      const prev = center > 0 ? samples[center - 1]! : samples[center]!;
      const curr = samples[center]!;
      const next =
        center + 1 < samples.length ? samples[center + 1]! : samples[center]!;
      out[i] = Math.round(0.25 * prev + 0.5 * curr + 0.25 * next);
    }
    return out;
  }

  const ratio = fromRate / toRate;
  const outLength = Math.max(1, Math.round(samples.length / ratio));
  const out = new Int16Array(outLength);
  const maxIndex = samples.length - 1;
  for (let i = 0; i < outLength; i += 1) {
    const position = i * ratio;
    const lower = Math.min(maxIndex, Math.floor(position));
    const upper = Math.min(maxIndex, lower + 1);
    const weight = position - lower;
    const interpolated =
      samples[lower]! * (1 - weight) + samples[upper]! * weight;
    out[i] = Math.max(-32_768, Math.min(32_767, Math.round(interpolated)));
  }
  return out;
}

/**
 * Stateful streaming PCM16 little-endian byte-to-sample decoder and resampler.
 * Preserves odd trailing bytes and filter state across chunk boundaries so
 * streamed playback matches batch resampling without boundary clicks.
 */
export class StreamingPcm16Resampler {
  readonly #fromRate: number;
  readonly #toRate: number;
  #carryByte: number | undefined;
  #decimateCarrySample: number | undefined;
  #decimatePrevSample: number | undefined;
  #interpPrevSample: number | undefined;
  #interpPos = 0;

  constructor(fromRate: number, toRate: number) {
    if (fromRate <= 0 || toRate <= 0) {
      throw new VoiceFailure(
        "local_tts_invalid_rate",
        "Invalid audio sample rate",
      );
    }
    this.#fromRate = fromRate;
    this.#toRate = toRate;
  }

  pushBytes(bytes: Uint8Array): Int16Array {
    if (bytes.byteLength === 0) return new Int16Array(0);
    let view: Uint8Array;
    if (this.#carryByte !== undefined) {
      view = new Uint8Array(bytes.byteLength + 1);
      view[0] = this.#carryByte;
      view.set(bytes, 1);
      this.#carryByte = undefined;
    } else {
      view = bytes;
    }
    const evenBytes = view.byteLength & ~1;
    if (evenBytes < view.byteLength) {
      this.#carryByte = view[evenBytes];
    }
    if (evenBytes === 0) return new Int16Array(0);

    const sampleCount = evenBytes / 2;
    const samples = new Int16Array(sampleCount);
    const dataView = new DataView(view.buffer, view.byteOffset, evenBytes);
    for (let i = 0; i < sampleCount; i += 1) {
      samples[i] = dataView.getInt16(i * 2, true);
    }
    return this.pushSamples(samples);
  }

  pushSamples(samples: Int16Array): Int16Array {
    if (samples.length === 0) return new Int16Array(0);
    if (this.#fromRate === this.#toRate) {
      return samples;
    }
    if (this.#fromRate === this.#toRate * 2) {
      return this.#pushDecimate2x(samples);
    }
    return this.#pushLinear(samples);
  }

  flush(): Int16Array {
    this.#carryByte = undefined;
    if (this.#fromRate === this.#toRate * 2) {
      if (this.#decimateCarrySample === undefined) {
        return new Int16Array(0);
      }
      const curr = this.#decimateCarrySample;
      const prev = this.#decimatePrevSample ?? curr;
      this.#decimateCarrySample = undefined;
      this.#decimatePrevSample = curr;
      return new Int16Array([Math.round(0.25 * prev + 0.75 * curr)]);
    }
    if (this.#fromRate !== this.#toRate) {
      if (this.#interpPrevSample !== undefined && this.#interpPos <= 0.5) {
        const last = this.#interpPrevSample;
        this.#interpPrevSample = undefined;
        return new Int16Array([last]);
      }
      this.#interpPrevSample = undefined;
    }
    return new Int16Array(0);
  }

  #pushDecimate2x(samples: Int16Array): Int16Array {
    let source = samples;
    if (this.#decimateCarrySample !== undefined) {
      const merged = new Int16Array(samples.length + 1);
      merged[0] = this.#decimateCarrySample;
      merged.set(samples, 1);
      this.#decimateCarrySample = undefined;
      source = merged;
    }
    const pairCount = Math.floor(source.length / 2);
    if (source.length % 2 === 1) {
      this.#decimateCarrySample = source[source.length - 1];
    }
    if (pairCount === 0) return new Int16Array(0);
    const out = new Int16Array(pairCount);
    for (let i = 0; i < pairCount; i += 1) {
      const curr = source[i * 2]!;
      const next = source[i * 2 + 1]!;
      const prev = this.#decimatePrevSample ?? curr;
      out[i] = Math.round(0.25 * prev + 0.5 * curr + 0.25 * next);
      this.#decimatePrevSample = next;
    }
    return out;
  }

  #pushLinear(samples: Int16Array): Int16Array {
    let combined: Int16Array;
    if (this.#interpPrevSample !== undefined) {
      combined = new Int16Array(samples.length + 1);
      combined[0] = this.#interpPrevSample;
      combined.set(samples, 1);
    } else {
      combined = samples;
      this.#interpPos = 0;
    }
    const ratio = this.#fromRate / this.#toRate;
    const maxPos = combined.length - 1;
    if (maxPos <= 0) {
      this.#interpPrevSample = combined[0];
      return new Int16Array(0);
    }
    const out: number[] = [];
    let pos = this.#interpPos;
    while (pos < maxPos) {
      const lower = Math.floor(pos);
      const upper = lower + 1;
      const weight = pos - lower;
      const interpolated =
        combined[lower]! * (1 - weight) + combined[upper]! * weight;
      out.push(Math.max(-32_768, Math.min(32_767, Math.round(interpolated))));
      pos += ratio;
    }
    this.#interpPrevSample = combined[maxPos];
    this.#interpPos = pos - maxPos;
    return Int16Array.from(out);
  }
}

function normalizeLocalTtsFailureCode(rawCode: string): string {
  const lower = rawCode.toLowerCase();
  return lower.startsWith(LOCAL_TTS_FAILURE_PREFIX)
    ? lower
    : `${LOCAL_TTS_FAILURE_PREFIX}${lower}`;
}

async function parseLocalTtsHttpFailure(
  response: Response,
  label: string,
): Promise<VoiceFailure> {
  let code = `http_${response.status}`;
  try {
    const parsed = (await response.json()) as {
      error?: { code?: unknown };
    };
    if (typeof parsed.error?.code === "string" && parsed.error.code) {
      code = parsed.error.code;
    }
  } catch {
    // Ignore unreadable error bodies.
  }
  return new VoiceFailure(
    normalizeLocalTtsFailureCode(code),
    `${label} (${response.status})`,
    { recoverable: response.status >= 500 || response.status === 429 },
  );
}

function parseSampleRateHeader(headers: Headers, fallback: number): number {
  const raw = headers.get("x-audio-sample-rate");
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (Number.isSafeInteger(parsed) && parsed >= 8_000 && parsed <= 192_000) {
    return parsed;
  }
  return fallback;
}

async function readChunkWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
  idleTimeoutMs: number,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  signal.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const guard = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(
        new VoiceFailure(
          `${LOCAL_TTS_FAILURE_PREFIX}stream_timeout`,
          "Local TTS stream timed out waiting for audio chunk",
          { recoverable: true },
        ),
      );
    }, idleTimeoutMs);
    timer.unref();
    onAbort = () => reject(signal.reason ?? new Error("TTS stream aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([reader.read(), guard]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

export function createLocalTtsStreamer(
  target: LocalTTSRelayTarget,
  options?: {
    readonly fetchImpl?: typeof fetch;
    readonly firstChunkTimeoutMs?: number;
    readonly idleTimeoutMs?: number;
    readonly errorBodyTimeoutMs?: number;
    readonly targetSampleRate?: number;
  },
): LocalTTSSynthesizeStreamFn {
  const fetchImpl = options?.fetchImpl ?? fetch;
  const firstChunkTimeoutMs =
    options?.firstChunkTimeoutMs ?? DEFAULT_STREAM_FIRST_CHUNK_TIMEOUT_MS;
  const idleTimeoutMs =
    options?.idleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;
  const errorBodyTimeoutMs =
    options?.errorBodyTimeoutMs ?? DEFAULT_STREAM_ERROR_BODY_TIMEOUT_MS;
  const targetSampleRate =
    options?.targetSampleRate ?? DICTATION_TTS_TARGET_SAMPLE_RATE;
  const endpoint = new URL(
    "/internal/v1/voice/local-tts/stream",
    target.url,
  ).toString();

  return async function* streamLocalTts(input) {
    input.signal.throwIfAborted();
    const tempo = speechTempo(input, targetSampleRate);
    const requestController = new AbortController();
    const onInputAbort = () =>
      requestController.abort(input.signal.reason ?? new Error("TTS aborted"));
    input.signal.addEventListener("abort", onInputAbort, { once: true });
    let timedOutBeforeHeaders = false;
    const firstChunkTimer = setTimeout(() => {
      timedOutBeforeHeaders = true;
      requestController.abort(
        new VoiceFailure(
          `${LOCAL_TTS_FAILURE_PREFIX}stream_timeout`,
          "Local TTS stream timed out waiting for first chunk",
          { recoverable: true },
        ),
      );
    }, firstChunkTimeoutMs);
    firstChunkTimer.unref();

    const payload: Record<string, unknown> = {
      tenant_id: target.tenantId,
      owner_actor_id: target.ownerActorId,
      computer_id: target.computerId,
      input: input.text,
    };
    if (input.modelId) payload.model_id = input.modelId;
    if (input.voice) payload.voice = input.voice;
    if (input.speed !== undefined) payload.speed = tempo ? 1 : input.speed;
    if (input.useGpu !== undefined) payload.use_gpu = input.useGpu;
    if (input.keepLoadedSeconds !== undefined) {
      payload.keep_loaded_seconds = input.keepLoadedSeconds;
    }
    if (input.contextId) payload.context_id = input.contextId;

    let response: Response;
    try {
      response = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          authorization: `Bearer ${target.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: requestController.signal,
      });
    } catch (error) {
      clearTimeout(firstChunkTimer);
      input.signal.removeEventListener("abort", onInputAbort);
      if (input.signal.aborted) {
        throw input.signal.reason ?? new Error("TTS stream aborted");
      }
      if (timedOutBeforeHeaders) {
        throw new VoiceFailure(
          `${LOCAL_TTS_FAILURE_PREFIX}stream_timeout`,
          "Local TTS stream timed out waiting for first chunk",
          { cause: error, recoverable: true },
        );
      }
      throw new VoiceFailure(
        `${LOCAL_TTS_FAILURE_PREFIX}relay_unreachable`,
        "Local TTS stream relay request failed",
        { cause: error, recoverable: true },
      );
    }

    clearTimeout(firstChunkTimer);

    if (!response.ok) {
      // Cancel still aborts the request while the error body is read, and its
      // own deadline does too, so a relay that stalls after error headers
      // cannot hold the reply; an unread body keeps the HTTP status code.
      const errorBodyTimer = setTimeout(
        () => requestController.abort(),
        errorBodyTimeoutMs,
      );
      errorBodyTimer.unref();
      let failure: VoiceFailure;
      try {
        failure = await parseLocalTtsHttpFailure(
          response,
          "Local TTS stream failed",
        );
      } finally {
        clearTimeout(errorBodyTimer);
        input.signal.removeEventListener("abort", onInputAbort);
      }
      input.signal.throwIfAborted();
      throw failure;
    }

    if (!response.body) {
      input.signal.removeEventListener("abort", onInputAbort);
      throw new VoiceFailure(
        `${LOCAL_TTS_FAILURE_PREFIX}empty_audio`,
        "Local TTS stream returned no body",
      );
    }

    const sourceSampleRate = parseSampleRateHeader(
      response.headers,
      targetSampleRate,
    );
    const model = response.headers.get("x-tts-model") ?? undefined;
    const resampler = new StreamingPcm16Resampler(
      sourceSampleRate,
      targetSampleRate,
    );
    const reader = response.body.getReader();
    let yieldedSamples = 0;
    let completed = false;

    try {
      while (true) {
        const { done, value } = await readChunkWithIdleTimeout(
          reader,
          input.signal,
          idleTimeoutMs,
        );
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const samples = resampler.pushBytes(value);
        const pcm = tempo ? tempo.push(samples) : samples;
        if (pcm.length > 0) {
          yieldedSamples += pcm.length;
          yield {
            pcm,
            sampleRate: targetSampleRate,
            ...(model ? { model } : {}),
          };
        }
      }
      const end = resampler.flush();
      const tail = tempo ? tempo.push(end, true) : end;
      if (tail.length > 0) {
        yieldedSamples += tail.length;
        yield {
          pcm: tail,
          sampleRate: targetSampleRate,
          ...(model ? { model } : {}),
        };
      }
      if (yieldedSamples === 0) {
        throw new VoiceFailure(
          `${LOCAL_TTS_FAILURE_PREFIX}empty_audio`,
          "Local TTS stream returned empty audio",
        );
      }
      completed = true;
    } finally {
      if (!completed) {
        requestController.abort();
        await reader.cancel().catch(() => undefined);
      }
      input.signal.removeEventListener("abort", onInputAbort);
      try {
        reader.releaseLock();
      } catch {
        // Ignore if reader already released.
      }
    }
  };
}

export function createLocalTtsSynthesizer(
  target: LocalTTSRelayTarget,
  options?: {
    readonly fetchImpl?: typeof fetch;
    readonly timeoutMs?: number;
    readonly targetSampleRate?: number;
  },
): LocalTTSSynthesizeFn {
  const fetchImpl = options?.fetchImpl ?? fetch;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_SYNTHESIZE_TIMEOUT_MS;
  const targetSampleRate =
    options?.targetSampleRate ?? DICTATION_TTS_TARGET_SAMPLE_RATE;
  const endpoint = new URL(
    "/internal/v1/voice/local-tts/synthesize",
    target.url,
  ).toString();

  return async (input) => {
    const tempo = speechTempo(input, targetSampleRate);
    const signal = AbortSignal.any([
      input.signal,
      AbortSignal.timeout(timeoutMs),
    ]);
    const payload: Record<string, unknown> = {
      tenant_id: target.tenantId,
      owner_actor_id: target.ownerActorId,
      computer_id: target.computerId,
      input: input.text,
      response_format: "wav",
    };
    if (input.modelId) payload.model_id = input.modelId;
    if (input.voice) payload.voice = input.voice;
    if (input.speed !== undefined) payload.speed = tempo ? 1 : input.speed;
    if (input.useGpu !== undefined) payload.use_gpu = input.useGpu;
    if (input.keepLoadedSeconds !== undefined) {
      payload.keep_loaded_seconds = input.keepLoadedSeconds;
    }
    if (input.contextId) payload.context_id = input.contextId;

    let response: Response;
    try {
      response = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          authorization: `Bearer ${target.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
        signal,
      });
    } catch (error) {
      if (input.signal.aborted) {
        throw input.signal.reason ?? new Error("TTS synthesis aborted");
      }
      throw new VoiceFailure(
        `${LOCAL_TTS_FAILURE_PREFIX}relay_unreachable`,
        "Local TTS relay request failed",
        { cause: error, recoverable: true },
      );
    }

    if (!response.ok) {
      throw await parseLocalTtsHttpFailure(
        response,
        "Local TTS synthesis failed",
      );
    }

    let body: {
      audio_wav_base64?: unknown;
      duration_seconds?: unknown;
      model?: unknown;
    };
    try {
      body = (await response.json()) as typeof body;
    } catch (error) {
      throw new VoiceFailure(
        `${LOCAL_TTS_FAILURE_PREFIX}invalid_response`,
        "Local TTS relay returned invalid JSON",
        { cause: error },
      );
    }

    if (
      typeof body.audio_wav_base64 !== "string" ||
      body.audio_wav_base64.length === 0
    ) {
      throw new VoiceFailure(
        `${LOCAL_TTS_FAILURE_PREFIX}empty_audio`,
        "Local TTS synthesis returned empty audio",
      );
    }

    const wav = Buffer.from(body.audio_wav_base64, "base64");
    const decoded = decodeWavToMonoPcm16(wav);
    const samples = resamplePcm16(
      decoded.pcm,
      decoded.sampleRate,
      targetSampleRate,
    );
    const pcm = tempo ? await tempo.processBatch(samples, signal) : samples;
    return {
      pcm,
      sampleRate: targetSampleRate,
      ...(tempo
        ? { durationSeconds: pcm.length / targetSampleRate }
        : typeof body.duration_seconds === "number"
          ? { durationSeconds: body.duration_seconds }
          : {}),
      ...(typeof body.model === "string" ? { model: body.model } : {}),
    };
  };
}
