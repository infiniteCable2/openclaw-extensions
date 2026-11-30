import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { decodeEchoCapture, type EchoCaptureFile } from "./capture.js";

const run = promisify(execFile);
const maxFrameBytes = 20 * 1024;
const maxSide = 320;
const fps = 5;
const outputLimit = 2 * 1024 * 1024;
let encoders = 0;

function frameSize(bytes: Buffer): string {
  if (bytes.length < 8 || bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) {
    throw new Error("Invalid Echo JPEG frame");
  }
  for (let base = 2; base + 8 < bytes.length; ) {
    if (bytes[base] !== 0xff) break;
    const marker = bytes[base + 1];
    const len = bytes.readUInt16BE(base + 2);
    if (len < 2 || base + 2 + len > bytes.length || marker === 0xda) break;
    if (marker === 0xc0) {
      const height = bytes.readUInt16BE(base + 5);
      const width = bytes.readUInt16BE(base + 7);
      if (len >= 11 && width > 0 && height > 0 && width <= maxSide && height <= maxSide) {
        return `${width}x${height}`;
      }
      break;
    }
    base += len + 2;
  }
  throw new Error("Invalid Echo frame dimensions");
}

export function decodeEchoVideo(payload: unknown, seconds: number, withAudio: boolean) {
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 5 ||
      !payload || typeof payload !== "object" || !("jpegFrames" in payload) ||
      !Array.isArray(payload.jpegFrames) || payload.jpegFrames.length !== seconds * fps) {
    throw new Error("Invalid Echo video result");
  }
  let size: string | undefined;
  const frames = payload.jpegFrames.map((encoded: unknown) => {
    if (typeof encoded !== "string" || encoded.length > 4 * Math.ceil(maxFrameBytes / 3)) {
      throw new Error("Oversized Echo frame");
    }
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.length > maxFrameBytes || bytes.toString("base64") !== encoded) {
      throw new Error("Invalid Echo frame bytes");
    }
    const next = frameSize(bytes);
    size ??= next;
    if (size !== next) throw new Error("Echo frame dimensions changed");
    return bytes;
  });
  const encodedAudio = "audioWav" in payload ? payload.audioWav : undefined;
  if (!withAudio && encodedAudio !== undefined) throw new Error("Unexpected audio in a silent clip");
  const audio = withAudio
    ? decodeEchoCapture("capture_audio", { mime: "audio/wav", dataBase64: encodedAudio }, seconds).bytes
    : undefined;
  return { frames, audio, seconds };
}

export async function encodeEchoVideo(
  clip: ReturnType<typeof decodeEchoVideo>,
  isCurrent: () => boolean,
  signal?: AbortSignal,
): Promise<EchoCaptureFile> {
  if (encoders >= 2 || signal?.aborted || !isCurrent()) {
    throw new Error("Echo clip encoder is unavailable");
  }
  encoders++;
  let directory: string | undefined;
  try {
    directory = await mkdtemp(join(tmpdir(), "openclaw-echo-clip-"));
    const pictures = join(directory, "frames.mjpeg");
    const audio = join(directory, "audio.wav");
    const output = join(directory, "clip.mp4");
    await writeFile(pictures, Buffer.concat(clip.frames), { mode: 0o600 });
    if (clip.audio) await writeFile(audio, clip.audio, { mode: 0o600 });
    if (!isCurrent()) throw new Error("Echo clip authority expired");
    await run("ffmpeg", [
      "-nostdin", "-hide_banner", "-loglevel", "error", "-protocol_whitelist", "file",
      "-f", "mjpeg", "-framerate", String(fps), "-i", pictures,
      ...(clip.audio ? ["-protocol_whitelist", "file", "-f", "wav", "-i", audio] : []),
      "-map", "0:v:0",
      ...(clip.audio ? ["-map", "1:a:0", "-c:a", "aac", "-b:a", "48k"] : ["-an"]),
      "-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2", "-c:v", "libx264", "-preset", "veryfast",
      "-threads", "1", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
      "-t", String(clip.seconds), "-fs", String(outputLimit), output,
    ], { signal, timeout: 12_000, maxBuffer: 8192, windowsHide: true });
    const file = await stat(output);
    if (file.size < 16 || file.size > outputLimit || !isCurrent()) {
      throw new Error("Invalid Echo clip output");
    }
    const bytes = await readFile(output);
    if (bytes.toString("ascii", 4, 8) !== "ftyp") throw new Error("Invalid MP4 container");
    return { bytes, mime: "video/mp4", filename: "echo-clip.mp4", limit: outputLimit };
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    encoders--;
  }
}
