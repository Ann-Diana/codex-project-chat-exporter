import fs from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";

const ZSTD_SUFFIX = ".jsonl.zst";

export class RolloutSourceError extends Error {
  constructor(code, message, cause) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "RolloutSourceError";
    this.code = code;
  }
}

export function isCompressedRolloutPath(file) {
  return String(file || "").toLowerCase().endsWith(ZSTD_SUFFIX);
}

export function createRolloutReadStream(file, options = {}) {
  const { highWaterMark = 64 * 1024, signal } = options;
  if (!isCompressedRolloutPath(file)) return fs.createReadStream(file, { highWaterMark, signal });
  if (typeof zlib.createZstdDecompress !== "function") {
    throw new RolloutSourceError("COMPRESSED_ROLLOUT_UNSUPPORTED", "Compressed Codex rollouts require a Node.js runtime with Zstandard support (22.15.0 or newer)");
  }
  return Readable.from(decodeFrames(file, { highWaterMark, signal }, options), { objectMode: false, signal });
}

// RFC 8878 section 3. Node versions differ on truncated input and concatenated
// frames. Feed the native decoder exactly one complete frame at a time.
async function* decodeFrames(file, options, limits) {
  const { maxPhysicalBytes, maxFrames, onPhysicalChunk } = limits;
  // The inclusive OS read range also bounds read-ahead by the file stream.
  const input = (limits.createPhysicalStream || fs.createReadStream)(file, maxPhysicalBytes ? { ...options, end: maxPhysicalBytes - 1 } : options);
  let frames = 0;
  const iterator = input[Symbol.asyncIterator]();
  let pending = Buffer.alloc(0);
  async function* take(count, allowCleanEof = false) {
    while (count > 0) {
      if (!pending.length) {
        const next = await iterator.next();
        if (next.done) {
          if (limits.physicalInputTruncated && input.bytesRead >= maxPhysicalBytes) throw new RolloutSourceError("SESSION_DISCOVERY_LIMIT_EXCEEDED", "Compressed discovery reached its physical byte limit");
          if (allowCleanEof) return;
          throw invalidCompression("Truncated Zstandard frame");
        }
        pending = next.value;
        onPhysicalChunk?.(pending);
      }
      allowCleanEof = false;
      const used = Math.min(count, pending.length);
      const part = pending.subarray(0, used);
      pending = pending.subarray(used);
      count -= used;
      yield part;
    }
  }
  async function header(size, allowCleanEof = false) {
    const parts = [];
    for await (const part of take(size, allowCleanEof)) parts.push(part);
    return Buffer.concat(parts);
  }
  async function* frame(magic) {
    yield magic;
    const descriptor = await header(1);
    yield descriptor;
    const flags = descriptor[0];
    const single = Boolean(flags & 32);
    const contentSizeLength = [single ? 1 : 0, 2, 4, 8][flags >>> 6];
    yield* take((single ? 0 : 1) + [0, 1, 2, 4][flags & 3] + contentSizeLength);
    let last;
    do {
      const block = await header(3);
      const bits = block.readUIntLE(0, 3);
      const type = (bits >>> 1) & 3;
      const size = bits >>> 3;
      if (type === 3 || size > 128 * 1024) throw invalidCompression("Invalid Zstandard block");
      last = Boolean(bits & 1);
      yield block;
      yield* take(type === 1 ? 1 : size);
    } while (!last);
    if (flags & 4) yield* take(4);
  }
  let foundFrame = false;
  try {
    while (true) {
      const magic = await header(4, true);
      if (!magic.length) break;
      if (maxFrames && ++frames > maxFrames) throw new RolloutSourceError("SESSION_DISCOVERY_LIMIT_EXCEEDED", "Compressed discovery reached its frame limit");
      const id = magic.readUInt32LE();
      if (id >= 0x184d2a50 && id <= 0x184d2a5f) {
        const size = (await header(4)).readUInt32LE();
        for await (const _ of take(size)) { /* skippable metadata */ }
        continue;
      }
      if (id !== 0xfd2fb528) throw invalidCompression("Invalid Zstandard frame header");
      foundFrame = true;
      const decoder = zlib.createZstdDecompress({ params: { [zlib.constants.ZSTD_d_windowLogMax]: 27 } });
      const encoded = Readable.from(frame(magic), { objectMode: false });
      const completion = pipeline(encoded, decoder, { signal: options.signal }).catch(error => error);
      try {
        yield* decoder;
        const failure = await completion;
        if (failure) throw failure;
      } catch (error) {
        if (options.signal?.aborted || error instanceof RolloutSourceError) throw error;
        throw invalidCompression("Invalid Zstandard stream", error);
      } finally {
        encoded.destroy();
        decoder.destroy();
        await completion;
      }
    }
    if (!foundFrame) throw invalidCompression("Missing Zstandard frame");
  } finally {
    input.destroy();
  }
}

function invalidCompression(message, cause) {
  return new RolloutSourceError("COMPRESSED_ROLLOUT_INVALID", message, cause);
}

export function createRolloutPrefixStream(file, endByteOffset, options = {}) {
  if (!Number.isSafeInteger(endByteOffset) || endByteOffset <= 0) {
    throw new RolloutSourceError("HISTORY_INVALID_BOUNDARY", "A history prefix byte offset must be a positive safe integer");
  }
  const source = isCompressedRolloutPath(file)
    ? createRolloutReadStream(file, options)
    : fs.createReadStream(file, { highWaterMark: options.highWaterMark ?? 64 * 1024, signal: options.signal, start: 0, end: endByteOffset - 1 });
  return Readable.from((async function* () {
    let remaining = endByteOffset;
    try {
      for await (const chunk of source) {
        if (remaining <= 0) break;
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const take = Math.min(bytes.length, remaining);
        if (take) yield bytes.subarray(0, take);
        remaining -= take;
        if (remaining === 0) break;
      }
      if (remaining !== 0) {
        throw new RolloutSourceError("HISTORY_BYTE_OFFSET_OUT_OF_RANGE", "A history prefix byte offset exceeds the logical rollout length");
      }
    } finally {
      source.destroy();
    }
  })(), { objectMode: false });
}
