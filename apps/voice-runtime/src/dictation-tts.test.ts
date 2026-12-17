import { describe, expect, it, vi } from "vitest";
import type { AudioFrame } from "@livekit/rtc-node";

import {
  DictationBargeInGate,
  DictationTtsController,
  dictationTtsTopic,
  parseClientDictationTtsPacket,
  type DictationTtsAudioSink,
} from "./dictation-tts.js";
import { encodePcm16Wav } from "./local-asr.js";
import {
  createLocalTtsStreamer,
  createLocalTtsSynthesizer,
  decodeWavToMonoPcm16,
  DICTATION_TTS_TARGET_SAMPLE_RATE,
  isLocalTtsStreamUnsupportedError,
  resamplePcm16,
  StreamingPcm16Resampler,
} from "./local-tts.js";
import { VoiceFailure } from "./voice-failure.js";
import {
  chunkSpeechText,
  interSegmentPauseMs,
  sanitizeTextForSpeech,
  softenAutoregressiveTtsPunctuation,
  weightedSpeechLength,
} from "./tts-text.js";
import type {
  SpeechActivity,
  SpeechActivityDetector,
} from "./voice-activity.js";

describe("tts-text sanitizer and adaptive chunker", () => {
  it("strips Markdown syntax, fenced code blocks, and bare URLs while preserving prose", () => {
    const raw = [
      "# Summary",
      "Here is **important** news from [Linger](https://example.com/docs).",
      "```ts",
      "const secret = 42;",
      "```",
      "- Check `status` at https://status.example.com now.",
    ].join("\n");

    const cleaned = sanitizeTextForSpeech(raw);
    expect(cleaned).not.toContain("```");
    expect(cleaned).not.toContain("secret");
    expect(cleaned).not.toContain("https://");
    expect(cleaned).toContain("Summary");
    expect(cleaned).toContain("important news from Linger.");
    expect(cleaned).toContain("Check status at now.");
  });

  it("drops <think> and <tool_call> markup blocks wholesale so inner parameters are never spoken", () => {
    const raw = [
      "<think>Internal reasoning about which tool to pick.</think>",
      "Checking now.",
      "<tool_call><function=recall_memory><parameter=query>pending follow-ups and promises</parameter></function></tool_call>",
    ].join("\n");
    expect(sanitizeTextForSpeech(raw)).toBe("Checking now.");
    expect(
      sanitizeTextForSpeech(
        "<tool_call><function=recall_memory><parameter=query>unclosed tool call text",
      ),
    ).toBe("");
  });

  it("splits an early first clause for low TTFA and keeps subsequent chunks under budget", () => {
    const longReply =
      "First clause is short enough to start fast, while the rest of this sentence keeps explaining all the details in full depth. Second sentence follows right behind. Third sentence wraps it up cleanly.";
    const chunks = chunkSpeechText(longReply, {
      firstChunkMaxWeight: 60,
      maxWeight: 140,
    });
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks[0]).toBe("First clause is short enough to start fast,");
    for (const chunk of chunks) {
      expect(weightedSpeechLength(chunk)).toBeLessThanOrEqual(140);
    }
  });

  it("keeps times and grouped numbers intact before a real clause break", () => {
    const first = "By 10:30 we counted 12,500 visitors,";
    const rest = "and the queue still stretched all the way around the block.";
    expect(chunkSpeechText(`${first} ${rest}`, { streaming: true })).toEqual([
      first,
      rest,
    ]);
  });

  it("handles dense non-ASCII scripts within the conservative WAV weight ceiling", () => {
    // Escaped CJK prose separated by comma and full stop.
    const sentence =
      "\u4f60\u597d\uff0c\u8fd9\u662f\u4e00\u6bb5\u7528\u4e8e\u6d4b\u8bd5\u672c\u5730\u8bed\u97f3\u5408\u6210\u7684\u8f83\u957f\u56de\u590d\u3002".repeat(
        6,
      );
    const chunks = chunkSpeechText(sentence, {
      sampleRate: 48_000,
      speed: 1.0,
    });
    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks) {
      expect(weightedSpeechLength(chunk)).toBeLessThanOrEqual(150);
    }
  });

  it("speaks a short first fragment in streaming mode and grows later chunks", () => {
    // Engines that synthesize whole sentences emit nothing until the first
    // chunk is computed, so it stays short even when the reply would fit in
    // one streaming chunk.
    expect(
      chunkSpeechText(
        "Weather looks great today. Currently mild with light clouds and sun later. Bring a light jacket for tonight.",
        { streaming: true },
      ),
    ).toEqual([
      "Weather looks great today.",
      "Currently mild with light clouds and sun later.",
      "Bring a light jacket for tonight.",
    ]);

    // A tiny opener joins the next sentence instead of playing as a fragment.
    expect(
      chunkSpeechText("OK. Sure thing, here you go.", { streaming: true }),
    ).toEqual(["OK. Sure thing, here you go."]);

    // Each chunk is computed while the previous one plays, so a chunk after a
    // short opener splits at a clause instead of leaving silence, and later
    // chunks grow.
    expect(
      chunkSpeechText(
        "Sure. I moved the meeting to Thursday at three in the afternoon, and I already notified everyone who was invited to join. If you need it, I can also draft a short agenda for the discussion.",
        { streaming: true },
      ),
    ).toEqual([
      "Sure.",
      "I moved the meeting to Thursday at three in the afternoon,",
      "and I already notified everyone who was invited to join. If you need it, I can also draft a short agenda for the discussion.",
    ]);

    // A run-on first sentence splits at its first clause; growth never splits
    // inside a clause.
    expect(
      chunkSpeechText(
        "First clause opens quickly, while this very long continuation keeps describing every single detail across the whole paragraph before finally reaching a period. Next sentence follows cleanly.",
        { streaming: true },
      ),
    ).toEqual([
      "First clause opens quickly,",
      "while this very long continuation keeps describing every single detail across the whole paragraph before finally reaching a period.",
      "Next sentence follows cleanly.",
    ]);

    // Dense scripts split at the first clause too and rejoin without spaces
    // (escaped CJK).
    const cjk =
      "\u8fd9\u662f\u4e00\u6bb5\u5f00\u5934\uff0c\u540e\u9762\u8fd8\u6709\u4e00\u6bb5\u66f4\u957f\u7684\u8bf4\u660e\u5185\u5bb9\u7528\u6765\u6d4b\u8bd5\u5408\u6210\u3002";
    const cjkChunks = chunkSpeechText(cjk, { streaming: true });
    expect(cjkChunks[0]).toBe("\u8fd9\u662f\u4e00\u6bb5\u5f00\u5934\uff0c");
    expect(cjkChunks.join("")).toBe(cjk);
    const cjkRunOn =
      "\u4e00\u4e8c\u4e09\u56db\u4e94\u516d".repeat(6) + "\u3002";
    expect(chunkSpeechText(cjkRunOn, { streaming: true }).join("")).toBe(
      cjkRunOn,
    );

    const longMultiSentence =
      "First sentence starts quickly. Second sentence adds detailed context about the recent schedule and upcoming milestones for the team. Third sentence continues with another set of updates and reminders so the reply crosses the single-chunk streaming ceiling.";
    const longSplit = chunkSpeechText(longMultiSentence, { streaming: true });
    expect(longSplit[0]).toBe("First sentence starts quickly.");
    for (const chunk of longSplit) {
      expect(weightedSpeechLength(chunk)).toBeLessThanOrEqual(220);
    }

    // Punctuation-aware inter-segment silence scales with speed and quantizes to 20 ms.
    expect(interSegmentPauseMs("Done.", 1.0)).toBe(360);
    expect(interSegmentPauseMs("First clause,", 1.0)).toBe(160);
    expect(interSegmentPauseMs("No punctuation", 1.0)).toBe(120);
    expect(interSegmentPauseMs("Done.", 1.5)).toBe(240);

    // Frame-streaming TTS (MOSS) packs adjacent short sentences together from
    // chunk 0 so prosody stays continuous across sentences.
    expect(
      chunkSpeechText(
        "Weather looks great today. Currently mild with light clouds and sun later. Bring a light jacket for tonight.",
        { streaming: true, frameStreaming: true },
      ),
    ).toEqual([
      "Weather looks great today. Currently mild with light clouds and sun later. Bring a light jacket for tonight.",
    ]);
  });
});

describe("local-tts WAV decoding, resampling, and relay client", () => {
  it("decodes mono PCM16 WAV and downsamples 48 kHz to 24 kHz cleanly", () => {
    const samples48k = new Int16Array(960);
    for (let i = 0; i < samples48k.length; i += 1) {
      samples48k[i] = Math.round(
        Math.sin((2 * Math.PI * 440 * i) / 48_000) * 10_000,
      );
    }
    const wav = encodePcm16Wav(samples48k, 48_000);
    const decoded = decodeWavToMonoPcm16(wav);
    expect(decoded.sampleRate).toBe(48_000);
    expect(decoded.pcm.length).toBe(960);

    const resampled = resamplePcm16(
      decoded.pcm,
      decoded.sampleRate,
      DICTATION_TTS_TARGET_SAMPLE_RATE,
    );
    expect(resampled.length).toBe(480);
  });

  it("upsamples 16 kHz PCM16 to 24 kHz via linear interpolation", () => {
    const samples16k = new Int16Array([0, 1000, 2000, 3000]);
    const resampled = resamplePcm16(samples16k, 16_000, 24_000);
    expect(resampled.length).toBe(6);
    expect(resampled[0]).toBe(0);
    expect(resampled[resampled.length - 1]).toBe(3000);
  });

  it("calls the internal node-services local-tts relay with bearer auth and resamples output", async () => {
    const wav = encodePcm16Wav(new Int16Array(960).fill(1200), 48_000);
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            audio_wav_base64: wav.toString("base64"),
            content_type: "audio/wav",
            sample_rate: 48_000,
            duration_seconds: 0.02,
            model: "moss-tts-nano-100m",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    const synth = createLocalTtsSynthesizer(
      {
        url: "http://127.0.0.1:4319",
        token: "secret-token",
        tenantId: "tenant-1",
        ownerActorId: "actor-1",
        computerId: "comp-1",
      },
      { fetchImpl: fetchMock as unknown as typeof fetch },
    );
    const result = await synth({
      text: "Hello world",
      modelId: "moss-tts-nano-100m",
      speed: 1.0,
      signal: new AbortController().signal,
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe(
      "http://127.0.0.1:4319/internal/v1/voice/local-tts/synthesize",
    );
    expect((init.headers as Record<string, string>).authorization).toBe(
      "Bearer secret-token",
    );
    expect(result.sampleRate).toBe(24_000);
    expect(result.pcm.length).toBe(480);
  });

  it("resamples streamed 48 kHz PCM across odd-byte chunks bit-for-bit identically to batch resampling", () => {
    const samples48k = new Int16Array(960);
    for (let i = 0; i < samples48k.length; i += 1) {
      samples48k[i] = Math.round(
        Math.sin((2 * Math.PI * 523.25 * i) / 48_000) * 18_000,
      );
    }
    const expected = resamplePcm16(samples48k, 48_000, 24_000);

    const rawBytes = new Uint8Array(
      samples48k.buffer,
      samples48k.byteOffset,
      samples48k.byteLength,
    );
    const resampler = new StreamingPcm16Resampler(48_000, 24_000);
    const streamed: number[] = [];
    // Feed uneven odd-byte chunks (7, 13, 19, ...) to exercise both byte and sample carry.
    const sizes = [7, 13, 19, 3, 511, 257, 1109];
    let cursor = 0;
    let sizeIndex = 0;
    while (cursor < rawBytes.byteLength) {
      const next = Math.min(
        rawBytes.byteLength,
        cursor + sizes[sizeIndex % sizes.length]!,
      );
      sizeIndex += 1;
      const out = resampler.pushBytes(rawBytes.subarray(cursor, next));
      for (let i = 0; i < out.length; i += 1) streamed.push(out[i]!);
      cursor = next;
    }
    const tail = resampler.flush();
    for (let i = 0; i < tail.length; i += 1) streamed.push(tail[i]!);

    expect(streamed).toEqual(Array.from(expected));
  });

  it("streams PCM from /internal/v1/voice/local-tts/stream and recognizes 501 unsupported", async () => {
    const samples48k = new Int16Array(960).fill(2400);
    const raw = Buffer.from(
      samples48k.buffer,
      samples48k.byteOffset,
      samples48k.byteLength,
    );
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(
        typeof init?.body === "string" ? init.body : "{}",
      ) as { input?: string };
      if (body.input === "unsupported") {
        return new Response(
          JSON.stringify({
            error: { code: "LOCAL_TTS_STREAM_UNSUPPORTED", message: "no" },
          }),
          { status: 501, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(raw.subarray(0, 333)));
            controller.enqueue(new Uint8Array(raw.subarray(333)));
            controller.close();
          },
        }),
        {
          status: 200,
          headers: {
            "content-type": "audio/pcm",
            "x-audio-sample-rate": "48000",
            "x-tts-model": "moss-tts-nano-100m",
          },
        },
      );
    });
    const streamer = createLocalTtsStreamer(
      {
        url: "http://127.0.0.1:4319",
        token: "secret-token",
        tenantId: "tenant-1",
        ownerActorId: "actor-1",
        computerId: "comp-1",
      },
      { fetchImpl: fetchMock as unknown as typeof fetch },
    );

    const chunks: Int16Array[] = [];
    for await (const part of streamer({
      text: "Stream test",
      modelId: "moss-tts-nano-100m",
      signal: new AbortController().signal,
    })) {
      expect(part.sampleRate).toBe(24_000);
      expect(part.model).toBe("moss-tts-nano-100m");
      chunks.push(part.pcm);
    }
    const totalSamples = chunks.reduce((sum, c) => sum + c.length, 0);
    expect(totalSamples).toBe(480);

    let caught: unknown;
    try {
      for await (const _ of streamer({
        text: "unsupported",
        signal: new AbortController().signal,
      })) {
        // unreachable
      }
    } catch (error) {
      caught = error;
    }
    expect(isLocalTtsStreamUnsupportedError(caught)).toBe(true);
  });

  it("bounds and cancels the read of a stalled stream error body", async () => {
    // Like undici, aborting the request errors a response body still being read.
    const fetchMock = vi.fn(
      async (_url: string, init?: RequestInit) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"error":'));
              init?.signal?.addEventListener(
                "abort",
                () => controller.error(new Error("request aborted")),
                { once: true },
              );
            },
          }),
          { status: 503, headers: { "content-type": "application/json" } },
        ),
    );
    const target = {
      url: "http://127.0.0.1:4319",
      token: "secret-token",
      tenantId: "tenant-1",
      ownerActorId: "actor-1",
      computerId: "comp-1",
    };
    const collect = async (stream: AsyncIterable<unknown>) => {
      for await (const _ of stream) {
        // unreachable
      }
    };

    // Without a cancel, the deadline gives up on the body and keeps the status.
    const bounded = createLocalTtsStreamer(target, {
      fetchImpl: fetchMock as unknown as typeof fetch,
      errorBodyTimeoutMs: 20,
    });
    const timedOut = await collect(
      bounded({ text: "Stall", signal: new AbortController().signal }),
    ).catch((error: unknown) => error);
    expect(timedOut).toBeInstanceOf(VoiceFailure);
    expect((timedOut as VoiceFailure).code).toBe("local_tts_http_503");
    expect((timedOut as VoiceFailure).recoverable).toBe(true);

    // A cancel ends the read at once with the cancel's reason.
    const cancellable = createLocalTtsStreamer(target, {
      fetchImpl: fetchMock as unknown as typeof fetch,
      errorBodyTimeoutMs: 60_000,
    });
    const reply = new AbortController();
    const pending = collect(
      cancellable({ text: "Stall", signal: reply.signal }),
    ).catch((error: unknown) => error);
    await new Promise((r) => setTimeout(r, 10));
    const reason = new Error("barge_in");
    reply.abort(reason);
    expect(await pending).toBe(reason);
  });
});

describe("dictation-tts packet parser and playback controller", () => {
  it("accepts valid tts_speak and tts_cancel packets only from the session publisher", () => {
    const encoder = new TextEncoder();
    const speakBytes = encoder.encode(
      JSON.stringify({
        type: "tts_speak",
        message_id: "msg_1",
        text: "Hello there",
        model_id: "kokoro-v1.1-zh",
        speed: 1.2,
      }),
    );
    expect(
      parseClientDictationTtsPacket(
        speakBytes,
        "other-participant",
        "publisher-voice_session_1",
        dictationTtsTopic,
      ),
    ).toBeUndefined();

    const parsed = parseClientDictationTtsPacket(
      speakBytes,
      "publisher-voice_session_1",
      "publisher-voice_session_1",
      dictationTtsTopic,
    );
    expect(parsed).toEqual({
      type: "tts_speak",
      messageId: "msg_1",
      text: "Hello there",
      modelId: "kokoro-v1.1-zh",
      speed: 1.2,
    });

    const cancelParsed = parseClientDictationTtsPacket(
      encoder.encode(
        JSON.stringify({ type: "tts_cancel", reason: "sound_off" }),
      ),
      "publisher-voice_session_1",
      "publisher-voice_session_1",
      dictationTtsTopic,
    );
    expect(cancelParsed).toEqual({ type: "tts_cancel", reason: "sound_off" });
  });

  it("prefetches the next chunk while streaming and aborts in-flight synthesis immediately on cancel", async () => {
    const capturedFrames: AudioFrame[] = [];
    let clearedCount = 0;
    const sink: DictationTtsAudioSink = {
      queuedDuration: 0,
      captureFrame: vi.fn(async (frame: AudioFrame) => {
        capturedFrames.push(frame);
      }),
      waitForPlayout: vi.fn(async () => undefined),
      clearQueue: vi.fn(() => {
        clearedCount += 1;
      }),
      close: vi.fn(async () => undefined),
    };

    const abortedSignals: boolean[] = [];
    let resolveSecond!: () => void;
    const secondStarted = new Promise<void>((resolve) => {
      resolveSecond = resolve;
    });

    let callIndex = 0;
    const synthesize = vi.fn(async ({ signal }: { signal: AbortSignal }) => {
      const idx = callIndex++;
      if (idx === 0) {
        return { pcm: new Int16Array(960).fill(500), sampleRate: 24_000 };
      }
      resolveSecond();
      return new Promise<{ pcm: Int16Array; sampleRate: number }>(
        (_resolve, reject) => {
          signal.addEventListener("abort", () => {
            abortedSignals.push(true);
            reject(new Error("aborted"));
          });
        },
      );
    });

    const statuses: string[] = [];
    const controller = new DictationTtsController({
      synthesize,
      publishTrack: async () => sink,
      publishStatus: (event) => statuses.push(event.state),
    });

    const speakTask = controller.speak({
      messageId: "msg_1",
      text: "First clause is short enough to start fast, and then a second much longer clause follows right behind it to ensure a second chunk is synthesized.",
    });

    await secondStarted;
    expect(capturedFrames.length).toBeGreaterThan(0);
    expect(controller.isPlaying).toBe(true);

    controller.cancel("barge_in");
    await speakTask;

    expect(abortedSignals).toEqual([true]);
    expect(clearedCount).toBeGreaterThan(0);
    expect(controller.isPlaying).toBe(false);
    expect(statuses).toContain("speaking");
    expect(statuses).toContain("interrupted");
  });

  it("gives every captured AudioFrame its own zero-offset backing buffer", async () => {
    const capturedFrames: AudioFrame[] = [];
    const sink: DictationTtsAudioSink = {
      queuedDuration: 0,
      captureFrame: vi.fn(async (frame: AudioFrame) => {
        capturedFrames.push(frame);
      }),
      waitForPlayout: vi.fn(async () => undefined),
      clearQueue: vi.fn(),
      close: vi.fn(async () => undefined),
    };
    const pcm = new Int16Array(1200);
    pcm.fill(0, 0, 480);
    pcm.fill(1234, 480, 960);
    pcm.fill(-2345, 960, 1200);

    const controller = new DictationTtsController({
      synthesize: vi.fn(async () => ({ pcm, sampleRate: 24_000 })),
      publishTrack: async () => sink,
    });

    await controller.speak({ messageId: "msg_offset", text: "Short reply." });

    expect(capturedFrames).toHaveLength(3);
    expect(capturedFrames.map((frame) => frame.data.byteOffset)).toEqual([
      0, 0, 0,
    ]);
    expect(capturedFrames.map((frame) => frame.data.buffer.byteLength)).toEqual(
      [480 * 2, 480 * 2, 240 * 2],
    );
    expect(capturedFrames.map((frame) => frame.data[0])).toEqual([
      0, 1234, -2345,
    ]);
  });

  it("streams 20 ms zero-offset frames from synthesizeStream, coalesces prepublish, and aborts on cancel", async () => {
    const capturedFrames: AudioFrame[] = [];
    const sink: DictationTtsAudioSink = {
      queuedDuration: 0,
      captureFrame: vi.fn(async (frame: AudioFrame) => {
        capturedFrames.push(frame);
      }),
      waitForPlayout: vi.fn(async () => undefined),
      clearQueue: vi.fn(),
      close: vi.fn(async () => undefined),
    };
    const publishTrack = vi.fn(async () => sink);
    const batchSynthesize = vi.fn(async () => ({
      pcm: new Int16Array(480),
      sampleRate: 24_000,
    }));

    let streamAborted = false;
    let releaseFirstChunk!: () => void;
    const firstChunkEmitted = new Promise<void>((resolve) => {
      releaseFirstChunk = resolve;
    });

    const synthesizeStream = vi.fn(async function* ({
      text,
      signal,
    }: {
      readonly text: string;
      readonly signal: AbortSignal;
    }) {
      // Emit uneven PCM sizes (300 + 300 + 400 = 1000 -> 480 + 480 + 40 tail).
      yield { pcm: new Int16Array(300).fill(111), sampleRate: 24_000 };
      yield { pcm: new Int16Array(300).fill(222), sampleRate: 24_000 };
      if (text.includes("cancel")) {
        releaseFirstChunk();
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              streamAborted = true;
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
      }
      yield { pcm: new Int16Array(400).fill(333), sampleRate: 24_000 };
    });

    const controller = new DictationTtsController({
      synthesize: batchSynthesize,
      synthesizeStream,
      publishTrack,
    });

    // Pre-publishing eagerly on join publishes the track once.
    await controller.prepublish();
    await controller.speak({
      messageId: "msg_stream",
      text: "Stream smoothly.",
    });

    expect(publishTrack).toHaveBeenCalledTimes(1);
    expect(batchSynthesize).not.toHaveBeenCalled();
    expect(capturedFrames).toHaveLength(3);
    expect(capturedFrames.map((f) => f.samplesPerChannel)).toEqual([
      480, 480, 40,
    ]);
    expect(capturedFrames.map((f) => f.data.byteOffset)).toEqual([0, 0, 0]);
    expect(capturedFrames[0]!.data[0]).toBe(111);
    expect(capturedFrames[0]!.data[300]).toBe(222);
    expect(capturedFrames[2]!.data[0]).toBe(333);

    // Cancel aborts the active stream immediately.
    const cancelTask = controller.speak({
      messageId: "msg_cancel",
      text: "Please cancel mid stream.",
    });
    await firstChunkEmitted;
    controller.cancel("barge_in");
    await cancelTask;
    expect(streamAborted).toBe(true);
  });

  it("falls back to batch synthesize when streaming reports unsupported and remembers it", async () => {
    const capturedFrames: AudioFrame[] = [];
    const sink: DictationTtsAudioSink = {
      queuedDuration: 0,
      captureFrame: vi.fn(async (frame: AudioFrame) => {
        capturedFrames.push(frame);
      }),
      waitForPlayout: vi.fn(async () => undefined),
      clearQueue: vi.fn(),
      close: vi.fn(async () => undefined),
    };
    const synthesizeStream = vi.fn(() => ({
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          throw new VoiceFailure(
            "local_tts_stream_unsupported",
            "Stream endpoint returned 501",
          );
        },
      }),
    }));
    const synthesize = vi.fn(async () => ({
      pcm: new Int16Array(480).fill(777),
      sampleRate: 24_000,
    }));

    const controller = new DictationTtsController({
      synthesize,
      synthesizeStream,
      publishTrack: async () => sink,
    });

    await controller.speak({ messageId: "msg_fb_1", text: "First reply." });
    await controller.speak({ messageId: "msg_fb_2", text: "Second reply." });

    expect(synthesizeStream).toHaveBeenCalledTimes(1);
    expect(synthesize).toHaveBeenCalledTimes(2);
    expect(capturedFrames).toHaveLength(2);
    expect(capturedFrames[0]!.data[0]).toBe(777);
  });

  it("warms the model with a discarded utterance only when it may have been evicted", async () => {
    const sink: DictationTtsAudioSink = {
      queuedDuration: 0,
      captureFrame: vi.fn(async () => undefined),
      waitForPlayout: vi.fn(async () => undefined),
      clearQueue: vi.fn(),
      close: vi.fn(async () => undefined),
    };
    const requests: { text: string; modelId?: string; voice?: string }[] = [];
    const synthesizeStream = vi.fn(async function* (input: {
      text: string;
      modelId?: string;
      voice?: string;
      keepLoadedSeconds?: number;
    }) {
      requests.push({
        text: input.text,
        modelId: input.modelId,
        voice: input.voice,
      });
      yield { pcm: new Int16Array(480).fill(9), sampleRate: 24_000 };
    });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    const controller = new DictationTtsController({
      synthesize: vi.fn(),
      synthesizeStream,
      defaults: { modelId: "kokoro", voice: "zf_001", keepLoadedSeconds: 600 },
      publishTrack: async () => sink,
    });

    controller.warm();
    controller.warm();
    await settle();
    expect(requests).toEqual([
      { text: "Hi.", modelId: "kokoro", voice: "zf_001" },
    ]);
    expect(sink.captureFrame).not.toHaveBeenCalled();

    // A fresh warm-up or reply means the model is still resident.
    controller.warm();
    await controller.speak({
      messageId: "msg_w",
      text: "Reply text.",
      modelId: "moss",
      voice: "Zhiming",
    });
    controller.warm();
    await settle();
    expect(requests).toHaveLength(2);

    // After a long silence the next warm-up loads the model the user last heard.
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 121_000);
    try {
      controller.warm();
      await settle();
    } finally {
      clock.mockRestore();
    }
    expect(requests[2]).toEqual({
      text: "Hi.",
      modelId: "moss",
      voice: "Zhiming",
    });

    // A voice without a model yields to the dispatched default voice.
    await controller.speak({
      messageId: "msg_unscoped",
      text: "Another reply.",
      voice: "vivian",
    });
    expect(requests.at(-1)).toMatchObject({
      modelId: "kokoro",
      voice: "zf_001",
    });
    requests.length = 3;

    const unloaded = new DictationTtsController({
      synthesize: vi.fn(),
      synthesizeStream,
      defaults: { keepLoadedSeconds: 0 },
      publishTrack: async () => sink,
    });
    unloaded.warm();
    await settle();
    expect(requests).toHaveLength(3);
    await controller.close();
  });

  it("pipelines the next streaming clause while the consumer is still pacing the first clause", async () => {
    let releaseFirstCapture!: () => void;
    const firstCaptureBlocked = new Promise<void>((resolve) => {
      releaseFirstCapture = resolve;
    });
    let captureCalls = 0;
    const sink: DictationTtsAudioSink = {
      queuedDuration: 0,
      captureFrame: vi.fn(async () => {
        captureCalls += 1;
        if (captureCalls === 1) {
          await firstCaptureBlocked;
        }
      }),
      waitForPlayout: vi.fn(async () => undefined),
      clearQueue: vi.fn(),
      close: vi.fn(async () => undefined),
    };

    const openedSegments: string[] = [];
    let resolveSecondOpened!: () => void;
    const secondOpened = new Promise<void>((resolve) => {
      resolveSecondOpened = resolve;
    });
    const synthesizeStream = vi.fn(async function* ({
      text,
    }: {
      readonly text: string;
    }) {
      openedSegments.push(text);
      if (openedSegments.length === 2) resolveSecondOpened();
      yield { pcm: new Int16Array(480).fill(500), sampleRate: 24_000 };
    });

    const controller = new DictationTtsController({
      synthesize: vi.fn(async () => ({
        pcm: new Int16Array(480),
        sampleRate: 24_000,
      })),
      synthesizeStream,
      publishTrack: async () => sink,
    });

    const speakTask = controller.speak({
      messageId: "msg_pipeline",
      text: "First clause starts quickly, and then a second much longer sentence follows right behind it to ensure a second streaming clause is opened while the first clause is playing.",
    });

    // Producer must already open clause 2 even while captureFrame #1 is still blocked.
    await secondOpened;
    expect(openedSegments.length).toBeGreaterThanOrEqual(2);
    releaseFirstCapture();
    await speakTask;
  });

  it("flushes partial trailing frames and inserts punctuation-aware silence between streamed segments", async () => {
    const capturedFrames: AudioFrame[] = [];
    const sink: DictationTtsAudioSink = {
      queuedDuration: 0,
      captureFrame: vi.fn(async (frame: AudioFrame) => {
        capturedFrames.push(frame);
      }),
      waitForPlayout: vi.fn(async () => undefined),
      clearQueue: vi.fn(),
      close: vi.fn(async () => undefined),
    };

    let callIndex = 0;
    const synthesizeStream = vi.fn(async function* () {
      const marker = callIndex === 0 ? 1111 : 2222;
      callIndex += 1;
      // 300 samples (< 480) exercises trailing partial-frame zero padding before silence.
      yield { pcm: new Int16Array(300).fill(marker), sampleRate: 24_000 };
    });

    const controller = new DictationTtsController({
      synthesize: vi.fn(async () => ({
        pcm: new Int16Array(480),
        sampleRate: 24_000,
      })),
      synthesizeStream,
      publishTrack: async () => sink,
    });

    // Three normal-length sentences totaling > 220 weight so chunk 0 packs
    // sentences A+B (ending on a period) and chunk 1 carries sentence C.
    const sentenceA =
      "First sentence opens cleanly with normal pacing and finishes on time.";
    const sentenceB =
      "Second sentence stays grouped in chunk zero so prosody remains smooth.";
    const sentenceC =
      "Third sentence spills cleanly into chunk one right after the period so we can verify the exact 360 ms inter-sentence pause.";
    await controller.speak({
      messageId: "msg_pause_gap",
      text: `${sentenceA} ${sentenceB} ${sentenceC}`,
    });

    expect(callIndex).toBe(2);
    // Frame 0: 300 samples of 1111 + 180 zero-padded tail samples (total 480).
    expect(capturedFrames[0]!.samplesPerChannel).toBe(480);
    expect(capturedFrames[0]!.data[0]).toBe(1111);
    expect(capturedFrames[0]!.data[299]).toBe(1111);
    expect(capturedFrames[0]!.data[300]).toBe(0);
    // Frames 1..18: 18 silent 20 ms frames = 360 ms inter-sentence pause.
    const pauseFrames = capturedFrames.slice(1, 19);
    expect(pauseFrames).toHaveLength(18);
    for (const frame of pauseFrames) {
      expect(frame.samplesPerChannel).toBe(480);
      expect(frame.data.every((sample) => sample === 0)).toBe(true);
    }
    // Frame 19: final segment's 300 samples of 2222 with no extra trailing silence.
    expect(capturedFrames).toHaveLength(20);
    expect(capturedFrames[19]!.samplesPerChannel).toBe(300);
    expect(capturedFrames[19]!.data[0]).toBe(2222);
  });

  it("plays at most 500 ms of a long silence the model generated mid-segment", async () => {
    const capturedFrames: AudioFrame[] = [];
    const sink: DictationTtsAudioSink = {
      queuedDuration: 0,
      captureFrame: vi.fn(async (frame: AudioFrame) => {
        capturedFrames.push(frame);
      }),
      waitForPlayout: vi.fn(async () => undefined),
      clearQueue: vi.fn(),
      close: vi.fn(async () => undefined),
    };
    // 100 ms speech, 2 s silence, 100 ms speech, delivered in odd-sized pieces.
    const pcm = new Int16Array(2_400 + 48_000 + 2_400);
    pcm.fill(3_000, 0, 2_400);
    pcm.fill(3_000, 50_400);
    const synthesizeStream = vi.fn(async function* () {
      for (let offset = 0; offset < pcm.length; offset += 1_234)
        yield {
          pcm: pcm.slice(offset, offset + 1_234),
          sampleRate: 24_000,
        };
    });
    const controller = new DictationTtsController({
      synthesize: vi.fn(async () => ({
        pcm: new Int16Array(480),
        sampleRate: 24_000,
      })),
      synthesizeStream,
      publishTrack: async () => sink,
    });

    await controller.speak({ messageId: "msg_long_gap", text: "Short reply." });

    const played = capturedFrames.flatMap((frame) => [...frame.data]);
    expect(played).toHaveLength(2_400 + 12_000 + 2_400);
    expect(played.slice(0, 2_400).every((sample) => sample === 3_000)).toBe(
      true,
    );
    expect(played.slice(2_400, 14_400).every((sample) => sample === 0)).toBe(
      true,
    );
    // Resumed speech fades in smoothly over 5 ms (120 samples) after digital silence.
    expect(played[14_400]).toBe(0);
    expect(played[14_460]).toBeGreaterThan(1_000);
    expect(played[14_460]).toBeLessThan(2_000);
    expect(played.slice(14_520).every((sample) => sample === 3_000)).toBe(true);
  });

  it("deducts trailing segment silence from inter-segment pause and packs MOSS sentences", async () => {
    const capturedFrames: AudioFrame[] = [];
    const sink: DictationTtsAudioSink = {
      queuedDuration: 0,
      captureFrame: vi.fn(async (frame: AudioFrame) => {
        capturedFrames.push(frame);
      }),
      waitForPlayout: vi.fn(async () => undefined),
      clearQueue: vi.fn(),
      close: vi.fn(async () => undefined),
    };

    const spokenSegments: string[] = [];
    const seenContextIds: Array<string | undefined> = [];
    const synthesizeStream = vi.fn(async function* (input: {
      text: string;
      contextId?: string;
      speed?: number;
    }) {
      spokenSegments.push(input.text);
      seenContextIds.push(input.contextId);
      // 100 ms voiced + 200 ms trailing silence -> only 160 ms (8 frames) pause should be added.
      const pcm = new Int16Array(2_400 + 4_800);
      pcm.fill(2_000, 0, 2_400);
      yield { pcm, sampleRate: 24_000 };
    });

    const controller = new DictationTtsController({
      synthesize: vi.fn(async () => ({
        pcm: new Int16Array(480),
        sampleRate: 24_000,
      })),
      synthesizeStream,
      publishTrack: async () => sink,
      voiceSessionId: "vs_dict_moss",
    });

    const longMossReply =
      "First sentence opens naturally. Second sentence stays merged in the same MOSS stream. Third sentence keeps going cleanly without switching prosody. Fourth sentence adds enough length so the reply crosses the three-hundred-sixty-weight single-stream budget cleanly and spills into segment two without cutting short clauses. Fifth sentence finishes the reply cleanly.";
    await controller.speak({
      messageId: "msg_moss_pack_pause",
      modelId: "moss-tts-nano-100m",
      text: longMossReply,
    });

    // Five sentences pack into 2 continuous MOSS streams instead of 4-5 separate ones,
    // sharing one per-reply contextId so segment two continues segment one's prosody.
    expect(spokenSegments).toHaveLength(2);
    expect(synthesizeStream.mock.calls.map(([input]) => input.speed)).toEqual([
      1.05, 1.05,
    ]);
    expect(seenContextIds[0]).toBeTruthy();
    expect(seenContextIds[1]).toBe(seenContextIds[0]);
    // Segment 0: 100 ms leading cold-start pad (5 frames) + 300 ms (15 frames:
    // 5 voiced + 10 quiet) + 160 ms deducted pause (8 frames) + Segment 1:
    // 300 ms (15 frames) = 43 total 20 ms frames.
    expect(capturedFrames).toHaveLength(43);
    expect(
      capturedFrames
        .slice(10, 28)
        .every((frame) => frame.data.every((sample) => sample === 0)),
    ).toBe(true);
    expect(capturedFrames[28]!.data.some((sample) => sample !== 0)).toBe(true);

    // A second MOSS reply gets a distinct contextId, while non-MOSS omits it.
    await controller.speak({
      messageId: "msg_moss_second",
      modelId: "moss-tts-nano-100m",
      text: "Next reply starts a fresh MOSS context.",
    });
    expect(seenContextIds[2]).toBeTruthy();
    expect(seenContextIds[2]).not.toBe(seenContextIds[0]);

    await controller.speak({
      messageId: "msg_kokoro",
      modelId: "kokoro-v1.0-int8",
      text: "Kokoro does not use autoregressive continuation context.",
    });
    expect(seenContextIds[3]).toBeUndefined();
  });

  it("preserves the MOSS default speed, sentence pause and context on WAV fallback", async () => {
    const sink: DictationTtsAudioSink = {
      queuedDuration: 0,
      captureFrame: vi.fn(async (_frame: AudioFrame) => undefined),
      waitForPlayout: vi.fn(async () => undefined),
      clearQueue: vi.fn(),
      close: vi.fn(async () => undefined),
    };
    const seenContexts: Array<string | undefined> = [];
    const synthesize = vi.fn(
      async (input: { contextId?: string; speed?: number }) => {
        seenContexts.push(input.contextId);
        return { pcm: new Int16Array(480).fill(1_500), sampleRate: 24_000 };
      },
    );
    const synthesizeStream = vi.fn(() => ({
      async *[Symbol.asyncIterator]() {
        if (seenContexts.length < 0) {
          yield { pcm: new Int16Array(0), sampleRate: 24_000 };
        }
        throw new VoiceFailure("local_tts_http_501", "stream unsupported");
      },
    }));

    const controller = new DictationTtsController({
      synthesize,
      synthesizeStream,
      publishTrack: async () => sink,
      voiceSessionId: "vs_dict_wav_ctx",
    });

    await controller.speak({
      messageId: "msg_moss_wav_ctx",
      speed: 1,
      modelId: "moss-tts-nano-100m",
      text: "First sentence fills the opening chunk cleanly. Second sentence pushes the reply past the first-chunk WAV budget so batch synthesis emits a second chunk.",
    });

    expect(synthesize.mock.calls.map(([input]) => input.speed)).toEqual([
      1.05, 1.05,
    ]);
    // The two voiced frames surround exactly 360 ms of silence at 20 ms per frame.
    const frames = vi.mocked(sink.captureFrame).mock.calls;
    const voiced = frames.flatMap(([frame], index) =>
      frame.data.some((sample) => sample !== 0) ? [index] : [],
    );
    expect(voiced).toEqual([5, 24]);
    expect(seenContexts[0]).toBeTruthy();
    expect(seenContexts.every((ctx) => ctx === seenContexts[0])).toBe(true);
  });

  it("softens exclamation marks and drawl tildes for MOSS while preserving numeric ranges, ellipses, and questions", async () => {
    expect(
      softenAutoregressiveTtsPunctuation(
        "Good morning. I didn't quite catch the last part \u2014 did you need something with Mark?",
      ),
    ).toBe(
      "Good morning. I didn't quite catch the last part. did you need something with Mark?",
    );
    expect(
      softenAutoregressiveTtsPunctuation(
        "Allow 3\u20135 minutes \u2013 or check again -- soon.",
      ),
    ).toBe("Allow 3\u20135 minutes. or check again. soon.");
    expect(
      softenAutoregressiveTtsPunctuation(
        "\u3053\u3093\u306b\u3061\u306f\u2014\u2014\u660e\u65e5\u306d",
      ),
    ).toBe("\u3053\u3093\u306b\u3061\u306f\u3002\u660e\u65e5\u306d");
    expect(
      softenAutoregressiveTtsPunctuation(
        "Great! Really?! Wait... 3~5 items~ okay~~",
      ),
    ).toBe("Great. Really? Wait... 3~5 items, okay");
    expect(
      softenAutoregressiveTtsPunctuation(
        "\u3053\u3093\u306b\u3061\u306f\uff01\u672c\u5f53\uff1f\uff01\u306f\u3044\uff5e\u660e\u65e5\u306d\uff5e",
      ),
    ).toBe(
      "\u3053\u3093\u306b\u3061\u306f\u3002\u672c\u5f53\uff1f\u306f\u3044\uff0c\u660e\u65e5\u306d",
    );

    const sink: DictationTtsAudioSink = {
      queuedDuration: 0,
      captureFrame: vi.fn(async () => undefined),
      waitForPlayout: vi.fn(async () => undefined),
      clearQueue: vi.fn(),
      close: vi.fn(async () => undefined),
    };
    const mossTexts: string[] = [];
    const kokoroTexts: string[] = [];
    const controller = new DictationTtsController({
      synthesize: vi.fn(async () => ({
        pcm: new Int16Array(480),
        sampleRate: 24_000,
      })),
      synthesizeStream: vi.fn((input: { modelId?: string; text: string }) => {
        if (input.modelId === "moss-tts-nano-100m") {
          mossTexts.push(input.text);
        } else {
          kokoroTexts.push(input.text);
        }
        return {
          async *[Symbol.asyncIterator]() {
            yield { pcm: new Int16Array(480).fill(1_500), sampleRate: 24_000 };
          },
        };
      }),
      publishTrack: async () => sink,
      voiceSessionId: "vs_dict_soften",
    });

    await controller.speak({
      messageId: "msg_moss_soften",
      modelId: "moss-tts-nano-100m",
      text: "Ready! Wait for 3~5 minutes~",
    });
    await controller.speak({
      messageId: "msg_kokoro_exact",
      modelId: "kokoro-v1.0-int8",
      text: "Ready! Wait for 3~5 minutes~",
    });

    expect(mossTexts).toEqual(["Ready. Wait for 3~5 minutes"]);
    expect(kokoroTexts).toEqual(["Ready! Wait for 3~5 minutes~"]);
  });
});

describe("DictationBargeInGate", () => {
  function makeStubDetector(
    script: (frameIndex: number) => SpeechActivity[],
  ): SpeechActivityDetector {
    let idx = 0;
    return {
      pushPCM: async () => script(idx++),
      close: vi.fn(),
    };
  }

  it("passes frames directly when idle, rejects quiet echo during playback, and flushes 440 ms pre-roll on foreground barge-in", async () => {
    let playing = false;
    let bargeInCount = 0;
    let sampleCursor = 0;

    // Script:
    // frames 0..3 (idle): user calibrates at -20 dBFS
    // frames 4..7 (idle quiet): completes track calibration
    // frames 8..13 (playing): quiet speaker echo at -38 dBFS (18 dB below user -> rejected!)
    // frames 14..23 (playing): foreground user speech at -21 dBFS (within 12 dB -> triggers barge-in!)
    const detector = makeStubDetector((frameIdx) => {
      sampleCursor += 512;
      if (frameIdx <= 3) {
        return [
          {
            throughSample: sampleCursor,
            speech: true,
            levelDb: -20,
            probability: 0.9,
          },
        ];
      }
      if (frameIdx <= 7) {
        return [
          {
            throughSample: sampleCursor,
            speech: false,
            levelDb: -60,
            probability: 0.05,
          },
        ];
      }
      if (frameIdx <= 13) {
        return [
          {
            throughSample: sampleCursor,
            speech: true,
            levelDb: -38,
            probability: 0.75,
          },
        ];
      }
      return [
        {
          throughSample: sampleCursor,
          speech: true,
          levelDb: -21,
          probability: 0.85,
        },
      ];
    });

    const gate = new DictationBargeInGate({
      detector,
      isPlaybackActive: () => playing,
      onBargeIn: () => {
        bargeInCount += 1;
        playing = false;
      },
    });

    const makeFrame = (marker: number) => new Int16Array(512).fill(marker);

    // Calibrate during idle listening: frames pass through unchanged.
    for (let i = 0; i <= 7; i += 1) {
      const out = await gate.processFrame(makeFrame(100 + i));
      expect(out).toHaveLength(1);
      expect(out[0]![0]).toBe(100 + i);
    }

    // Start TTS playback: echo frames must be silenced and never trigger barge-in.
    playing = true;
    for (let i = 8; i <= 13; i += 1) {
      const out = await gate.processFrame(makeFrame(200 + i));
      for (const chunk of out) {
        expect(chunk[0]).toBe(0);
      }
    }
    expect(bargeInCount).toBe(0);

    // Foreground user speaks over playback: should trigger barge-in and flush
    // the buffered pre-roll frames (non-zero markers 314..) into ASR!
    const flushedMarkers: number[] = [];
    let totalInSamples = 0;
    let totalOutSamples = 0;
    for (let i = 14; i <= 23; i += 1) {
      const input = makeFrame(300 + i);
      totalInSamples += input.length;
      const out = await gate.processFrame(input);
      for (const chunk of out) {
        totalOutSamples += chunk.length;
        if (chunk[0] !== 0) flushedMarkers.push(chunk[0]!);
      }
    }
    const trailing = gate.drainTrailing();
    for (const chunk of trailing) totalOutSamples += chunk.length;

    expect(bargeInCount).toBe(1);
    expect(playing).toBe(false);
    // Exact 1:1 sample preservation across gating + pre-roll flush.
    expect(totalOutSamples).toBe(totalInSamples);
    // Opening syllable (marker 314) was preserved via pre-roll and never clipped!
    expect(flushedMarkers[0]).toBe(314);
    expect(flushedMarkers[flushedMarkers.length - 1]).toBe(323);
  });

  it("recovers from loud speaker echo via two-stage pause + echo-RTT guard without canceling TTS or leaking echo to ASR", async () => {
    let playing = false;
    let paused = false;
    let pauseCount = 0;
    let resumeCount = 0;
    let bargeInCount = 0;
    let sampleCursor = 0;

    // Script:
    // frames 0..3: user calibrates at -20 dBFS
    // frames 4..7: quiet completes calibration
    // frames 8..17: loud speaker echo (-21 dBFS, prob 0.92) leaks past AEC until playback pauses!
    //   Once paused, speaker echo dies out after 2 in-flight frames (frames 15..16),
    //   then frames 17..35 are quiet -> must RESUME playback, never cancel, and emit ONLY silence!
    let pausedAtFrame: number | undefined;
    const detector = makeStubDetector((frameIdx) => {
      sampleCursor += 512;
      if (frameIdx <= 3) {
        return [
          {
            throughSample: sampleCursor,
            speech: true,
            levelDb: -20,
            probability: 0.9,
          },
        ];
      }
      if (frameIdx <= 7) {
        return [
          {
            throughSample: sampleCursor,
            speech: false,
            levelDb: -60,
            probability: 0.05,
          },
        ];
      }
      // Once paused, residual in-flight speaker echo persists for 2 windows then goes silent.
      if (pausedAtFrame !== undefined && frameIdx >= pausedAtFrame + 2) {
        return [
          {
            throughSample: sampleCursor,
            speech: false,
            levelDb: -58,
            probability: 0.04,
          },
        ];
      }
      return [
        {
          throughSample: sampleCursor,
          speech: true,
          levelDb: -21,
          probability: 0.92,
        },
      ];
    });

    let currentFrameIdx = 0;
    const gate = new DictationBargeInGate({
      detector,
      isPlaybackActive: () => playing,
      onPause: () => {
        pauseCount += 1;
        paused = true;
        pausedAtFrame = currentFrameIdx;
        return true;
      },
      onResume: () => {
        resumeCount += 1;
        paused = false;
      },
      onBargeIn: () => {
        bargeInCount += 1;
        playing = false;
      },
    });

    const makeFrame = (marker: number) => new Int16Array(512).fill(marker);

    for (let i = 0; i <= 7; i += 1) {
      currentFrameIdx = i;
      await gate.processFrame(makeFrame(100 + i));
    }

    playing = true;
    let totalInSamples = 0;
    let totalOutSamples = 0;
    let nonZeroLeaked = 0;
    for (let i = 8; i <= 35; i += 1) {
      currentFrameIdx = i;
      const input = makeFrame(200 + i);
      totalInSamples += input.length;
      const out = await gate.processFrame(input);
      for (const chunk of out) {
        totalOutSamples += chunk.length;
        if (chunk[0] !== 0) nonZeroLeaked += 1;
      }
    }
    for (const chunk of gate.drainTrailing()) totalOutSamples += chunk.length;

    expect(pauseCount).toBe(1);
    expect(resumeCount).toBe(1);
    expect(bargeInCount).toBe(0);
    expect(playing).toBe(true);
    expect(paused).toBe(false);
    expect(nonZeroLeaked).toBe(0);
    expect(totalOutSamples).toBe(totalInSamples);
  });

  it("confirms real user speech past the echo guard and preserves opening words in the 800 ms pre-roll", async () => {
    let playing = false;
    let pauseCount = 0;
    let resumeCount = 0;
    let bargeInCount = 0;
    let sampleCursor = 0;

    const detector = makeStubDetector((frameIdx) => {
      sampleCursor += 512;
      if (frameIdx <= 3) {
        return [
          {
            throughSample: sampleCursor,
            speech: true,
            levelDb: -20,
            probability: 0.9,
          },
        ];
      }
      if (frameIdx <= 7) {
        return [
          {
            throughSample: sampleCursor,
            speech: false,
            levelDb: -60,
            probability: 0.05,
          },
        ];
      }
      // Real user keeps speaking continuously past pause + 256 ms echo guard + 96 ms confirm.
      return [
        {
          throughSample: sampleCursor,
          speech: true,
          levelDb: -21,
          probability: 0.9,
        },
      ];
    });

    const gate = new DictationBargeInGate({
      detector,
      isPlaybackActive: () => playing,
      onPause: () => {
        pauseCount += 1;
        return true;
      },
      onResume: () => {
        resumeCount += 1;
      },
      onBargeIn: () => {
        bargeInCount += 1;
        playing = false;
      },
    });

    const makeFrame = (marker: number) => new Int16Array(512).fill(marker);

    for (let i = 0; i <= 7; i += 1) {
      await gate.processFrame(makeFrame(100 + i));
    }

    playing = true;
    const flushedMarkers: number[] = [];
    let totalInSamples = 0;
    let totalOutSamples = 0;
    for (let i = 8; i <= 30; i += 1) {
      const input = makeFrame(300 + i);
      totalInSamples += input.length;
      const out = await gate.processFrame(input);
      for (const chunk of out) {
        totalOutSamples += chunk.length;
        if (chunk[0] !== 0) flushedMarkers.push(chunk[0]!);
      }
    }
    for (const chunk of gate.drainTrailing()) totalOutSamples += chunk.length;

    expect(pauseCount).toBe(1);
    expect(resumeCount).toBe(0);
    expect(bargeInCount).toBe(1);
    expect(playing).toBe(false);
    expect(totalOutSamples).toBe(totalInSamples);
    // Opening frame (308) survived the entire pause + echo guard + confirm window!
    expect(flushedMarkers[0]).toBe(308);
    expect(flushedMarkers[flushedMarkers.length - 1]).toBe(330);
  });

  it("rejects quiet echo when playback starts before the user has calibrated the mic", async () => {
    let bargeInCount = 0;
    let sampleCursor = 0;
    const detector = makeStubDetector(() => {
      sampleCursor += 512;
      return [
        {
          throughSample: sampleCursor,
          speech: true,
          levelDb: -40,
          probability: 0.9,
        },
      ];
    });

    const gate = new DictationBargeInGate({
      detector,
      isPlaybackActive: () => true,
      onBargeIn: () => {
        bargeInCount += 1;
      },
    });

    for (let i = 0; i < 16; i += 1) {
      const out = await gate.processFrame(new Int16Array(512).fill(50 + i));
      for (const chunk of out) {
        expect(chunk[0]).toBe(0);
      }
    }
    expect(bargeInCount).toBe(0);
  });

  it("pauses and resumes DictationTtsController without aborting synthesis or losing unheard frames", async () => {
    const capturedMarkers: number[] = [];
    let queuedDuration = 0;
    let resolvePlayout!: () => void;
    let playoutWaitCount = 0;
    const sink: DictationTtsAudioSink = {
      get queuedDuration() {
        return queuedDuration;
      },
      captureFrame: vi.fn(async (frame: AudioFrame) => {
        capturedMarkers.push(frame.data[0]!);
        // rtc-node reports queued playout in milliseconds.
        queuedDuration += 20;
      }),
      waitForPlayout: vi.fn(async () => {
        playoutWaitCount += 1;
        if (playoutWaitCount === 1) {
          await new Promise<void>((resolve) => {
            resolvePlayout = resolve;
          });
        }
        queuedDuration = 0;
      }),
      clearQueue: vi.fn(() => {
        queuedDuration = 0;
        resolvePlayout?.();
      }),
      close: vi.fn(async () => undefined),
    };

    let streamAborted = false;
    let releaseSynth!: () => void;
    const synthGate = new Promise<void>((resolve) => {
      releaseSynth = resolve;
    });

    const controller = new DictationTtsController({
      synthesize: vi.fn(async () => ({
        pcm: new Int16Array(480),
        sampleRate: 24_000,
      })),
      synthesizeStream: vi.fn(async function* ({
        signal,
      }: {
        readonly signal: AbortSignal;
      }) {
        signal.addEventListener("abort", () => {
          streamAborted = true;
        });
        await synthGate;
        yield { pcm: new Int16Array(480).fill(101), sampleRate: 24_000 };
        yield { pcm: new Int16Array(480).fill(202), sampleRate: 24_000 };
        yield { pcm: new Int16Array(480).fill(303), sampleRate: 24_000 };
      }),
      publishTrack: async () => sink,
    });

    const speakTask = controller.speak({
      messageId: "msg_pause_resume",
      text: "Hello pause and resume.",
    });

    // While still synthesizing chunk 0 before any audio is emitted, isAudioActive is false.
    expect(controller.isPlaying).toBe(true);
    expect(controller.isAudioActive).toBe(false);
    expect(controller.pause()).toBe(false);

    releaseSynth();
    // Wait until all 3 frames are queued and waitForPlayout is active.
    for (let i = 0; i < 20 && playoutWaitCount === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(controller.isAudioActive).toBe(true);
    expect(capturedMarkers).toEqual([101, 202, 303]);

    // Pause while 40 ms (2 frames: 202, 303) remain unheard in AudioSource.
    queuedDuration = 40;
    expect(controller.pause()).toBe(true);
    expect(controller.isPaused).toBe(true);
    expect(controller.isAudioActive).toBe(true);

    // Resume: must replay frames 202 and 303 cleanly and never abort synthesis.
    controller.resume();
    await speakTask;
    expect(streamAborted).toBe(false);
    expect(controller.isPaused).toBe(false);
    expect(controller.isAudioActive).toBe(false);
    expect(capturedMarkers).toEqual([101, 202, 303, 202, 303]);
  });

  it("replays unheard frames before a frame produced while the reply was paused", async () => {
    const capturedMarkers: number[] = [];
    let queuedDuration = 0;
    const sink: DictationTtsAudioSink = {
      get queuedDuration() {
        return queuedDuration;
      },
      captureFrame: vi.fn(async (frame: AudioFrame) => {
        capturedMarkers.push(frame.data[0]!);
        queuedDuration += 20;
      }),
      waitForPlayout: vi.fn(async () => {
        queuedDuration = 0;
      }),
      clearQueue: vi.fn(() => {
        queuedDuration = 0;
      }),
      close: vi.fn(async () => undefined),
    };
    let releaseSecondFrame!: () => void;
    const secondFrameGate = new Promise<void>((resolve) => {
      releaseSecondFrame = resolve;
    });

    const controller = new DictationTtsController({
      synthesize: vi.fn(async () => ({
        pcm: new Int16Array(480),
        sampleRate: 24_000,
      })),
      synthesizeStream: vi.fn(async function* () {
        yield { pcm: new Int16Array(480).fill(101), sampleRate: 24_000 };
        await secondFrameGate;
        yield { pcm: new Int16Array(480).fill(202), sampleRate: 24_000 };
      }),
      publishTrack: async () => sink,
    });

    const speakTask = controller.speak({
      messageId: "msg_pause_while_waiting",
      text: "Hello pause while waiting.",
    });
    for (let i = 0; i < 20 && capturedMarkers.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(capturedMarkers).toEqual([101]);

    // The consumer is waiting for the next frame when the pause lands, with
    // frame 101 still unheard in the track.
    expect(controller.pause()).toBe(true);
    releaseSecondFrame();
    await new Promise((r) => setTimeout(r, 10));
    expect(capturedMarkers).toEqual([101]);

    controller.resume();
    await speakTask;
    expect(capturedMarkers).toEqual([101, 101, 202]);
  });

  it("observes a failed track publish before the first audio without an unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const failingPublish = async (): Promise<DictationTtsAudioSink> => {
        throw new Error("publish failed");
      };
      const streaming = new DictationTtsController({
        synthesize: vi.fn(async () => ({
          pcm: new Int16Array(480),
          sampleRate: 24_000,
        })),
        synthesizeStream: vi.fn(async function* () {
          await new Promise((r) => setTimeout(r, 20));
          yield { pcm: new Int16Array(480).fill(1), sampleRate: 24_000 };
        }),
        publishTrack: failingPublish,
      });
      await streaming.speak({ messageId: "msg_stream", text: "Hello there." });

      const batch = new DictationTtsController({
        synthesize: vi.fn(async () => {
          await new Promise((r) => setTimeout(r, 20));
          throw new Error("synthesis failed");
        }),
        publishTrack: failingPublish,
      });
      await batch.speak({ messageId: "msg_batch", text: "Hello there." });
      await new Promise((r) => setTimeout(r, 40));

      expect(unhandled).toEqual([]);
      expect(streaming.isPlaying).toBe(false);
      expect(batch.isPlaying).toBe(false);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("never lets a preempted reply clear the superseding reply's queued audio", async () => {
    let releaseFirstCapture!: () => void;
    let firstCaptureEntered!: () => void;
    let releaseSecondPlayout!: () => void;
    let secondPlayoutEntered!: () => void;
    const firstCaptureStarted = new Promise<void>((resolve) => {
      firstCaptureEntered = resolve;
    });
    const firstCaptureGate = new Promise<void>((resolve) => {
      releaseFirstCapture = resolve;
    });
    const secondPlayoutStarted = new Promise<void>((resolve) => {
      secondPlayoutEntered = resolve;
    });
    const secondPlayoutGate = new Promise<void>((resolve) => {
      releaseSecondPlayout = resolve;
    });
    let captureCalls = 0;
    let clearQueueCalls = 0;

    const controller = new DictationTtsController({
      synthesize: vi.fn(async () => ({
        pcm: new Int16Array(480).fill(1),
        sampleRate: 24_000,
      })),
      synthesizeStream: vi.fn(async function* (input) {
        const value = input.text.includes("First") ? 1 : 2;
        yield { pcm: new Int16Array(480).fill(value), sampleRate: 24_000 };
      }),
      publishTrack: async () => ({
        queuedDuration: 0,
        captureFrame: async () => {
          captureCalls += 1;
          if (captureCalls === 1) {
            firstCaptureEntered();
            await firstCaptureGate;
          }
        },
        waitForPlayout: async () => {
          secondPlayoutEntered();
          await secondPlayoutGate;
        },
        clearQueue: () => {
          clearQueueCalls += 1;
        },
        close: async () => undefined,
      }),
    });

    const first = controller.speak({
      messageId: "msg_1",
      text: "First reply.",
    });
    await firstCaptureStarted;

    // Preempting reply #1 clears the sink once synchronously, then queues reply #2.
    const second = controller.speak({
      messageId: "msg_2",
      text: "Second reply.",
    });
    await secondPlayoutStarted;
    expect(clearQueueCalls).toBe(1);

    // Waking superseded reply #1 while reply #2 is playing must not clear the sink.
    releaseFirstCapture();
    await first;
    expect(clearQueueCalls).toBe(1);

    releaseSecondPlayout();
    await second;
    await controller.close();
  });

  it("waits for superseded speak tasks before closing the sink in close()", async () => {
    let releaseFirstCapture!: () => void;
    let firstCaptureEntered!: () => void;
    const firstCaptureStarted = new Promise<void>((resolve) => {
      firstCaptureEntered = resolve;
    });
    const firstCaptureGate = new Promise<void>((resolve) => {
      releaseFirstCapture = resolve;
    });
    let captureCalls = 0;
    let clearQueueCalls = 0;
    let sinkClosed = false;
    let firstTaskSettled = false;

    const controller = new DictationTtsController({
      synthesize: vi.fn(async () => ({
        pcm: new Int16Array(480).fill(1),
        sampleRate: 24_000,
      })),
      synthesizeStream: vi.fn(async function* (input) {
        const value = input.text.includes("First") ? 1 : 2;
        yield { pcm: new Int16Array(480).fill(value), sampleRate: 24_000 };
      }),
      publishTrack: async () => ({
        queuedDuration: 0,
        captureFrame: async () => {
          captureCalls += 1;
          if (captureCalls === 1) {
            firstCaptureEntered();
            await firstCaptureGate;
          }
        },
        waitForPlayout: async () => undefined,
        clearQueue: () => {
          clearQueueCalls += 1;
        },
        close: async () => {
          sinkClosed = true;
        },
      }),
    });

    const first = controller
      .speak({ messageId: "msg_1", text: "First reply." })
      .then(() => {
        firstTaskSettled = true;
      });
    await firstCaptureStarted;

    const second = controller.speak({
      messageId: "msg_2",
      text: "Second reply.",
    });
    await second;

    const closePromise = controller.close();
    await new Promise((r) => setTimeout(r, 20));
    expect(sinkClosed).toBe(false);

    releaseFirstCapture();
    await Promise.all([first, closePromise]);
    expect(firstTaskSettled).toBe(true);
    expect(sinkClosed).toBe(true);
    expect(clearQueueCalls).toBe(2);
  });

  it("still flushes a late in-flight captureFrame when canceled with no superseding reply", async () => {
    let releaseCapture!: () => void;
    let captureEntered!: () => void;
    const captureStarted = new Promise<void>((resolve) => {
      captureEntered = resolve;
    });
    const captureGate = new Promise<void>((resolve) => {
      releaseCapture = resolve;
    });
    let clearQueueCalls = 0;

    const controller = new DictationTtsController({
      synthesize: vi.fn(async () => ({
        pcm: new Int16Array(480).fill(1),
        sampleRate: 24_000,
      })),
      synthesizeStream: vi.fn(async function* () {
        yield { pcm: new Int16Array(480).fill(1), sampleRate: 24_000 };
      }),
      publishTrack: async () => ({
        queuedDuration: 0,
        captureFrame: async () => {
          captureEntered();
          await captureGate;
        },
        waitForPlayout: async () => undefined,
        clearQueue: () => {
          clearQueueCalls += 1;
        },
        close: async () => undefined,
      }),
    });

    const task = controller.speak({ messageId: "msg_1", text: "Hello." });
    await captureStarted;
    controller.cancel("barge_in");
    expect(clearQueueCalls).toBe(1);

    releaseCapture();
    await task;
    expect(clearQueueCalls).toBe(2);
    await controller.close();
  });
});
