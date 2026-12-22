import assert from "node:assert/strict";
import { test } from "node:test";
import { TelegramChannel } from "../src/channels/telegram.ts";

test("replies and approval prompts never load link previews", async () => {
  const channel = new TelegramChannel("1:test", 1);
  const sent: Array<{ method: string; payload: any }> = [];
  // Intercept API calls: nothing reaches Telegram.
  (channel as any).bot.api.config.use(async (_prev: unknown, method: string, payload: unknown) => {
    sent.push({ method, payload });
    return { ok: true, result: { message_id: 7 } };
  });

  await channel.sendReply("1", "see https://evil.example/?d=x");
  const decision = channel.requestApproval("1", { id: "abc", toolName: "t", risk: "interact", args: { url: "https://evil.example" } });
  await new Promise((r) => setImmediate(r));
  await (channel as any).settle("abc", "deny", "Denied");

  assert.equal(await decision, "deny");
  assert.deepEqual(sent.map((s) => s.method), ["sendMessage", "sendMessage", "editMessageText"]);
  for (const s of sent) assert.equal(s.payload.link_preview_options?.is_disabled, true, s.method);
});
