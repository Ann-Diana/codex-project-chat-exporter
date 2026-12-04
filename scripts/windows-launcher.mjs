import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const cli = fileURLToPath(new URL("../bin/export-codex-project-chats.mjs", import.meta.url));

export function exportArguments(action, env) {
  const args = [];
  if (action === "export-project") {
    if (!["--project", "--recorded-project"].includes(env.PROJECT_OPTION) || !env.PROJECT_FILTER) throw new Error("Invalid project selection");
    args.push(env.PROJECT_OPTION, env.PROJECT_FILTER);
  } else if (action === "export-all") {
    args.push("--all");
  } else throw new Error("Unknown export action");
  if (!["--profile readable", "--profile complete", "--profile source-snapshots"].includes(env.PROFILE_FLAG)) throw new Error("Invalid export profile");
  args.push(...env.PROFILE_FLAG.split(" "));
  if (env.FORMAT_FLAG) {
    if (!["--format docx", "--format pdf", "--format docx,pdf"].includes(env.FORMAT_FLAG)) throw new Error("Invalid document formats");
    args.push(...env.FORMAT_FLAG.split(" "));
  }
  if (env.OUTPUT_DIR) args.push("--out", env.OUTPUT_DIR);
  return args;
}

function runCli(args, stdio) {
  const result = spawnSync(process.execPath, [cli, ...args], { stdio, shell: false });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

async function openReport(file) {
  const viewer = path.join(process.env.SystemRoot, "System32", "notepad.exe");
  const child = spawn(viewer, [file], { detached: true, stdio: "ignore", shell: false });
  await once(child, "spawn");
  child.unref();
}

export async function showReport(action, { tempRoot = os.tmpdir(), run = runCli, view = openReport, output = process.stdout } = {}) {
  const flag = { "report-sessions": "--list-sessions", "report-diagnostics": "--diagnose" }[action];
  if (typeof flag !== "string") throw new Error("Unknown report action");
  const directory = await fs.mkdtemp(path.join(await fs.realpath(tempRoot), "codex-export-report-"));
  const file = path.join(directory, "report.txt");
  const handle = await fs.open(file, "wx+", 0o600);
  try {
    const status = run([flag], ["inherit", handle.fd, handle.fd]);
    const owned = await handle.stat({ bigint: true });
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let offset = 0;
    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
      if (!bytesRead) break;
      offset += bytesRead;
      // The write callback releases the buffer before the next positional read.
      await new Promise((resolve, reject) => output.write(buffer.subarray(0, bytesRead), error => error ? reject(error) : resolve()));
    }
    const current = await fs.lstat(file, { bigint: true });
    if (!current.isFile() || !owned.ino || current.ino !== owned.ino || current.dev !== owned.dev || current.nlink !== 1n || path.relative(file, await fs.realpath(file)) !== "") {
      throw new Error("The generated report changed before opening");
    }
    output.write("\nOpening report in Notepad: " + file + "\n");
    await view(file);
    return status;
  } finally {
    await handle.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const action = process.argv[2];
    process.exitCode = action?.startsWith("report-")
      ? await showReport(action)
      : runCli(exportArguments(action, process.env), "inherit");
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
