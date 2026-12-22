import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { audit } from "../audit/log.ts";
import { PROJECT_ROOT } from "../config.ts";

/** Longest voice note we accept. */
export const MAX_VOICE_SECONDS = 300;

/** Five minutes of Telegram voice is well under this. */
const MAX_AUDIO_BYTES = 5 * 1024 * 1024;
const STARTUP_TIMEOUT_MS = 60_000;
const TRANSCRIBE_TIMEOUT_MS = 180_000;

const SPEECH_DIR = path.join(PROJECT_ROOT, "speech");
export const VENV_PYTHON =
  process.platform === "win32"
    ? path.join(SPEECH_DIR, ".venv", "Scripts", "python.exe")
    : path.join(SPEECH_DIR, ".venv", "bin", "python");
const MODEL_FILE = path.join(SPEECH_DIR, "models", "small", "model.bin");

/** Turns recorded speech into text. */
export interface Transcriber {
  /** Returns "" when no speech was recognised. */
  transcribe(audio: Uint8Array): Promise<string>;
}

/** An error whose message is meant for the user. */
export class SpeechError extends Error {}

export const speechIsInstalled = () => fs.existsSync(VENV_PYTHON) && fs.existsSync(MODEL_FILE);

/** Only what Python needs: our own secrets (API keys, bot token) never reach the service. */
function serviceEnv(token: string, language: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of ["PATH", "SystemRoot", "SystemDrive", "TEMP", "TMP", "USERPROFILE", "HOME", "NUMBER_OF_PROCESSORS"]) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  return {
    ...env,
    PYTHONUTF8: "1",
    HF_HUB_OFFLINE: "1", // the model is already on disk; never go online
    SPEECH_TOKEN: token,
    SPEECH_LANGUAGE: language,
    SPEECH_MAX_SECONDS: String(MAX_VOICE_SECONDS),
  };
}

interface Running {
  child: ChildProcess;
  url: string;
  token: string;
}

/** Runs speech/server.py (faster-whisper) and sends it audio. It is restarted on the next use if it dies. */
export class SpeechService implements Transcriber {
  private language: string;
  private child?: ChildProcess;
  private running?: Promise<Running>;
  private stopping = false;

  constructor(language: string) {
    this.language = language;
  }

  /** Start the service, or wait for the start already in progress. */
  start(): Promise<Running> {
    if (this.stopping) return Promise.reject(new SpeechError("The assistant is shutting down."));
    this.running ??= this.launch().catch((err) => {
      this.running = undefined; // the next call tries again
      audit("speech", { action: "start_failed", error: (err as Error).message });
      throw err;
    });
    return this.running;
  }

  private launch(): Promise<Running> {
    return new Promise((resolve, reject) => {
      const token = randomBytes(32).toString("hex");
      const child = spawn(VENV_PYTHON, [path.join(SPEECH_DIR, "server.py")], {
        cwd: SPEECH_DIR,
        env: serviceEnv(token, this.language),
        // The service exits when its stdin closes, which happens even if this process crashes.
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      this.child = child;

      let ready = false;
      let stderr: string[] = [];
      readline.createInterface({ input: child.stderr }).on("line", (line) => {
        stderr = [...stderr, line].slice(-5);
        if (ready) console.error(`Speech service: ${line}`);
      });
      child.stdin.on("error", () => {}); // it may be gone already when we close stdin

      const fail = (reason: string) => {
        clearTimeout(timer);
        child.kill();
        reject(new Error([reason, ...stderr].join("\n")));
      };
      const timer = setTimeout(() => fail(`no answer within ${STARTUP_TIMEOUT_MS / 1000}s`), STARTUP_TIMEOUT_MS);

      child.once("error", (err) => fail(err.message));
      child.once("close", (code) => {
        if (this.child === child) {
          this.child = undefined;
          this.running = undefined;
        }
        if (!this.stopping) audit("speech", { action: "stopped", code, stderr });
        fail(`the service exited with code ${code}`); // no effect once it was ready
      });

      readline.createInterface({ input: child.stdout }).once("line", (line) => {
        clearTimeout(timer);
        try {
          const { port } = JSON.parse(line) as { port: number };
          ready = true;
          audit("speech", { action: "started" });
          resolve({ child, token, url: `http://127.0.0.1:${port}/v1/audio/transcriptions` });
        } catch {
          fail("unexpected output from the service");
        }
      });
    });
  }

  async transcribe(audio: Uint8Array): Promise<string> {
    if (audio.byteLength > MAX_AUDIO_BYTES) throw new SpeechError("The audio file is too large.");
    let service: Running;
    try {
      service = await this.start();
    } catch (err) {
      if (err instanceof SpeechError) throw err;
      throw new SpeechError("The speech service didn't start. See the terminal on your laptop, or type your request.");
    }

    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(audio)], { type: "audio/ogg" }), "voice.ogg");
    let response: Response;
    try {
      response = await fetch(service.url, {
        method: "POST",
        headers: { Authorization: `Bearer ${service.token}` },
        body: form,
        signal: AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS),
      });
    } catch (err) {
      // Stuck or crashed. Kill it, so the next voice note gets a fresh one.
      service.child.kill();
      if (this.child === service.child) this.running = undefined;
      const timedOut = (err as Error).name === "TimeoutError";
      throw new SpeechError(timedOut ? "Transcribing took too long." : "The speech service stopped. Please try again.");
    }

    const result = (await response.json()) as { text?: string; error?: { message?: string } };
    if (!response.ok) throw new SpeechError(result.error?.message ?? "Transcription failed.");
    return result.text ?? "";
  }

  /** Ask the service to exit; kill it if it hasn't within 2 seconds. */
  async stop(): Promise<void> {
    this.stopping = true;
    const child = this.child;
    if (!child || child.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill();
        resolve();
      }, 2000);
      child.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
      child.stdin?.end();
    });
  }
}
