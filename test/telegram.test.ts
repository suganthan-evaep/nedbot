import assert from "node:assert/strict";
import fs from "node:fs";
import { mock, test } from "node:test";
import { TelegramChannel } from "../src/channels/telegram.ts";
import { ImageReader } from "../src/images/reader.ts";
import { loadConfig } from "../src/config.ts";

const USER = 42;
const request = (ttlMs = 60_000) => ({ id: "abc", toolName: "t", risk: "interact" as const, args: {}, expiresAt: Date.now() + ttlMs });

test("replies and approval prompts never load link previews", async () => {
  const channel = new TelegramChannel("1:test", 1, new ImageReader());
  const sent: Array<{ method: string; payload: any }> = [];
  // Intercept API calls: nothing reaches Telegram.
  (channel as any).bot.api.config.use(async (_prev: unknown, method: string, payload: unknown) => {
    sent.push({ method, payload });
    return { ok: true, result: { message_id: 7 } };
  });

  await channel.sendReply("1", "see https://evil.example/?d=x");
  const decision = channel.requestApproval("1", { id: "abc", toolName: "t", risk: "interact", args: { url: "https://evil.example" }, expiresAt: Date.now() + 60_000 });
  await new Promise((r) => setImmediate(r));
  await (channel as any).settle("abc", "deny");

  assert.equal(await decision, "deny");
  assert.deepEqual(sent.map((s) => s.method), ["sendMessage", "sendMessage", "editMessageText"]);
  for (const s of sent) assert.equal(s.payload.link_preview_options?.is_disabled, true, s.method);
});

/** The real channel with its message gate, waiting for an answer to message 7. Nothing reaches Telegram. */
async function waiting(ttlMs?: number) {
  mock.method(fs, "mkdirSync", () => undefined);
  mock.method(fs, "appendFileSync", () => undefined);
  mock.method(console, "log", () => {});
  const channel = new TelegramChannel("1:test", USER, new ImageReader());
  const bot = (channel as any).bot;
  const edits: string[] = [];
  bot.api.config.use(async (_prev: unknown, method: string, payload: any) => {
    if (method === "getMe") return { ok: true, result: { id: 1, is_bot: true, first_name: "b", username: "b" } };
    if (method === "editMessageText") edits.push(payload.text);
    return { ok: true, result: { message_id: 7 } };
  });
  bot.start = async () => {}; // no polling: updates are passed in by hand
  await channel.receive(async () => {});
  const decision = channel.requestApproval(String(USER), request(ttlMs));
  await new Promise((r) => setImmediate(r));
  let update = 0;
  const press = (from: number, answer: "y" | "n" = "y") =>
    bot.handleUpdate({
      update_id: ++update,
      callback_query: {
        id: "1", chat_instance: "1", data: `ap:abc:${answer}`, from: { id: from, is_bot: false, first_name: "u" },
        message: { message_id: 7, date: 1, chat: { id: USER, type: "private", first_name: "u" } },
      },
    });
  return { decision, press, edits };
}

test("only the allowed person can press Approve", async () => {
  const { decision, press } = await waiting();
  await press(99);
  await press(USER, "n");
  assert.equal(await decision, "deny");
});

test("an approval that isn't answered in time expires", async () => {
  const { decision, press, edits } = await waiting(30);
  assert.equal(await decision, "expired");
  await press(USER);
  assert.match(edits.join(), /no answer/i);
});

test("a press after the deadline counts as expired even if the timer hasn't fired", async () => {
  const { decision, press } = await waiting();
  const later = Date.now() + 61_000; // e.g. the laptop was asleep
  const clock = mock.method(Date, "now", () => later);
  await press(USER);
  clock.mock.restore();
  assert.equal(await decision, "expired");
});

test("a group chat is refused in the settings", () => {
  mock.method(process, "loadEnvFile", () => {}); // don't read the real .env
  process.env.CHANNEL = "telegram";
  process.env.TELEGRAM_ALLOWED_CHAT_ID = "-1001234";
  assert.throws(() => loadConfig(), /TELEGRAM_ALLOWED_CHAT_ID.*private chat/);
});
