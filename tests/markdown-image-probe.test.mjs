import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { exportArchive } from "../bin/export-codex-project-chats.mjs";
import { imageDimensions, resolveVerifiedAsset } from "../lib/docx-renderer.mjs";
import { createImageDimensionProbe } from "../lib/image-dimension-probe.mjs";

const size = { width: 321, height: 123 };
const soi = Buffer.from([255, 216]);
function segment(marker, data) {
  const header = Buffer.from([255, marker, 0, 0]);
  header.writeUInt16BE(data.length + 2, 2);
  return Buffer.concat([header, data]);
}
const frameData = Buffer.from([8, 0, 123, 1, 65, 1, 1, 17, 0]);
const frame = segment(192, frameData);
const padding = segment(225, Buffer.alloc(65531, 255));
const late = Buffer.concat([soi, padding, padding, frame, Buffer.from([255, 217])]);
const broken = late.subarray(0, late.length - 3);
const digest = data => createHash("sha256").update(data).digest("hex");

test("incremental dimensions match the document reader across split headers and segments", () => {
  function check(bytes, type, expected, steps) {
    assert.deepEqual(imageDimensions(bytes, type), expected);
    for (const step of steps) {
      const probe = createImageDimensionProbe(type);
      for (let i = 0; i < bytes.length; i += step) probe.push(bytes.subarray(i, i + step));
      assert.deepEqual(probe.dimensions, expected);
    }
  }
  const shortSteps = [1, 2, 3, 5, 9, 24];
  const png = Buffer.alloc(24);
  png.writeUInt32BE(size.width, 16);
  png.writeUInt32BE(size.height, 20);
  check(png, "png", size, shortSteps);
  check(png.subarray(0, 23), "png", null, shortSteps);
  check(Buffer.alloc(24), "png", null, shortSteps);
  for (const code of [192,193,194,195,197,198,199,201,202,203,205,206,207]) {
    check(Buffer.concat([soi, Buffer.from([3,255,255,209]), segment(code, frameData)]), "jpg", size, shortSteps);
  }
  for (const code of [196,200,204]) check(Buffer.concat([soi,segment(code,frameData)]), "jpg", null, shortSteps);
  for (const bytes of [frame, Buffer.concat([soi,Buffer.from([255,225,0,1]),frame]),
    Buffer.concat([soi,segment(192,Buffer.alloc(7)),frame]), Buffer.concat([soi,frame.subarray(0,-1)])]) {
    check(bytes, "jpg", null, shortSteps);
  }
  const longSteps = [127, 4096, 65534, 65535, 65536, 65537];
  check(late, "jpg", size, longSteps);
  check(broken, "jpg", null, longSteps);
});

test("dimension-only resolution checks all bytes, length, path and identity", async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "image-probe-")));
  const assets = path.join(root, "assets");
  const file = path.join(assets, "image.jpg");
  const data = Buffer.concat([late, Buffer.alloc(192 * 1024, 17)]);
  const entry = { path: "assets/image.jpg", bytes: data.length, sha256: digest(data), extension: "jpg", renderable: true };
  const store = { assetForDescriptor: () => entry };
  const resolve = () => resolveVerifiedAsset(store, root, { origin: { recordOrdinal: 1 } }, { dimensionsOnly: true });
  try {
    await fs.mkdir(assets);
    await fs.writeFile(file, data);
    const open = fs.open.bind(fs);
    let read = 0;
    t.mock.method(fs, "open", async (...args) => {
      const h = await open(...args);
      if (args[0] === file) {
        const original = h.read.bind(h);
        h.readFile = () => assert.fail("dimension-only reads must be bounded");
        h.read = async (buffer, ...rest) => {
          assert.ok(buffer.length <= 64 * 1024);
          const result = await original(buffer, ...rest);
          read += result.bytesRead;
          return result;
        };
      }
      return h;
    });
    const asset = await resolve();
    assert.equal(read, data.length);
    assert.deepEqual(asset.dimensions, size);
    assert.equal(asset.data, undefined);
    data[data.length - 1] ^= 1;
    await fs.writeFile(file, data);
    await assert.rejects(resolve, { code: "DOCX_ASSET_MISMATCH" });
    entry.sha256 = digest(data);
    entry.bytes -= 1;
    await assert.rejects(resolve, { code: "DOCX_ASSET_MISMATCH" });
    entry.bytes = data.length;
    const lstat = fs.lstat.bind(fs);
    let stats = 0;
    const replaceIdentity = t.mock.method(fs, "lstat", async (...args) => {
      const result = await lstat(...args);
      if (args[0] === file && ++stats === 2) result.ino += 1n;
      return result;
    });
    await assert.rejects(resolve, { code: "DOCX_ASSET_PATH_UNSAFE" });
    replaceIdentity.mock.restore();
    entry.path = "assets/../image.jpg";
    await assert.rejects(resolve, { code: "DOCX_ASSET_PATH_UNSAFE" });
  } finally {
    t.mock.restoreAll();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("Markdown retains malformed attachments and only hides markers for usable dimensions", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "markdown-image-")));
  try {
    const home = path.join(root, "home");
    const dir = path.join(home, "sessions");
    await fs.mkdir(dir, { recursive: true });
    const id = "44444444-4444-4444-8444-444444444431";
    const records = [{ type: "session_meta", payload: { id, cwd: root } }];
    for (const [image, name] of [[late, "1"], [broken, "2"]]) {
      records.push({ type: "response_item", payload: { type: "message", role: "assistant", content: [
        { type: "input_text", text: "<image name=[Image #" + name + "]>" },
        { type: "input_image", image_url: "data:image/jpeg;base64," + image.toString("base64") },
        { type: "input_text", text: "</image>" },
      ] } });
    }
    await fs.writeFile(path.join(dir, "rollout-" + id + ".jsonl"), records.map(x => JSON.stringify(x)).join("\n") + "\n");
    const output = path.join(root, "out");
    const exported = await exportArchive({ codexHome: home, outputDirectory: output, scope: "all", exportProfile: "readable", documentFormats: [] });
    const row = exported.rows[0];
    assert.ok(!row.docx_file && !row.pdf_file);
    const md = await fs.readFile(path.join(output, row.markdown_file), "utf8");
    assert.ok(!md.includes("<image name=[Image #1]>"));
    assert.ok(md.includes("<image name=[Image #2]>"));
    const { assets } = JSON.parse(await fs.readFile(path.join(output, "assets", "manifest.json")));
    assert.equal(assets.length, 2);
    for (const image of [late, broken]) {
      const entry = assets.find(item => item.sha256 === digest(image));
      assert.ok(entry && md.includes(entry.path));
      assert.deepEqual(await fs.readFile(path.join(output, entry.path)), image);
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
