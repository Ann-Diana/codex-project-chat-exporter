// The probe borrows each input chunk only for the duration of push(). A JPEG
// segment can span any number of chunks. Its declared body must end before a
// frame can be accepted, even when its dimensions appeared in the first chunk.
export function createImageDimensionProbe(extension) {
  const header = Buffer.alloc(24);
  let state = extension === "png" ? "png" : extension === "jpg" ? "soi" : "done";
  let filled = 0;
  let remaining = 0;
  let frame = false;
  let dimensions = null;

  function finish(width, height) {
    dimensions = width > 0 && height > 0 ? { width, height } : null;
    state = "done";
  }

  function push(chunk) {
    let i = 0;
    while (i < chunk.length && state !== "done") {
      if (state === "png" || state === "soi" || state === "length") {
        const needed = state === "png" ? 24 : 2;
        const count = Math.min(needed - filled, chunk.length - i);
        chunk.copy(header, filled, i, i + count);
        i += count;
        filled += count;
        if (filled < needed) return;
        filled = 0;
        if (state === "png") {
          finish(header.readUInt32BE(16), header.readUInt32BE(20));
        } else if (state === "soi") {
          state = header.readUInt16BE(0) === 0xffd8 ? "marker" : "done";
        } else {
          remaining = header.readUInt16BE(0) - 2;
          frame = frame && remaining >= 5;
          state = remaining < 0 ? "done" : remaining === 0 ? "marker" : "body";
        }
      } else if (state === "marker") {
        const next = chunk.indexOf(0xff, i);
        if (next === -1) return;
        i = next + 1;
        state = "code";
      } else if (state === "code") {
        const code = chunk[i++];
        if (code === 0xff) continue;
        if (code >= 0xd0 && code <= 0xd9) {
          state = "marker";
        } else {
          frame = (code >= 0xc0 && code <= 0xcf) && code !== 0xc4 && code !== 0xc8 && code !== 0xcc;
          state = "length";
        }
      } else {
        const count = Math.min(remaining, chunk.length - i);
        if (frame && filled < 5) {
          const take = Math.min(count, 5 - filled);
          chunk.copy(header, filled, i, i + take);
          filled += take;
        }
        remaining -= count;
        i += count;
        if (remaining === 0) {
          if (frame) finish(header.readUInt16BE(3), header.readUInt16BE(1));
          else state = "marker";
          filled = 0;
        }
      }
    }
  }

  return { push, get dimensions() { return dimensions; } };
}
