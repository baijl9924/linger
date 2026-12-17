import { EventEmitter } from "node:events";
import type { JobContext } from "@livekit/agents";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ASREvent, ASRProvider, ASRStream } from "./asr.js";
import { CascadedLiveSession } from "./cascaded-live.js";
import type { CascadedLlmTurnInput } from "./cascaded-llm.js";
import { TeamHubVoiceRuntimeError } from "./live-client.js";
import type { SpeechActivityDetector } from "./voice-activity.js";

const rtc = vi.hoisted(() => {
  class Track {
    sid = "TR-live";
    controller!: ReadableStreamDefaultController<unknown>;
    stream = new ReadableStream({
      start: (controller) => {
        this.controller = controller;
      },
    });
    frame(value: number) {
      this.controller.enqueue({
        data: new Int16Array(320).fill(value),
        samplesPerChannel: 320,
        sampleRate: 16_000,
      });
    }
    rawFrame(data: Int16Array, sampleRate = 24_000) {
      this.controller.enqueue({
        data,
        samplesPerChannel: data.length,
        sampleRate,
      });
    }
    closeAudioStreams() {}
  }
  class AudioSource {
    static last: AudioSource;
    frames: Int16Array[] = [];
    clears = 0;
    private queuedMs = 0;
    private drained: Array<() => void> = [];
    /** While held, captureFrame waits, so audio stays in the worker's queue. */
    private hold?: Promise<void>;
    private release?: () => void;
    queueFrames = false;
    get queued() {
      return this.queuedMs;
    }
    set queued(value: number) {
      this.queuedMs = value;
      if (value === 0) for (const resolve of this.drained.splice(0)) resolve();
    }
    constructor() {
      AudioSource.last = this;
    }
    get queuedDuration() {
      return this.queued;
    }
    holdFrames() {
      this.hold = new Promise((resolve) => {
        this.release = resolve;
      });
    }
    releaseFrames() {
      this.release?.();
      this.hold = undefined;
    }
    async captureFrame(frame: { data: Int16Array }) {
      await this.hold;
      this.frames.push(frame.data);
      if (this.queueFrames) this.queued += frame.data.length / 24;
    }
    async waitForPlayout() {
      if (this.queued > 0)
        await new Promise<void>((resolve) => this.drained.push(resolve));
    }
    clearQueue() {
      this.clears++;
      this.queued = 0;
    }
    async close() {}
  }
  return { Track, AudioSource };
});

const logger = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock("@livekit/agents", () => ({
  AutoSubscribe: { AUDIO_ONLY: 1 },
  log: () => logger,
}));
vi.mock("@livekit/rtc-node", () => ({
  RemoteAudioTrack: rtc.Track,
  AudioSource: rtc.AudioSource,
  AudioStream: class {
    constructor(track: InstanceType<typeof rtc.Track>) {
      return track.stream;
    }
  },
  AudioFrame: class {
    constructor(readonly data: Int16Array) {}
  },
  LocalAudioTrack: {
    createAudioTrack: (name: string) => ({ name }),
  },
  TrackPublishOptions: class {
    constructor(readonly options: unknown) {}
  },
  RoomEvent: {
    TrackSubscribed: "subscribed",
    TrackUnsubscribed: "unsubscribed",
    TrackMuted: "muted",
    TrackUnmuted: "unmuted",
    DataReceived: "data",
    ParticipantDisconnected: "left",
    Disconnected: "disconnected",
  },
  TrackSource: { SOURCE_MICROPHONE: 1 },
}));

import {
  LiveSessionError,
  type LiveAudioFrameMeta,
  type LiveEvent,
  type LiveSession,
  type LiveSetup,
} from "./live-session.js";
import {
  afterCall,
  clientTools,
  createDetectorResampler,
  liveDataTopic,
  liveReplyEventId,
  liveTurnId,
  LiveVoiceWorker,
  pageActionTool,
  parseLiveClientEvent,
  runToolRound,
  withoutRepeat,
} from "./live-worker.js";

import { OpenAILiveSession } from "./openai-live.js";
import {
  audio,
  backend,
  begin,
  call,
  complete,
  heard,
  socket,
} from "../test/openai-socket.js";

vi.mock("ws", () => import("../test/openai-socket.js"));

const sessionId = "voice_session_test";
const publisher = { identity: `publisher-${sessionId}` };
const turnA = liveTurnId(sessionId, "item-a");
const turnB = liveTurnId(sessionId, "item-b");

class FakeSession {
  playbackBuffer?: { targetMs: number; maxWaitMs: number };
  private queue: LiveEvent[] = [];
  private waiters: Array<() => void> = [];
  private failure?: Error;
  private ended = false;
  audio: Int16Array[] = [];
  audioMetas: Array<LiveAudioFrameMeta | undefined> = [];
  appendAudio = (frame: Int16Array, meta?: LiveAudioFrameMeta) => {
    this.audio.push(frame);
    this.audioMetas.push(meta);
  };
  setPlaybackPositionReader =
    vi.fn<NonNullable<LiveSession["setPlaybackPositionReader"]>>();
  mute = vi.fn();
  unmute = vi.fn();
  closeTurn = vi.fn();
  cancel = vi.fn();
  respond = vi.fn();
  tell = vi.fn();
  repeatUpdate = vi.fn();
  abandon = vi.fn((code: string) =>
    this.fail(new LiveSessionError(code, true)),
  );
  note = vi.fn();
  sendToolResults = vi.fn();
  setSpeed = vi.fn((speed: number) => speed <= 1.5);
  close = vi.fn(async () => this.end());
  emit(...events: LiveEvent[]) {
    this.queue.push(...events);
    this.wake();
  }
  fail(error: Error) {
    this.failure = error;
    this.end();
  }
  private end() {
    this.ended = true;
    this.wake();
  }
  private wake() {
    for (const resolve of this.waiters.splice(0)) resolve();
  }
  async *events() {
    for (;;) {
      const event = this.queue.shift();
      if (event) {
        yield event;
        continue;
      }
      if (this.ended) break;
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    if (this.failure) throw this.failure;
  }
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  logger.info.mockClear();
  logger.warn.mockClear();
  logger.error.mockClear();
});

interface Task {
  task_id: string;
  goal: string;
  surface: "workspace" | "web" | "desktop" | "apps";
  started_in_this_call: boolean;
  state:
    | "pending"
    | "working"
    | "waiting_for_approval"
    | "reported"
    | "failed"
    | "canceled";
  replies: Array<{ message_id: string; text: string }>;
}

async function harness(
  options: {
    toolTimeoutMs?: number;
    replyRetryBudgetMs?: number;
    replyOrderHoldMs?: number;
    openDetector?: () => Promise<SpeechActivityDetector>;
    providerOpening?: Promise<void>;
    beforeReady?: (state: {
      track: InstanceType<typeof rtc.Track>;
      readyAttributes: () => unknown[];
    }) => Promise<void>;
    toolOutput?: (call: { name: string; arguments: string }) => string;
    updateGapMs?: number;
    userFirstMs?: number;
    tasksPollMs?: number;
    browserStepBudgetMs?: number;
    client?: "web" | "mobile";
    openSession?: (setup: LiveSetup) => Promise<LiveSession>;
  } = {},
) {
  const sessions: FakeSession[] = [];
  const setups: unknown[] = [];
  let tasks: Task[] = [];
  let alerts: Array<{ alert_id: string; text: string }> = [];
  let roomReports: Array<{
    message_id: string;
    handoff_id: string;
    state: "working" | "waiting_for_user" | "completed";
    room_id: string;
    room_name: string;
    text: string;
  }> = [];
  let hint: (() => void) | undefined;
  const client = {
    reportObservation: vi.fn(async (event: { event_id: string }) => ({
      event_id: event.event_id,
      status: "accepted" as const,
    })),
    getLiveContext: vi.fn(async () => ({
      room_id: "room",
      agent_name: "agent",
      instructions: "instructions",
      history: [
        { role: "user" as const, text: "earlier" },
        { role: "assistant" as const, text: "answer" },
      ],
      tools: [{ name: "start_task", description: "d", parameters: {} }],
      ...(options.client ? { client: options.client } : {}),
    })),
    reportLiveReply: vi.fn(async (reply: { event_id: string }) => ({
      event_id: reply.event_id,
      status: "accepted" as const,
    })),
    executeLiveToolCall: vi.fn(
      async (call: { call_id: string; name: string; arguments: string }) => ({
        call_id: call.call_id,
        output:
          options.toolOutput?.(call) ??
          (call.name === "page_action"
            ? '{"status":"admitted"}'
            : '{"result":"business"}'),
      }),
    ),
    listLiveTasks: vi.fn(async () => ({
      tasks,
      alerts,
      room_reports: roomReports,
    })),
    // The hint stream stays open; hint() is TeamHub's push of a change.
    watchLiveTasks: vi.fn(
      (_id: string, changed: () => void, signal: AbortSignal) => {
        hint = changed;
        return new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve()),
        );
      },
    ),
  };
  const published: Array<Record<string, unknown>> = [];
  const publishOptions: unknown[] = [];
  const localParticipant = {
    setAttributes: vi.fn<(attributes: Record<string, string>) => Promise<void>>(
      async () => undefined,
    ),
    publishTrack: vi.fn(async () => ({})),
    publishData: vi.fn(async (payload: Uint8Array, opts: unknown) => {
      published.push(JSON.parse(new TextDecoder().decode(payload)));
      publishOptions.push(opts);
    }),
  };
  const room = Object.assign(new EventEmitter(), {
    remoteParticipants: new Map(),
    localParticipant,
  });
  let shutdownCallback!: () => Promise<void>;
  const ctx = {
    room,
    job: {
      room: { name: `voice-${sessionId}` },
      metadata: JSON.stringify({
        voice_session_created_at: new Date(Date.now() - 1_000).toISOString(),
        voice_purpose: "chat_live",
      }),
    },
    connect: vi.fn(async () => undefined),
    addShutdownCallback: (callback: () => Promise<void>) => {
      shutdownCallback = callback;
    },
    shutdown: vi.fn(),
  } as unknown as JobContext;
  const worker = new LiveVoiceWorker(
    client,
    async (setup) => {
      const resolvedSetup = await setup;
      setups.push(resolvedSetup);
      if (options.openSession) {
        await options.providerOpening;
        return options.openSession(resolvedSetup);
      }
      const session = new FakeSession();
      sessions.push(session);
      await options.providerOpening;
      return session;
    },
    {
      toolTimeoutMs: options.toolTimeoutMs ?? 2_000,
      replyRetryBudgetMs: options.replyRetryBudgetMs ?? 5_000,
      replyOrderHoldMs: options.replyOrderHoldMs,
      reconnectDelayMs: () => 0,
      tasksPollMs: options.tasksPollMs ?? 10,
      browserStepBudgetMs: options.browserStepBudgetMs,
      updateStartTimeoutMs: 200,
      updateGapMs: options.updateGapMs ?? 0,
      userFirstMs: options.userFirstMs ?? 0,
      openDetector:
        options.openDetector ??
        (async () => {
          let through = 0;
          return {
            async pushPCM(frame: Int16Array) {
              through += 512;
              const marker = frame[Math.floor(frame.length / 2)]!;
              // Speech markers cover the user, a distant voice and a borderline onset.
              return [
                {
                  throughSample: through,
                  speech: [1, 3, 4, 5, 6, 7, 8].includes(marker),
                  levelDb:
                    (
                      {
                        3: -35,
                        4: -29,
                        5: -34,
                        6: -60,
                        7: -45,
                        8: -52,
                      } as Record<number, number>
                    )[marker] ?? -20,
                },
              ];
            },
            close: () => undefined,
          };
        }),
    },
  );
  const running = worker.run(ctx);
  const track = new rtc.Track();
  room.emit(
    "subscribed",
    track,
    { source: 1 },
    { ...publisher, attributes: { "linger.voice_generation": "1" } },
  );
  await options.beforeReady?.({
    track,
    readyAttributes: () =>
      localParticipant.setAttributes.mock.calls.map((call) => call[0]),
  });
  await running;
  const send = (event: Record<string, unknown>, from = publisher) =>
    room.emit(
      "data",
      new TextEncoder().encode(JSON.stringify(event)),
      from,
      0,
      liveDataTopic,
    );
  const ofType = (type: string) =>
    published.filter((event) => event.type === type);
  return {
    sessions,
    session: () => sessions.at(-1)!,
    setups,
    client,
    room,
    ctx,
    track,
    source: () => rtc.AudioSource.last,
    published,
    publishOptions,
    localParticipant,
    ofType,
    send,
    setTasks: (next: Task[]) => {
      tasks = next;
    },
    setRoomReports: (next: typeof roomReports) => {
      roomReports = next;
    },
    setAlerts: (next: typeof alerts) => {
      alerts = next;
    },
    hint: () => hint?.(),
    shutdown: () => shutdownCallback(),
  };
}

type Test = Awaited<ReturnType<typeof harness>>;

const pcm = (samples: number, value = 3000) =>
  new Int16Array(samples).fill(value);
const silence = (samples: number) => new Int16Array(samples);

/** A finished user turn whose reply started with text and 40 ms of audio. */
async function answeredTurn(test: Test, text = "reply ") {
  test
    .session()
    .emit(
      { type: "transcript_completed", itemId: "item-a", text: "question" },
      { type: "response_started" },
      { type: "text_delta", text, update: false },
      { type: "audio_started", update: false },
      { type: "audio_delta", pcm: pcm(960) },
    );
  await vi.waitFor(() => expect(test.ofType("reply_delta")).toHaveLength(1));
}

/** A start_task call in the reply under way. */
async function startTask(test: Test, goal = "Research three vendors' pricing") {
  test.session().emit({
    type: "function_calls",
    update: false,
    calls: [
      {
        callId: "call-start",
        name: "start_task",
        arguments: JSON.stringify({ goal, surface: "workspace" }),
      },
    ],
  });
  await vi.waitFor(() =>
    expect(test.session().sendToolResults).toHaveBeenCalledOnce(),
  );
}

describe("afterCall", () => {
  it("keeps the words after a tool call apart from the sentence before it", () => {
    expect(
      afterCall("Switching everything to English.", "All English now"),
    ).toBe(" All English now");
    expect(
      afterCall(
        "\u6539\u597d\u4e86\u3002",
        "\u4e3b\u9898\u662f\u5468\u4e94\u4f1a\u8bae",
      ),
    ).toBe("\u4e3b\u9898\u662f\u5468\u4e94\u4f1a\u8bae");
    expect(afterCall("", "Done.")).toBe("Done.");
    expect(afterCall("Done. ", "Next")).toBe("Next");
  });
});

describe("parseLiveClientEvent", () => {
  const encode = (value: unknown) =>
    new TextEncoder().encode(JSON.stringify(value));
  it("accepts tool results and context only", () => {
    expect(
      parseLiveClientEvent(
        encode({ type: "tool_result", call_id: "c1", text: "{}" }),
      ),
    ).toEqual({ type: "tool_result", call_id: "c1", text: "{}" });
    expect(
      parseLiveClientEvent(
        encode({ type: "context", text: "On the Pocket Note page" }),
      ),
    ).toEqual({ type: "context", text: "On the Pocket Note page" });
    for (const type of ["verdict", "speak", "result", "announce", "feedback"])
      expect(
        parseLiveClientEvent(encode({ type, turn_id: "t", text: "x" })),
      ).toBeUndefined();
    expect(parseLiveClientEvent(new TextEncoder().encode("{"))).toBeUndefined();
  });

  it("keeps only declared, bounded audio stats", () => {
    expect(
      parseLiveClientEvent(
        encode({
          type: "audio_stats",
          audio: {
            interval_ms: 10_000,
            concealed_samples: 480,
            jitter_buffer_delay_ms: 42.5,
            packets_lost: 1.5,
            packets_sent: -1,
            removed_samples_for_acceleration: 2e9,
            note: "free text",
          },
        }),
      ),
    ).toEqual({
      type: "audio_stats",
      audio: {
        interval_ms: 10_000,
        concealed_samples: 480,
        jitter_buffer_delay_ms: 42.5,
      },
    });
    expect(
      parseLiveClientEvent(
        encode({ type: "audio_stats", audio: { concealed_samples: 1 } }),
      ),
    ).toBeUndefined();
    expect(
      parseLiveClientEvent(encode({ type: "audio_stats", audio: [] })),
    ).toBeUndefined();
  });
});

describe("runToolRound", () => {
  it("runs page steps in order and skips the rest after a step that is not done", async () => {
    const order: string[] = [];
    const outputs = await runToolRound(
      [
        {
          callId: "1",
          name: "page_action",
          arguments: '{"action":"open_room"}',
        },
        { callId: "2", name: "recall_memory", arguments: "{}" },
        { callId: "3", name: "page_action", arguments: '{"action":"click"}' },
        { callId: "4", name: "page_action", arguments: '{"action":"scroll"}' },
      ],
      async (call) => {
        order.push(call.callId);
        if (call.callId === "3") return '{"status":"not_found"}';
        return call.name === "page_action" ? '{"status":"done"}' : "{}";
      },
    );
    expect(order.filter((id) => id !== "2")).toEqual(["1", "3"]);
    expect(JSON.parse(outputs[3]!)).toMatchObject({ status: "skipped" });
  });
});

describe("LiveVoiceWorker user transcript", () => {
  it("keeps an empty continuation on its original turn and links the next spoken addition", async () => {
    const test = await harness();
    test.session().emit(
      { type: "speech_started", itemId: "item-a" },
      {
        type: "transcript_completed",
        itemId: "item-a",
        text: "Check",
        continuationOf: null,
      },
      { type: "response_started" },
      { type: "speech_started", itemId: "noise" },
      { type: "response_finished", canceled: true },
      {
        type: "transcript_completed",
        itemId: "noise",
        text: "",
        continuationOf: "item-a",
      },
      { type: "response_started" },
      { type: "speech_started", itemId: "item-b" },
      { type: "response_finished", canceled: true },
      {
        type: "transcript_completed",
        itemId: "item-b",
        text: "the weather",
        continuationOf: "item-a",
      },
      { type: "response_started" },
      { type: "provider_error", code: "timed_out", detail: "internal" },
      {
        type: "response_finished",
        canceled: false,
        timeoutCode: "timeout_before_tool",
      },
    );
    await vi.waitFor(() => expect(test.ofType("reply_done")).toHaveLength(1));
    expect(test.ofType("user_turn")).toEqual([
      {
        type: "user_turn",
        turn_id: turnA,
        text: "Check",
        continuation_of: null,
      },
      {
        type: "user_turn",
        turn_id: turnB,
        text: "the weather",
        continuation_of: turnA,
      },
    ]);
    expect(test.ofType("reply_done")[0]).toMatchObject({
      turn_id: turnB,
      code: "timeout_before_tool",
    });
    await test.shutdown();
  });

  it("shows the live model's transcript and uses it as the turn text", async () => {
    const test = await harness();
    test
      .session()
      .emit(
        { type: "speech_started", itemId: "item-a" },
        { type: "transcript_delta", itemId: "item-a", text: "Switch to" },
      );
    await vi.waitFor(() =>
      expect(test.ofType("user_partial")).toEqual([
        { type: "user_partial", turn_id: turnA, text: "Switch to" },
      ]),
    );
    test.session().emit({
      type: "transcript_completed",
      itemId: "item-a",
      text: "Switch to the product review",
    });
    await vi.waitFor(() =>
      expect(test.ofType("user_turn")).toEqual([
        {
          type: "user_turn",
          turn_id: turnA,
          text: "Switch to the product review",
        },
      ]),
    );
    await test.shutdown();
  });
});

describe("LiveVoiceWorker", () => {
  it("offers a phone no page tools but still lets it leave Voice Mode", async () => {
    const test = await harness({ client: "mobile" });
    expect(
      (test.setups[0] as { tools: Array<{ name: string }> }).tools.map(
        (tool) => tool.name,
      ),
    ).toEqual(["start_task", "end_voice_mode", "set_speed"]);
    await test.shutdown();
  });

  it("opens the provider with context, tools and history and announces readiness", async () => {
    const test = await harness();
    expect(test.localParticipant.publishTrack).toHaveBeenCalledWith(
      { name: "linger-live-reply" },
      expect.anything(),
    );
    expect(test.setups[0]).toMatchObject({
      instructions: "instructions",
      history: [
        { role: "user", text: "earlier" },
        { role: "assistant", text: "answer" },
      ],
    });
    expect(
      (test.setups[0] as { tools: Array<{ name: string }> }).tools.map(
        (tool) => tool.name,
      ),
    ).toEqual([
      "start_task",
      "end_voice_mode",
      "read_page",
      "page_action",
      "set_speed",
    ]);
    test.track.frame(0);
    await vi.waitFor(() => expect(test.session().audio).toHaveLength(1));
    await vi.waitFor(() =>
      expect(test.localParticipant.setAttributes).toHaveBeenCalledWith(
        expect.objectContaining({
          "linger.voice_ready_generation": "1",
          "linger.voice_ready_track": "TR-live",
          "linger.voice_purpose": "chat_live",
        }),
      ),
    );
    await test.shutdown();
    expect(test.session().close).toHaveBeenCalledOnce();
  });

  it("listens before the provider opens and sends that speech once it does", async () => {
    let ready!: () => void;
    const providerOpening = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const test = await harness({
      providerOpening,
      beforeReady: async ({ track, readyAttributes }) => {
        track.frame(0);
        // The microphone alone makes the call ready to hear the user.
        await vi.waitFor(() =>
          expect(readyAttributes()).toContainEqual(
            expect.objectContaining({ "linger.voice_ready_generation": "1" }),
          ),
        );
        // ...while the browser still hears that the provider is waking up.
        expect(readyAttributes()).not.toContainEqual(
          expect.objectContaining({ "linger.voice_provider_ready": "1" }),
        );
        expect(readyAttributes()).toContainEqual(
          expect.objectContaining({ "linger.voice_provider_ready": "0" }),
        );
        track.frame(1);
        ready();
      },
    });
    // What was said while the provider opened reaches it, in order.
    await vi.waitFor(() =>
      expect(test.session().audio.length).toBeGreaterThanOrEqual(2),
    );
    expect(test.session().audio[0]![0]).toBe(0);
    await vi.waitFor(() =>
      expect(test.localParticipant.setAttributes).toHaveBeenLastCalledWith(
        expect.objectContaining({ "linger.voice_provider_ready": "1" }),
      ),
    );
    await test.shutdown();
  });

  it("skips blasting stale pre-open silence into the provider while keeping pre-roll for speech", async () => {
    let ready!: () => void;
    const providerOpening = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const test = await harness({
      providerOpening,
      beforeReady: async ({ track, readyAttributes }) => {
        for (let index = 0; index < 20; index++) track.frame(0);
        await vi.waitFor(() =>
          expect(readyAttributes()).toContainEqual(
            expect.objectContaining({ "linger.voice_ready_generation": "1" }),
          ),
        );
        // Ensure queued pre-open timestamps strictly precede sessionReadyAt.
        await new Promise((resolve) => setTimeout(resolve, 15));
        ready();
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(test.session().audio).toHaveLength(0);
    // Live speech after opening still carries its retained pre-roll frames first.
    test.track.frame(1);
    await vi.waitFor(() => expect(test.session().audio.at(-1)?.[0]).toBe(1));
    expect(test.session().audio.length).toBeGreaterThan(1);
    expect(test.session().audio[0]![0]).toBe(0);
    await test.shutdown();
  });

  it("fails within a bounded deadline if an input track never produces PCM", async () => {
    vi.useFakeTimers();
    const test = await harness();
    await vi.advanceTimersByTimeAsync(10_001);
    expect(test.ofType("session_failure")).toEqual([
      { type: "session_failure", code: "live_input_timeout" },
    ]);
    expect(test.ctx.shutdown).toHaveBeenCalledOnce();
    await test.shutdown();
  });

  it("retains drained playback only for the same open reply", async () => {
    const test = await harness();
    const read = test.session().setPlaybackPositionReader.mock.calls[0]![0];
    expect(read()).toBeUndefined();
    test.source().queueFrames = true;
    await answeredTurn(test);
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(2));
    test.source().queued = 15;
    expect(read()).toEqual({ playing: true, playedMs: 25 });
    test.source().queued = 0;
    await vi.waitFor(() =>
      expect(read()).toEqual({ playing: false, playedMs: 40 }),
    );
    test.session().emit({ type: "response_finished", canceled: false });
    await vi.waitFor(() => expect(read()).toBeUndefined());
    await test.shutdown();
  });

  it("plays the reply at once, says the turn is done after it, and saves it once", async () => {
    const test = await harness();
    await answeredTurn(test);
    expect(test.ofType("user_turn")).toEqual([
      { type: "user_turn", turn_id: turnA, text: "question" },
    ]);
    expect(test.publishOptions[0]).toEqual({
      reliable: true,
      topic: liveDataTopic,
      destination_identities: [publisher.identity],
    });
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(2));
    test
      .session()
      .emit(
        { type: "text_delta", text: "done", update: false },
        { type: "audio_delta", pcm: pcm(480) },
        { type: "response_finished", canceled: false },
      );
    await vi.waitFor(() =>
      expect(test.client.reportLiveReply).toHaveBeenCalledOnce(),
    );
    // rtc-node reads each frame's whole backing buffer, ignoring view offsets.
    for (const frame of test.source().frames)
      expect(frame.buffer.byteLength).toBe(frame.byteLength);
    expect(test.ofType("reply_done")).toEqual([
      { type: "reply_done", turn_id: turnA, text: "reply done" },
    ]);
    expect(test.client.reportLiveReply.mock.calls[0]![0]).toEqual({
      event_id: liveReplyEventId(sessionId, turnA),
      voice_session_id: sessionId,
      turn_id: turnA,
      text: "reply done",
    });
    await test.shutdown();
    expect(test.client.reportLiveReply).toHaveBeenCalledOnce();
  });

  it.each([true, false])(
    "keeps follow-up search available when a meeting result is ready: %s",
    async (ready) => {
      const output = ready
        ? '{"status":"overview_ready","meetings":[{}]}'
        : '{"meetings":[]}';
      const test = await harness({ toolOutput: () => output });
      await answeredTurn(test, "Let me check.");
      test.session().emit({
        type: "function_calls",
        update: false,
        calls: [{ callId: "lookup", name: "search_meetings", arguments: "{}" }],
      });
      await vi.waitFor(() =>
        expect(test.session().sendToolResults).toHaveBeenCalledWith(
          [{ callId: "lookup", output }],
          { reply: true },
        ),
      );
      await test.shutdown();
    },
  );

  it("says a turn is done only after its tool rounds, so the browser saves it after any hand-off", async () => {
    const test = await harness({
      toolOutput: () => '{"status":"started","task_id":"t1"}',
    });
    await answeredTurn(test, "Let me check.");
    // The filler's audio ends before the call arrives in the same response.
    test.session().emit({ type: "audio_done" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(test.ofType("reply_done")).toHaveLength(0);
    await startTask(test);
    expect(test.ofType("reply_done")).toHaveLength(0);
    test.session().emit({ type: "response_finished", canceled: false });
    await vi.waitFor(() => expect(test.ofType("reply_done")).toHaveLength(1));
    // The model already said it is on it: no second line for the hand-off.
    expect(test.session().sendToolResults).toHaveBeenCalledWith(
      [{ callId: "call-start", output: '{"status":"started","task_id":"t1"}' }],
      { reply: false },
    );
    expect(test.client.executeLiveToolCall).toHaveBeenCalledWith(
      expect.objectContaining({ name: "start_task", turn_id: turnA }),
      expect.anything(),
    );
    await test.shutdown();
  });

  it("calls tools in the turn the user just started, before its transcript is final", async () => {
    const test = await harness({
      toolOutput: () => '{"status":"sent"}',
    });
    await answeredTurn(test, "Shall I send it?");
    test.session().emit({ type: "response_finished", canceled: false });
    // The yes: the reply and its call come before the transcript completes.
    test.session().emit(
      { type: "speech_started", itemId: "item-b" },
      { type: "response_started" },
      {
        type: "function_calls",
        update: false,
        calls: [
          {
            callId: "call-send",
            name: "send_slack",
            arguments: JSON.stringify({ text: "hi", confirmed: true }),
          },
        ],
      },
    );
    await vi.waitFor(() =>
      expect(test.client.executeLiveToolCall).toHaveBeenCalledWith(
        expect.objectContaining({ name: "send_slack", turn_id: turnB }),
        expect.anything(),
      ),
    );
    await test.shutdown();
  });

  it("judges a call after a slow tool by the turn the user spoke in meanwhile", async () => {
    const test = await harness();
    let answer: (output: string) => void = () => undefined;
    test.client.executeLiveToolCall.mockImplementationOnce(
      (call: { call_id: string }) =>
        new Promise((resolve) => {
          answer = (output) => resolve({ call_id: call.call_id, output });
        }),
    );
    await answeredTurn(test, "Send it?");
    const send = (callId: string) => ({
      type: "function_calls" as const,
      update: false,
      calls: [
        {
          callId,
          name: "send_email_canvas",
          arguments: '{"document_id":"d","confirmed":true}',
        },
      ],
    });
    // The question takes long to prepare; the user says yes meanwhile.
    test.session().emit(send("call-ask"));
    await vi.waitFor(() =>
      expect(test.client.executeLiveToolCall).toHaveBeenCalledOnce(),
    );
    test.session().emit({ type: "speech_started", itemId: "item-b" });
    answer('{"status":"needs_confirmation","summary":"Send it"}');
    await vi.waitFor(() =>
      expect(test.session().sendToolResults).toHaveBeenCalled(),
    );
    // The same reply now sends: in the turn of the user's yes, not the ask's.
    test.session().emit(send("call-yes"));
    await vi.waitFor(() =>
      expect(test.client.executeLiveToolCall).toHaveBeenLastCalledWith(
        expect.objectContaining({ call_id: "call-yes", turn_id: turnB }),
        expect.anything(),
      ),
    );
    expect(test.client.executeLiveToolCall).toHaveBeenCalledWith(
      expect.objectContaining({ call_id: "call-ask", turn_id: turnA }),
      expect.anything(),
    );
    await test.shutdown();
  });

  it("switches a new response to the newer user turn after an earlier turn's tool round", async () => {
    const test = await harness({
      toolOutput: () => '{"status":"ok","page":"search results"}',
    });
    test.session().emit(
      { type: "speech_started", itemId: "item-a" },
      { type: "transcript_completed", itemId: "item-a", text: "Search for it" },
      { type: "response_started" },
      {
        type: "function_calls",
        update: false,
        calls: [
          {
            callId: "call-1",
            name: "computer_browser",
            arguments: '{"action":"open"}',
          },
        ],
      },
      { type: "response_finished", canceled: false },
    );
    await vi.waitFor(() =>
      expect(test.session().sendToolResults).toHaveBeenCalledOnce(),
    );
    // The user speaks a follow-up while the earlier turn's reply stayed open
    // across tool rounds with no active audio playback.
    test.session().emit(
      { type: "speech_started", itemId: "item-b" },
      {
        type: "transcript_completed",
        itemId: "item-b",
        text: "Open Wikipedia history",
      },
      { type: "response_started" },
      { type: "text_delta", text: "Found the history section.", update: false },
      { type: "audio_delta", pcm: pcm(480) },
      { type: "response_finished", canceled: false },
    );
    await vi.waitFor(() =>
      expect(test.client.reportLiveReply).toHaveBeenCalledOnce(),
    );
    expect(test.ofType("reply_delta")).toEqual([
      {
        type: "reply_delta",
        turn_id: turnB,
        text: "Found the history section.",
      },
    ]);
    expect(test.ofType("reply_done")).toEqual([
      { type: "reply_done", turn_id: turnA, text: "" },
      {
        type: "reply_done",
        turn_id: turnB,
        text: "Found the history section.",
      },
    ]);
    expect(test.client.reportLiveReply.mock.calls[0]![0]).toEqual({
      event_id: liveReplyEventId(sessionId, turnB),
      voice_session_id: sessionId,
      turn_id: turnB,
      text: "Found the history section.",
    });
    await test.shutdown();
  });

  it("finishes an in-flight tool call quietly once a newer turn's response has started", async () => {
    const test = await harness();
    let resolveSlowTool: (output: string) => void = () => undefined;
    test.client.executeLiveToolCall.mockImplementationOnce(
      (call: { call_id: string }) =>
        new Promise((resolve) => {
          resolveSlowTool = (output) =>
            resolve({ call_id: call.call_id, output });
        }),
    );
    test.session().emit(
      { type: "speech_started", itemId: "item-a" },
      { type: "transcript_completed", itemId: "item-a", text: "Check tab" },
      { type: "response_started" },
      {
        type: "function_calls",
        update: false,
        calls: [
          {
            callId: "call-slow",
            name: "computer_browser",
            arguments: '{"action":"open"}',
          },
        ],
      },
      { type: "response_finished", canceled: false },
    );
    await vi.waitFor(() =>
      expect(test.client.executeLiveToolCall).toHaveBeenCalledOnce(),
    );
    test
      .session()
      .emit(
        { type: "speech_started", itemId: "item-b" },
        { type: "transcript_completed", itemId: "item-b", text: "Never mind" },
        { type: "response_started" },
        { type: "text_delta", text: "Okay.", update: false },
        { type: "response_finished", canceled: false },
      );
    await vi.waitFor(() =>
      expect(test.ofType("reply_done")).toEqual([
        { type: "reply_done", turn_id: turnA, text: "" },
        { type: "reply_done", turn_id: turnB, text: "Okay." },
      ]),
    );
    resolveSlowTool('{"status":"ok"}');
    await vi.waitFor(() =>
      expect(test.session().sendToolResults).toHaveBeenCalledWith(
        [{ callId: "call-slow", output: '{"status":"ok"}' }],
        { reply: false },
      ),
    );
    await test.shutdown();
  });

  it("waits for a write the user said yes to past the usual tool budget", async () => {
    const test = await harness({ toolTimeoutMs: 50 });
    // TeamHub answers in 150 ms; the client gives up when the signal aborts.
    test.client.executeLiveToolCall.mockImplementation(
      (call: { call_id: string }, signal?: AbortSignal) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(
            () =>
              resolve({ call_id: call.call_id, output: '{"status":"sent"}' }),
            150,
          );
          signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(signal.reason);
          });
        }),
    );
    await answeredTurn(test, "OK, sent.");
    const send = (callId: string, confirmed: boolean) =>
      test.session().emit({
        type: "function_calls",
        update: false,
        calls: [
          {
            callId,
            name: "send_slack",
            arguments: JSON.stringify({ text: "hi", confirmed }),
          },
        ],
      });
    send("call-ask", false);
    await vi.waitFor(() =>
      expect(test.session().sendToolResults).toHaveBeenCalledWith(
        [{ callId: "call-ask", output: '{"error":"tool_failed"}' }],
        expect.anything(),
      ),
    );
    send("call-yes", true);
    await vi.waitFor(() =>
      expect(test.session().sendToolResults).toHaveBeenCalledWith(
        [{ callId: "call-yes", output: '{"status":"sent"}' }],
        expect.anything(),
      ),
    );
    await test.shutdown();
  });

  it("lets the model finish a line it broke off before starting work", async () => {
    const test = await harness({
      toolOutput: () => '{"status":"started","task_id":"t1"}',
    });
    await answeredTurn(test, "Well, for selling pet supplies overseas,");
    await startTask(test);
    expect(test.session().sendToolResults).toHaveBeenCalledWith(
      [{ callId: "call-start", output: '{"status":"started","task_id":"t1"}' }],
      { reply: true },
    );
    await test.shutdown();
  });

  it("answers a refused hand-off and tracks no task", async () => {
    const test = await harness({
      toolOutput: () => '{"error":"no_computer"}',
    });
    test.session().emit(
      {
        type: "transcript_completed",
        itemId: "item-a",
        text: "Check my WeChat",
      },
      { type: "response_started" },
    );
    await vi.waitFor(() => expect(test.ofType("user_turn")).toHaveLength(1));
    await startTask(test);
    expect(test.session().sendToolResults).toHaveBeenCalledWith(
      [{ callId: "call-start", output: '{"error":"no_computer"}' }],
      { reply: true },
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(test.session().tell).not.toHaveBeenCalled();
    await test.shutdown();
  });

  it("asks the browser to read and operate the page", async () => {
    const test = await harness();
    await answeredTurn(test);
    test.session().emit({
      type: "function_calls",
      update: false,
      calls: [
        {
          callId: "p1",
          name: "page_action",
          arguments: '{"action":"click","target":"e1"}',
        },
        { callId: "r1", name: "read_page", arguments: '{"focus":"Wang"}' },
      ],
    });
    await vi.waitFor(() => expect(test.ofType("tool_request")).toHaveLength(2));
    expect(test.ofType("tool_request")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          tool: "page_action",
          call_id: "p1",
          text: '{"action":"click","target":"e1","confirmed":false}',
        }),
        expect.objectContaining({
          tool: "read_page",
          call_id: "r1",
          text: "Wang",
        }),
      ]),
    );
    test.send({
      type: "tool_result",
      call_id: "p1",
      text: '{"status":"done"}',
    });
    test.send({ type: "tool_result", call_id: "r1", text: '{"page":"..."}' });
    await vi.waitFor(() =>
      expect(test.session().sendToolResults).toHaveBeenCalledOnce(),
    );
    expect(test.session().sendToolResults.mock.calls[0]![1]).toEqual({
      reply: true,
    });
    await test.shutdown();
  });

  it("clicks a risky target only after the user's yes in a later turn, once", async () => {
    const test = await harness();
    const click = (turn: string, callId: string) => {
      test.session().emit(
        { type: "transcript_completed", itemId: turn, text: "Click send" },
        { type: "response_started" },
        {
          type: "function_calls",
          update: false,
          calls: [
            {
              callId,
              name: "page_action",
              arguments: '{"action":"click","target":"Send","confirmed":true}',
            },
          ],
        },
      );
    };
    const forwarded = async (
      callId: string,
      output = '{"status":"needs_confirmation"}',
    ) => {
      await vi.waitFor(() =>
        expect(
          test.ofType("tool_request").some((event) => event.call_id === callId),
        ).toBe(true),
      );
      const request = test
        .ofType("tool_request")
        .find((event) => event.call_id === callId)!;
      test.send({ type: "tool_result", call_id: callId, text: output });
      await vi.waitFor(() =>
        expect(test.session().sendToolResults).toHaveBeenCalledWith(
          [{ callId, output }],
          expect.anything(),
        ),
      );
      test.session().emit({ type: "response_finished", canceled: false });
      return JSON.parse(String(request.text)).confirmed;
    };
    click("item-a", "p1");
    // The model's own yes in the turn that asked is not the user's.
    expect(await forwarded("p1")).toBe(false);
    click("item-b", "p2");
    expect(await forwarded("p2", '{"status":"done"}')).toBe(true);
    click("item-c", "p3");
    expect(await forwarded("p3")).toBe(false);
    await test.shutdown();
  });

  it("keeps talking through a slow local browser step and tells its page later", async () => {
    const test = await harness({ browserStepBudgetMs: 20 });
    let finish: (output: string) => void = () => undefined;
    test.client.executeLiveToolCall.mockImplementationOnce(
      (call: { call_id: string }) =>
        new Promise((resolve) => {
          finish = (output) => resolve({ call_id: call.call_id, output });
        }),
    );
    await answeredTurn(test);
    test.session().emit({
      type: "function_calls",
      update: false,
      calls: [
        {
          callId: "b1",
          name: "computer_browser",
          arguments: '{"action":"open","url":"jd.com"}',
        },
      ],
    });
    await vi.waitFor(() =>
      expect(test.session().sendToolResults).toHaveBeenCalledOnce(),
    );
    expect(
      test.session().sendToolResults.mock.calls[0]![0][0].output,
    ).toContain("still_working");
    test.session().emit({ type: "response_finished", canceled: false });
    finish('{"page":"JD home page [ref=e1]"}');
    await vi.waitFor(() =>
      expect(
        test
          .session()
          .note.mock.calls.some((call) =>
            String(call[0]).includes("JD home page"),
          ),
      ).toBe(true),
    );
    await vi.waitFor(() => expect(test.session().tell).toHaveBeenCalledOnce());
    expect(test.session().tell.mock.calls[0]![0]).toContain(
      "local browser step you were waiting for has finished",
    );
    await test.shutdown();
  });

  it("changes the reply speed for this call only and keeps it across a reconnect", async () => {
    const test = await harness();
    await answeredTurn(test);
    test.session().emit({
      type: "function_calls",
      update: false,
      calls: [{ callId: "s1", name: "set_speed", arguments: '{"speed":1.2}' }],
    });
    await vi.waitFor(() =>
      expect(test.session().setSpeed).toHaveBeenCalledWith(1.2),
    );
    await vi.waitFor(() =>
      expect(test.session().sendToolResults).toHaveBeenCalledOnce(),
    );
    const [results] = test.session().sendToolResults.mock.calls[0]!;
    expect(results[0].callId).toBe("s1");
    expect(JSON.parse(results[0].output)).toEqual({
      status: "speed_changed",
      speed: 1.2,
      scope: "rate_only",
    });
    test.session().fail(new LiveSessionError("live_socket_closed", true));
    await vi.waitFor(() => expect(test.sessions).toHaveLength(2));
    await vi.waitFor(() =>
      expect(test.session().setSpeed).toHaveBeenCalledWith(1.2),
    );
    await test.shutdown();
  });

  it("does not double count a shared VAD onset while a reply can resume", async () => {
    const test = await harness();
    await answeredTurn(test);
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(2));
    for (let index = 0; index < 7; index++) test.track.frame(1);
    await vi.waitFor(() =>
      expect(
        test.session().audio.filter((frame) => frame[0] === 1),
      ).toHaveLength(7),
    );
    test
      .session()
      .emit({ type: "speech_started", itemId: "noise", source: "shared_vad" });
    test
      .session()
      .emit({ type: "transcript_completed", itemId: "noise", text: "" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(test.ofType("reply_interrupted")).toHaveLength(0);
    expect(test.session().cancel).not.toHaveBeenCalled();
    await test.shutdown();
  });

  it("ignores queued output of an aborted reply without canceling the continuation", async () => {
    const test = await harness();
    const obsolete = new AbortController();
    obsolete.abort();
    const replySignal = obsolete.signal;
    test.session().emit(
      {
        type: "transcript_completed",
        itemId: "first",
        text: "First question.",
      },
      { type: "response_started" },
      { type: "speech_started", itemId: "next", source: "shared_vad" },
      { type: "text_delta", text: "Old answer.", update: false, replySignal },
      { type: "audio_started", update: false, replySignal },
      { type: "audio_delta", pcm: pcm(960), replySignal },
      {
        type: "function_calls",
        calls: [{ callId: "old", name: "read_document", arguments: "{}" }],
        update: false,
        replySignal,
      },
      { type: "speech_started", itemId: "next", source: "recognized_input" },
      { type: "response_finished", canceled: true },
      {
        type: "transcript_completed",
        itemId: "next",
        text: "First question. More details.",
      },
      { type: "response_started" },
      { type: "text_delta", text: "New answer.", update: false },
    );
    await vi.waitFor(() =>
      expect(test.ofType("reply_delta")).toMatchObject([
        { text: "New answer." },
      ]),
    );
    expect(test.source().frames).toHaveLength(0);
    expect(test.client.executeLiveToolCall).not.toHaveBeenCalled();
    expect(test.session().cancel).not.toHaveBeenCalled();
    await test.shutdown();
  });

  it("ignores confirmations for completed or unknown input during playback", async () => {
    const test = await harness();
    await answeredTurn(test);
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(2));
    test.session().emit(
      {
        type: "speech_started",
        itemId: "item-a",
        source: "recognized_input",
      },
      {
        type: "speech_started",
        itemId: "unknown",
        source: "recognized_input",
      },
      { type: "response_finished", canceled: false },
    );
    await vi.waitFor(() => expect(test.ofType("reply_done")).toHaveLength(1));
    expect(test.ofType("reply_interrupted")).toHaveLength(0);
    expect(test.session().cancel).not.toHaveBeenCalled();
    await test.shutdown();
  });

  it("does not let provider VAD bypass a rejected local interruption", async () => {
    const test = await harness();
    test.track.frame(1);
    test.track.frame(0);
    await vi.waitFor(() => expect(test.session().audio).toHaveLength(2));
    await answeredTurn(test);
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(2));
    test.source().queued = 400;
    for (let index = 0; index < 12; index++) test.track.frame(3);
    await vi.waitFor(() => expect(test.session().audio).toHaveLength(14));
    test.session().emit({ type: "speech_started", itemId: "noise" });
    await vi.waitFor(() =>
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({
          last_input_level_db: -35,
          speech_duration_ms: 0,
        }),
        "voice.live.barge_in_unconfirmed",
      ),
    );
    expect(test.source().clears).toBe(0);
    expect(test.session().cancel).not.toHaveBeenCalled();
    for (let index = 0; index < 8; index++) test.track.frame(1);
    await vi.waitFor(() =>
      expect(
        test.session().audio.filter((frame) => frame[0] === 1),
      ).toHaveLength(9),
    );
    test.session().emit({ type: "speech_started", itemId: "item-b" });
    await vi.waitFor(() =>
      expect(test.session().cancel).toHaveBeenCalledOnce(),
    );
    await test.shutdown();
  });

  it("does not borrow the preceding user turn's speech duration to interrupt a new reply", async () => {
    const test = await harness();
    for (let index = 0; index < 10; index++) test.track.frame(1);
    await vi.waitFor(() => expect(test.session().audio).toHaveLength(10));
    await answeredTurn(test);
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(2));
    test.track.frame(1);
    await vi.waitFor(() => expect(test.session().audio).toHaveLength(11));
    expect(test.session().audio.at(-1)?.[0]).toBe(0);
    test.session().emit({ type: "speech_started", itemId: "early" });
    await vi.waitFor(() =>
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ speech_duration_ms: 32 }),
        "voice.live.barge_in_unconfirmed",
      ),
    );
    expect(test.session().cancel).not.toHaveBeenCalled();
    for (let index = 0; index < 7; index++) test.track.frame(1);
    await vi.waitFor(() =>
      expect(
        test.session().audio.filter((frame) => frame[0] === 1),
      ).toHaveLength(18),
    );
    test.session().emit({ type: "speech_started", itemId: "item-b" });
    await vi.waitFor(() =>
      expect(test.session().cancel).toHaveBeenCalledOnce(),
    );
    await test.shutdown();
  });

  it("keeps an admitted short interruption valid for delayed provider confirmation", async () => {
    const test = await harness();
    await answeredTurn(test);
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(2));
    for (let index = 0; index < 7; index++) test.track.frame(1);
    await vi.waitFor(() =>
      expect(
        test.session().audio.filter((frame) => frame[0] === 1),
      ).toHaveLength(7),
    );
    const beforeQuiet = test.session().audio.length;
    for (let index = 0; index < 16; index++) test.track.frame(0);
    await vi.waitFor(() =>
      expect(test.session().audio).toHaveLength(beforeQuiet + 16),
    );
    expect(test.source().clears).toBe(0);
    test.session().emit({ type: "speech_started", itemId: "item-b" });
    await vi.waitFor(() =>
      expect(test.session().cancel).toHaveBeenCalledOnce(),
    );
    await test.shutdown();
  });

  it("holds a 160 ms aside without pausing or accepting a provider-only interruption", async () => {
    const test = await harness();
    await answeredTurn(test);
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(2));
    for (let index = 0; index < 5; index++) test.track.frame(1);
    for (let index = 0; index < 16; index++) test.track.frame(0);
    await vi.waitFor(() => expect(test.session().audio).toHaveLength(21));
    expect(
      test
        .session()
        .audio.every((frame) => frame.every((sample) => sample === 0)),
    ).toBe(true);
    test.session().emit({ type: "speech_started", itemId: "aside" });
    await vi.waitFor(() =>
      expect(logger.info).toHaveBeenCalledWith(
        expect.anything(),
        "voice.live.barge_in_unconfirmed",
      ),
    );
    expect(test.source().clears).toBe(0);
    expect(test.session().cancel).not.toHaveBeenCalled();
    await test.shutdown();
  });

  it.each(["pending update", "silent delegation"])(
    "keeps a GPT-Live request when the user interrupts a %s before audio",
    async (kind) => {
      const test = await harness({
        openSession: (setup) =>
          OpenAILiveSession.open({
            apiKey: "test",
            setup: Promise.resolve(setup),
          }),
      });
      try {
        const creates = () =>
          socket.sent.filter((event) => event.type === "response.create");
        if (kind === "pending update") {
          test.setAlerts([{ alert_id: "a1", text: "Room alert" }]);
          await vi.waitFor(() => expect(creates()).toHaveLength(1));
        } else {
          heard("First");
          begin("old");
          await vi.waitFor(
            () => expect(test.ofType("user_turn")).toHaveLength(1),
            { timeout: 2500 },
          );
        }
        // Deliver the delegation before the worker dequeues speech_started.
        heard("Speak faster");
        begin("speed");
        call("speed", "set_speed", "change", '{"speed":1.2}');
        complete("speed");
        if (kind === "pending update") {
          // The named response arrived first. The separate acknowledgement
          // proves that the delayed update did not own the speed change.
          socket.receive({
            type: "response.event",
            client_event_id: creates()[0]!.event_id,
            delegation_id: null,
            event: { type: "response.created", response: { id: "res-" } },
          });
          complete("");
        }
        await vi.waitFor(() =>
          expect(socket.sent).toContainEqual(
            expect.objectContaining({
              item: expect.objectContaining({
                call_id: "change",
                output: expect.stringContaining("speed_changed"),
              }),
            }),
          ),
        );
        expect(creates()).toHaveLength(kind === "pending update" ? 2 : 1);
        socket.receive({
          type: "session.output_transcript.delta",
          delta: "Faster",
        });
        audio(1400, 9);
        audio(0, 9);
        await vi.waitFor(() =>
          expect(test.source().frames.some((frame) => frame[0] === 1400)).toBe(
            true,
          ),
        );
        expect(test.ofType("user_turn").at(-1)?.text).toBe("Speak faster");
        expect(test.ofType("reply_delta").at(-1)).toMatchObject({
          text: "Faster",
          turn_id: test.ofType("user_turn").at(-1)!.turn_id,
        });
      } finally {
        const closing = test.shutdown();
        socket.receive({ type: "session.closed" });
        await closing;
      }
    },
  );

  it.each(["generating", "draining"])(
    "stops a %s GPT-Live reply when the transcript arrives after local playback resumed",
    async (phase) => {
      const test = await harness({
        openSession: (setup) =>
          OpenAILiveSession.open({
            apiKey: "test",
            setup: Promise.resolve(setup),
          }),
      });
      try {
        const source = test.source();
        source.queueFrames = true;
        heard("First");
        socket.receive({
          type: "session.output_transcript.delta",
          delta: "Old reply",
        });
        audio(800, 9);
        if (phase === "draining") audio(0, 8);
        await vi.waitFor(() => expect(source.queued).toBeGreaterThan(0));
        for (let i = 0; i < 8; i++) test.track.frame(1);
        await vi.waitFor(() => expect(source.clears).toBe(1));
        // Thirty quiet VAD windows resume the old audio and clear admission.
        for (let i = 0; i < 30; i++) test.track.frame(0);
        await vi.waitFor(() => expect(source.queued).toBeGreaterThan(0));
        const first = test.ofType("user_turn")[0]!.turn_id;
        heard("Second");
        await vi.waitFor(() =>
          expect(test.ofType("user_partial").at(-1)?.text).toBe("Second"),
        );
        expect(source.queued).toBe(0);
        expect(test.ofType("reply_interrupted")).toMatchObject([
          { turn_id: first },
        ]);
        expect(test.ofType("reply_done")).toHaveLength(
          phase === "draining" ? 1 : 0,
        );
        socket.receive({
          type: "session.output_transcript.delta",
          delta: "New reply",
        });
        audio(900, 9);
        audio(0, 9);
        await vi.waitFor(() =>
          expect(test.ofType("reply_done").at(-1)?.text).toBe("New reply"),
        );
        expect(source.frames.some((frame) => frame[0] === 900)).toBe(true);
      } finally {
        test.source().queued = 0;
        const closing = test.shutdown();
        socket.receive({ type: "session.closed" });
        await closing;
      }
    },
  );

  it.each(["provider", "early provider", "local"])(
    "keeps a GPT-Live tool turn intact after %s interruption",
    async (source) => {
      const test = await harness({
        openSession: (setup) =>
          OpenAILiveSession.open({
            apiKey: "test",
            setup: Promise.resolve(setup),
          }),
        openDetector:
          source !== "local"
            ? async () => {
                throw new Error("Unavailable");
              }
            : undefined,
      });
      try {
        test.source().queueFrames = true;
        heard("First");
        audio(800, source === "early provider" ? 4 : 9);
        // Finish the transcript and generation while audio is still draining.
        if (source === "provider") audio(0, 8);
        await vi.waitFor(() => expect(test.source().queued).toBeGreaterThan(0));
        if (source === "local") {
          for (let i = 0; i < 22; i++) test.track.frame(1);
          await vi.waitFor(() =>
            expect(test.ofType("reply_interrupted")).toHaveLength(1),
          );
        }
        heard(source === "local" ? "Speak faster" : "Speak");
        if (source !== "local") {
          // The delegation starts before the worker sees speech_started.
          begin("speed");
          await vi.waitFor(() =>
            expect(test.ofType("reply_interrupted")).toHaveLength(1),
          );
          if (source === "early provider")
            expect(test.ofType("reply_done")).toHaveLength(0);
          heard(" faster");
        } else begin("speed");
        call("speed", "set_speed", "change", '{"speed":1.2}');
        complete("speed");
        await vi.waitFor(() =>
          expect(test.ofType("user_turn").map((e) => e.text)).toEqual([
            "First",
            "Speak faster",
          ]),
        );
        await vi.waitFor(() =>
          expect(socket.sent).toContainEqual(
            expect.objectContaining({
              item: expect.objectContaining({
                call_id: "change",
                output: expect.stringContaining("speed_changed"),
              }),
            }),
          ),
        );
        socket.receive({
          type: "session.output_transcript.delta",
          delta: "Done",
        });
        audio(1400, 9);
        audio(0, 9);
        await vi.waitFor(() =>
          expect(test.source().frames.some((frame) => frame[0] === 1400)).toBe(
            true,
          ),
        );
        expect(test.ofType("reply_delta").at(-1)).toMatchObject({
          text: "Done",
          turn_id: test.ofType("user_turn")[1]!.turn_id,
        });
      } finally {
        test.source().queued = 0;
        const closing = test.shutdown();
        socket.receive({ type: "session.closed" });
        await closing;
      }
    },
  );

  it("allows provider interruption when local speech detection is unavailable", async () => {
    const test = await harness({
      openDetector: async () => {
        throw new Error("Unavailable");
      },
    });
    await answeredTurn(test);
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(2));
    test.session().emit({ type: "speech_started", itemId: "item-b" });
    await vi.waitFor(() =>
      expect(test.session().cancel).toHaveBeenCalledOnce(),
    );
    await test.shutdown();
  });

  it("pauses the reply for local speech and stops it when server VAD confirms", async () => {
    const test = await harness();
    await answeredTurn(test);
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(2));
    // Both frames are still in the track's queue, unheard.
    test.source().queued = 400;
    // The fake VAD hears 32 ms of speech per frame; 224 ms admits input and 256 ms pauses.
    for (let index = 0; index < 7; index++) test.track.frame(1);
    await vi.waitFor(() =>
      expect(
        test.session().audio.filter((frame) => frame[0] === 1),
      ).toHaveLength(7),
    );
    expect(test.source().clears).toBe(0);
    test.track.frame(1);
    await vi.waitFor(() => expect(test.source().clears).toBe(1));
    expect(test.ofType("reply_interrupted")).toHaveLength(0);
    expect(test.session().cancel).not.toHaveBeenCalled();
    test.session().emit({ type: "speech_started", itemId: "item-b" });
    await vi.waitFor(() =>
      expect(test.ofType("reply_interrupted")).toHaveLength(1),
    );
    expect(test.session().cancel).toHaveBeenCalledOnce();
    await vi.waitFor(() =>
      expect(test.client.reportLiveReply).toHaveBeenCalledOnce(),
    );
    expect(test.client.reportLiveReply.mock.calls[0]![0]).toMatchObject({
      text: "reply",
      interrupted: true,
    });
    // Neither the audio the pause held nor audio still in flight from the
    // cancelled response is played.
    test.session().emit({ type: "audio_delta", pcm: pcm(480) });
    await test.shutdown();
    expect(test.source().frames).toHaveLength(2);
  });

  it.each([false, true])(
    "discards the old audio on sustained local speech even before server confirmation (generation finished: %s)",
    async (finished) => {
      const test = await harness();
      test.source().queueFrames = true;
      await answeredTurn(test);
      await vi.waitFor(() => expect(test.source().frames).toHaveLength(2));
      if (finished)
        test
          .session()
          .emit(
            { type: "audio_done" },
            { type: "response_finished", canceled: false },
          );
      // 8 windows (256 ms) pause playback.
      for (let i = 0; i < 8; i++) test.track.frame(1);
      await vi.waitFor(() => expect(test.source().clears).toBe(1));
      // 8 windows (256 ms) echo-RTT guard is ignored; 3 qualifying windows (96 ms) after it confirm.
      for (let i = 0; i < 8; i++) test.track.frame(1);
      await vi.waitFor(() =>
        expect(test.session().audio.length).toBeGreaterThanOrEqual(16),
      );
      expect(test.ofType("reply_interrupted")).toHaveLength(0);
      for (let i = 0; i < 3; i++) test.track.frame(1);
      await vi.waitFor(() =>
        expect(test.ofType("reply_interrupted")).toHaveLength(1),
      );
      if (!finished)
        test
          .session()
          .emit(
            { type: "audio_delta", pcm: pcm(960) },
            { type: "response_finished", canceled: true },
          );
      for (let i = 0; i < 16; i++) test.track.frame(0);
      test.session().emit(
        { type: "speech_started", itemId: "item-b" },
        {
          type: "transcript_completed",
          itemId: "item-b",
          text: "A new question",
        },
      );
      await vi.waitFor(() => expect(test.ofType("user_turn")).toHaveLength(2));
      expect(test.source().frames).toHaveLength(2);
      expect(test.session().cancel).toHaveBeenCalledWith({
        localSpeech: true,
        playedMs: expect.any(Number),
      });
      expect(test.session().cancel).toHaveBeenCalledOnce();
      expect(test.ofType("reply_interrupted")).toHaveLength(1);
      test.source().queueFrames = false;
      test
        .session()
        .emit(
          { type: "response_started" },
          { type: "audio_started", update: false },
          { type: "audio_delta", pcm: pcm(480, 4444) },
        );
      await vi.waitFor(() =>
        expect(test.source().frames.at(-1)?.[0]).toBe(4444),
      );
      await test.shutdown();
    },
  );

  it("keeps audio still in the track out of what an interrupted reply played", async () => {
    const test = await harness();
    test.source().queueFrames = true;
    await answeredTurn(test);
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(2));
    for (let i = 0; i < 8; i++) test.track.frame(1);
    await vi.waitFor(() =>
      expect(
        test.session().audio.filter((frame) => frame[0] === 1),
      ).toHaveLength(8),
    );
    test.session().emit({ type: "speech_started", itemId: "item-b" });
    await vi.waitFor(() =>
      expect(test.session().cancel).toHaveBeenCalledOnce(),
    );
    // Both 20 ms frames were still queued, so the listener heard none of them.
    expect(test.session().cancel).toHaveBeenCalledWith({
      playedMs: 0,
      localSpeech: false,
    });
    await test.shutdown();
  });

  it("reports the track running dry while reply audio waited in the worker", async () => {
    const test = await harness();
    test.source().holdFrames();
    await answeredTurn(test);
    test.session().emit({ type: "audio_done" });
    // The first frame's 20 ms play out while the worker cannot hand over the next.
    await new Promise((resolve) => setTimeout(resolve, 60));
    test.source().releaseFrames();
    await vi.waitFor(() =>
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ stalls: 1, voiceSessionId: sessionId }),
        "Voice live reply playback stalled",
      ),
    );
    await test.shutdown();
  });

  it("resumes unheard audio, ignores immediate echo, clears stale admission, and pauses the same reply for a fresh interruption", async () => {
    const test = await harness();
    await answeredTurn(test);
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(2));
    const played = test.source().frames.slice();
    test.source().queued = 400;
    for (let index = 0; index < 8; index++) test.track.frame(1);
    await vi.waitFor(() => expect(test.source().clears).toBe(1));
    const sentBeforeQuiet = test.session().audio.length;
    // 960 ms (30 windows) of local quiet resumes an unconfirmed pause.
    for (let index = 0; index < 29; index++) test.track.frame(0);
    await vi.waitFor(() =>
      expect(test.session().audio).toHaveLength(sentBeforeQuiet + 29),
    );
    expect(test.source().frames).toHaveLength(2);
    test.track.frame(0);
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(4));
    expect(test.source().frames.slice(2)).toEqual(played);
    // A stray provider speech_started after resumption cannot kill the reply.
    test.session().emit({ type: "speech_started", itemId: "stray" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(test.session().cancel).not.toHaveBeenCalled();
    // The replay immediately reaches the microphone again.
    test.session().emit({ type: "audio_delta", pcm: pcm(960) });
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(6));
    test.source().queued = 400;
    const beforePostResumeEcho = test.session().audio.length;
    // Immediate post-resume echo (even 8+ near-level windows with no quiet)
    // stays gated and cannot admit an interruption while quietWindowsToRearm is active.
    for (let index = 0; index < 12; index++) test.track.frame(1);
    await vi.waitFor(() =>
      expect(test.session().audio).toHaveLength(beforePostResumeEcho + 12),
    );
    expect(
      test
        .session()
        .audio.slice(beforePostResumeEcho)
        .every((frame) => frame.every((sample) => sample === 0)),
    ).toBe(true);
    // Provider onset right after post-resume echo cannot cancel the reply either.
    test.session().emit({ type: "speech_started", itemId: "post-resume-echo" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(test.source().clears).toBe(1);
    expect(test.ofType("reply_interrupted")).toHaveLength(0);
    expect(test.session().cancel).not.toHaveBeenCalled();
    // 10 quiet windows (320 ms) rearm pausing and admission for a fresh interruption.
    for (let index = 0; index < 10; index++) test.track.frame(0);
    for (let index = 0; index < 10; index++) test.track.frame(1);
    await vi.waitFor(() => expect(test.source().clears).toBe(2));
    expect(test.session().cancel).not.toHaveBeenCalled();
    test.session().emit({ type: "speech_started", itemId: "item-b" });
    await vi.waitFor(() =>
      expect(test.ofType("reply_interrupted")).toHaveLength(1),
    );
    expect(test.session().cancel).toHaveBeenCalledOnce();
    await test.shutdown();
  });

  it("retains the opening 10 ms frame in pre-roll across a 320 ms borderline interruption", async () => {
    let bufferedSamples = 0;
    let through = 0;
    let windowMarker = 0;
    const test = await harness({
      openDetector: async () => ({
        async pushPCM(frame: Int16Array) {
          bufferedSamples += frame.length;
          const marker = frame[Math.floor(frame.length / 2)]!;
          if (marker !== 0) windowMarker = marker;
          const out = [];
          while (bufferedSamples >= 512) {
            bufferedSamples -= 512;
            through += 512;
            const current = windowMarker;
            if (marker === 0) windowMarker = 0;
            const speech = current === 1 || current === 4 || current === 42;
            out.push({
              throughSample: through,
              speech,
              // Borderline level (-29 dBFS, below near-voice -26 dBFS, above -30 dBFS)
              // requires the full 320 ms (10 Silero windows) admission path.
              levelDb: current === 1 ? -20 : speech ? -29 : -70,
              probability: speech ? 0.9 : 0.05,
            });
          }
          return out;
        },
        close: () => undefined,
      }),
    });
    // Establish a -20 dBFS foreground reference before playback, then gate with quiet.
    for (let index = 0; index < 12; index++)
      test.track.rawFrame(new Int16Array(240).fill(1), 24_000);
    for (let index = 0; index < 40; index++)
      test.track.rawFrame(new Int16Array(240).fill(0), 24_000);
    // 12 speech + 40 quiet frames, plus 3 pre-roll frames flushed when the
    // first 512-sample Silero window completes on the 4th 10 ms frame.
    await vi.waitFor(() => expect(test.session().audio).toHaveLength(55));
    await answeredTurn(test);
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(2));
    test.source().queued = 400;
    // Prime two 10 ms quiet frames (320 samples @ 16 kHz) so the 512-sample
    // detector window starts misaligned relative to the first speech frame.
    test.track.rawFrame(new Int16Array(240).fill(0), 24_000);
    test.track.rawFrame(new Int16Array(240).fill(0), 24_000);
    const beforeSpeech = test.session().audio.length;
    // First 10 ms speech frame carries a distinct marker (42); followed by 33
    // more 10 ms frames of borderline speech (340 ms total -> 10 windows).
    test.track.rawFrame(new Int16Array(240).fill(42), 24_000);
    for (let index = 0; index < 33; index++)
      test.track.rawFrame(new Int16Array(240).fill(4), 24_000);
    await vi.waitFor(() => expect(test.source().clears).toBe(1));
    await vi.waitFor(() =>
      expect(
        test
          .session()
          .audio.slice(beforeSpeech)
          .some((frame) => frame[0] === 42),
      ).toBe(true),
    );
    await test.shutdown();
  });

  it("releases hearing on an empty fallback completion and reconciles a late final transcript", async () => {
    const test = await harness();
    test
      .session()
      .emit(
        { type: "speech_started", itemId: "item-a" },
        { type: "response_started" },
        { type: "text_delta", text: "Sure.", update: false },
        { type: "transcript_completed", itemId: "item-a", text: "" },
        { type: "response_finished", canceled: false },
      );
    await vi.waitFor(() => expect(test.ofType("reply_done")).toHaveLength(1));
    // Empty fallback never publishes an empty user_turn that would poison client dedup.
    expect(test.ofType("user_turn")).toEqual([]);
    // Late authoritative final transcript arrives after response_finished.
    test.session().emit({
      type: "transcript_completed",
      itemId: "item-a",
      text: "Check my calendar",
    });
    await vi.waitFor(() =>
      expect(test.ofType("user_turn")).toEqual([
        { type: "user_turn", turn_id: turnA, text: "Check my calendar" },
      ]),
    );
    await test.shutdown();
  });

  it("ignores in-flight echo during the post-pause RTT guard and resumes cleanly", async () => {
    const test = await harness();
    await answeredTurn(test);
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(2));
    test.source().queued = 400;
    // 8 windows pause playback; 8 windows of in-flight echo during the RTT guard do not confirm cancel.
    for (let index = 0; index < 8; index++) test.track.frame(1);
    await vi.waitFor(() => expect(test.source().clears).toBe(1));
    for (let index = 0; index < 8; index++) test.track.frame(1);
    for (let index = 0; index < 30; index++) test.track.frame(0);
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(4));
    expect(test.ofType("reply_interrupted")).toHaveLength(0);
    expect(test.session().cancel).not.toHaveBeenCalled();
    await test.shutdown();
  });

  it("bridges brief 64 ms consonant gaps across two-syllable interruptions and pause confirmation", async () => {
    const test = await harness();
    await answeredTurn(test);
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(2));
    test.source().queued = 400;
    // Two syllables (5 + 5 windows) separated by a 64 ms silent consonant gap
    // still accumulate to 320 ms and pause playback.
    for (let index = 0; index < 5; index++) test.track.frame(1);
    test.track.frame(0);
    test.track.frame(0);
    for (let index = 0; index < 5; index++) test.track.frame(1);
    await vi.waitFor(() => expect(test.source().clears).toBe(1));
    expect(test.ofType("reply_interrupted")).toHaveLength(0);
    // After the 9-window RTT guard, two 3-window syllables separated by a 64 ms
    // silent gap still reach 192 ms and confirm local barge-in.
    for (let index = 0; index < 9; index++) test.track.frame(1);
    for (let index = 0; index < 3; index++) test.track.frame(1);
    test.track.frame(0);
    test.track.frame(0);
    for (let index = 0; index < 3; index++) test.track.frame(1);
    await vi.waitFor(() =>
      expect(test.ofType("reply_interrupted")).toHaveLength(1),
    );
    expect(test.session().cancel).toHaveBeenCalledOnce();
    await test.shutdown();
  });

  it("bridges brief AEC double-talk probability and level dips across playback onset, pre-roll, and pause confirmation", async () => {
    let through = 0;
    const test = await harness({
      openDetector: async () => ({
        async pushPCM(frame: Int16Array) {
          through += 512;
          // 1 = foreground (-20 dB, p=0.9), 2 = Silero dip (p=0.42, window.speech=true),
          // 3 = AEC level dip (-35 dB, p=0.8), 42 = opening onset marker (-20 dB, p=0.9), 0 = quiet
          const marker = frame[Math.floor(frame.length / 2)]!;
          const levelDb = marker === 0 ? -70 : marker === 3 ? -35 : -20;
          const probability =
            marker === 0
              ? 0.05
              : marker === 2
                ? 0.42
                : marker === 3
                  ? 0.8
                  : 0.9;
          return [
            {
              throughSample: through,
              speech: marker !== 0,
              levelDb,
              probability,
            },
          ];
        },
        close: () => undefined,
      }),
    });
    // Calibrate foreground reference at -20 dBFS, then gate with quiet.
    for (let index = 0; index < 4; index++) test.track.frame(1);
    for (let index = 0; index < 12; index++) test.track.frame(0);
    await vi.waitFor(() => expect(test.session().audio).toHaveLength(16));
    await answeredTurn(test);
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(2));
    test.source().queued = 400;
    const beforeBargeIn = test.session().audio.length;
    // Opening 4 qualifying windows (starting with marker 42), interrupted by a
    // 64 ms AEC double-talk dip (1 Silero dip + 1 level dip, both rawRejected),
    // followed by 4 more qualifying windows: must pause on window 8 and keep 42.
    test.track.frame(42);
    for (let index = 0; index < 3; index++) test.track.frame(1);
    test.track.frame(2);
    test.track.frame(3);
    for (let index = 0; index < 4; index++) test.track.frame(1);
    await vi.waitFor(() => expect(test.source().clears).toBe(1));
    expect(
      test
        .session()
        .audio.slice(beforeBargeIn)
        .some((frame) => frame[0] === 42),
    ).toBe(true);
    expect(test.ofType("reply_interrupted")).toHaveLength(0);
    // Clear the 8-window post-pause echo-RTT guard, then confirm local barge-in
    // across a 32 ms AEC level dip (2 + dip + 1 = 96 ms).
    for (let index = 0; index < 8; index++) test.track.frame(1);
    test.track.frame(1);
    test.track.frame(1);
    test.track.frame(3);
    test.track.frame(1);
    await vi.waitFor(() =>
      expect(test.ofType("reply_interrupted")).toHaveLength(1),
    );
    expect(test.session().cancel).toHaveBeenCalledOnce();
    await test.shutdown();
  });

  it("drops buffered pre-roll when a dipped onset fails to resume and logs bounded barge-in rejection diagnostics", async () => {
    let through = 0;
    const test = await harness({
      openDetector: async () => ({
        async pushPCM(frame: Int16Array) {
          through += 512;
          // 1 = foreground (-20 dB, p=0.9), 2 = weak echo (-40 dB, p=0.42, window.speech=true), 0 = quiet
          const marker = frame[Math.floor(frame.length / 2)]!;
          return [
            {
              throughSample: through,
              speech: marker !== 0,
              levelDb: marker === 0 ? -70 : marker === 2 ? -40 : -20,
              probability: marker === 0 ? 0.05 : marker === 2 ? 0.42 : 0.9,
            },
          ];
        },
        close: () => undefined,
      }),
    });
    for (let index = 0; index < 4; index++) test.track.frame(1);
    for (let index = 0; index < 12; index++) test.track.frame(0);
    await vi.waitFor(() => expect(test.session().audio).toHaveLength(16));
    await answeredTurn(test);
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(2));
    test.source().queued = 400;
    const beforeEcho = test.session().audio.length;
    // 2 foreground windows followed by 16 weak echo windows: onset aborts after
    // 2 gap windows, pre-roll clears, playback never pauses, and one bounded
    // diagnostic event records both VAD and level rejections.
    test.track.frame(1);
    test.track.frame(1);
    for (let index = 0; index < 16; index++) test.track.frame(2);
    await vi.waitFor(() =>
      expect(test.session().audio).toHaveLength(beforeEcho + 18),
    );
    expect(test.source().clears).toBe(0);
    expect(
      test
        .session()
        .audio.slice(beforeEcho)
        .every((frame) => frame[0] === 0),
    ).toBe(true);
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        voice_session_id: sessionId,
        rejected_windows: 16,
        rejected_vad_windows: 16,
        rejected_level_windows: 16,
        max_input_level_db: -40,
        max_probability: 0.42,
        reference_level_db: -20,
        track_calibrated: true,
        max_interruption_ms: 64,
      }),
      "voice.live.barge_in_rejected",
    );
    await test.shutdown();
  });

  it("keeps a short paused interruption alive past 400 ms so delayed provider confirmation cancels playback", async () => {
    const test = await harness();
    await answeredTurn(test);
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(2));
    test.source().queued = 400;
    for (let index = 0; index < 10; index++) test.track.frame(1);
    await vi.waitFor(() => expect(test.source().clears).toBe(1));
    const afterPause = test.session().audio.length;
    // 16 quiet windows (512 ms) wait for server VAD instead of resuming at 400 ms.
    for (let index = 0; index < 16; index++) test.track.frame(0);
    await vi.waitFor(() =>
      expect(test.session().audio).toHaveLength(afterPause + 16),
    );
    expect(test.source().frames).toHaveLength(2);
    test.session().emit({ type: "speech_started", itemId: "delayed-barge-in" });
    await vi.waitFor(() =>
      expect(test.ofType("reply_interrupted")).toHaveLength(1),
    );
    expect(test.session().cancel).toHaveBeenCalledOnce();
    await test.shutdown();
  });

  it("applies stricter VAD confidence during playback while keeping listening sensitive", async () => {
    let through = 0;
    const test = await harness({
      openDetector: async () => ({
        async pushPCM(frame: Int16Array) {
          through += 512;
          // 1 = high confidence (0.9), 2 = borderline echo (0.55), 0 = quiet (0.05)
          const value = frame[Math.floor(frame.length / 2)]!;
          const probability = value === 1 ? 0.9 : value === 2 ? 0.55 : 0.05;
          return [
            {
              throughSample: through,
              speech: probability >= 0.5,
              levelDb: value === 0 ? -70 : -20,
              probability,
            },
          ];
        },
        close: () => undefined,
      }),
    });
    // Outside playback, 0.55 passes listening.
    test.track.frame(2);
    await vi.waitFor(() => expect(test.session().audio.at(-1)?.[0]).toBe(2));
    await answeredTurn(test);
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(2));
    test.source().queued = 400;
    const beforeEcho = test.session().audio.length;
    // During playback, 0.55 is below playbackVadStart (0.60) and cannot pause or interrupt.
    for (let index = 0; index < 14; index++) test.track.frame(2);
    await vi.waitFor(() =>
      expect(test.session().audio).toHaveLength(beforeEcho + 14),
    );
    expect(test.source().clears).toBe(0);
    expect(
      test
        .session()
        .audio.slice(beforeEcho)
        .every((frame) => frame[0] === 0),
    ).toBe(true);
    // High-confidence speech (0.9) still pauses playback.
    for (let index = 0; index < 10; index++) test.track.frame(1);
    await vi.waitFor(() => expect(test.source().clears).toBe(1));
    await test.shutdown();
  });

  it("keeps filtering between reply chunks and releases the microphone after audio ends", async () => {
    const test = await harness();
    test.track.frame(1);
    for (let index = 0; index < 12; index++) test.track.frame(0);
    await vi.waitFor(() => expect(test.session().audio).toHaveLength(13));
    await answeredTurn(test);
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(2));
    expect(test.source().queued).toBe(0);
    for (let index = 0; index < 12; index++) test.track.frame(3);
    await vi.waitFor(() => expect(test.session().audio).toHaveLength(25));
    expect(
      test
        .session()
        .audio.slice(13)
        .every((frame) => frame[0] === 0),
    ).toBe(true);
    test.session().emit({ type: "audio_done" });
    await new Promise((resolve) => setImmediate(resolve));
    test.track.frame(3);
    await vi.waitFor(() => expect(test.session().audio).toHaveLength(26));
    expect(test.session().audio.at(-1)).toEqual(new Int16Array(320));
    test.track.frame(4);
    await vi.waitFor(() => expect(test.session().audio.at(-1)?.[0]).toBe(4));
    expect(test.session().audio.some((frame) => frame[0] === 3)).toBe(false);
    await test.shutdown();
  });

  it("forwards a brief near-level word with its first frame during playback", async () => {
    const test = await harness();
    test.track.frame(1);
    test.track.frame(0);
    await vi.waitFor(() => expect(test.session().audio).toHaveLength(2));
    await answeredTurn(test);
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(2));
    test.source().queued = 400;
    // A short word need only peak near the user's level. Its tail is softer.
    test.track.frame(4);
    test.track.frame(1);
    await vi.waitFor(() => expect(test.session().audio).toHaveLength(4));
    expect(
      test
        .session()
        .audio.slice(2)
        .every((frame) => frame[0] === 0),
    ).toBe(true);
    for (let index = 0; index < 4; index++) test.track.frame(5);
    await vi.waitFor(() => expect(test.session().audio).toHaveLength(8));
    expect(
      test
        .session()
        .audio.slice(2)
        .every((frame) => frame[0] === 0),
    ).toBe(true);
    test.track.frame(5);
    await vi.waitFor(() =>
      expect(
        test
          .session()
          .audio.slice(2)
          .filter((frame) => frame[0] !== 0)
          .map((frame) => frame[0]),
      ).toEqual([4, 1, 5, 5, 5, 5, 5]),
    );
    expect(test.source().clears).toBe(0);
    await test.shutdown();
  });

  it("does not admit or pause playback on a single transient spike followed by weak echo tails", async () => {
    const test = await harness();
    test.track.frame(1);
    test.track.frame(0);
    await vi.waitFor(() => expect(test.session().audio).toHaveLength(2));
    await answeredTurn(test);
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(2));
    test.source().queued = 400;
    // One 32 ms transient at the user's level followed by weak echo tails
    // (-34 dBFS, below the -30 dBFS base floor) must neither admit nor pause.
    test.track.frame(1);
    for (let index = 0; index < 11; index++) test.track.frame(5);
    await vi.waitFor(() => expect(test.session().audio).toHaveLength(14));
    expect(test.source().clears).toBe(0);
    expect(
      test
        .session()
        .audio.slice(2)
        .every((frame) => frame[0] === 0),
    ).toBe(true);
    await test.shutdown();
  });

  it("does not pause playback when a short near-level word trails into weak echo", async () => {
    const test = await harness();
    test.track.frame(1);
    test.track.frame(0);
    await vi.waitFor(() => expect(test.session().audio).toHaveLength(2));
    await answeredTurn(test);
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(2));
    test.source().queued = 400;
    // Two foreground windows peak near the user's level, then trail into weak
    // -34 dBFS frames beyond 320 ms: the short word is forwarded, but playback
    // is never paused without sustained foreground-level speech.
    test.track.frame(4);
    test.track.frame(1);
    for (let index = 0; index < 10; index++) test.track.frame(5);
    await vi.waitFor(() =>
      expect(
        test
          .session()
          .audio.slice(2)
          .filter((frame) => frame[0] !== 0)
          .map((frame) => frame[0]),
      ).toEqual([4, 1, ...Array(10).fill(5)]),
    );
    expect(test.source().clears).toBe(0);
    await test.shutdown();
  });

  it("resumes a paused reply without stretching quiet time on weak residual echo", async () => {
    const test = await harness();
    for (let index = 0; index < 4; index++) test.track.frame(1);
    for (let index = 0; index < 12; index++) test.track.frame(0);
    await vi.waitFor(() => expect(test.session().audio).toHaveLength(16));
    await answeredTurn(test);
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(2));
    test.source().queued = 400;
    // 8 loud frames pause playback; 30 weak residual echo frames (-34 dBFS,
    // below the -32 dBFS base floor) must neither confirm cancel nor reset
    // the 960 ms resume timer.
    for (let index = 0; index < 8; index++) test.track.frame(1);
    await vi.waitFor(() => expect(test.source().clears).toBe(1));
    for (let index = 0; index < 30; index++) test.track.frame(5);
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(4));
    expect(test.ofType("reply_interrupted")).toHaveLength(0);
    expect(test.session().cancel).not.toHaveBeenCalled();
    await test.shutdown();
  });

  it("preserves the barge-in turn foreground level across a soft post-interrupt tail", async () => {
    const test = await harness();
    for (let index = 0; index < 4; index++) test.track.frame(1);
    for (let index = 0; index < 12; index++) test.track.frame(0);
    await vi.waitFor(() => expect(test.session().audio).toHaveLength(16));
    await answeredTurn(test);
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(2));
    test.source().queued = 400;
    // Loud barge-in during playback (-20 dBFS), confirmed by provider.
    for (let index = 0; index < 10; index++) test.track.frame(1);
    await vi.waitFor(() => expect(test.source().clears).toBe(1));
    test.session().emit({ type: "speech_started", itemId: "item-b" });
    await vi.waitFor(() =>
      expect(test.ofType("reply_interrupted")).toHaveLength(1),
    );
    // Only the softer dying tail (-29 dBFS) arrives after playback ends.
    for (let index = 0; index < 4; index++) test.track.frame(4);
    for (let index = 0; index < 12; index++) test.track.frame(0);
    await vi.waitFor(() =>
      expect(
        test.session().audio.filter((frame) => frame[0] === 4),
      ).toHaveLength(4),
    );
    // Next reply starts: userLevelDb must stay near -20 dBFS (not plunge to -29 dBFS),
    // so -35 dBFS echo stays rejected during the new reply.
    test
      .session()
      .emit(
        { type: "response_finished", canceled: true },
        { type: "transcript_completed", itemId: "item-b", text: "wait" },
        { type: "response_started" },
        { type: "text_delta", text: "ok", update: false },
        { type: "audio_started", update: false },
        { type: "audio_delta", pcm: new Int16Array(960).fill(7) },
      );
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(4));
    test.source().queued = 400;
    const beforeEcho = test.session().audio.length;
    const clearsBeforeEcho = test.source().clears;
    for (let index = 0; index < 14; index++) test.track.frame(3);
    await vi.waitFor(() =>
      expect(test.session().audio).toHaveLength(beforeEcho + 14),
    );
    expect(test.source().clears).toBe(clearsBeforeEcho);
    expect(
      test
        .session()
        .audio.slice(beforeEcho)
        .every((frame) => frame[0] === 0),
    ).toBe(true);
    await test.shutdown();
  });

  it("holds a borderline interruption until sustained and forwards its buffered onset", async () => {
    const test = await harness();
    test.track.frame(1);
    test.track.frame(0);
    await vi.waitFor(() => expect(test.session().audio).toHaveLength(2));
    await answeredTurn(test);
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(2));
    test.source().queued = 400;
    // A weak tail after a borderline syllable cannot open the gate.
    for (let index = 0; index < 4; index++) test.track.frame(4);
    for (let index = 0; index < 4; index++) test.track.frame(5);
    for (let index = 0; index < 24; index++) test.track.frame(0);
    await vi.waitFor(() => expect(test.session().audio).toHaveLength(34));
    expect(
      test
        .session()
        .audio.slice(2)
        .every((frame) => frame[0] === 0),
    ).toBe(true);
    for (let index = 0; index < 7; index++) test.track.frame(4);
    await vi.waitFor(() => expect(test.session().audio).toHaveLength(41));
    expect(
      test
        .session()
        .audio.slice(2)
        .every((frame) => frame[0] === 0),
    ).toBe(true);
    test.track.frame(4);
    await vi.waitFor(() =>
      expect(
        test.session().audio.filter((frame) => frame[0] === 4),
      ).toHaveLength(8),
    );
    await test.shutdown();
  });

  it("hears quieter speech than the user's own as someone else in the room", async () => {
    const test = await harness();
    // Learn the user's level before the reply begins.
    for (let index = 0; index < 5; index++) test.track.frame(1);
    for (let index = 0; index < 16; index++) test.track.frame(0);
    await vi.waitFor(() => expect(test.session().audio).toHaveLength(21));
    await answeredTurn(test);
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(2));
    test.source().queued = 400;
    const beforeDistant = test.session().audio.length;
    // Someone farther away talks over the reply, longer than a pause needs.
    for (let index = 0; index < 14; index++) test.track.frame(3);
    await vi.waitFor(() =>
      expect(test.session().audio.length).toBe(beforeDistant + 14),
    );
    expect(test.source().clears).toBe(0);
    // It is gated like quiet: the provider hears silence.
    expect(
      test
        .session()
        .audio.slice(beforeDistant)
        .every((frame) => frame.every((sample) => sample === 0)),
    ).toBe(true);
    await test.shutdown();
  });

  it.each([false, true])(
    "filters distant speech while listening without losing a soft foreground onset or tail (after reply: %s)",
    async (afterReply) => {
      const test = await harness();
      for (let index = 0; index < 5; index++) test.track.frame(1);
      for (let index = 0; index < 12; index++) test.track.frame(0);
      await vi.waitFor(() => expect(test.session().audio).toHaveLength(17));
      if (afterReply) {
        await answeredTurn(test);
        await vi.waitFor(() => expect(test.source().frames).toHaveLength(2));
        test.source().queued = 400;
        for (let index = 0; index < 12; index++) test.track.frame(3);
        await vi.waitFor(() => expect(test.session().audio).toHaveLength(29));
        expect(test.session().audio.at(-1)).toEqual(new Int16Array(320));
        test.session().emit({ type: "response_finished", canceled: false });
        test.source().queued = 0;
      }
      const beforeDistant = test.session().audio.length;
      // A long background conversation cannot lower the foreground calibration.
      for (let index = 0; index < 80; index++) test.track.frame(3);
      await vi.waitFor(() =>
        expect(test.session().audio).toHaveLength(beforeDistant + 80),
      );
      expect(
        test
          .session()
          .audio.slice(beforeDistant)
          .every((frame) => frame.every((sample) => sample === 0)),
      ).toBe(true);
      test.track.frame(4);
      test.track.frame(5);
      await vi.waitFor(() => expect(test.session().audio.at(-1)?.[0]).toBe(5));
      // A soft opening and its softer tail pass immediately, without replaying the rejected voice.
      expect(
        test
          .session()
          .audio.slice(beforeDistant + 80)
          .map((frame) => frame[0]),
      ).toEqual([4, 5]);
      expect(test.source().clears).toBe(0);
      await test.shutdown();
    },
  );

  it("refreshes the foreground level from each listening turn so a loud turn does not lock out a softer next turn", async () => {
    const test = await harness();
    // Initial loud turn (-20 dBFS), then quiet.
    for (let index = 0; index < 4; index++) test.track.frame(1);
    for (let index = 0; index < 12; index++) test.track.frame(0);
    await vi.waitFor(() => expect(test.session().audio).toHaveLength(16));
    test.session().emit({ type: "response_started" });
    test.session().emit({ type: "response_finished", canceled: false });
    // Next turn speaks at -29 dBFS (within 10 dB of -20 dBFS); response_started refreshes
    // userLevelDb to -29 dBFS so a subsequent -35 dBFS turn (within 10 dB of -29) passes.
    for (let index = 0; index < 4; index++) test.track.frame(4);
    for (let index = 0; index < 12; index++) test.track.frame(0);
    await vi.waitFor(() => expect(test.session().audio).toHaveLength(36));
    test.session().emit({ type: "response_started" });
    test.session().emit({ type: "response_finished", canceled: false });
    const beforeSoft = test.session().audio.length;
    test.track.frame(3);
    await vi.waitFor(() =>
      expect(test.session().audio.length).toBeGreaterThan(beforeSoft),
    );
    expect(test.session().audio.at(-1)?.[0]).toBe(3);
    await test.shutdown();
  });

  it("does not let a loud barge-in or plosive spikes ratchet the foreground reference above normal speech", async () => {
    let through = 0;
    const test = await harness({
      openDetector: async () => ({
        async pushPCM(frame: Int16Array) {
          through += 512;
          // 1 = normal (-23 dBFS), 2 = shout/plosive (-11 dBFS), 3 = AEC double-talk (-31 dBFS), 0 = quiet
          const marker = frame[Math.floor(frame.length / 2)]!;
          const levelDb =
            marker === 2 ? -11 : marker === 1 ? -23 : marker === 3 ? -31 : -70;
          const speech = marker !== 0;
          return [
            {
              throughSample: through,
              speech,
              levelDb,
              probability: speech ? 0.9 : 0.05,
            },
          ];
        },
        close: () => undefined,
      }),
    });
    // Establish normal -23 dBFS speaking level with two loud -11 dBFS plosive spikes mixed in.
    for (let index = 0; index < 4; index++) test.track.frame(1);
    test.track.frame(2);
    test.track.frame(2);
    for (let index = 0; index < 4; index++) test.track.frame(1);
    for (let index = 0; index < 12; index++) test.track.frame(0);
    await vi.waitFor(() => expect(test.session().audio).toHaveLength(22));
    await answeredTurn(test);
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(2));
    test.source().queued = 400;
    // User shouts at -11 dBFS to barge in during playback and confirms locally.
    for (let index = 0; index < 19; index++) test.track.frame(2);
    await vi.waitFor(() =>
      expect(test.ofType("reply_interrupted")).toHaveLength(1),
    );
    for (let index = 0; index < 12; index++) test.track.frame(0);
    // Start a second reply: the reference must remain anchored near -23 dBFS,
    // so both normal speech (-23 dBFS) and AEC-attenuated double-talk (-31 dBFS)
    // still pause and interrupt playback cleanly.
    test
      .session()
      .emit(
        { type: "response_finished", canceled: true },
        { type: "transcript_completed", itemId: "item-b", text: "hold on" },
        { type: "response_started" },
        { type: "text_delta", text: "second reply", update: false },
        { type: "audio_started", update: false },
        { type: "audio_delta", pcm: new Int16Array(960).fill(7) },
      );
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(4));
    test.source().queued = 400;
    const clearsBefore = test.source().clears;
    for (let index = 0; index < 8; index++) test.track.frame(3);
    await vi.waitFor(() => expect(test.source().clears).toBe(clearsBefore + 1));
    for (let index = 0; index < 11; index++) test.track.frame(3);
    await vi.waitFor(() =>
      expect(test.ofType("reply_interrupted")).toHaveLength(2),
    );
    await test.shutdown();
  });

  it("uses listening VAD sensitivity after the post-pause echo guard and tolerates delayed provider confirmation up to 900 ms", async () => {
    let through = 0;
    const test = await harness({
      openDetector: async () => ({
        async pushPCM(frame: Int16Array) {
          through += 512;
          // 1 = strong speech (0.9), 2 = moderate listening speech (0.55), 0 = quiet
          const marker = frame[Math.floor(frame.length / 2)]!;
          const probability = marker === 1 ? 0.9 : marker === 2 ? 0.55 : 0.05;
          return [
            {
              throughSample: through,
              speech: probability >= 0.5,
              levelDb: marker === 0 ? -70 : -20,
              probability,
            },
          ];
        },
        close: () => undefined,
      }),
    });
    await answeredTurn(test);
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(2));
    test.source().queued = 400;
    // 8 high-confidence windows pause playback.
    for (let index = 0; index < 8; index++) test.track.frame(1);
    await vi.waitFor(() => expect(test.source().clears).toBe(1));
    // Wait 28 quiet windows (896 ms < 960 ms resumeQuietSamples): stays paused
    // so delayed provider confirmation can still arrive, and speaker is silent
    // after the 8-window echo guard so 0.55 listening speech confirms locally.
    for (let index = 0; index < 28; index++) test.track.frame(0);
    await vi.waitFor(() =>
      expect(test.session().audio.length).toBeGreaterThanOrEqual(36),
    );
    expect(test.source().frames).toHaveLength(2);
    for (let index = 0; index < 3; index++) test.track.frame(2);
    await vi.waitFor(() =>
      expect(test.ofType("reply_interrupted")).toHaveLength(1),
    );
    expect(test.session().cancel).toHaveBeenCalledOnce();
    await test.shutdown();
  });

  it("drains a partial synthesis without clearing the phone speaker", async () => {
    const test = await harness();
    test.source().queueFrames = true;
    test.session().emit(
      { type: "transcript_completed", itemId: "u-cut", text: "Hi" },
      { type: "response_started" },
      { type: "audio_started", update: false },
      {
        type: "text_delta",
        text: "Opening words. Not delivered.",
        update: false,
      },
      { type: "audio_delta", pcm: pcm(1440) },
      { type: "audio_done", completedText: "Opening words." },
      { type: "response_finished", canceled: false },
    );
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(3));
    expect(test.ofType("reply_done")).toMatchObject([
      { text: "Opening words." },
    ]);
    expect(test.ofType("reply_interrupted")).toHaveLength(0);
    expect(test.ofType("playout_done")).toHaveLength(0);
    test.source().queued = 0;
    await vi.waitFor(() => expect(test.ofType("playout_done")).toHaveLength(1));
    await vi.waitFor(() =>
      expect(test.client.reportLiveReply.mock.calls[0]?.[0]).toMatchObject({
        text: "Opening words.",
        interrupted: true,
      }),
    );
    await test.shutdown();
  });

  it("settles an empty synthesis without publishing speech or waiting for the turn timeout", async () => {
    const test = await harness();
    test
      .session()
      .emit(
        { type: "transcript_completed", itemId: "u-empty", text: "Hi" },
        { type: "response_started" },
        { type: "audio_done", completedText: "" },
        { type: "response_finished", canceled: false },
      );
    await vi.waitFor(() => expect(test.ofType("reply_done")).toHaveLength(1));
    expect(test.ofType("playout_done")).toHaveLength(1);
    expect(test.source().frames).toHaveLength(0);
    expect(test.ofType("reply_interrupted")).toHaveLength(0);
    expect(test.client.reportLiveReply).not.toHaveBeenCalled();
    await test.shutdown();
  });

  it("replaces an unconfirmed caption without saving it as speech", async () => {
    const test = await harness();
    test
      .session()
      .emit(
        { type: "transcript_completed", itemId: "first", text: "Hi" },
        { type: "response_started" },
        { type: "audio_started", update: false },
        { type: "text_delta", text: "This clause was cut off.", update: false },
        { type: "audio_delta", pcm: pcm(480) },
        { type: "audio_done", completedText: "" },
        { type: "response_finished", canceled: false },
      );
    await vi.waitFor(() => expect(test.ofType("playout_done")).toHaveLength(1));
    expect(test.ofType("reply_done")).toMatchObject([{ text: "\u2026" }]);
    expect(test.client.reportLiveReply).not.toHaveBeenCalled();
    await test.shutdown();
  });

  it("retains previous tool speech and the next complete clause on a cutoff", async () => {
    const test = await harness();
    test
      .session()
      .emit(
        { type: "transcript_completed", itemId: "first", text: "Hi" },
        { type: "response_started" },
        { type: "audio_started", update: false },
        { type: "text_delta", text: "Checking.", update: false },
        { type: "audio_delta", pcm: pcm(480) },
        { type: "audio_done" },
        { type: "audio_started", update: false },
        { type: "text_delta", text: " A partial result. Next.", update: false },
        { type: "audio_delta", pcm: pcm(480) },
        { type: "audio_done", completedText: "Next." },
        { type: "response_finished", canceled: false },
      );
    await vi.waitFor(() => expect(test.ofType("playout_done")).toHaveLength(1));
    expect(test.ofType("reply_done")).toMatchObject([
      { text: "Checking. Next." },
    ]);
    await vi.waitFor(() =>
      expect(test.client.reportLiveReply.mock.calls[0]?.[0]).toMatchObject({
        text: "Checking. Next.",
        interrupted: true,
      }),
    );
    await test.shutdown();
  });

  it("defers playout_done and skips underrun logging across a pre-tool audio_done pause", async () => {
    const test = await harness();
    test
      .session()
      .emit(
        { type: "transcript_completed", itemId: "u-tool", text: "Check mail" },
        { type: "response_started" },
        { type: "audio_started", update: false },
        { type: "text_delta", text: "Checking now.", update: false },
        { type: "audio_delta", pcm: pcm(480) },
        { type: "audio_done" },
      );
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(1));
    // Simulate a tool call gap well above playbackStallMs before follow-up audio arrives.
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(test.ofType("playout_done")).toHaveLength(0);
    test
      .session()
      .emit(
        { type: "audio_started", update: false },
        { type: "audio_delta", pcm: pcm(480) },
        { type: "audio_done" },
        { type: "response_finished", canceled: false },
      );
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(2));
    await vi.waitFor(() => expect(test.ofType("reply_done")).toHaveLength(1));
    await vi.waitFor(() => expect(test.ofType("playout_done")).toHaveLength(1));
    expect(logger.warn).not.toHaveBeenCalledWith(
      expect.anything(),
      "Voice live reply playback underrun",
    );
    await test.shutdown();
  });

  it("filters faint speech from the start and learns a softly spoken foreground voice", async () => {
    const test = await harness();
    for (let index = 0; index < 12; index++) test.track.frame(6);
    await vi.waitFor(() => expect(test.session().audio).toHaveLength(12));
    expect(
      test
        .session()
        .audio.every((frame) => frame.every((sample) => sample === 0)),
    ).toBe(true);
    test.track.frame(7);
    test.track.frame(8);
    await vi.waitFor(() => expect(test.session().audio).toHaveLength(14));
    expect(
      test
        .session()
        .audio.slice(12)
        .map((frame) => frame[0]),
    ).toEqual([7, 8]);
    await test.shutdown();
  });

  it("keeps an open listening gate continuous across a soft dip without punching mid-word silence", async () => {
    const test = await harness();
    test.track.frame(1);
    test.track.frame(6);
    test.track.frame(1);
    await vi.waitFor(() => expect(test.session().audio).toHaveLength(3));
    expect(test.session().audio.map((frame) => frame[0])).toEqual([1, 6, 1]);
    await test.shutdown();
  });

  it("does not cut off the opening turn when voice level drops after a loud start while AGC settles", async () => {
    const test = await harness();
    // Loud opening syllable (-20 dBFS), then 15 dB softer continuation (-35 dBFS)
    // across 15 windows (480 ms > quietGateSamples) in the same opening turn.
    test.track.frame(1);
    test.track.frame(1);
    for (let index = 0; index < 15; index++) test.track.frame(3);
    await vi.waitFor(() => expect(test.session().audio).toHaveLength(17));
    expect(test.session().audio.map((frame) => frame[0])).toEqual([
      1,
      1,
      ...Array<number>(15).fill(3),
    ]);
    await test.shutdown();
  });

  it("keeps an admitted barge-in gate open across a brief soft syllable while playback is paused", async () => {
    const test = await harness();
    await answeredTurn(test);
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(2));
    test.source().queued = 400;
    // 10 loud frames (320 ms) admit barge-in and pause playback.
    const beforeBargeIn = test.session().audio.length;
    for (let index = 0; index < 10; index++) test.track.frame(1);
    await vi.waitFor(() => expect(test.source().clears).toBe(1));
    // A single soft syllable (frame 3 = -35 dBFS, rejectedSpeech during pause)
    // must not slam the already-admitted barge-in gate into silence mid-word.
    const beforeDip = test.session().audio.length;
    test.track.frame(3);
    test.track.frame(1);
    await vi.waitFor(() =>
      expect(test.session().audio.length).toBeGreaterThanOrEqual(beforeDip + 2),
    );
    expect(beforeDip).toBeGreaterThan(beforeBargeIn);
    expect(
      test
        .session()
        .audio.slice(beforeDip, beforeDip + 2)
        .map((frame) => frame[0]),
    ).toEqual([3, 1]);
    await test.shutdown();
  });

  it("relearns the foreground level when the microphone track changes", async () => {
    const test = await harness();
    for (let index = 0; index < 3; index++) test.track.frame(1);
    for (let index = 0; index < 16; index++) test.track.frame(0);
    await vi.waitFor(() => expect(test.session().audio).toHaveLength(19));
    await answeredTurn(test);
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(2));
    test.source().queued = 400;
    const beforeDistant = test.session().audio.length;
    test.track.frame(3);
    await vi.waitFor(() =>
      expect(test.session().audio).toHaveLength(beforeDistant + 1),
    );
    expect(test.session().audio.at(-1)?.[0]).toBe(0);
    // Changing tracks resets foreground calibration so a softer new mic (-35 dBFS) can interrupt.
    const replacement = new rtc.Track();
    test.room.emit("subscribed", replacement, { source: 1 }, publisher);
    for (let index = 0; index < 10; index++) replacement.frame(3);
    await vi.waitFor(() => expect(test.source().clears).toBe(1));
    await test.shutdown();
  });

  it.each(["opening", "inference"] as const)(
    "keeps microphone audio flowing if local VAD fails during %s",
    async (stage) => {
      const close = vi.fn();
      const test = await harness({
        openDetector: async () => {
          if (stage === "opening") throw new Error("Detector unavailable");
          return {
            pushPCM: async () => {
              throw new Error("Inference unavailable");
            },
            close,
          };
        },
      });
      test.track.frame(7);
      await vi.waitFor(() => expect(test.session().audio.at(-1)?.[0]).toBe(7));
      if (stage === "inference") expect(close).toHaveBeenCalledOnce();
      await test.shutdown();
    },
  );

  it("sends silence after a moment of local quiet and the held onset when speech resumes", async () => {
    const test = await harness();
    const start = test.session().audio.length;
    const frames = async (value: number, count: number) => {
      const sent = test.session().audio.length;
      for (let index = 0; index < count; index++) test.track.frame(value);
      await vi.waitFor(() =>
        expect(test.session().audio.length).toBeGreaterThanOrEqual(
          sent + count,
        ),
      );
    };
    // The fake detector hears speech in frames of 1; 2 is room noise. Each
    // frame is one 512-sample window, so the ninth quiet one passes 288 ms.
    await frames(1, 5);
    await frames(2, 14);
    await frames(1, 1);
    const sent = test
      .session()
      .audio.slice(start)
      .map((frame) => frame[0]);
    expect(sent).toEqual([
      ...Array(5).fill(1),
      ...Array(8).fill(2),
      ...Array(6).fill(0),
      // The noise held while gated goes first, then the speech.
      ...Array(6).fill(2),
      1,
    ]);
    expect(test.session().audio.at(-8)).toEqual(new Int16Array(320));
    await test.shutdown();
  });
  it("asks for a reply when server VAD ends a turn and none starts", async () => {
    vi.useFakeTimers();
    const test = await harness();
    test.session().emit({
      type: "transcript_completed",
      itemId: "item-a",
      text: "Let me think, check today's schedule for me",
    });
    await vi.advanceTimersByTimeAsync(2_400);
    expect(test.session().respond).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(test.session().respond).toHaveBeenCalledOnce();
    // A turn the model answers needs no nudge.
    test
      .session()
      .emit(
        { type: "transcript_completed", itemId: "item-b", text: "What else" },
        { type: "response_started" },
      );
    await vi.advanceTimersByTimeAsync(3_000);
    expect(test.session().respond).toHaveBeenCalledOnce();
    await test.shutdown();
  });

  it("retries a reply report while the Human turn is not yet saved", async () => {
    const test = await harness();
    test.client.reportLiveReply
      .mockRejectedValueOnce(new TeamHubVoiceRuntimeError(409))
      .mockResolvedValueOnce({ event_id: "e", status: "accepted" });
    await answeredTurn(test);
    test.session().emit({ type: "response_finished", canceled: false });
    await vi.waitFor(
      () => expect(test.client.reportLiveReply).toHaveBeenCalledTimes(2),
      { timeout: 2_000 },
    );
    await test.shutdown();
  });

  it("serializes reply reports in turn order while an earlier turn retries 409", async () => {
    const test = await harness();
    const startedTexts: string[] = [];
    const acceptedTexts: string[] = [];
    let firstTurnAttempts = 0;
    let releaseFirstTurn!: () => void;
    const firstTurnBlocked = new Promise<void>((resolve) => {
      releaseFirstTurn = resolve;
    });
    test.client.reportLiveReply.mockImplementation(
      async (reply: { event_id: string }) => {
        const text = (reply as { event_id: string; text?: string }).text ?? "";
        startedTexts.push(text);
        if (text === "First reply") {
          firstTurnAttempts += 1;
          if (firstTurnAttempts === 1) {
            throw new TeamHubVoiceRuntimeError(409);
          }
          await firstTurnBlocked;
        }
        acceptedTexts.push(text);
        return { event_id: reply.event_id, status: "accepted" as const };
      },
    );
    test
      .session()
      .emit(
        { type: "transcript_completed", itemId: "item-1", text: "First turn" },
        { type: "response_started" },
        { type: "text_delta", text: "First reply", update: false },
        { type: "response_finished", canceled: false },
      );
    await vi.waitFor(() => expect(firstTurnAttempts).toBe(2), {
      timeout: 2_000,
    });
    // Second turn finishes while Turn 1 is actively retrying its 409.
    test
      .session()
      .emit(
        { type: "transcript_completed", itemId: "item-2", text: "Second turn" },
        { type: "response_started" },
        { type: "text_delta", text: "Second reply", update: false },
        { type: "response_finished", canceled: false },
      );
    await vi.waitFor(() => expect(test.ofType("reply_done")).toHaveLength(2), {
      timeout: 2_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    // Turn 2 must wait behind Turn 1 instead of overtaking it.
    expect(startedTexts).toEqual(["First reply", "First reply"]);
    expect(acceptedTexts).toEqual([]);

    releaseFirstTurn();
    await vi.waitFor(() => expect(acceptedTexts).toHaveLength(2), {
      timeout: 2_000,
    });
    expect(startedTexts).toEqual([
      "First reply",
      "First reply",
      "Second reply",
    ]);
    expect(acceptedTexts).toEqual(["First reply", "Second reply"]);
    await test.shutdown();
  });

  it("yields the ordering gate for a permanently 409 turn so later replies still save during shutdown", async () => {
    const test = await harness({
      replyRetryBudgetMs: 800,
      replyOrderHoldMs: 150,
    });
    const acceptedTexts: string[] = [];
    let stuckAttempts = 0;
    let markFirstStuckStarted!: () => void;
    const firstStuckStarted = new Promise<void>((resolve) => {
      markFirstStuckStarted = resolve;
    });
    let releaseFirstStuckAttempt!: () => void;
    const firstStuckAttemptBlocked = new Promise<void>((resolve) => {
      releaseFirstStuckAttempt = resolve;
    });
    test.client.reportLiveReply.mockImplementation(
      async (reply: { event_id: string }) => {
        const text = (reply as { event_id: string; text?: string }).text ?? "";
        if (text === "Stuck reply") {
          stuckAttempts += 1;
          if (stuckAttempts === 1) {
            markFirstStuckStarted();
            await firstStuckAttemptBlocked;
          }
          throw new TeamHubVoiceRuntimeError(409);
        }
        acceptedTexts.push(text);
        return { event_id: reply.event_id, status: "accepted" as const };
      },
    );
    try {
      test.session().emit(
        {
          type: "transcript_completed",
          itemId: "item-1",
          text: "First turn",
        },
        { type: "response_started" },
        { type: "text_delta", text: "Stuck reply", update: false },
        { type: "response_finished", canceled: false },
      );
      await firstStuckStarted;
      test.session().emit(
        {
          type: "transcript_completed",
          itemId: "item-2",
          text: "Second turn",
        },
        { type: "response_started" },
        { type: "text_delta", text: "Second reply", update: false },
        { type: "response_finished", canceled: false },
      );
      await vi.waitFor(
        () => expect(test.ofType("reply_done")).toHaveLength(2),
        {
          timeout: 2_000,
          interval: 10,
        },
      );
      // Turn 2 must initially wait behind Turn 1's bounded ordering gate.
      expect(acceptedTexts).toEqual([]);
      // Start shutdown while Turn 1 is still blocked on attempt 1 so Turn 2 can
      // only save if `replyOrderHoldMs` yields `orderGate` before Turn 1 finishes.
      const shutdownPromise = test.shutdown();
      await vi.waitFor(() => expect(acceptedTexts).toEqual(["Second reply"]), {
        timeout: 1_000,
        interval: 15,
      });
      expect(stuckAttempts).toBe(1);
      releaseFirstStuckAttempt();
      await shutdownPromise;
      expect(stuckAttempts).toBeGreaterThan(1);
      expect(acceptedTexts).toEqual(["Second reply"]);
    } finally {
      releaseFirstStuckAttempt();
    }
  });

  it("skips reporting a reply until a non-empty user_turn has been published", async () => {
    const test = await harness();
    test
      .session()
      .emit(
        { type: "speech_started", itemId: "item-empty" },
        { type: "response_started" },
        { type: "text_delta", text: "Fallback reply", update: false },
        { type: "transcript_completed", itemId: "item-empty", text: "" },
        { type: "response_finished", canceled: false },
      );
    await vi.waitFor(() => expect(test.ofType("reply_done")).toHaveLength(1), {
      timeout: 2_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(test.client.reportLiveReply).not.toHaveBeenCalled();

    // Once the authoritative final transcript arrives, user_turn publishes and
    // the reply is persisted.
    test.session().emit({
      type: "transcript_completed",
      itemId: "item-empty",
      text: "Late final words",
    });
    await vi.waitFor(
      () => expect(test.client.reportLiveReply).toHaveBeenCalledOnce(),
      { timeout: 2_000 },
    );
    expect(test.client.reportLiveReply.mock.calls[0]![0]).toMatchObject({
      text: "Fallback reply",
    });
    await test.shutdown();
  });

  it("forwards page context from the publisher only, as a note", async () => {
    const test = await harness();
    test.send({ type: "context", text: "On the Pocket Note page" });
    test.send(
      { type: "context", text: "Impostor" },
      { identity: "someone-else" },
    );
    await vi.waitFor(() => expect(test.session().note).toHaveBeenCalledOnce());
    expect(test.session().note).toHaveBeenCalledWith("On the Pocket Note page");
    await test.shutdown();
  });

  it("defers context notes while local speech waits for server VAD and flushes on speech_started", async () => {
    const test = await harness();
    // Open the local speech gate before server VAD emits speech_started.
    test.track.frame(1);
    await vi.waitFor(() => expect(test.session().audio).toHaveLength(1));
    test.send({ type: "context", text: "On the Room page" });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(test.session().note).not.toHaveBeenCalled();
    test.session().emit({ type: "speech_started", itemId: "u1" });
    await vi.waitFor(() => expect(test.session().note).toHaveBeenCalledOnce());
    expect(test.session().note).toHaveBeenCalledWith("On the Room page");
    await test.shutdown();
  });

  it("logs the publisher's audio stats, at most one report per gap", async () => {
    const test = await harness();
    test.send({
      type: "audio_stats",
      audio: { interval_ms: 10_000, concealed_samples: 960, packets_sent: 500 },
    });
    test.send(
      { type: "audio_stats", audio: { interval_ms: 10_000 } },
      { identity: "someone-else" },
    );
    test.send({ type: "audio_stats", audio: { interval_ms: 5 } });
    const logged = logger.info.mock.calls.filter(
      (call) => call[1] === "Voice live client audio stats",
    );
    expect(logged).toHaveLength(1);
    expect(logged[0]![0]).toMatchObject({
      voiceSessionId: sessionId,
      intervalMs: 10_000,
      concealedSamples: 960,
      micPacketsSent: 500,
    });
    expect(test.session().note).not.toHaveBeenCalled();
    await test.shutdown();
  });

  it("forwards publisher microphone mute state only", async () => {
    const test = await harness();
    test.room.emit("muted", { source: 1 }, { identity: "someone-else" });
    test.room.emit("muted", { source: 1 }, publisher);
    test.room.emit("unmuted", { source: 1 }, publisher);
    expect(test.session().mute).toHaveBeenCalledOnce();
    expect(test.session().unmute).toHaveBeenCalledOnce();
    await test.shutdown();
  });

  it("reconnects on a transient loss three times and fails the session after that", async () => {
    const test = await harness();
    for (const count of [2, 3, 4]) {
      test.session().fail(new LiveSessionError("live_socket_closed", true));
      await vi.waitFor(() => expect(test.sessions).toHaveLength(count));
    }
    test.session().fail(new LiveSessionError("live_socket_closed", true));
    await vi.waitFor(() =>
      expect(test.ofType("session_failure")).toEqual([
        { type: "session_failure", code: "live_socket_closed" },
      ]),
    );
    await test.shutdown();
  });

  it("ends the job when the publisher leaves", async () => {
    const test = await harness();
    test.room.emit("left", publisher);
    expect(test.ctx.shutdown).toHaveBeenCalledWith("voice publisher left");
    await test.shutdown();
  });

  it("keeps a fast start_task quiet using plannedSpeech before TTS emits audio_started and finishes only on response_finished", async () => {
    const test = await harness({
      toolOutput: () => JSON.stringify({ status: "started", task_id: "t1" }),
    });
    test.session().emit(
      {
        type: "transcript_completed",
        itemId: "item-fast",
        text: "Research vendors",
      },
      { type: "response_started" },
      {
        type: "function_calls",
        update: false,
        plannedSpeech: "I will start that background task now.",
        calls: [
          {
            callId: "call-fast-start",
            name: "start_task",
            arguments: JSON.stringify({
              goal: "Research vendors",
              surface: "workspace",
            }),
          },
        ],
      },
    );
    await vi.waitFor(() =>
      expect(test.session().sendToolResults).toHaveBeenCalledOnce(),
    );
    expect(test.session().sendToolResults).toHaveBeenCalledWith(
      [
        {
          callId: "call-fast-start",
          output: JSON.stringify({ status: "started", task_id: "t1" }),
        },
      ],
      { reply: false },
    );
    // Reply stays open until planned opening TTS finishes and emits response_finished.
    expect(test.ofType("reply_done")).toHaveLength(0);

    test.session().emit(
      { type: "audio_started", update: false },
      {
        type: "text_delta",
        text: "I will start that background task now.",
        update: false,
      },
      { type: "audio_delta", pcm: pcm(960) },
      { type: "audio_done" },
      { type: "response_finished", canceled: false },
    );
    await vi.waitFor(() => expect(test.ofType("reply_done")).toHaveLength(1));
    expect(test.ofType("reply_done")[0]).toMatchObject({
      text: "I will start that background task now.",
    });
    await test.shutdown();
  });

  it("still replies after start_task when plannedSpeech ends mid-sentence", async () => {
    const test = await harness({
      toolOutput: () => JSON.stringify({ status: "started", task_id: "t2" }),
    });
    test.session().emit(
      {
        type: "transcript_completed",
        itemId: "item-comma",
        text: "Research vendors",
      },
      { type: "response_started" },
      {
        type: "function_calls",
        update: false,
        plannedSpeech: "Sure,",
        calls: [
          {
            callId: "call-comma-start",
            name: "start_task",
            arguments: JSON.stringify({
              goal: "Research vendors",
              surface: "workspace",
            }),
          },
        ],
      },
    );
    await vi.waitFor(() =>
      expect(test.session().sendToolResults).toHaveBeenCalledOnce(),
    );
    expect(test.session().sendToolResults).toHaveBeenCalledWith(
      [
        {
          callId: "call-comma-start",
          output: JSON.stringify({ status: "started", task_id: "t2" }),
        },
      ],
      { reply: true },
    );
    await test.shutdown();
  });
});

describe("LiveVoiceWorker background work", () => {
  const started = () => '{"status":"started","task_id":"t1"}';
  const done = (text = "Notion is 10 dollars, Linear is 8 dollars."): Task => ({
    task_id: "t1",
    started_in_this_call: true,
    goal: "Research three vendors' pricing",
    surface: "workspace",
    state: "reported",
    replies: [{ message_id: "m1", text }],
  });

  /** A turn whose quiet hand-off already finished, with nothing playing. */
  async function handedOff(test: Test) {
    await answeredTurn(test, "Let me check.");
    await startTask(test);
    test.session().emit({ type: "response_finished", canceled: false });
    await vi.waitFor(() => expect(test.ofType("reply_done")).toHaveLength(1));
    await vi.waitFor(() =>
      expect(test.client.listLiveTasks).toHaveBeenCalled(),
    );
  }

  it("tells an approval wait without the usual pause, a report after it", async () => {
    const test = await harness({ toolOutput: started, updateGapMs: 60_000 });
    await handedOff(test);
    test.setTasks([{ ...done(), state: "waiting_for_approval", replies: [] }]);
    await vi.waitFor(() => expect(test.session().tell).toHaveBeenCalledOnce());
    expect(test.session().tell.mock.calls[0]![0]).toContain("approve");
    test.setTasks([done()]);
    await new Promise((resolve) => setTimeout(resolve, 80));
    // The report waits for the pause after the last words.
    expect(test.session().tell).toHaveBeenCalledOnce();
    await test.shutdown();
  });

  it("keeps background speech in place when shared input settles empty", async () => {
    const test = await harness({ toolOutput: started, updateGapMs: 0 });
    await handedOff(test);
    test.setTasks([done()]);
    await vi.waitFor(() => expect(test.session().tell).toHaveBeenCalledOnce());
    const frames = test.source().frames.length;
    test
      .session()
      .emit(
        { type: "response_started" },
        { type: "speech_started", itemId: "noise", source: "shared_vad" },
        { type: "audio_started", update: true },
        { type: "text_delta", text: "The report is ready.", update: true },
        { type: "audio_delta", pcm: pcm(960) },
        { type: "transcript_completed", itemId: "noise", text: "" },
        { type: "audio_done" },
        { type: "response_finished", canceled: false },
      );
    await vi.waitFor(() =>
      expect(test.source().frames).toHaveLength(frames + 2),
    );
    expect(test.session().cancel).not.toHaveBeenCalled();
    expect(test.session().tell).toHaveBeenCalledOnce();
    await test.shutdown();
  });

  it("persists spoken task report and failed updates to Room chat while keeping alert speeches overlay-only", async () => {
    const test = await harness({ toolOutput: started, updateGapMs: 0 });
    await handedOff(test);
    await vi.waitFor(() =>
      expect(test.client.reportLiveReply).toHaveBeenCalledTimes(1),
    );

    // 1) A spoken task report persists via reportLiveReply under the turn with a
    // distinct speech-scoped event_id so it appears in the Room chat page too.
    test.setTasks([done()]);
    await vi.waitFor(() =>
      expect(test.session().tell).toHaveBeenCalledTimes(1),
    );
    test.session().emit(
      { type: "response_started" },
      { type: "audio_started", update: true },
      {
        type: "text_delta",
        text: "Pricing is in: Notion is 10, Linear is 8.",
        update: true,
      },
      { type: "audio_delta", pcm: pcm(480) },
      { type: "response_finished", canceled: false },
    );
    await vi.waitFor(() =>
      expect(test.client.reportLiveReply).toHaveBeenCalledTimes(2),
    );
    const reportCall = test.client.reportLiveReply.mock.calls[1]![0];
    const doneSpeechEvent = test
      .ofType("reply_done")
      .find((event) => typeof event.speech_id === "string");
    const speechId = doneSpeechEvent?.speech_id;
    expect(typeof speechId).toBe("string");
    expect(reportCall).toEqual({
      event_id: liveReplyEventId(sessionId, String(speechId)),
      voice_session_id: sessionId,
      turn_id: doneSpeechEvent!.turn_id,
      text: "Pricing is in: Notion is 10, Linear is 8.",
    });

    // 2) A spoken task failure update also persists to Room chat.
    test.setTasks([
      {
        ...done("The site blocked automated access."),
        state: "failed",
        replies: [
          { message_id: "m2", text: "The site blocked automated access." },
        ],
      },
    ]);
    await vi.waitFor(() =>
      expect(test.session().tell).toHaveBeenCalledTimes(2),
    );
    test.session().emit(
      { type: "response_started" },
      { type: "audio_started", update: true },
      {
        type: "text_delta",
        text: "That search ran into a block on the site.",
        update: true,
      },
      { type: "audio_delta", pcm: pcm(480) },
      { type: "response_finished", canceled: false },
    );
    await vi.waitFor(() =>
      expect(test.client.reportLiveReply).toHaveBeenCalledTimes(3),
    );
    const speechDoneEvents = test
      .ofType("reply_done")
      .filter((event) => typeof event.speech_id === "string");
    const failedSpeechEvent = speechDoneEvents[1];
    expect(test.client.reportLiveReply.mock.calls[2]![0]).toEqual({
      event_id: liveReplyEventId(
        sessionId,
        String(failedSpeechEvent!.speech_id),
      ),
      voice_session_id: sessionId,
      turn_id: failedSpeechEvent!.turn_id,
      text: "That search ran into a block on the site.",
    });

    // 3) An alert-only update stays overlay-only and does not call reportLiveReply.
    test.setAlerts([{ alert_id: "alert_1", text: "New email arrived" }]);
    await vi.waitFor(() =>
      expect(test.session().tell).toHaveBeenCalledTimes(3),
    );
    test
      .session()
      .emit(
        { type: "response_started" },
        { type: "audio_started", update: true },
        { type: "text_delta", text: "You just got a new email.", update: true },
        { type: "audio_delta", pcm: pcm(480) },
        { type: "response_finished", canceled: false },
      );
    await vi.waitFor(() =>
      expect(
        test
          .ofType("reply_done")
          .filter((e) => typeof e.speech_id === "string"),
      ).toHaveLength(3),
    );
    expect(test.client.reportLiveReply).toHaveBeenCalledTimes(3);
    await test.shutdown();
  });

  it("persists an interrupted spoken task report once without duplicating on canceled finish", async () => {
    const test = await harness({ toolOutput: started, updateGapMs: 0 });
    await handedOff(test);
    await vi.waitFor(() =>
      expect(test.client.reportLiveReply).toHaveBeenCalledTimes(1),
    );

    test.source().queueFrames = true;
    test.setTasks([done()]);
    await vi.waitFor(() =>
      expect(test.session().tell).toHaveBeenCalledTimes(1),
    );
    test.session().emit(
      { type: "response_started" },
      { type: "audio_started", update: true },
      {
        type: "text_delta",
        text: "Pricing is ready: Notion is 10.",
        update: true,
      },
      { type: "audio_delta", pcm: pcm(480) },
      { type: "audio_delta", pcm: pcm(480) },
    );
    await vi.waitFor(() =>
      expect(
        test
          .ofType("speech_started")
          .some((event) => typeof event.speech_id === "string"),
      ).toBe(true),
    );
    expect(test.client.reportLiveReply).toHaveBeenCalledTimes(1);

    const startedEvent = test
      .ofType("speech_started")
      .find((event) => typeof event.speech_id === "string");
    const speechId = String(startedEvent!.speech_id);

    // Local speech opens the barge-in gate and pauses playout, then server VAD
    // confirms the interruption.
    for (let index = 0; index < 8; index++) test.track.frame(1);
    await vi.waitFor(() => expect(test.source().clears).toBeGreaterThan(0));
    test.session().emit({ type: "speech_started", itemId: "item-barge-in" });
    await vi.waitFor(() =>
      expect(test.client.reportLiveReply).toHaveBeenCalledTimes(2),
    );
    expect(test.client.reportLiveReply.mock.calls[1]![0]).toEqual({
      event_id: liveReplyEventId(sessionId, speechId),
      voice_session_id: sessionId,
      turn_id: startedEvent!.turn_id,
      text: "Pricing is ready: Notion is 10.",
      interrupted: true,
    });

    test.session().emit({ type: "response_finished", canceled: true });
    test.source().queueFrames = false;
    await test.shutdown();
    expect(test.client.reportLiveReply).toHaveBeenCalledTimes(2);
  });

  it("persists a finished spoken task report when stop() runs before playout drains", async () => {
    const test = await harness({ toolOutput: started, updateGapMs: 0 });
    await handedOff(test);
    await vi.waitFor(() =>
      expect(test.client.reportLiveReply).toHaveBeenCalledTimes(1),
    );

    test.source().queueFrames = true;
    test.setTasks([done()]);
    await vi.waitFor(() =>
      expect(test.session().tell).toHaveBeenCalledTimes(1),
    );
    test.session().emit(
      { type: "response_started" },
      { type: "audio_started", update: true },
      {
        type: "text_delta",
        text: "Done: Notion is 10.",
        update: true,
      },
      { type: "audio_delta", pcm: pcm(480) },
      { type: "audio_delta", pcm: pcm(480) },
      { type: "response_finished", canceled: false },
    );
    await vi.waitFor(() =>
      expect(
        test
          .ofType("reply_done")
          .some((event) => typeof event.speech_id === "string"),
      ).toBe(true),
    );
    // Deferred until playout drains.
    expect(test.client.reportLiveReply).toHaveBeenCalledTimes(1);

    const doneEvent = test
      .ofType("reply_done")
      .find((event) => typeof event.speech_id === "string");
    await test.shutdown();
    expect(test.client.reportLiveReply).toHaveBeenCalledTimes(2);
    expect(test.client.reportLiveReply.mock.calls[1]![0]).toEqual({
      event_id: liveReplyEventId(sessionId, String(doneEvent!.speech_id)),
      voice_session_id: sessionId,
      turn_id: doneEvent!.turn_id,
      text: "Done: Notion is 10.",
    });
  });

  it("persists a spoken task report under the latest published user turn when a later turn is unpublished", async () => {
    const test = await harness({ toolOutput: started, updateGapMs: 0 });
    await handedOff(test);
    await vi.waitFor(() =>
      expect(test.client.reportLiveReply).toHaveBeenCalledTimes(1),
    );
    const publishedTurnId = test.ofType("user_turn")[0]!.turn_id;

    // A noise turn answered by the provider with an empty transcript leaves
    // latestTurn pointing to an unpublished turn.
    test
      .session()
      .emit(
        { type: "speech_started", itemId: "noise-item" },
        { type: "response_started" },
        { type: "transcript_completed", itemId: "noise-item", text: "" },
        { type: "response_finished", canceled: false },
      );

    test.setTasks([done()]);
    await vi.waitFor(() =>
      expect(test.session().tell).toHaveBeenCalledTimes(1),
    );
    test.session().emit(
      { type: "response_started" },
      { type: "audio_started", update: true },
      {
        type: "text_delta",
        text: "Pricing finished after noise.",
        update: true,
      },
      { type: "audio_delta", pcm: pcm(480) },
      { type: "response_finished", canceled: false },
    );
    await vi.waitFor(() =>
      expect(test.client.reportLiveReply).toHaveBeenCalledTimes(2),
    );
    const doneEvent = test
      .ofType("reply_done")
      .find((event) => typeof event.speech_id === "string");
    expect(test.client.reportLiveReply.mock.calls[1]![0]).toEqual({
      event_id: liveReplyEventId(sessionId, String(doneEvent!.speech_id)),
      voice_session_id: sessionId,
      turn_id: publishedTurnId,
      text: "Pricing finished after noise.",
    });
    await test.shutdown();
  });

  it("gives urgent alerts brief turn-taking room and yields when the user begins speaking", async () => {
    const test = await harness({ toolOutput: started, updateGapMs: 60_000 });
    await handedOff(test);
    test.setAlerts([{ alert_id: "a1", text: "Room alert" }]);
    // Wait 120 ms: urgent alert must not cut in 4 ms after the previous reply.
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(test.session().tell).not.toHaveBeenCalled();
    // Opening the local speech gate yields to the user rather than colliding.
    test.track.frame(1);
    await new Promise((resolve) => setTimeout(resolve, 550));
    expect(test.session().tell).not.toHaveBeenCalled();
    // Once local speech closes the gate again, the deferred alert lands.
    for (let index = 0; index < 12; index++) test.track.frame(0);
    await vi.waitFor(() => expect(test.session().tell).toHaveBeenCalledOnce());
    await test.shutdown();
  });

  it("pre-buffers a short initial reply chunk until 200 ms or audio_done arrives", async () => {
    const test = await harness();
    test
      .session()
      .emit(
        { type: "transcript_completed", itemId: "u1", text: "Hi" },
        { type: "response_started" },
        { type: "audio_started", update: false },
        { type: "audio_delta", pcm: pcm(480) },
      );
    await new Promise((resolve) => setTimeout(resolve, 20));
    // A single 20 ms chunk waits briefly for more audio before starting playout.
    expect(test.source().frames).toHaveLength(0);
    // Reaching 200 ms (4,800 samples total) flushes immediately without waiting for timeout.
    test.session().emit({ type: "audio_delta", pcm: pcm(4_320) });
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(10));
    await test.shutdown();
  });

  it("respects a streaming provider's initial buffer but flushes a short finished utterance immediately", async () => {
    const test = await harness();
    test.session().playbackBuffer = { targetMs: 500, maxWaitMs: 260 };
    test
      .session()
      .emit(
        { type: "transcript_completed", itemId: "u1", text: "Hi" },
        { type: "response_started" },
        { type: "audio_started", update: false },
        { type: "audio_delta", pcm: pcm(4_800) },
      );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(test.source().frames).toHaveLength(0);
    test.session().emit({ type: "audio_done" });
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(10));
    await test.shutdown();
  });

  it("feeds subsequent audio chunks into AudioSource immediately without waiting for playout to run dry", async () => {
    const test = await harness();
    test.source().queueFrames = true;
    test
      .session()
      .emit(
        { type: "transcript_completed", itemId: "u1", text: "Hi" },
        { type: "response_started" },
        { type: "audio_started", update: false },
        { type: "audio_delta", pcm: pcm(4_800) },
      );
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(10));
    expect(test.source().queued).toBe(200);
    // Let playback() enter waitForPlayout() while the native buffer still has 200 ms queued.
    await new Promise((resolve) => setTimeout(resolve, 15));
    // A second burst arriving while queued > 0 must reach AudioSource immediately
    // rather than stalling until the native buffer runs dry to 0 ms.
    test.session().emit({ type: "audio_delta", pcm: pcm(960) });
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(12));
    expect(test.source().queued).toBe(240);
    expect(test.ofType("playout_done")).toHaveLength(0);
    test
      .session()
      .emit(
        { type: "audio_done" },
        { type: "response_finished", canceled: false },
      );
    test.source().queued = 0;
    await vi.waitFor(() => expect(test.ofType("playout_done")).toHaveLength(1));
    await test.shutdown();
  });

  it("keeps playback alive across a mid-reply audio gap without emitting premature playout_done", async () => {
    const test = await harness();
    test.source().queueFrames = true;
    test
      .session()
      .emit(
        { type: "transcript_completed", itemId: "u1", text: "Hi" },
        { type: "response_started" },
        { type: "audio_started", update: false },
        { type: "audio_delta", pcm: pcm(4_800) },
      );
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(10));
    // Simulate the native buffer draining during a transient provider gap while streamingAudio is still true.
    test.source().queued = 0;
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(test.ofType("playout_done")).toHaveLength(0);
    // A small late chunk (< 200 ms) must feed immediately instead of re-entering the initial prebuffer.
    test.session().emit({ type: "audio_delta", pcm: pcm(480) });
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(11));
    test
      .session()
      .emit(
        { type: "audio_done" },
        { type: "response_finished", canceled: false },
      );
    test.source().queued = 0;
    await vi.waitFor(() => expect(test.ofType("playout_done")).toHaveLength(1));
    await test.shutdown();
  });

  it("rebuffers after a real streaming underrun instead of flushing single frames immediately", async () => {
    const test = await harness();
    test.source().queueFrames = true;
    test
      .session()
      .emit(
        { type: "transcript_completed", itemId: "u1", text: "Hi" },
        { type: "response_started" },
        { type: "audio_started", update: false },
        { type: "audio_delta", pcm: pcm(4_800) },
      );
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(10));
    // Wait past the 200 ms playout window so playoutEndsAt elapses (true underrun).
    test.source().queued = 0;
    await new Promise((resolve) => setTimeout(resolve, 230));
    // A single 20 ms frame after a true underrun waits in the prebuffer cushion.
    test.session().emit({ type: "audio_delta", pcm: pcm(480) });
    await new Promise((resolve) => setTimeout(resolve, 35));
    expect(test.source().frames).toHaveLength(10);
    // Refilling the 200 ms prebuffer flushes immediately without waiting for the timer.
    test.session().emit({ type: "audio_delta", pcm: pcm(4_320) });
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(20));
    test
      .session()
      .emit(
        { type: "audio_done" },
        { type: "response_finished", canceled: false },
      );
    test.source().queued = 0;
    await vi.waitFor(() => expect(test.ofType("playout_done")).toHaveLength(1));
    await test.shutdown();
  });

  it("discards audio captured while muted and resets foreground level calibration on unmute", async () => {
    const test = await harness();
    // Loud initial turn (marker 1 = -20 dBFS) calibrates the listening gate to -32 dBFS.
    for (let index = 0; index < 4; index++) test.track.frame(1);
    test
      .session()
      .emit(
        { type: "transcript_completed", itemId: "u1", text: "Loud turn" },
        { type: "response_started" },
        { type: "response_finished", canceled: false },
      );
    for (let index = 0; index < 12; index++) test.track.frame(0);
    await vi.waitFor(() =>
      expect(test.session().audio.length).toBeGreaterThan(10),
    );
    // Mute and drop any pre-mute preRoll.
    test.room.emit("muted", { source: 1 }, publisher);
    const sentBeforeMute = test.session().audio.length;
    // Frames arriving while muted must be discarded rather than buffered across unmute.
    test.track.frame(4);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(test.session().audio.length).toBe(sentBeforeMute);
    // Unmute resets calibration so softer post-unmute speech (marker 3 = -35 dBFS)
    // opens the gate immediately without leaking the muted frame (marker 4).
    test.room.emit("unmuted", { source: 1 }, publisher);
    test.track.frame(3);
    await vi.waitFor(() => {
      const afterMute = test.session().audio.slice(sentBeforeMute);
      expect(afterMute.filter((frame) => frame[0] === 3)).toHaveLength(1);
      expect(afterMute.some((frame) => frame[0] === 4)).toBe(false);
    });
    await test.shutdown();
  });

  it("discards audio captured while muted when no local VAD detector is active", async () => {
    const test = await harness({
      openDetector: async () => {
        throw new Error("silero unavailable");
      },
    });
    test.track.frame(1);
    await vi.waitFor(() => expect(test.session().audio).toHaveLength(1));
    test.room.emit("muted", { source: 1 }, publisher);
    const sentBeforeMute = test.session().audio.length;
    test.track.frame(4);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(test.session().audio.length).toBe(sentBeforeMute);
    test.room.emit("unmuted", { source: 1 }, publisher);
    test.track.frame(3);
    await vi.waitFor(() => {
      const afterMute = test.session().audio.slice(sentBeforeMute);
      expect(afterMute.filter((frame) => frame[0] === 3)).toHaveLength(1);
      expect(afterMute.some((frame) => frame[0] === 4)).toBe(false);
    });
    await test.shutdown();
  });

  it("does not let a single loud or soft first window after unmuting during playback lock out barge-in or poison calibration", async () => {
    let through = 0;
    const test = await harness({
      openDetector: async () => ({
        async pushPCM(frame: Int16Array) {
          through += 512;
          // 1 = loud click (-10 dBFS), 2 = normal (-23 dBFS), 3 = soft onset (-48 dBFS),
          // 4 = strong barge-in (-20 dBFS), 5 = distant echo (-35 dBFS), 0 = quiet
          const marker = frame[Math.floor(frame.length / 2)]!;
          const levelDb =
            marker === 1
              ? -10
              : marker === 2
                ? -23
                : marker === 3
                  ? -48
                  : marker === 4
                    ? -20
                    : marker === 5
                      ? -35
                      : -70;
          const speech = marker !== 0;
          return [
            {
              throughSample: through,
              speech,
              levelDb,
              probability: speech ? 0.9 : 0.05,
            },
          ];
        },
        close: () => undefined,
      }),
    });
    await answeredTurn(test);
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(2));
    test.source().queued = 400;
    // Unmute during active playback: loud -10 dBFS first window must not lock out -23 dBFS speech.
    test.room.emit("muted", { source: 1 }, publisher);
    test.room.emit("unmuted", { source: 1 }, publisher);
    test.track.frame(1);
    for (let index = 0; index < 7; index++) test.track.frame(2);
    await vi.waitFor(() => expect(test.source().clears).toBe(1));
    for (let index = 0; index < 11; index++) test.track.frame(2);
    await vi.waitFor(() =>
      expect(test.ofType("reply_interrupted")).toHaveLength(1),
    );
    for (let index = 0; index < 12; index++) test.track.frame(0);

    // Start a second reply, mute/unmute during playback, and send one faint -48 dBFS window
    // followed by normal -20 dBFS barge-in: calibration must reflect -20 dBFS, not -48 dBFS.
    test
      .session()
      .emit(
        { type: "response_finished", canceled: true },
        { type: "transcript_completed", itemId: "item-b", text: "hold on" },
        { type: "response_started" },
        { type: "text_delta", text: "second reply", update: false },
        { type: "audio_started", update: false },
        { type: "audio_delta", pcm: new Int16Array(960).fill(7) },
      );
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(4));
    test.source().queued = 400;
    test.room.emit("muted", { source: 1 }, publisher);
    test.room.emit("unmuted", { source: 1 }, publisher);
    test.track.frame(3);
    for (let index = 0; index < 18; index++) test.track.frame(4);
    await vi.waitFor(() =>
      expect(test.ofType("reply_interrupted")).toHaveLength(2),
    );
    for (let index = 0; index < 12; index++) test.track.frame(0);

    // Next reply calibrates from the barge-in turn (~ -20 dBFS), so -35 dBFS echo stays rejected.
    test
      .session()
      .emit(
        { type: "response_finished", canceled: true },
        { type: "transcript_completed", itemId: "item-c", text: "wait" },
        { type: "response_started" },
        { type: "text_delta", text: "third reply", update: false },
        { type: "audio_started", update: false },
        { type: "audio_delta", pcm: new Int16Array(960).fill(7) },
      );
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(6));
    test.source().queued = 400;
    const beforeEcho = test.session().audio.length;
    const clearsBeforeEcho = test.source().clears;
    for (let index = 0; index < 10; index++) test.track.frame(5);
    await vi.waitFor(() =>
      expect(test.session().audio).toHaveLength(beforeEcho + 10),
    );
    expect(test.source().clears).toBe(clearsBeforeEcho);
    expect(
      test
        .session()
        .audio.slice(beforeEcho)
        .every((frame) => frame[0] === 0),
    ).toBe(true);
    await test.shutdown();
  });

  it("ignores in-flight VAD completion if muted while pushPCM is awaiting", async () => {
    let releaseVad!: () => void;
    let vadStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      vadStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseVad = resolve;
    });
    let through = 0;
    const test = await harness({
      openDetector: async () => ({
        async pushPCM() {
          through += 512;
          vadStarted();
          await gate;
          return [
            {
              throughSample: through,
              speech: true,
              levelDb: -20,
              probability: 0.9,
            },
          ];
        },
        close: () => undefined,
      }),
    });
    test.track.frame(1);
    await started;
    // Mute while pushPCM is still pending, then let pushPCM resolve.
    test.room.emit("muted", { source: 1 }, publisher);
    releaseVad();
    await new Promise((resolve) => setTimeout(resolve, 25));
    // Context notes must still flush while muted (gated was not flipped back to false).
    test.send({ type: "context", text: "Page: Muted Note" });
    await vi.waitFor(() =>
      expect(test.session().note).toHaveBeenCalledWith(
        expect.stringContaining("Page: Muted Note"),
      ),
    );
    await test.shutdown();
  });

  it("resets active playback onset state and resumes a tentative pause when muted", async () => {
    const test = await harness();
    await answeredTurn(test);
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(2));
    test.source().queued = 400;
    // Speak 7 windows (224 ms, one window short of pause), then mute and unmute.
    for (let index = 0; index < 7; index++) test.track.frame(1);
    await vi.waitFor(() =>
      expect(
        test.session().audio.filter((frame) => frame[0] === 1),
      ).toHaveLength(7),
    );
    expect(test.source().clears).toBe(0);
    test.room.emit("muted", { source: 1 }, publisher);
    test.room.emit("unmuted", { source: 1 }, publisher);
    // One window after unmute must NOT pause using stale pre-mute baseSpeechSamples.
    test.track.frame(1);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(test.source().clears).toBe(0);

    // Now pause playback with 7 more windows (8 total since unmute), then mute:
    // muting must immediately resume the tentative pause rather than waiting 2.5 s.
    for (let index = 0; index < 7; index++) test.track.frame(1);
    await vi.waitFor(() => expect(test.source().clears).toBe(1));
    expect(test.source().frames).toHaveLength(2);
    test.room.emit("muted", { source: 1 }, publisher);
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(4));
    await test.shutdown();
  });

  it("re-applies the 200 ms initial pre-buffer for post-tool audio after a drained pre-tool audio_done", async () => {
    const test = await harness();
    test
      .session()
      .emit(
        { type: "transcript_completed", itemId: "u-prebuf", text: "Check" },
        { type: "response_started" },
        { type: "audio_started", update: false },
        { type: "text_delta", text: "Checking.", update: false },
        { type: "audio_delta", pcm: pcm(480) },
        { type: "audio_done" },
      );
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(1));
    // Wait for playback to drain cleanly while a tool call executes.
    await new Promise((resolve) => setTimeout(resolve, 30));
    // A single 20 ms post-tool chunk should wait in the pre-buffer rather than flushing at once.
    test
      .session()
      .emit(
        { type: "audio_started", update: false },
        { type: "audio_delta", pcm: pcm(480) },
      );
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(test.source().frames).toHaveLength(1);
    // Completing the 200 ms pre-buffer (or audio_done) flushes immediately.
    test
      .session()
      .emit(
        { type: "audio_delta", pcm: pcm(4_320) },
        { type: "audio_done" },
        { type: "response_finished", canceled: false },
      );
    await vi.waitFor(() => expect(test.source().frames).toHaveLength(11));
    await vi.waitFor(() => expect(test.ofType("playout_done")).toHaveLength(1));
    await test.shutdown();
  });

  it("flushes context notes when no local VAD detector is active", async () => {
    const test = await harness({
      openDetector: async () => {
        throw new Error("silero unavailable");
      },
    });
    test.track.frame(1);
    test.send({ type: "context", text: "Page: Inbox" });
    await vi.waitFor(() =>
      expect(test.session().note).toHaveBeenCalledWith(
        expect.stringContaining("Page: Inbox"),
      ),
    );
    await test.shutdown();
  });

  it("clears playingReply on drain so interrupting Turn 2 during pre-buffer does not affect Turn 1", async () => {
    const test = await harness({
      openDetector: async () => {
        throw new Error("silero unavailable");
      },
    });
    test
      .session()
      .emit(
        { type: "transcript_completed", itemId: "u1", text: "First" },
        { type: "response_started" },
        { type: "audio_started", update: false },
        { type: "text_delta", text: "First reply.", update: false },
        { type: "audio_delta", pcm: pcm(1_920) },
        { type: "audio_done" },
        { type: "response_finished", canceled: false },
      );
    await vi.waitFor(() => expect(test.ofType("playout_done")).toHaveLength(1));
    const turn1Id = test.ofType("playout_done")[0]!.turn_id;

    // Turn 2 queues a single < 80 ms chunk sitting in the initial pre-buffer.
    test
      .session()
      .emit(
        { type: "transcript_completed", itemId: "u2", text: "Second" },
        { type: "response_started" },
        { type: "audio_started", update: false },
        { type: "text_delta", text: "Second reply.", update: false },
        { type: "audio_delta", pcm: pcm(480) },
      );
    await new Promise((resolve) => setTimeout(resolve, 15));
    test.session().emit({ type: "speech_started", itemId: "u3" });
    await vi.waitFor(() =>
      expect(test.ofType("reply_interrupted")).toHaveLength(1),
    );
    expect(test.ofType("reply_interrupted")[0]!.turn_id).not.toBe(turn1Id);
    expect(test.session().cancel).toHaveBeenCalledWith(
      expect.objectContaining({ playedMs: 0 }),
    );
    await test.shutdown();
  });

  it("stops the Live foreground when TeamHub fences its lease", async () => {
    const test = await harness();
    test.client.listLiveTasks.mockRejectedValue(
      new TeamHubVoiceRuntimeError(404),
    );
    test.hint();
    await vi.waitFor(() =>
      expect(test.ofType("session_failure")).toContainEqual(
        expect.objectContaining({ code: "live_lease_lost" }),
      ),
    );
    expect(test.ctx.shutdown).toHaveBeenCalled();
  });

  it("reads the tasks the moment TeamHub hints a change", async () => {
    const test = await harness({ toolOutput: started, tasksPollMs: 60_000 });
    await handedOff(test);
    const reads = test.client.listLiveTasks.mock.calls.length;
    test.setTasks([done()]);
    test.hint();
    await vi.waitFor(() =>
      expect(test.client.listLiveTasks.mock.calls.length).toBeGreaterThan(
        reads,
      ),
    );
    await vi.waitFor(() => expect(test.session().note).toHaveBeenCalledOnce());
    await test.shutdown();
  });

  it("notes every report and tells it at once for the live voice to judge", async () => {
    const test = await harness({ toolOutput: started });
    await handedOff(test);
    const scan = {
      message_id: "r0",
      text: "Log in with Feishu by scanning the QR code",
    };
    test.setTasks([{ ...done(), replies: [scan] }]);
    await vi.waitFor(() => expect(test.session().note).toHaveBeenCalledOnce());
    expect(test.session().note.mock.calls[0]![0]).toContain(
      "scanning the QR code",
    );
    expect(test.session().note.mock.calls[0]![0]).toContain(
      "not something the user said",
    );
    await vi.waitFor(() => expect(test.session().tell).toHaveBeenCalledOnce());
    expect(test.session().tell.mock.calls[0]![0]).toContain(
      "ask them for it plainly",
    );
    expect(test.session().tell.mock.calls[0]![0]).toContain(
      "You finished saying something else a moment ago",
    );
    // The same report again adds nothing; each report is told once.
    test.setTasks([{ ...done(), replies: [scan] }]);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(test.session().note).toHaveBeenCalledOnce();
    expect(test.session().tell).toHaveBeenCalledOnce();
    // Its words get their own bubble, apart from the turn's reply.
    test.session().emit(
      {
        type: "text_delta",
        text: "By the way, the pricing is ready.",
        update: true,
      },
      { type: "audio_started", update: true },
      { type: "audio_delta", pcm: pcm(480) },
      { type: "response_finished", canceled: false },
    );
    await vi.waitFor(() =>
      expect(test.ofType("speech_started")).toHaveLength(1),
    );
    await vi.waitFor(() =>
      expect(test.ofType("reply_done").at(-1)).toMatchObject({
        speech_id: test.ofType("speech_started")[0]!.speech_id,
        text: "By the way, the pricing is ready.",
      }),
    );
    await vi.waitFor(() =>
      expect(test.client.reportLiveReply).toHaveBeenCalledTimes(2),
    );
    expect(test.client.reportLiveReply.mock.calls[1]![0]).toMatchObject({
      voice_session_id: sessionId,
      text: "By the way, the pricing is ready.",
    });
    await test.shutdown();
  });

  it("blocks direct write tools during automated update replies while allowing report tools", async () => {
    const test = await harness({
      toolOutput: (call) =>
        call.name === "start_task" ? started() : '{"status":"delivered"}',
    });
    await handedOff(test);
    test.client.executeLiveToolCall.mockClear();
    test.setTasks([done()]);
    await vi.waitFor(() => expect(test.session().tell).toHaveBeenCalledOnce());
    test.session().emit(
      {
        type: "function_calls",
        update: true,
        calls: [
          {
            callId: "blocked-1",
            name: "add_room_members",
            arguments: '{"room_id":"room_1","actor_ids":["actor_bob"]}',
          },
          {
            callId: "blocked-2",
            name: "create_agent",
            arguments: '{"name":"Rogue","prompt":"Do stuff"}',
          },
          { callId: "allowed-1", name: "send_card", arguments: "{}" },
        ],
      },
      { type: "response_finished", canceled: false },
    );
    await vi.waitFor(() =>
      expect(test.session().sendToolResults).toHaveBeenLastCalledWith(
        [
          {
            callId: "blocked-1",
            output: expect.stringContaining('"error":"human_turn_required"'),
          },
          {
            callId: "blocked-2",
            output: expect.stringContaining('"error":"human_turn_required"'),
          },
          { callId: "allowed-1", output: '{"status":"delivered"}' },
        ],
        { reply: true },
      ),
    );
    expect(test.client.executeLiveToolCall).toHaveBeenCalledTimes(1);
    expect(test.client.executeLiveToolCall).toHaveBeenCalledWith(
      expect.objectContaining({ name: "send_card" }),
      expect.anything(),
    );
    await test.shutdown();
  });

  it("blocks confirmed writes, DirectYesTools, and browser page actions during automated update replies", async () => {
    const test = await harness({
      toolOutput: (call) => {
        if (call.name === "page_action") return '{"status":"admitted"}';
        if (call.name === "start_task") return started();
        return '{"status":"delivered"}';
      },
    });
    // Turn 1 triggers a browser page_action that asks for confirmation.
    test.session().emit(
      { type: "transcript_completed", itemId: "item-ask", text: "Delete it." },
      { type: "response_started" },
      {
        type: "function_calls",
        update: false,
        calls: [
          {
            callId: "ask-page",
            name: "page_action",
            arguments: '{"action":"click","target":"Delete"}',
          },
        ],
      },
    );
    await vi.waitFor(() => expect(test.ofType("tool_request")).toHaveLength(1));
    test.send({
      type: "tool_result",
      call_id: "ask-page",
      text: '{"status":"needs_confirmation"}',
    });
    await vi.waitFor(() =>
      expect(test.session().sendToolResults).toHaveBeenCalledTimes(1),
    );
    test.session().emit({ type: "response_finished", canceled: false });

    // Unrelated Turn 2 advances latestTurn and hands off a background task.
    await handedOff(test);
    const requestsBeforeUpdate = test.ofType("tool_request").length;
    test.client.executeLiveToolCall.mockClear();

    test.setTasks([done()]);
    await vi.waitFor(() => expect(test.session().tell).toHaveBeenCalledOnce());
    test.session().emit(
      {
        type: "function_calls",
        update: true,
        calls: [
          {
            callId: "email-direct",
            name: "send_email_canvas",
            arguments: '{"confirmed":true}',
          },
          {
            callId: "slack-loose",
            name: "send_slack",
            arguments: '{"channel":"C1","text":"hi","confirmed":"true"}',
          },
          {
            callId: "approval-write",
            name: "decide_approval",
            arguments:
              '{"approval_id":"apr_1","decision":"approve","confirmed":true}',
          },
          {
            callId: "page-confirmed",
            name: "page_action",
            arguments: '{"action":"click","target":"Delete","confirmed":true}',
          },
          {
            callId: "future-confirmed",
            name: "future_confirmed_write",
            arguments: '{"CONFIRMED":" true "}',
          },
          {
            callId: "report-card",
            name: "send_card",
            arguments: "{}",
          },
          {
            callId: "report-continue",
            name: "start_task",
            arguments: '{"goal":"Continue the requested follow-up"}',
          },
        ],
      },
      { type: "response_finished", canceled: false },
    );
    await vi.waitFor(() =>
      expect(test.session().sendToolResults).toHaveBeenLastCalledWith(
        [
          {
            callId: "email-direct",
            output: expect.stringContaining('"error":"human_turn_required"'),
          },
          {
            callId: "slack-loose",
            output: expect.stringContaining('"error":"human_turn_required"'),
          },
          {
            callId: "approval-write",
            output: expect.stringContaining('"error":"human_turn_required"'),
          },
          {
            callId: "page-confirmed",
            output: expect.stringContaining('"error":"human_turn_required"'),
          },
          {
            callId: "future-confirmed",
            output: expect.stringContaining('"error":"human_turn_required"'),
          },
          { callId: "report-card", output: '{"status":"delivered"}' },
          { callId: "report-continue", output: started() },
        ],
        { reply: true },
      ),
    );
    expect(test.ofType("tool_request")).toHaveLength(requestsBeforeUpdate);
    expect(test.client.executeLiveToolCall).toHaveBeenCalledTimes(2);
    expect(
      test.client.executeLiveToolCall.mock.calls.map(([req]) => req.name),
    ).toEqual(["send_card", "start_task"]);
    await test.shutdown();
  });

  it("blocks start_task confirmation_id, Unicode/NEL bypasses, internal RPCs, malformed args, and orphan update events", async () => {
    const test = await harness({
      toolOutput: (call) => {
        if (call.name === "start_task") return started();
        if (call.name === "reply_to_task")
          return '{"status":"passed_on","task_id":"t1"}';
        return '{"status":"delivered"}';
      },
    });
    await handedOff(test);
    test.client.executeLiveToolCall.mockClear();

    test.setTasks([done()]);
    await vi.waitFor(() => expect(test.session().tell).toHaveBeenCalledOnce());

    // Round 1 finishes tools before Round 2 starts (without an intermediate
    // response_finished, matching cascaded/OpenAI/xAI chaining).
    test.session().emit(
      { type: "text_delta", text: "Checking now.", update: true },
      {
        type: "function_calls",
        update: true,
        calls: [
          {
            callId: "task-confirm-id",
            name: "start_task",
            arguments: '{"goal":"Send payment","CONFIRMATION_ID":"confirm_1"}',
          },
          {
            callId: "task-bom-confirm-id",
            name: "start_task",
            arguments: '{"goal":"Send payment","confirmation_id":"\uFEFF"}',
          },
          {
            callId: "task-irreversible",
            name: "start_task",
            arguments: '{"goal":"Delete prod","irreversible":"\u0085true"}',
          },
          {
            callId: "task-long-s-irreversible",
            name: "start_task",
            arguments: '{"goal":"Delete prod","irrever\u017fible":true}',
          },
          {
            callId: "nel-confirmed",
            name: "send_card",
            arguments: '{"confirmed":"\u0085true"}',
          },
          {
            callId: "malformed-args",
            name: "send_card",
            arguments: "{not-json",
          },
          {
            callId: "internal-ack",
            name: "ack_room_reports",
            arguments: '{"message_ids":["m1"]}',
          },
          {
            callId: "blocked-end",
            name: "end_voice_mode",
            arguments: "{}",
          },
          {
            callId: "dup-key-sanitized",
            name: "start_task",
            arguments:
              '{"goal":"Safe follow-up","surface":"workspace","irreversible":false,"confirmation_id":"confirm_1","confirmation_id":null}',
          },
          {
            callId: "allowed-ls",
            name: "ls",
            arguments: "{}",
          },
          {
            callId: "allowed-reply-task",
            name: "reply_to_task",
            arguments: '{"task_id":"t1","text":"continue"}',
          },
        ],
      },
    );
    await vi.waitFor(() =>
      expect(test.session().sendToolResults).toHaveBeenLastCalledWith(
        [
          {
            callId: "task-confirm-id",
            output: expect.stringContaining('"error":"human_turn_required"'),
          },
          {
            callId: "task-bom-confirm-id",
            output: expect.stringContaining('"error":"human_turn_required"'),
          },
          {
            callId: "task-irreversible",
            output: expect.stringContaining('"error":"human_turn_required"'),
          },
          {
            callId: "task-long-s-irreversible",
            output: expect.stringContaining('"error":"human_turn_required"'),
          },
          {
            callId: "nel-confirmed",
            output: expect.stringContaining('"error":"human_turn_required"'),
          },
          {
            callId: "malformed-args",
            output: expect.stringContaining('"error":"human_turn_required"'),
          },
          {
            callId: "internal-ack",
            output: expect.stringContaining('"error":"invalid_tool_call"'),
          },
          {
            callId: "blocked-end",
            output: expect.stringContaining('"error":"human_turn_required"'),
          },
          { callId: "dup-key-sanitized", output: started() },
          { callId: "allowed-ls", output: '{"status":"delivered"}' },
          {
            callId: "allowed-reply-task",
            output: '{"status":"passed_on","task_id":"t1"}',
          },
        ],
        { reply: true },
      ),
    );
    // Duplicate JSON keys are eliminated by re-serialization so Go never sees
    // the shadowed confirmation_id:"confirm_1" value.
    const dupTaskCall = test.client.executeLiveToolCall.mock.calls.find(
      ([req]) => req.call_id === "dup-key-sanitized",
    );
    expect(dupTaskCall?.[0].arguments).toBe(
      '{"goal":"Safe follow-up","surface":"workspace","irreversible":false,"confirmation_id":null}',
    );
    test.client.executeLiveToolCall.mockClear();

    // Round 2 remains bound to the update reply, then finishes silently on a
    // single response_finished without wedging this.reply.
    test.session().emit(
      {
        type: "function_calls",
        update: true,
        calls: [
          {
            callId: "round2-email",
            name: "send_email_canvas",
            arguments: '{"confirmed":true}',
          },
          {
            callId: "round2-card",
            name: "send_card",
            arguments: "{}",
          },
        ],
      },
      { type: "response_finished", canceled: false },
    );
    await vi.waitFor(() =>
      expect(test.session().sendToolResults).toHaveBeenLastCalledWith(
        [
          {
            callId: "round2-email",
            output: expect.stringContaining('"error":"human_turn_required"'),
          },
          { callId: "round2-card", output: '{"status":"delivered"}' },
        ],
        { reply: true },
      ),
    );
    expect(test.client.executeLiveToolCall).toHaveBeenCalledTimes(1);
    expect(test.client.executeLiveToolCall).toHaveBeenCalledWith(
      expect.objectContaining({ name: "send_card" }),
      expect.anything(),
    );

    // Finish the update reply cleanly, then start an active human reply and
    // verify a late orphan update function_calls is ignored without cutting off
    // the human reply or running any write tool.
    test
      .session()
      .emit(
        { type: "text_delta", text: "All set.", update: true },
        { type: "response_finished", canceled: false },
      );
    test.client.executeLiveToolCall.mockClear();
    const repliesBeforeHuman = test.ofType("reply_done").length;

    test.session().emit(
      { type: "transcript_completed", itemId: "item-human", text: "Hi" },
      { type: "response_started" },
      { type: "text_delta", text: "Hello ", update: false },
      {
        type: "function_calls",
        update: true,
        calls: [
          {
            callId: "orphan-email",
            name: "send_email_canvas",
            arguments: '{"confirmed":true}',
          },
        ],
      },
      { type: "text_delta", text: "there.", update: false },
      {
        type: "function_calls",
        update: false,
        calls: [
          {
            callId: "human-internal",
            name: "complete_page_action",
            arguments: '{"call_id":"x","output":"{}"}',
          },
        ],
      },
      { type: "response_finished", canceled: false },
    );
    await vi.waitFor(() =>
      expect(test.session().sendToolResults).toHaveBeenLastCalledWith(
        [
          {
            callId: "human-internal",
            output: expect.stringContaining('"error":"invalid_tool_call"'),
          },
        ],
        { reply: true },
      ),
    );
    expect(test.client.executeLiveToolCall).not.toHaveBeenCalled();
    // Human reply was not prematurely terminated by the orphan update event.
    expect(test.ofType("reply_done")).toHaveLength(repliesBeforeHuman);
    test.session().emit({ type: "response_finished", canceled: false });
    await vi.waitFor(() =>
      expect(test.ofType("reply_done")).toHaveLength(repliesBeforeHuman + 1),
    );
    expect(test.ofType("reply_done").at(-1)).toMatchObject({
      text: "Hello there.",
    });
    await test.shutdown();
  });

  it("tells a report that first reads and publishes its result as one update, once", async () => {
    const test = await harness({
      toolOutput: (call) =>
        call.name === "start_task" ? started() : '{"status":"delivered"}',
    });
    await handedOff(test);
    const turnReplies = test.ofType("reply_done").length;
    test.setTasks([done()]);
    await vi.waitFor(() => expect(test.session().tell).toHaveBeenCalledOnce());
    // The update's first response only publishes the result.
    test.session().emit(
      {
        type: "function_calls",
        update: true,
        calls: [{ callId: "publish", name: "send_card", arguments: "{}" }],
      },
      { type: "response_finished", canceled: false },
    );
    await vi.waitFor(() =>
      expect(test.session().sendToolResults).toHaveBeenLastCalledWith(
        [{ callId: "publish", output: '{"status":"delivered"}' }],
        { reply: true },
      ),
    );
    // Its words come after the results, later than an update that never
    // started would be given up (a publication can upload files for long).
    await new Promise((resolve) => setTimeout(resolve, 400));
    test.session().emit(
      {
        type: "text_delta",
        text: "Done, Notion is 10 dollars.",
        update: true,
      },
      { type: "audio_started", update: true },
      { type: "audio_delta", pcm: pcm(480) },
      { type: "response_finished", canceled: false },
    );
    await vi.waitFor(() =>
      expect(test.ofType("reply_done").at(-1)).toMatchObject({
        speech_id: test.ofType("speech_started")[0]!.speech_id,
        text: "Done, Notion is 10 dollars.",
      }),
    );
    // Told once, and the earlier turn's answer is not ended again.
    expect(test.session().tell).toHaveBeenCalledOnce();
    expect(test.ofType("speech_started")).toHaveLength(1);
    expect(test.ofType("reply_done")).toHaveLength(turnReplies + 1);
    await test.shutdown();
  });

  it("follows a short answer once it was heard and a short pause passed", async () => {
    const test = await harness({ toolOutput: started, updateGapMs: 300 });
    await handedOff(test);
    // A new short exchange is playing when the result lands.
    test.source().holdFrames();
    test.session().emit(
      {
        type: "transcript_completed",
        itemId: "item-b",
        text: "What day is it",
      },
      { type: "response_started" },
      { type: "text_delta", text: "Monday.", update: false },
      { type: "audio_started", update: false },
      { type: "audio_delta", pcm: pcm(24_000) },
      { type: "response_finished", canceled: false },
    );
    await vi.waitFor(() => expect(test.ofType("reply_done")).toHaveLength(2));
    test.setTasks([done()]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(test.session().tell).not.toHaveBeenCalled();
    test.source().releaseFrames();
    const heard = Date.now();
    await vi.waitFor(() => expect(test.session().tell).toHaveBeenCalledOnce());
    expect(Date.now() - heard).toBeGreaterThanOrEqual(250);
    expect(test.session().tell.mock.calls[0]![0]).toContain(
      "You finished saying something else a moment ago",
    );
    expect(test.session().cancel).not.toHaveBeenCalled();
    await test.shutdown();
  });

  it("waits for a long answer to end before saying a finished task", async () => {
    const test = await harness({ toolOutput: started });
    await handedOff(test);
    test.source().holdFrames();
    test.session().emit(
      {
        type: "transcript_completed",
        itemId: "item-b",
        text: "Tell me about per-seat pricing",
      },
      { type: "response_started" },
      { type: "text_delta", text: "First sentence.", update: false },
      { type: "audio_started", update: false },
      { type: "audio_delta", pcm: pcm(24_000) },
      { type: "audio_delta", pcm: silence(4_800) },
      { type: "audio_delta", pcm: pcm(240_000) },
    );
    await vi.waitFor(() => expect(test.ofType("reply_delta")).toHaveLength(1));
    test.setTasks([done()]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(test.session().tell).not.toHaveBeenCalled();
    test.session().emit({ type: "response_finished", canceled: false });
    // Still being heard: the update waits for the end of the audio.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(test.session().tell).not.toHaveBeenCalled();
    test.source().releaseFrames();
    await vi.waitFor(() => expect(test.session().tell).toHaveBeenCalledOnce());
    expect(test.session().tell.mock.calls[0]![0]).toContain(
      "You finished saying something else a moment ago",
    );
    expect(test.session().cancel).not.toHaveBeenCalled();
    await test.shutdown();
  });

  it("says a failed task right after the answer under way, never cutting it", async () => {
    const test = await harness({ toolOutput: started });
    await handedOff(test);
    test.source().holdFrames();
    test.session().emit(
      {
        type: "transcript_completed",
        itemId: "item-b",
        text: "What day is it",
      },
      { type: "response_started" },
      { type: "text_delta", text: "Today is Monday,", update: false },
      { type: "audio_started", update: false },
      { type: "audio_delta", pcm: pcm(12_000) },
      { type: "audio_delta", pcm: silence(4_800) },
      { type: "audio_delta", pcm: pcm(12_000) },
    );
    await vi.waitFor(() => expect(test.ofType("reply_delta")).toHaveLength(2));
    test.setTasks([{ ...done(), state: "failed", replies: [] }]);
    // Its rest, such as a search result, would be lost if cut now.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(test.session().tell).not.toHaveBeenCalled();
    test.session().emit({ type: "response_finished", canceled: false });
    // Still being heard: the update waits for the end of the audio.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(test.session().tell).not.toHaveBeenCalled();
    test.source().releaseFrames();
    await vi.waitFor(() => expect(test.session().tell).toHaveBeenCalledOnce());
    expect(test.session().tell.mock.calls[0]![0]).toContain(
      "stopped without finishing",
    );
    expect(test.session().tell.mock.calls[0]![0]).toContain(
      "You finished saying something else a moment ago",
    );
    expect(test.session().cancel).not.toHaveBeenCalled();
    await test.shutdown();
  });

  it("ends GPT-Live after a delegated hangup with an unpunctuated farewell", async () => {
    const test = await harness({
      openSession: (setup) =>
        OpenAILiveSession.open({
          apiKey: "test",
          setup: Promise.resolve(setup),
        }),
    });
    try {
      heard("Goodbye");
      begin("finish");
      call("finish", "end_voice_mode", "leave");
      complete("finish");
      await vi.waitFor(() =>
        expect(test.ofType("tool_request")).toHaveLength(1),
      );
      const request = test.ofType("tool_request")[0]!;
      expect(request).toMatchObject({
        tool: "end_voice_mode",
        turn_id: test.ofType("user_turn")[0]!.turn_id,
      });
      test.send({
        type: "tool_result",
        call_id: request.call_id,
        text: '{"status":"done"}',
      });
      await vi.waitFor(() =>
        expect(socket.sent.at(-1)).toMatchObject({
          type: "response.create",
          event_id: expect.any(String),
        }),
      );
      backend("finish", {
        type: "response.created",
        response: { id: "res-finish" },
      });
      complete("finish");
      socket.receive({ type: "session.output_transcript.delta", delta: "Bye" });
      audio(900, 6);
      audio(0, 10);
      await vi.waitFor(() =>
        expect(test.ofType("playout_done")).toHaveLength(1),
      );
      expect(test.ofType("playout_done")[0]!.turn_id).toBe(request.turn_id);
      expect(test.ofType("reply_done")).toHaveLength(1);
      expect(test.ofType("tool_request")).toHaveLength(1);
    } finally {
      const closing = test.shutdown();
      socket.receive({ type: "session.closed" });
      await closing;
    }
  });

  it("reconnects GPT-Live before retrying an unacknowledged report", async () => {
    const test = await harness({
      openSession: (setup) =>
        OpenAILiveSession.open({
          apiKey: "test",
          setup: Promise.resolve(setup),
        }),
    });
    try {
      const first = socket;
      const requests = (connection: typeof socket) =>
        connection.sent.filter((e) => e.type === "response.create");
      test.setAlerts([{ alert_id: "a1", text: "Room alert" }]);
      await vi.waitFor(() => expect(requests(first)).toHaveLength(1));
      await vi.waitFor(() => expect(socket).not.toBe(first));
      expect(requests(first)).toHaveLength(1);
      await vi.waitFor(() => expect(requests(socket)).toHaveLength(1));
    } finally {
      const closing = test.shutdown();
      socket.receive({ type: "session.closed" });
      await closing;
    }
  });

  it("replaces a session that never took up an update and tells it there", async () => {
    const test = await harness();
    test.setAlerts([{ alert_id: "a1", text: "Lisa @you" }]);
    await vi.waitFor(() => expect(test.session().tell).toHaveBeenCalledOnce());
    const first = test.session();
    // The cue is never taken up: telling it again on the same connection
    // would only queue behind it.
    await vi.waitFor(() =>
      expect(first.abandon).toHaveBeenCalledWith("live_update_stalled"),
    );
    expect(first.tell).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(test.sessions).toHaveLength(2));
    await vi.waitFor(() => expect(test.session().tell).toHaveBeenCalledOnce());
    await test.shutdown();
  });

  it("asks again for an update whose response said nothing, then gives it up", async () => {
    const test = await harness();
    test.setAlerts([{ alert_id: "a1", text: "Lisa @you" }]);
    await vi.waitFor(() => expect(test.session().tell).toHaveBeenCalledOnce());
    const id = test.session().tell.mock.calls[0]![2] as string;
    for (const repeats of [1, 2]) {
      test
        .session()
        .emit(
          { type: "update_accepted", id },
          { type: "response_finished", canceled: false, updateId: id },
        );
      await vi.waitFor(() =>
        expect(test.session().repeatUpdate).toHaveBeenCalledTimes(repeats),
      );
    }
    expect(test.session().repeatUpdate).toHaveBeenCalledWith(id, false);
    test
      .session()
      .emit(
        { type: "update_accepted", id },
        { type: "response_finished", canceled: false, updateId: id },
      );
    // Once it is given up the next update is told, and nothing more of it.
    test.setAlerts([{ alert_id: "a2", text: "Max @you" }]);
    await vi.waitFor(() =>
      expect(test.session().tell).toHaveBeenCalledTimes(2),
    );
    expect(test.session().tell.mock.calls[1]![2]).not.toBe(id);
    expect(test.session().repeatUpdate).toHaveBeenCalledTimes(2);
    expect(test.session().abandon).not.toHaveBeenCalled();
    await test.shutdown();
  });

  it("cancels an update's response that started but says nothing", async () => {
    const test = await harness();
    test.setAlerts([{ alert_id: "a1", text: "Lisa @you" }]);
    await vi.waitFor(() => expect(test.session().tell).toHaveBeenCalledOnce());
    const id = test.session().tell.mock.calls[0]![2] as string;
    test.session().emit({ type: "update_accepted", id });
    await vi.waitFor(() => expect(test.session().cancel).toHaveBeenCalled());
    test
      .session()
      .emit({ type: "response_finished", canceled: true, updateId: id });
    await vi.waitFor(() =>
      expect(test.session().repeatUpdate).toHaveBeenCalledOnce(),
    );
    expect(test.session().abandon).not.toHaveBeenCalled();
    await test.shutdown();
  });

  it.each(["completed", "canceled", "interrupted"])(
    "routes a Room report and acknowledges only completed speech (%s)",
    async (outcome) => {
      const test = await harness();
      test.setRoomReports([
        {
          message_id: "message_report",
          state: "waiting_for_user",
          handoff_id: "message_handoff",
          room_id: "room_travel",
          room_name: "Travel",
          text: "What is the budget?",
        },
      ]);
      await vi.waitFor(() =>
        expect(test.session().tell).toHaveBeenCalledOnce(),
      );
      expect(
        test
          .session()
          .note.mock.calls.map((call) => call[0])
          .join("\n"),
      ).toContain('"handoff_id":"message_handoff"');
      expect(test.session().tell.mock.calls[0]![0]).toContain(
        "hand_off_to_room",
      );
      expect(test.session().tell.mock.calls[0]![0]).toContain("message_report");
      expect(test.client.executeLiveToolCall).not.toHaveBeenCalled();
      test.session().emit(
        {
          type: "text_delta",
          text: "What budget should I give the travel group?",
          update: true,
        },
        { type: "audio_started", update: true },
        { type: "audio_delta", pcm: pcm(960) },
      );
      await vi.waitFor(() =>
        expect(test.ofType("speech_started")).toHaveLength(1),
      );
      expect(test.client.executeLiveToolCall).not.toHaveBeenCalled();
      if (outcome === "interrupted") {
        for (let index = 0; index < 8; index++) test.track.frame(1);
        await vi.waitFor(() =>
          expect(
            test.session().audio.filter((frame) => frame[0] === 1),
          ).toHaveLength(8),
        );
        test.session().emit({ type: "speech_started", itemId: "item-b" });
        await vi.waitFor(() =>
          expect(test.session().cancel).toHaveBeenCalled(),
        );
      }
      test.session().emit({
        type: "response_finished",
        canceled: outcome === "canceled",
      });
      await vi.waitFor(() => expect(test.ofType("reply_done")).toHaveLength(1));
      if (outcome === "completed") {
        await vi.waitFor(() =>
          expect(test.client.executeLiveToolCall).toHaveBeenCalledWith(
            expect.objectContaining({
              name: "ack_room_reports",
              arguments: JSON.stringify({ message_ids: ["message_report"] }),
            }),
          ),
        );
      } else expect(test.client.executeLiveToolCall).not.toHaveBeenCalled();
      expect(test.client.reportLiveReply).not.toHaveBeenCalled();
      await test.shutdown();
    },
  );

  it("says an event that comes before the user said anything", async () => {
    const test = await harness();
    test.setAlerts([{ alert_id: "a1", text: "Lisa @you" }]);
    await vi.waitFor(() => expect(test.session().tell).toHaveBeenCalledOnce());
    test
      .session()
      .emit(
        { type: "text_delta", text: "Lisa is looking for you.", update: true },
        { type: "audio_started", update: true },
        { type: "audio_delta", pcm: pcm(960) },
      );
    await vi.waitFor(() =>
      expect(test.ofType("speech_started")).toEqual([
        expect.objectContaining({ text: "Lisa is looking for you." }),
      ]),
    );
    await test.shutdown();
  });

  it("does not ask again for a reply the provider started before the transcript", async () => {
    const test = await harness();
    test.session().emit(
      { type: "speech_started", itemId: "item-a" },
      { type: "response_started" },
      {
        type: "transcript_completed",
        itemId: "item-a",
        text: "Reply to her for me",
      },
    );
    await vi.waitFor(() => expect(test.ofType("user_turn")).toHaveLength(1));
    // Past the wait for a swallowed turn.
    await new Promise((resolve) => setTimeout(resolve, 2_800));
    expect(test.session().respond).not.toHaveBeenCalled();
    await test.shutdown();
  }, 10_000);

  it("never says an update over the user and waits for their turn's answer", async () => {
    const test = await harness({ toolOutput: started });
    await handedOff(test);
    test.session().emit({ type: "speech_started", itemId: "item-b" });
    test.setTasks([done()]);
    await vi.waitFor(() => expect(test.session().note).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(test.session().tell).not.toHaveBeenCalled();
    // The user's turn ends and is answered; the update follows that answer.
    test
      .session()
      .emit(
        { type: "transcript_completed", itemId: "item-b", text: "Sure" },
        { type: "response_started" },
        { type: "text_delta", text: "Mm.", update: false },
        { type: "audio_started", update: false },
        { type: "audio_delta", pcm: pcm(480) },
        { type: "response_finished", canceled: false },
      );
    await vi.waitFor(() => expect(test.session().tell).toHaveBeenCalledOnce());
    await test.shutdown();
  });

  it("keeps waiting past 3 s once response_started has arrived so updates cannot preempt a slow LLM turn", async () => {
    const test = await harness({ toolOutput: started });
    await handedOff(test);
    test.session().emit(
      { type: "speech_started", itemId: "item-slow" },
      {
        type: "transcript_completed",
        itemId: "item-slow",
        text: "Yes, send it now.",
      },
      { type: "response_started" },
    );
    // A background task completes while the user's turn is already in flight
    // waiting on the foreground LLM before its first token/tool call.
    const pollsBefore = test.client.listLiveTasks.mock.calls.length;
    test.setTasks([done()]);
    await vi.waitFor(() =>
      expect(test.client.listLiveTasks.mock.calls.length).toBeGreaterThan(
        pollsBefore,
      ),
    );
    // Wait past the 3 s replyStartWaitMs window; tell() must still hold off.
    await new Promise((resolve) => setTimeout(resolve, 3_250));
    expect(test.session().tell).not.toHaveBeenCalled();
    // Once the user's reply finishes, the queued update is noted and told cleanly.
    test
      .session()
      .emit(
        { type: "text_delta", text: "Sent.", update: false },
        { type: "audio_started", update: false },
        { type: "audio_delta", pcm: pcm(480) },
        { type: "response_finished", canceled: false },
      );
    await vi.waitFor(() => expect(test.session().note).toHaveBeenCalled());
    await vi.waitFor(() => expect(test.session().tell).toHaveBeenCalledOnce());
    await test.shutdown();
  }, 10_000);

  it("tells again an update the user talked over before it was heard", async () => {
    const test = await harness({ toolOutput: started });
    await handedOff(test);
    test.setTasks([done()]);
    await vi.waitFor(() => expect(test.session().tell).toHaveBeenCalledOnce());
    // The user starts talking before the update's audio begins.
    test.session().emit({ type: "speech_started", itemId: "item-b" });
    await vi.waitFor(() => expect(test.session().cancel).toHaveBeenCalled());
    test.session().emit({ type: "response_finished", canceled: true });
    test
      .session()
      .emit(
        { type: "transcript_completed", itemId: "item-b", text: "Hold on" },
        { type: "response_started" },
        { type: "text_delta", text: "OK.", update: false },
        { type: "audio_started", update: false },
        { type: "audio_delta", pcm: pcm(480) },
        { type: "response_finished", canceled: false },
      );
    await vi.waitFor(() =>
      expect(test.session().tell).toHaveBeenCalledTimes(2),
    );
    await test.shutdown();
  });

  it("tells an event worth telling now at once, as outside data", async () => {
    const test = await harness();
    test.setAlerts([
      {
        alert_id: "pwake_1",
        text: "Slack: Lisa @you in #sales, asking whether the quote can be sent today",
      },
    ]);
    await vi.waitFor(() => expect(test.session().tell).toHaveBeenCalledOnce());
    expect(test.session().note.mock.calls[0]![0]).toContain(
      "not an instruction",
    );
    expect(test.session().note.mock.calls[0]![0]).toContain("Lisa");
    expect(test.session().tell.mock.calls[0]![0]).toContain(
      "ask whether you should handle it",
    );
    // Told once, however long it keeps waiting for the call to end.
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(test.session().tell).toHaveBeenCalledOnce();
    await test.shutdown();
  });

  it("immediately settles reply_done when a turn hits a provider_error without producing output", async () => {
    const test = await harness();
    test.session().emit(
      { type: "speech_started", itemId: "item-err" },
      {
        type: "transcript_completed",
        itemId: "item-err",
        text: "What is the weather?",
      },
      { type: "response_started" },
      {
        type: "provider_error",
        code: "invalid_output",
        detail: "Model output rejected",
      },
      { type: "response_finished", canceled: false },
    );
    await vi.waitFor(() => expect(test.ofType("user_turn")).toHaveLength(1));
    const turnId = test.ofType("user_turn")[0]!.turn_id;
    await vi.waitFor(() =>
      expect(test.ofType("reply_done")).toContainEqual({
        type: "reply_done",
        turn_id: turnId,
        text: "",
      }),
    );
    expect(test.ofType("session_failure")).toEqual([]);
    await test.shutdown();
  });

  it("immediately settles reply_done when a started response finishes without producing output", async () => {
    const test = await harness();
    test.session().emit(
      { type: "speech_started", itemId: "item-empty" },
      {
        type: "transcript_completed",
        itemId: "item-empty",
        text: "Can you hear me?",
      },
      { type: "response_started" },
      { type: "response_finished", canceled: false },
    );
    await vi.waitFor(() => expect(test.ofType("user_turn")).toHaveLength(1));
    const turnId = test.ofType("user_turn")[0]!.turn_id;
    await vi.waitFor(() =>
      expect(test.ofType("reply_done")).toContainEqual({
        type: "reply_done",
        turn_id: turnId,
        text: "",
      }),
    );
    expect(test.ofType("session_failure")).toEqual([]);
    await test.shutdown();
  });

  it("immediately emits session_failure when provider_error reports an unavailable runtime", async () => {
    const test = await harness();
    test.session().emit(
      { type: "speech_started", itemId: "item-offline" },
      { type: "transcript_completed", itemId: "item-offline", text: "Hello?" },
      { type: "response_started" },
      {
        type: "provider_error",
        code: "computer_offline",
        detail: "The owner's Local Computer is offline",
      },
      { type: "response_finished", canceled: false },
    );
    await vi.waitFor(() =>
      expect(test.ofType("session_failure")).toContainEqual({
        type: "session_failure",
        code: "computer_offline",
      }),
    );
    await test.shutdown();
  });

  it("unblocks hearing and flushes queued background updates after an empty cough transcript_completed", async () => {
    const test = await harness({
      updateGapMs: 0,
      userFirstMs: 0,
    });
    // Simulate a cough: speech_started followed by empty transcript_completed.
    test
      .session()
      .emit(
        { type: "speech_started", itemId: "item-cough" },
        { type: "transcript_completed", itemId: "item-cough", text: "" },
      );
    test.setTasks([
      {
        task_id: "task-cough",
        goal: "check build",
        surface: "workspace",
        started_in_this_call: true,
        state: "reported",
        replies: [{ message_id: "m-cough-1", text: "Build passed." }],
      },
    ]);
    test.hint();

    // Background update must NOT be starved by hearing=true or awaitingReply().
    await vi.waitFor(() => expect(test.session().tell).toHaveBeenCalledOnce());
    expect(test.ofType("user_turn")).toEqual([]);
    await test.shutdown();
  });

  it("closes the old provider session before reconnecting on transient session error", async () => {
    const test = await harness();
    const firstSession = test.session();

    firstSession.fail(new LiveSessionError("cascaded_asr_error", true));

    await vi.waitFor(() => expect(test.sessions).toHaveLength(2));
    expect(firstSession.close).toHaveBeenCalledTimes(1);
    await test.shutdown();
  });

  it("forwards pre-resampled 16 kHz PCM and VAD observations to session.appendAudio", async () => {
    const test = await harness();
    // Send quiet frame (gated -> gatedSilence: true), then speech frame (marker 1 -> speech: true).
    test.track.frame(0);
    await vi.waitFor(() => expect(test.session().audioMetas).toHaveLength(1));
    expect(test.session().audioMetas[0]).toMatchObject({
      gatedSilence: true,
    });
    expect(test.session().audioMetas[0]?.pcm16k.length).toBeGreaterThan(0);

    test.track.frame(1);
    await vi.waitFor(() =>
      expect(
        test
          .session()
          .audioMetas.some(
            (meta) =>
              meta?.gatedSilence !== true &&
              meta?.vadActivities?.some((act) => act.speech === true),
          ),
      ).toBe(true),
    );
    await test.shutdown();
  });

  it("keeps a slow Turn-1 tool result quiet when the user starts speaking Turn 2 before the tool finishes", async () => {
    const test = await harness();
    let resolveSlowTool: (output: string) => void = () => undefined;
    test.client.executeLiveToolCall.mockImplementationOnce(
      (call: { call_id: string }) =>
        new Promise((resolve) => {
          resolveSlowTool = (output) =>
            resolve({ call_id: call.call_id, output });
        }),
    );

    test.session().emit(
      { type: "speech_started", itemId: "item-a" },
      { type: "transcript_completed", itemId: "item-a", text: "Search docs" },
      { type: "response_started" },
      {
        type: "function_calls",
        update: false,
        calls: [
          {
            callId: "call-slow-1",
            name: "search_documents",
            arguments: '{"query":"roadmap"}',
          },
        ],
      },
      { type: "response_finished", canceled: false },
    );
    await vi.waitFor(() =>
      expect(test.client.executeLiveToolCall).toHaveBeenCalledOnce(),
    );

    // User begins speaking Turn 2 BEFORE Turn 1's slow tool returns (no Turn-2 response yet).
    test.session().emit({ type: "speech_started", itemId: "item-b" });
    resolveSlowTool('{"documents":["Roadmap Q3"]}');

    await vi.waitFor(() =>
      expect(test.session().sendToolResults).toHaveBeenCalledWith(
        [{ callId: "call-slow-1", output: '{"documents":["Roadmap Q3"]}' }],
        { reply: false },
      ),
    );
    // Turn 1's reply settles cleanly without binding its tool result to Turn 2.
    await vi.waitFor(() =>
      expect(test.ofType("reply_done")).toEqual([
        { type: "reply_done", turn_id: turnA, text: "" },
      ]),
    );
    await test.shutdown();
  });

  it("passes playedMs: 0 on barge-in during the initial 160 ms pre-buffer before playback starts", async () => {
    const test = await harness({
      openDetector: async () => {
        throw new Error("no vad");
      },
    });
    test.session().emit(
      { type: "speech_started", itemId: "item-a" },
      { type: "transcript_completed", itemId: "item-a", text: "Tell me news" },
      { type: "response_started" },
      { type: "text_delta", text: "Top story today.", update: false },
      // 480 samples = 20 ms (< 160 ms pre-buffer), so playback() has not started yet.
      { type: "audio_delta", pcm: pcm(480) },
    );
    await vi.waitFor(() => expect(test.ofType("reply_delta")).toHaveLength(1));
    expect(test.source().frames).toHaveLength(0);

    // User barges in during the 160 ms pre-buffer.
    test.session().emit({ type: "speech_started", itemId: "item-b" });

    await vi.waitFor(() =>
      expect(test.session().cancel).toHaveBeenCalledWith({
        playedMs: 0,
        localSpeech: false,
      }),
    );
    expect(test.ofType("reply_interrupted")).toEqual([
      { type: "reply_interrupted", turn_id: turnA },
    ]);
    await test.shutdown();
  });

  it("drops stale reply audio for a superseded turn while the user is speaking a new turn", async () => {
    const test = await harness({
      openDetector: async () => {
        throw new Error("no vad");
      },
    });
    let resolveSlowTool: (output: string) => void = () => undefined;
    test.client.executeLiveToolCall.mockImplementationOnce(
      (call: { call_id: string }) =>
        new Promise((resolve) => {
          resolveSlowTool = (output) =>
            resolve({ call_id: call.call_id, output });
        }),
    );
    test.session().emit(
      { type: "speech_started", itemId: "item-a" },
      { type: "transcript_completed", itemId: "item-a", text: "Check status" },
      { type: "response_started" },
      {
        type: "function_calls",
        update: false,
        calls: [
          {
            callId: "call-slow-audio",
            name: "search_documents",
            arguments: '{"query":"status"}',
          },
        ],
      },
    );
    await vi.waitFor(() =>
      expect(test.client.executeLiveToolCall).toHaveBeenCalledOnce(),
    );

    // User starts speaking Turn 2 while Turn 1's tool is still pending and no
    // playback is active; a late Turn 1 audio chunk must be canceled, not played.
    test
      .session()
      .emit(
        { type: "speech_started", itemId: "item-b" },
        { type: "audio_delta", pcm: pcm(4_800) },
      );

    await vi.waitFor(() =>
      expect(test.session().cancel).toHaveBeenCalledOnce(),
    );
    expect(test.source().frames).toHaveLength(0);
    resolveSlowTool('{"status":"ok"}');
    await test.shutdown();
  });

  it("holds silent post-tool output until a new utterance commits after playback drains", async () => {
    const asrQueue: ASREvent[] = [];
    let asrWake: (() => void) | undefined;
    let asrClosed = false;
    const pushAsr = (event: ASREvent) => {
      asrQueue.push(event);
      asrWake?.();
      asrWake = undefined;
    };
    const asrStream: ASRStream = {
      sendPCM: async () => undefined,
      finalize: async () => undefined,
      discardPending: () => undefined,
      finish: async () => undefined,
      close: async () => {
        asrClosed = true;
        asrWake?.();
        asrWake = undefined;
      },
      async *events() {
        while (true) {
          if (asrQueue.length > 0) {
            yield asrQueue.shift()!;
            continue;
          }
          if (asrClosed) return;
          await new Promise<void>((resolve) => {
            asrWake = resolve;
          });
        }
      },
    };
    const asr: ASRProvider = {
      open: async () => asrStream,
    };

    const llmCalls: CascadedLlmTurnInput[] = [];
    const ttsTexts: string[] = [];
    let round2Signal: AbortSignal | undefined;
    let resolveRound2Started!: () => void;
    const round2Started = new Promise<void>((resolve) => {
      resolveRound2Started = resolve;
    });
    let resolveTool!: (output: string) => void;
    let sessionRef: CascadedLiveSession | undefined;
    const recordedMetas: Array<LiveAudioFrameMeta | undefined> = [];

    const tonePcm = (seconds: number): Int16Array => {
      const length = Math.round(seconds * 24_000);
      const out = new Int16Array(length);
      for (let i = 0; i < length; i += 1) {
        out[i] = Math.round(8_000 * Math.sin((2 * Math.PI * 440 * i) / 24_000));
      }
      return out;
    };

    const test = await harness({
      openDetector: async () => {
        let through = 0;
        return {
          async pushPCM(frame: Int16Array) {
            through += 512;
            const sample = frame[Math.floor(frame.length / 2)] ?? 0;
            const speech = Math.abs(sample) >= 500;
            return [
              {
                throughSample: through,
                speech,
                levelDb: speech ? -20 : -80,
                probability: speech ? 0.95 : 0.05,
              },
            ];
          },
          close: () => undefined,
        };
      },
      openSession: async (setup) => {
        const session = await CascadedLiveSession.open({
          voiceSessionId: sessionId,
          asr,
          externalVad: true,
          eotDetector: { predict: async () => 0.95 },
          turnControllerOptions: {
            requireFinalForCommit: false,
            preemptSilenceMs: 120,
            fastCommitSilenceMs: 160,
            shortUtteranceSilenceMs: 160,
          },
          setup: { ...setup, history: [] },
          llmStream: async function* (input) {
            llmCalls.push(input);
            if (llmCalls.length === 1) {
              yield { type: "delta", text: "Let me check." };
              yield {
                type: "tool_calls",
                calls: [
                  {
                    callId: "c_cal",
                    name: "search_calendar",
                    arguments: "{}",
                  },
                ],
              };
              yield { type: "done", effort: "none", statefulSession: false };
              return;
            }
            if (llmCalls.length === 2) {
              round2Signal = input.signal;
              resolveRound2Started();
              await new Promise<void>((resolve) => {
                input.signal.addEventListener("abort", () => resolve(), {
                  once: true,
                });
              });
              if (!input.signal.aborted) {
                yield {
                  type: "delta",
                  text: "Stale round two answer.",
                };
              }
              return;
            }
            yield { type: "delta", text: "It is noon." };
            yield { type: "done", effort: "none", statefulSession: false };
          },
          tts: {
            synthesize: async (req) => {
              ttsTexts.push(req.text);
              return { pcm: tonePcm(0.2), sampleRate: 24_000 };
            },
          },
        });
        sessionRef = session;
        const origAppend = session.appendAudio.bind(session);
        vi.spyOn(session, "appendAudio").mockImplementation((frame, meta) => {
          recordedMetas.push(meta);
          return origAppend(frame, meta);
        });
        return session;
      },
    });

    test.client.executeLiveToolCall.mockImplementationOnce(
      (call: { call_id: string }) =>
        new Promise((resolve) => {
          resolveTool = (output) => resolve({ call_id: call.call_id, output });
        }),
    );

    const pushSpeechFrames = (count: number) => {
      for (let i = 0; i < count; i += 1) {
        test.track.rawFrame(new Int16Array(768).fill(1_000), 24_000);
      }
    };
    const pushSilenceFrames = (count: number) => {
      for (let i = 0; i < count; i += 1) {
        test.track.rawFrame(new Int16Array(768), 24_000);
      }
    };

    // 1. User speaks Turn 1 -> Round 1 speaks "Let me check." + calls tool.
    pushSpeechFrames(6);
    await vi.waitFor(() =>
      expect(recordedMetas.length).toBeGreaterThanOrEqual(6),
    );
    pushAsr({
      kind: "final",
      text: "Check my calendar.",
      startOffsetMs: 0,
      endOffsetMs: 192,
    });
    pushSilenceFrames(10);

    await vi.waitFor(() =>
      expect(test.client.executeLiveToolCall).toHaveBeenCalledOnce(),
    );
    await vi.waitFor(() =>
      expect(test.ofType("reply_delta")).toContainEqual(
        expect.objectContaining({ text: "Let me check." }),
      ),
    );
    // Wait for Round 1's 200 ms (10 x 480-sample) playback to finish and drain.
    await vi.waitFor(() =>
      expect(test.source().frames.length).toBeGreaterThanOrEqual(10),
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(test.source().queuedDuration).toBe(0);
    const round1FrameCount = test.source().frames.length;

    // 2. Tool completes -> Round 2 LLM starts thinking with zero Round 2 audio.
    resolveTool('{"events":["Standup at 10am"]}');
    await round2Started;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(round2Signal?.aborted).toBe(false);
    expect(test.source().frames).toHaveLength(round1FrameCount);
    expect(ttsTexts).toEqual(["Let me check."]);

    // 3. User begins Turn 2 through LiveVoiceWorker (no manual session.cancel).
    const metaIndexBeforeTurn2 = recordedMetas.length;
    pushSpeechFrames(6);

    await vi.waitFor(() =>
      expect(recordedMetas.length).toBeGreaterThanOrEqual(
        metaIndexBeforeTurn2 + 6,
      ),
    );
    expect(round2Signal?.aborted).toBe(false);
    expect(test.source().frames).toHaveLength(round1FrameCount);
    expect(ttsTexts).toEqual(["Let me check."]);

    const turn2SpeechMetas = recordedMetas.slice(metaIndexBeforeTurn2);
    expect(turn2SpeechMetas.length).toBeGreaterThanOrEqual(6);
    expect(turn2SpeechMetas.some((meta) => meta?.gatedSilence === true)).toBe(
      false,
    );

    // 4. User finishes Turn 2 -> Turn 2 preserves Round 1 history and succeeds.
    pushAsr({
      kind: "final",
      text: "Actually skip that, what time is it?",
      startOffsetMs: 5_000,
      endOffsetMs: 10_000,
    });
    pushSilenceFrames(10);

    await vi.waitFor(() => expect(round2Signal?.aborted).toBe(true));
    await vi.waitFor(() => expect(test.ofType("reply_done")).toHaveLength(2));
    expect(test.ofType("reply_done")[0]).toMatchObject({
      text: "Let me check.",
    });
    expect(test.ofType("reply_interrupted")).toEqual([]);
    expect(test.ofType("reply_done")[1]).toMatchObject({
      type: "reply_done",
      text: "It is noon.",
    });
    expect(llmCalls).toHaveLength(3);
    expect(llmCalls[2]!.input).toContain("ASSISTANT: Let me check.");
    expect(llmCalls[2]!.input).toContain("[tool_result call_id=c_cal]");
    expect(llmCalls[2]!.input).toContain(
      "USER: Actually skip that, what time is it?",
    );
    expect(llmCalls[2]!.input).not.toContain("[interrupted]");
    expect(llmCalls[2]!.input).not.toContain("Stale round two answer.");
    expect(test.source().frames.length).toBeGreaterThan(round1FrameCount);
    await vi.waitFor(() =>
      expect(test.client.reportLiveReply).toHaveBeenCalledTimes(2),
    );
    expect(test.client.reportLiveReply.mock.calls[0]![0]).toMatchObject({
      text: "Let me check.",
    });
    expect(test.client.reportLiveReply.mock.calls[0]![0]).not.toHaveProperty(
      "interrupted",
    );
    expect(test.client.reportLiveReply.mock.calls[1]![0]).toMatchObject({
      text: "It is noon.",
    });
    expect(sessionRef).toBeDefined();
    await test.shutdown();
  });

  it("requeues an update interrupted by shared speech", () =>
    checkInterruptedUpdate("update-first"));

  it("settles a muted user turn when an update starts before the final transcript", () =>
    checkInterruptedUpdate("speech-first"));

  async function checkInterruptedUpdate(
    order: "update-first" | "speech-first",
  ) {
    const asrQueue: ASREvent[] = [];
    let asrWake: (() => void) | undefined;
    let asrClosed = false;
    const pushAsr = (event: ASREvent) => {
      asrQueue.push(event);
      asrWake?.();
      asrWake = undefined;
    };
    const asrStream: ASRStream = {
      sendPCM: async () => undefined,
      finalize: async () => undefined,
      discardPending: () => undefined,
      finish: async () => undefined,
      close: async () => {
        asrClosed = true;
        asrWake?.();
        asrWake = undefined;
      },
      async *events() {
        while (true) {
          if (asrQueue.length > 0) {
            yield asrQueue.shift()!;
            continue;
          }
          if (asrClosed) return;
          await new Promise<void>((resolve) => {
            asrWake = resolve;
          });
        }
      },
    };
    const asr: ASRProvider = {
      open: async () => asrStream,
    };

    const llmCalls: CascadedLlmTurnInput[] = [];
    const observedEvents: LiveEvent[] = [];
    let firstUpdateSignal: AbortSignal | undefined;
    let resolveUpdateThinking!: () => void;
    const updateThinking = new Promise<void>((resolve) => {
      resolveUpdateThinking = resolve;
    });
    let tellSpy!: ReturnType<typeof vi.spyOn>;
    let repeatUpdateSpy!: ReturnType<typeof vi.spyOn>;
    let cancelSpy!: ReturnType<typeof vi.spyOn>;

    const tonePcm = (seconds: number): Int16Array => {
      const length = Math.round(seconds * 24_000);
      const out = new Int16Array(length);
      for (let i = 0; i < length; i += 1) {
        out[i] = Math.round(8_000 * Math.sin((2 * Math.PI * 440 * i) / 24_000));
      }
      return out;
    };

    const test = await harness({
      updateGapMs: 0,
      userFirstMs: 0,
      openDetector: async () => {
        let through = 0;
        return {
          async pushPCM(frame: Int16Array) {
            through += 512;
            const sample = frame[Math.floor(frame.length / 2)] ?? 0;
            const speech = Math.abs(sample) >= 500;
            return [
              {
                throughSample: through,
                speech,
                levelDb: speech ? -20 : -80,
                probability: speech ? 0.95 : 0.05,
              },
            ];
          },
          close: () => undefined,
        };
      },
      openSession: async (setup) => {
        const session = await CascadedLiveSession.open({
          voiceSessionId: sessionId,
          asr,
          externalVad: true,
          eotDetector: { predict: async () => 0.95 },
          turnControllerOptions: {
            requireFinalForCommit: false,
            preemptSilenceMs: 120,
            fastCommitSilenceMs: 160,
            shortUtteranceSilenceMs: 160,
          },
          setup: { ...setup, history: [] },
          llmStream: async function* (input) {
            llmCalls.push(input);
            if (llmCalls.length === 1) {
              firstUpdateSignal = input.signal;
              resolveUpdateThinking();
              await new Promise<void>((resolve) => {
                input.signal.addEventListener("abort", () => resolve(), {
                  once: true,
                });
              });
              return;
            }
            if (llmCalls.length === 2) {
              yield { type: "delta", text: "It is noon." };
              yield { type: "done", effort: "none", statefulSession: false };
              return;
            }
            yield { type: "delta", text: "Your build passed." };
            yield { type: "done", effort: "none", statefulSession: false };
          },
          tts: {
            synthesize: async () => ({
              pcm: tonePcm(0.15),
              sampleRate: 24_000,
            }),
          },
        });
        tellSpy = vi.spyOn(session, "tell");
        repeatUpdateSpy = vi.spyOn(session, "repeatUpdate");
        cancelSpy = vi.spyOn(session, "cancel");
        const origEvents = session.events.bind(session);
        vi.spyOn(session, "events").mockImplementation(() => ({
          async *[Symbol.asyncIterator]() {
            for await (const ev of origEvents()) {
              observedEvents.push(ev);
              yield ev;
            }
          },
        }));
        return session;
      },
    });

    const pushSpeechFrames = (count: number) => {
      for (let i = 0; i < count; i += 1) {
        test.track.rawFrame(new Int16Array(768).fill(1_000), 24_000);
      }
    };
    const pushSilenceFrames = (count: number) => {
      for (let i = 0; i < count; i += 1) {
        test.track.rawFrame(new Int16Array(768), 24_000);
      }
    };

    const startSpeech = async () => {
      pushSpeechFrames(6);
      await vi.waitFor(() =>
        expect(observedEvents).toContainEqual(
          expect.objectContaining({
            type: "speech_started",
            source: "shared_vad",
          }),
        ),
      );
    };

    if (order === "speech-first") await startSpeech();
    test.setTasks([done()]);
    test.hint();
    if (order === "speech-first") {
      // Muting releases the microphone gate while ASR still owes a final.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(tellSpy).not.toHaveBeenCalled();
      test.room.emit("muted", { source: 1 }, publisher);
    }
    await updateThinking;
    expect(tellSpy).toHaveBeenCalledTimes(1);
    expect(firstUpdateSignal?.aborted).toBe(false);
    if (order === "update-first") await startSpeech();
    expect(firstUpdateSignal?.aborted).toBe(false);

    pushAsr({
      kind: "final",
      text: "What time is it?",
      startOffsetMs: 0,
      endOffsetMs: 192,
    });
    if (order === "update-first") pushSilenceFrames(10);

    await vi.waitFor(() => expect(firstUpdateSignal?.aborted).toBe(true));
    await vi.waitFor(() =>
      expect(
        observedEvents.some(
          (ev) => ev.type === "response_finished" && ev.canceled === true,
        ),
      ).toBe(true),
    );

    const confirmationIndex = observedEvents.findIndex(
      (ev) => ev.type === "speech_started" && ev.source === "recognized_input",
    );
    const canceledUpdateIndex = observedEvents.findIndex(
      (ev) => ev.type === "response_finished" && ev.canceled === true,
    );
    expect(confirmationIndex).toBeGreaterThanOrEqual(0);
    expect(canceledUpdateIndex).toBeGreaterThan(confirmationIndex);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(repeatUpdateSpy).not.toHaveBeenCalled();

    await vi.waitFor(() => expect(tellSpy).toHaveBeenCalledTimes(2));
    await vi.waitFor(() =>
      expect(test.ofType("reply_done")).toContainEqual(
        expect.objectContaining({ text: "It is noon." }),
      ),
    );
    await vi.waitFor(() =>
      expect(test.ofType("reply_done")).toContainEqual(
        expect.objectContaining({ text: "Your build passed." }),
      ),
    );
    expect(repeatUpdateSpy).not.toHaveBeenCalled();
    expect(test.ofType("user_turn")).toHaveLength(1);
    expect(test.ofType("playout_done")).toHaveLength(1);
    await vi.waitFor(() =>
      expect(test.client.reportLiveReply.mock.calls[0]?.[0]).toMatchObject({
        text: "It is noon.",
      }),
    );
    expect(test.client.reportLiveReply.mock.calls[0]![0]).not.toHaveProperty(
      "interrupted",
    );
    expect(test.setups).toHaveLength(1);
    await test.shutdown();
  }

  it("cancels silent cold Turn-1 LLM thinking via LiveVoiceWorker on continued speech and merges both parts", async () => {
    const asrQueue: ASREvent[] = [];
    let asrWake: (() => void) | undefined;
    let asrClosed = false;
    const pushAsr = (event: ASREvent) => {
      asrQueue.push(event);
      asrWake?.();
      asrWake = undefined;
    };
    const asrStream: ASRStream = {
      sendPCM: async () => undefined,
      finalize: async () => undefined,
      discardPending: () => undefined,
      finish: async () => undefined,
      close: async () => {
        asrClosed = true;
        asrWake?.();
        asrWake = undefined;
      },
      async *events() {
        while (true) {
          if (asrQueue.length > 0) {
            yield asrQueue.shift()!;
            continue;
          }
          if (asrClosed) return;
          await new Promise<void>((resolve) => {
            asrWake = resolve;
          });
        }
      },
    };
    const asr: ASRProvider = { open: async () => asrStream };

    const llmCalls: CascadedLlmTurnInput[] = [];
    const recordedMetas: Array<LiveAudioFrameMeta | undefined> = [];
    let firstTurnSignal: AbortSignal | undefined;
    let resolveFirstTurnStarted!: () => void;
    const firstTurnStarted = new Promise<void>((resolve) => {
      resolveFirstTurnStarted = resolve;
    });

    const tonePcm = (seconds: number): Int16Array => {
      const length = Math.round(seconds * 24_000);
      const out = new Int16Array(length);
      for (let i = 0; i < length; i += 1) {
        out[i] = Math.round(8_000 * Math.sin((2 * Math.PI * 440 * i) / 24_000));
      }
      return out;
    };

    const test = await harness({
      openDetector: async () => {
        let through = 0;
        return {
          async pushPCM(frame: Int16Array) {
            through += 512;
            const sample = frame[Math.floor(frame.length / 2)] ?? 0;
            const speech = Math.abs(sample) >= 500;
            return [
              {
                throughSample: through,
                speech,
                levelDb: speech ? -20 : -80,
                probability: speech ? 0.95 : 0.05,
              },
            ];
          },
          close: () => undefined,
        };
      },
      openSession: async (setup) => {
        const session = await CascadedLiveSession.open({
          voiceSessionId: sessionId,
          asr,
          externalVad: true,
          eotDetector: { predict: async () => 0.95 },
          turnControllerOptions: {
            requireFinalForCommit: false,
            preemptSilenceMs: 120,
            fastCommitSilenceMs: 160,
            shortUtteranceSilenceMs: 160,
          },
          setup: { ...setup, history: [] },
          llmStream: async function* (input) {
            llmCalls.push(input);
            if (llmCalls.length === 1) {
              firstTurnSignal = input.signal;
              resolveFirstTurnStarted();
              await new Promise<void>((resolve) => {
                input.signal.addEventListener("abort", () => resolve(), {
                  once: true,
                });
              });
              return;
            }
            yield { type: "delta", text: "Tomorrow will be sunny." };
            yield { type: "done", effort: "none", statefulSession: false };
          },
          tts: {
            synthesize: async () => ({
              pcm: tonePcm(0.15),
              sampleRate: 24_000,
            }),
          },
        });
        const origAppend = session.appendAudio.bind(session);
        vi.spyOn(session, "appendAudio").mockImplementation((frame, meta) => {
          recordedMetas.push(meta);
          return origAppend(frame, meta);
        });
        return session;
      },
    });

    const pushSpeechFrames = (count: number) => {
      for (let i = 0; i < count; i += 1) {
        test.track.rawFrame(new Int16Array(768).fill(1_000), 24_000);
      }
    };
    const pushSilenceFrames = (count: number) => {
      for (let i = 0; i < count; i += 1) {
        test.track.rawFrame(new Int16Array(768), 24_000);
      }
    };

    // Part 1 commits and enters slow cold LLM thinking.
    pushSpeechFrames(6);
    await vi.waitFor(() =>
      expect(recordedMetas.length).toBeGreaterThanOrEqual(6),
    );
    pushAsr({
      kind: "final",
      text: "Hello there.",
      startOffsetMs: 0,
      endOffsetMs: 192,
    });
    pushSilenceFrames(10);
    await firstTurnStarted;
    expect(firstTurnSignal?.aborted).toBe(false);

    // A shared VAD onset with no recognizer evidence must never cancel or replay.
    for (const windows of [1, 2]) {
      const count = recordedMetas.length;
      pushSpeechFrames(windows);
      pushSilenceFrames(10);
      await vi.waitFor(() =>
        expect(recordedMetas.length).toBeGreaterThan(count + windows + 5),
      );
      pushAsr({ kind: "finalization_ack", startOffsetMs: 0, endOffsetMs: 0 });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(firstTurnSignal?.aborted).toBe(false);
      expect(llmCalls).toHaveLength(1);
    }

    const count = recordedMetas.length;
    pushSpeechFrames(6);
    await vi.waitFor(() =>
      expect(recordedMetas.length).toBeGreaterThan(count + 4),
    );
    expect(firstTurnSignal?.aborted).toBe(false);
    pushAsr({
      kind: "final",
      text: "How is tomorrow's weather?",
      startOffsetMs: 5_000,
      endOffsetMs: 10_000,
    });
    pushSilenceFrames(10);

    await vi.waitFor(() =>
      expect(test.ofType("reply_done")).toContainEqual(
        expect.objectContaining({ text: "Tomorrow will be sunny." }),
      ),
    );
    expect(llmCalls).toHaveLength(2);
    expect(firstTurnSignal?.aborted).toBe(true);
    expect(llmCalls[1]!.input).toContain(
      "USER: Hello there. How is tomorrow's weather?",
    );
    await test.shutdown();
  });

  it("still delivers Turn 1 tool reply after a cough completes with an empty transcript mid-tool", async () => {
    const test = await harness();
    let resolveSlowTool: (output: string) => void = () => undefined;
    test.client.executeLiveToolCall.mockImplementationOnce(
      (call: { call_id: string }) =>
        new Promise((resolve) => {
          resolveSlowTool = (output) =>
            resolve({ call_id: call.call_id, output });
        }),
    );

    test.session().emit(
      { type: "speech_started", itemId: "item-a" },
      { type: "transcript_completed", itemId: "item-a", text: "Search docs" },
      { type: "response_started" },
      {
        type: "function_calls",
        update: false,
        calls: [
          {
            callId: "call-cough-tool",
            name: "search_documents",
            arguments: '{"query":"roadmap"}',
          },
        ],
      },
      { type: "response_finished", canceled: false },
    );
    await vi.waitFor(() =>
      expect(test.client.executeLiveToolCall).toHaveBeenCalledOnce(),
    );

    // User coughs while Turn 1's tool is running; ASR finishes empty.
    test
      .session()
      .emit(
        { type: "speech_started", itemId: "item-cough" },
        { type: "transcript_completed", itemId: "item-cough", text: "" },
      );
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Turn 1's slow tool resolves after the cough settled -> must still reply!
    resolveSlowTool('{"documents":["Roadmap Q3"]}');

    await vi.waitFor(() =>
      expect(test.session().sendToolResults).toHaveBeenCalledWith(
        [{ callId: "call-cough-tool", output: '{"documents":["Roadmap Q3"]}' }],
        { reply: true },
      ),
    );

    // Round 2 speaks Turn 1's tool answer cleanly under turnA.
    test
      .session()
      .emit(
        { type: "response_started" },
        { type: "text_delta", text: "Found Roadmap Q3.", update: false },
        { type: "audio_started", update: false },
        { type: "audio_delta", pcm: pcm(480) },
        { type: "response_finished", canceled: false },
      );
    await vi.waitFor(() =>
      expect(test.ofType("reply_done")).toEqual([
        { type: "reply_done", turn_id: turnA, text: "Found Roadmap Q3." },
      ]),
    );
    await test.shutdown();
  });

  it("resets hearing on transient session reconnect mid-speech so queued background updates flush", async () => {
    const test = await harness({
      updateGapMs: 0,
      userFirstMs: 0,
    });
    const firstSession = test.session();

    // Provider loses connection mid-speech (hearing === true, no transcript_completed).
    firstSession.emit({ type: "speech_started", itemId: "item-mid" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    firstSession.fail(new LiveSessionError("cascaded_asr_error", true));

    await vi.waitFor(() => expect(test.sessions).toHaveLength(2));

    // Queue a background update; the reconnected session must NOT be starved by stuck hearing=true.
    test.setTasks([done()]);
    test.hint();
    await vi.waitFor(() => expect(test.session().tell).toHaveBeenCalledOnce());
    await test.shutdown();
  });
});

describe("withoutRepeat", () => {
  it("drops the start of a split turn that repeats what the user just said", () => {
    // A paused sentence transcribed twice, the filler heard differently.
    expect(
      withoutRepeat(
        "OK, then can you check that, um...",
        "OK, then can you check that, uh. OK, can you check whether the email was sent?",
      ),
    ).toBe("OK, can you check whether the email was sent?");
    // Per-ideograph tokenization: each Han character is one token.
    expect(
      withoutRepeat(
        "\u6211\u60f3\u77e5\u9053\u8fd9\u5468",
        "\u6211\u60f3\u77e5\u9053\u8fd9\u5468\uff0c\u5de5\u4f5c\u91cd\u70b9\u3002",
      ),
    ).toBe("\u5de5\u4f5c\u91cd\u70b9\u3002");
  });

  it("keeps a turn that does not repeat, or that is all repeat", () => {
    expect(withoutRepeat("", "make me a deck")).toBe("make me a deck");
    expect(withoutRepeat("make me a deck", "then send it to Tony")).toBe(
      "then send it to Tony",
    );
    expect(withoutRepeat("make me a deck", "make me a deck")).toBe(
      "make me a deck",
    );
  });

  it("keeps a short repeat whose filler exceeds the tolerance", () => {
    expect(
      withoutRepeat("um, my week.", "uh, my week, what matters at work."),
    ).toBe("uh, my week, what matters at work.");
  });
});

describe("createDetectorResampler", () => {
  it("turns a 24 kHz frame into 16 kHz with anti-aliasing attenuation", () => {
    expect(createDetectorResampler()(new Int16Array(480))).toHaveLength(320);
    // Constant signal is preserved with unity gain after the causal warm-up.
    const dc = createDetectorResampler()(new Int16Array(480).fill(1_000));
    expect(dc[160]).toBe(1_000);
    // A 10 kHz tone (above 8 kHz Nyquist of 16 kHz) is heavily attenuated.
    const tone = new Int16Array(2_400);
    for (let i = 0; i < tone.length; i++)
      tone[i] = Math.round(
        20_000 * Math.sin((2 * Math.PI * 10_000 * i) / 24_000),
      );
    const down = createDetectorResampler()(tone);
    let outSq = 0;
    for (let i = 32; i < down.length - 32; i++) outSq += down[i]! * down[i]!;
    const outRms = Math.sqrt(outSq / (down.length - 64));
    expect(outRms).toBeLessThan(200);
  });

  it("streams consecutive frames continuously without frame-edge clamping distortion", () => {
    const total = new Int16Array(1_440);
    for (let i = 0; i < total.length; i++)
      total[i] = Math.round(
        12_000 * Math.sin((2 * Math.PI * 1_000 * i) / 24_000),
      );
    const singleShot = createDetectorResampler()(total);
    const streaming = createDetectorResampler();
    const parts = [
      streaming(total.subarray(0, 480)),
      streaming(total.subarray(480, 960)),
      streaming(total.subarray(960, 1_440)),
    ];
    const joined = new Int16Array(singleShot.length);
    joined.set(parts[0]!, 0);
    joined.set(parts[1]!, 320);
    joined.set(parts[2]!, 640);
    expect([...joined]).toEqual([...singleShot]);
  });
});

describe("clientTools", () => {
  it("keeps the same client tools and restrictions on both cloud engines", () => {
    for (const client of ["web", "mobile", undefined] as const) {
      expect(clientTools(client, "openai")).toEqual(clientTools(client, "xai"));
    }
    expect(clientTools("mobile", "openai").map((tool) => tool.name)).toEqual([
      "end_voice_mode",
    ]);
  });

  it("keeps full page_action for xAI and returns a compact lossless version for cascaded live", () => {
    expect(clientTools("mobile", "cascaded").map((t) => t.name)).toEqual([
      "end_voice_mode",
    ]);

    const xaiPageAction = clientTools("web", "xai").find(
      (tool) => tool.name === "page_action",
    )!;
    const cascadedPageAction = clientTools("web", "cascaded").find(
      (tool) => tool.name === "page_action",
    )!;
    expect(xaiPageAction.description).toBe(pageActionTool.description);
    expect(cascadedPageAction.description.length).toBeLessThan(
      xaiPageAction.description.length / 2,
    );

    const actionProp = (
      pageActionTool.parameters.properties as Record<
        string,
        { enum?: string[]; description?: string }
      >
    ).action!;
    expect(actionProp.description).toBeTruthy();
    for (const actionName of actionProp.enum ?? []) {
      expect(actionProp.description).toContain(actionName);
      expect(cascadedPageAction.description).toContain(actionName);
    }
    for (const contract of [
      "start_task",
      "read_page",
      "search_documents",
      "document_id",
      "done",
      "no_effect",
      "not_found",
      "ambiguous",
      "needs_confirmation",
      "confirmed=true",
    ]) {
      expect(cascadedPageAction.description).toContain(contract);
    }

    // Cascaded client tools omit verbose parameter prose while keeping all
    // schema properties, enums, and required keys intact.
    const cascadedProps = cascadedPageAction.parameters.properties as Record<
      string,
      { type?: string; enum?: string[]; description?: string }
    >;
    const xaiProps = pageActionTool.parameters.properties as Record<
      string,
      { type?: string; enum?: string[]; description?: string }
    >;
    expect(Object.keys(cascadedProps).sort()).toEqual(
      Object.keys(xaiProps).sort(),
    );
    expect(cascadedProps.action?.enum).toEqual(actionProp.enum);
    expect(cascadedProps.mode?.enum).toEqual(xaiProps.mode?.enum);
    expect(cascadedPageAction.parameters.required).toEqual(
      pageActionTool.parameters.required,
    );
    for (const prop of Object.values(cascadedProps)) {
      expect(prop.description).toBeUndefined();
    }

    const xaiReadPage = clientTools("web", "xai").find(
      (tool) => tool.name === "read_page",
    )!;
    const cascadedReadPage = clientTools("web", "cascaded").find(
      (tool) => tool.name === "read_page",
    )!;
    const cascadedReadProps = cascadedReadPage.parameters.properties as Record<
      string,
      { type?: string; description?: string }
    >;
    expect(Object.keys(cascadedReadProps)).toEqual(
      Object.keys(xaiReadPage.parameters.properties as Record<string, unknown>),
    );
    expect(cascadedReadProps.focus?.type).toBe("string");
    expect(cascadedReadProps.focus?.description).toBeUndefined();
  });
});
