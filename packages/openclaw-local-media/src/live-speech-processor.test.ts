import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { spawn } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLiveSpeechProcessor } from "./live-speech-processor.js";
import { buildLocalRealtimeTranscriptionProvider } from "./realtime-transcription-provider.js";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function mockChild() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
  });
  vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
  return child;
}

function metadata(): Buffer {
  const data = Buffer.alloc(32);
  data.writeFloatLE(2, 20); // Two low-probability analysis frames.
  data.writeFloatLE(2, 28); // Two muted analysis frames.
  return data;
}

function responseFrame(): Buffer {
  return Buffer.concat([Buffer.alloc(640), metadata()]);
}

describe("live speech processor", () => {
  it("drains an eight-second opening burst and queued live frames in order within the pipe budget", async () => {
    const child = mockChild();
    const sent: number[] = [];
    child.stdin.on("data", (frame: Buffer) => sent.push(frame.readUInt16LE(0)));
    const onFrame = vi.fn();
    const onError = vi.fn();
    const processor = createLiveSpeechProcessor({ python: "/opt/stt/bin/python", onFrame, onError });
    const connected = processor.connect();
    child.stdout.write(Buffer.from("APM4"));
    await connected;
    try {
      const prefix = Buffer.alloc(400 * 640);
      for (let frame = 0; frame < 400; frame += 1) prefix.writeUInt16LE(frame, frame * 640);
      const live = Buffer.alloc(640);
      live.writeUInt16LE(400);
      processor.beginOpeningAudio(8 * 16_000);
      processor.send(prefix);
      processor.send(live);
      expect(sent).toHaveLength(100);
      const drained = processor.drain();
      for (let index = 0; index < 401; index += 1) {
        expect(sent.length - index).toBeLessThanOrEqual(100);
        child.stdout.write(responseFrame());
      }
      await drained;
      expect(sent).toEqual(Array.from({ length: 401 }, (_, index) => index));
      expect(onFrame).toHaveBeenCalledTimes(401);
      expect(onError).not.toHaveBeenCalled();
    } finally {
      processor.close();
    }
  });

  it("uses only live samples for the first pause even when the enhancer returns audio late", async () => {
    vi.useFakeTimers();
    const child = mockChild();
    const onPartial = vi.fn();
    const onTranscript = vi.fn();
    const onError = vi.fn();
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ text: "Synthetic opening request" }))
      .mockResolvedValueOnce(Response.json({ text: "" }));
    vi.stubGlobal("fetch", fetch);
    const provider = buildLocalRealtimeTranscriptionProvider(async () => undefined);
    const session = provider.createSession({
      providerConfig: {
        baseUrl: "http://127.0.0.1:8010/v1",
        speechProcessorPython: "/opt/stt/bin/python",
        speechOnsetMs: 40,
        minSpeechMs: 40,
        silenceMs: 200,
      },
      inputAudioFormat: "pcm16-16khz",
      onPartial,
      onTranscript,
      onError,
    });
    const connected = session.connect();
    child.stdout.write(Buffer.from("APM4"));
    await connected;
    try {
      const voiced = Buffer.alloc(640);
      for (let offset = 0; offset < voiced.length; offset += 2) {
        voiced.writeInt16LE(offset % 4 === 0 ? 8192 : -8192, offset);
      }
      const voicedResponse = Buffer.concat([voiced, Buffer.alloc(32)]);
      voicedResponse.writeFloatLE(0.99, 640);
      voicedResponse.writeFloatLE(2, 652);
      session.beginOpeningAudio(22 * 320);
      session.sendAudio(Buffer.concat([...Array<Buffer>(12).fill(voiced), Buffer.alloc(10 * 640)]));
      session.sendAudio(Buffer.alloc(10 * 640));
      for (let index = 0; index < 12; index += 1) child.stdout.write(voicedResponse);
      for (let index = 0; index < 19; index += 1) child.stdout.write(responseFrame());
      await vi.advanceTimersByTimeAsync(0);
      expect(onPartial).toHaveBeenCalledExactlyOnceWith("Synthetic opening request");
      expect(onTranscript).not.toHaveBeenCalled();
      child.stdout.write(responseFrame());
      await vi.advanceTimersByTimeAsync(0);
      expect(onTranscript).toHaveBeenCalledExactlyOnceWith("Synthetic opening request");
      expect(onError).not.toHaveBeenCalled();
    } finally {
      session.close();
    }
  });

  it("drains actual native frames after their callbacks and rejects a partial boundary", async () => {
    const child = mockChild();
    const onFrame = vi.fn();
    const processor = createLiveSpeechProcessor({
      python: "/opt/stt/bin/python",
      onFrame,
      onError: vi.fn(),
    });
    const connected = processor.connect();
    child.stdout.write(Buffer.from("APM4"));
    await connected;
    processor.send(Buffer.alloc(640 * 2));
    let completed = false;
    const drained = processor.drain().then(() => {
      completed = true;
      expect(onFrame).toHaveBeenCalledTimes(2);
    });
    expect(() => processor.send(Buffer.alloc(640))).toThrow("still draining");
    child.stdout.write(responseFrame());
    await Promise.resolve();
    expect(completed).toBe(false);
    child.stdout.write(responseFrame());
    await drained;
    processor.send(Buffer.alloc(1));
    expect(() => processor.drain()).toThrow("complete real audio frames");
    processor.discardPartialInput();
    await processor.drain();
    processor.close();
  });

  it.each(["close", "failure"] as const)(
    "rejects an outstanding input drain on %s",
    async (mode) => {
      const child = mockChild();
      const processor = createLiveSpeechProcessor({
        python: "/opt/stt/bin/python",
        onFrame: vi.fn(),
        onError: vi.fn(),
      });
      const connected = processor.connect();
      child.stdout.write(Buffer.from("APM4"));
      await connected;
      processor.send(Buffer.alloc(640));
      const rejection = expect(processor.drain()).rejects.toThrow();
      if (mode === "close") processor.close();
      else child.emit("error", new Error("native worker failed"));
      await rejection;
    },
  );

  it("drops an abandoned partial raw frame instead of splicing it into later audio", async () => {
    vi.useFakeTimers();
    const child = mockChild();
    const onFrame = vi.fn();
    const processor = createLiveSpeechProcessor({
      python: "/opt/stt/bin/python",
      onFrame,
      onError: vi.fn(),
    });
    const connected = processor.connect();
    child.stdout.write(Buffer.from("APM4"));
    await connected;
    processor.send(Buffer.alloc(37, 0xff));
    expect(() => processor.drain()).toThrow("complete real audio frames");
    await vi.advanceTimersByTimeAsync(2_000);
    await processor.drain();
    processor.send(Buffer.alloc(640));
    const response = responseFrame();
    child.stdout.write(response);
    expect(onFrame).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ originalRms: 0, originalPeak: 0 }),
    );
    processor.close();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("aligns original levels across fragmented input and delayed processed frames", async () => {
    const child = mockChild();
    const onFrame = vi.fn();
    const processor = createLiveSpeechProcessor({
      python: "/opt/stt/bin/python",
      onFrame,
      onError: vi.fn(),
    });
    const connected = processor.connect();
    child.stdout.write(Buffer.from("APM4"));
    await connected;
    const original = Buffer.alloc(1280);
    for (let i = 0; i < original.length; i += 2) original.writeInt16LE(i < 640 ? 8192 : -16384, i);
    processor.send(original.subarray(0, 117));
    processor.send(original.subarray(117, 643));
    processor.send(original.subarray(643));
    const processed = Buffer.concat([responseFrame(), responseFrame()]);
    for (const offset of [0, 672]) {
      processed.writeFloatLE(0.9, offset + 640);
      processed.writeFloatLE(offset === 0 ? 12 : -6, offset + 644);
      processed.writeFloatLE(offset === 0 ? 0.125 : 0.25, offset + 648);
    }
    child.stdout.write(processed.subarray(0, 649));
    child.stdout.write(processed.subarray(649));
    expect(onFrame.mock.calls.map(([frame]) => [frame.originalRms, frame.originalPeak])).toEqual([
      [0.25, 0.25],
      [0.5, 0.5],
    ]);
    expect(onFrame.mock.calls.map(([frame]) => frame.gainDb)).toEqual([12, -6]);
    expect(onFrame.mock.calls.map(([frame]) => frame.control.cleanRms)).toEqual([0.125, 0.25]);
    processor.close();
  });

  it("rejects an old worker handshake rather than misframing its audio", async () => {
    const child = mockChild();
    const processor = createLiveSpeechProcessor({
      python: "/opt/stt/bin/python",
      onFrame: vi.fn(),
      onError: vi.fn(),
    });
    const connected = processor.connect();
    const rejection = expect(connected).rejects.toThrow("invalid handshake");
    child.stdout.write(Buffer.from("APM3"));
    await rejection;
    expect(child.kill).toHaveBeenCalledOnce();
  });

  it.each([Number.NaN, -1, 3, 0.5])("rejects invalid numeric control counts %s", async (count) => {
    const child = mockChild();
    const onError = vi.fn();
    const onFrame = vi.fn();
    const processor = createLiveSpeechProcessor({
      python: "/opt/stt/bin/python",
      onFrame,
      onError,
    });
    const connected = processor.connect();
    child.stdout.write(Buffer.from("APM4"));
    await connected;
    processor.send(Buffer.alloc(640));
    const response = responseFrame();
    response.writeFloatLE(count, 660);
    child.stdout.write(response);
    expect(onFrame).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledOnce();
    expect(child.kill).toHaveBeenCalledOnce();
  });

  it("times out a stalled native worker even if no further input arrives", async () => {
    vi.useFakeTimers();
    const child = mockChild();
    const onError = vi.fn();
    const processor = createLiveSpeechProcessor({
      python: "/opt/stt/bin/python",
      onFrame: vi.fn(),
      onError,
    });
    const connected = processor.connect();
    child.stdout.write(Buffer.from("APM4"));
    await connected;
    processor.send(Buffer.alloc(640));
    await vi.advanceTimersByTimeAsync(1999);
    expect(onError).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Live speech processor response timed out" }),
    );
    expect(child.kill).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits for readiness and preserves ordered 20 ms frames", async () => {
    const child = mockChild();
    const frames: Array<{ audio: Buffer; speechProbability: number; gainDb: number }> = [];
    const onError = vi.fn();
    const processor = createLiveSpeechProcessor({
      python: "/opt/stt/bin/python",
      onFrame: (frame) => frames.push(frame),
      onError,
    });
    const connected = processor.connect();
    expect(spawn).toHaveBeenCalledWith(
      "/opt/stt/bin/python",
      ["-m", "openclaw_local_stt.speech_stream"],
      expect.objectContaining({ windowsHide: true }),
    );
    child.stdout.write(Buffer.from("AP"));
    child.stdout.write(Buffer.from("M4"));
    await connected;
    const frame = Buffer.alloc(640, 17);
    child.stdin.on("data", (input: Buffer) => {
      const fields = metadata();
      fields.writeFloatLE(0.8, 0);
      fields.writeFloatLE(6, 4);
      for (let offset = 0; offset < input.byteLength; offset += 640) {
        child.stdout.write(input.subarray(offset, offset + 640));
        child.stdout.write(fields);
      }
    });
    processor.send(Buffer.concat([frame, frame]));
    expect(frames).toHaveLength(2);
    expect(frames.map(({ audio, gainDb }) => ({ audio, gainDb }))).toEqual([
      { audio: frame, gainDb: 6 },
      { audio: frame, gainDb: 6 },
    ]);
    expect(frames[0]?.speechProbability).toBeCloseTo(0.8);
    expect(frames[1]?.speechProbability).toBeCloseTo(0.8);
    expect(onError).not.toHaveBeenCalled();
    processor.close();
    expect(child.kill).toHaveBeenCalledOnce();
  });

  it("fails closed when the native worker falls behind", async () => {
    const child = mockChild();
    const onError = vi.fn();
    const processor = createLiveSpeechProcessor({
      python: "/opt/stt/bin/python",
      onFrame: vi.fn(),
      onError,
    });
    const connected = processor.connect();
    child.stdout.write(Buffer.from("APM4"));
    await connected;
    processor.send(Buffer.alloc(640 * 101));
    expect(onError).toHaveBeenCalledOnce();
    expect(child.kill).toHaveBeenCalledOnce();
  });

  it("fails closed on invalid speech evidence instead of falling back to RMS", async () => {
    const child = mockChild();
    const onError = vi.fn();
    const onFrame = vi.fn();
    const processor = createLiveSpeechProcessor({
      python: "/opt/stt/bin/python",
      onFrame,
      onError,
    });
    const connected = processor.connect();
    child.stdout.write(Buffer.from("APM4"));
    await connected;
    processor.send(Buffer.alloc(640));
    const response = responseFrame();
    response.writeFloatLE(Number.NaN, 640);
    response.writeFloatLE(0, 644);
    child.stdout.write(response);
    expect(onFrame).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledOnce();
    expect(child.kill).toHaveBeenCalledOnce();
  });
});
