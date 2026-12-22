import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, mock, test } from "node:test";
import { SpeechService, speechIsInstalled } from "../src/speech/service.ts";

// Capture log lines instead of writing to the real log.
let log = "";
mock.method(fs, "mkdirSync", () => undefined);
mock.method(fs, "appendFileSync", (_file: string, line: string) => void (log += line));

// Runs the real model, so it needs `npm run speech:setup` first.
const skip = speechIsInstalled() ? false : "voice notes are not installed (npm run speech:setup)";
const service = new SpeechService("");
after(() => service.stop());

test("transcribes a Telegram-style Ogg/Opus recording", { skip }, async () => {
  const text = await service.transcribe(fs.readFileSync(path.join(import.meta.dirname, "fixtures", "voice-note.oga")));
  assert.match(text, /calendar tomorrow.*mail from Bob/i);
  assert.ok(!log.includes("calendar"));
});

test("explains audio it can't use", { skip }, async () => {
  await assert.rejects(service.transcribe(Buffer.from("not audio")), /could not be decoded/);
  await assert.rejects(service.transcribe(new Uint8Array(6 * 1024 * 1024)), /too large/);
});

test("refuses callers without the token", { skip }, async () => {
  const { url } = await service.start();
  assert.equal((await fetch(url, { method: "POST", body: "x" })).status, 401);
});

test("starts again after the service dies", { skip }, async () => {
  const { child } = await service.start();
  const closed = new Promise((resolve) => child.once("close", resolve));
  child.kill();
  await closed;
  assert.notEqual((await service.start()).child.pid, child.pid);
});
