import { spawn, execFile } from "node:child_process";
import { trimOutput, type Tool } from "./registry.ts";

const TIMEOUT_MS = 60_000;
const MAX_CAPTURE_CHARS = 200_000; // stop buffering beyond this; trimmed further before the model sees it

/** Kill the process and all its children (PowerShell may start other programs). */
function killTree(pid: number): void {
  if (process.platform === "win32") {
    execFile("taskkill", ["/pid", String(pid), "/T", "/F"], () => {});
  } else {
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
}

export function runPowershell(command: string, cwd: string, exe: string): Promise<string> {
  // -EncodedCommand takes base64 UTF-16LE, which avoids every quoting problem.
  const encoded = Buffer.from(command, "utf16le").toString("base64");
  const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded];

  return new Promise((resolve) => {
    const child = spawn(exe, args, { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const append = (current: string, chunk: Buffer) =>
      current.length < MAX_CAPTURE_CHARS ? current + chunk.toString("utf8") : current;
    child.stdout.on("data", (c: Buffer) => (stdout = append(stdout, c)));
    child.stderr.on("data", (c: Buffer) => (stderr = append(stderr, c)));

    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) killTree(child.pid);
    }, TIMEOUT_MS);

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve(`Failed to start ${exe}: ${err.message}`);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      const parts = [
        timedOut ? `TIMED OUT after ${TIMEOUT_MS / 1000}s (process killed).` : `Exit code: ${code}`,
        stdout.trim() && `--- stdout ---\n${stdout.trim()}`,
        stderr.trim() && `--- stderr ---\n${stderr.trim()}`,
      ].filter(Boolean);
      resolve(trimOutput(parts.join("\n"), 4000));
    });
  });
}

export function runPowershellTool(workingDir: string, exe: string): Tool {
  return {
    name: "run_powershell",
    description:
      "Run a PowerShell command on the user's Windows laptop and return its output. " +
      `Working directory: "${workingDir}". Times out after 60 seconds. ` +
      "Every call needs the user's explicit approval, so prefer list_files/read_file when they are enough.",
    risk: "write",
    localData: true,
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "The PowerShell command or script to run." },
      },
      required: ["command"],
    },
    run: (args) => runPowershell(String(args.command), workingDir, exe),
  };
}
