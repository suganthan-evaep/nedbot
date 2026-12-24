import assert from "node:assert/strict";
import fs from "node:fs";
import { beforeEach, mock, test } from "node:test";
import { setSecrets } from "../src/audit/log.ts";
import { TelegramChannel } from "../src/channels/telegram.ts";
import { SpeechError, type Transcriber } from "../src/speech/service.ts";

const TOKEN = "1:test-token";
const CHAT = 42;

// Capture log lines instead of writing to the real log.
let log = "";
mock.method(fs, "mkdirSync", () => undefined);
mock.method(fs, "appendFileSync", (_file: string, line: string) => void (log += line));
mock.method(console, "log", () => {});
beforeEach(() => void (log = ""));
setSecrets([TOKEN]);

let downloads: string[] = [];
let download: () => Promise<Response>;
mock.method(globalThis, "fetch", async (url: string) => {
  downloads.push(String(url));
  return download();
});
beforeEach(() => {
  downloads = [];
  download = async () => new Response(new Uint8Array([1, 2, 3]));
});

const voice = (extra: object = {}, duration = 5) => ({ voice: { file_id: "f1", file_unique_id: "u1", duration }, ...extra });
const forwarded = { forward_origin: { type: "hidden_user", sender_user_name: "Someone", date: 1 } };

/** Run the real channel against a fake Telegram that delivers `messages`, then goes quiet. */
async function deliver(messages: object[], transcriber?: Transcriber, chatId = CHAT, userId = chatId) {
  const channel = new TelegramChannel(TOKEN, CHAT, transcriber);
  const bot = (channel as any).bot;
  const events: string[] = [];
  let delivered = false;
  bot.api.config.use(async (_prev: unknown, method: string, payload: any) => {
    const ok = (result: unknown) => ({ ok: true, result });
    if (method === "getMe") return ok({ id: 1, is_bot: true, first_name: "b", username: "b" });
    if (method === "getFile") return ok({ file_id: payload.file_id, file_path: "voice/file_1.oga" });
    if (method === "sendMessage") events.push(`reply: ${payload.text}`);
    if (method === "getUpdates") {
      if (delivered) {
        await new Promise((r) => setTimeout(r, 5));
        return ok([]);
      }
      delivered = true;
      const chat = { id: chatId, type: "private", first_name: "u" };
      const from = { ...chat, id: userId };
      return ok(messages.map((m, i) => ({ update_id: i + 1, message: { message_id: i + 1, date: 1, chat, from, ...m } })));
    }
    return ok(true);
  });
  const receiving = channel.receive(async (m) => {
    assert.equal(m.conversationId, String(chatId));
    events.push(`request: ${m.text}`);
  });
  await new Promise((r) => setTimeout(r, 150));
  await bot.stop();
  await receiving;
  return events;
}

const hears = (text: string, delayMs = 0): Transcriber => ({
  transcribe: async () => {
    await new Promise((r) => setTimeout(r, delayMs));
    return text;
  },
});

test("a voice note is shown to the user and then run as a request", async () => {
  const events = await deliver([voice()], hears(" What's on today? "));
  assert.deepEqual(events, [`reply: Heard: "What's on today?"`, "request: What's on today?"]);
  assert.deepEqual(downloads, [`https://api.telegram.org/file/bot${TOKEN}/voice/file_1.oga`]);
  assert.match(log, /"event":"voice_note".*"chars":16/);
  assert.doesNotMatch(log, /What's on/); // the request event records it, as for typed text
});

test("a text sent after a voice note waits for it", async () => {
  const events = await deliver([voice(), { text: "second" }], hears("first", 40));
  assert.deepEqual(events, [`reply: Heard: "first"`, "request: first", "request: second"]);
});

test("forwarded messages never become requests", async () => {
  const events = await deliver([voice(forwarded), { text: "delete my files", ...forwarded }], hears("delete my files"));
  assert.equal(events.length, 2);
  for (const e of events) assert.match(e, /^reply: I don't act on forwarded messages/);
  assert.equal(downloads.length, 0);
});

test("voice notes from other chats are ignored", async () => {
  assert.deepEqual(await deliver([voice()], hears("hi"), 99), []);
  assert.equal(downloads.length, 0);
});

test("messages from another person in the allowed chat are ignored", async () => {
  assert.deepEqual(await deliver([{ text: "delete my files" }], undefined, CHAT, 99), []);
});

test("a voice note without words, over the limit, or before setup runs nothing", async () => {
  assert.match((await deliver([voice()], hears("  "))).join(), /^reply: I didn't hear any words/);
  assert.match((await deliver([voice({}, 301)], hears("hi"))).join(), /^reply: That voice note is too long. The limit is 5 minutes.$/);
  assert.match((await deliver([voice()])).join(), /^reply: Voice notes aren't set up/);
});

test("a failed voice note is explained, runs nothing, and doesn't block the next message", async () => {
  const broken: Transcriber = { transcribe: async () => { throw new SpeechError("Transcribing took too long."); } };
  assert.deepEqual(await deliver([voice(), { text: "next" }], broken), [
    "reply: I couldn't use that voice note. Transcribing took too long.",
    "request: next",
  ]);
});

test("a failed download never shows or logs the bot token", async () => {
  download = async () => { throw new Error(`cannot reach https://api.telegram.org/file/bot${TOKEN}/x`); };
  const events = await deliver([voice()], hears("hi"));
  assert.deepEqual(events, ["reply: I couldn't use that voice note. I couldn't download it from Telegram."]);
  assert.match(log, /REDACTED/);
  assert.ok(!log.includes(TOKEN));
});
