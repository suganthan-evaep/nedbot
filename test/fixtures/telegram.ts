import assert from "node:assert/strict";
import { TelegramChannel } from "../../src/channels/telegram.ts";
import type { IncomingMessage } from "../../src/channels/types.ts";
import { ImageReader } from "../../src/images/reader.ts";
import type { Transcriber } from "../../src/speech/service.ts";

export const TOKEN = "1:test-token";
export const CHAT = 42;

export const forwarded = { forward_origin: { type: "hidden_user", sender_user_name: "Someone", date: 1 } };

interface Options {
  transcriber?: Transcriber;
  images?: ImageReader;
  chatId?: number;
  userId?: number;
  /** Messages that arrive half a second after the first ones. */
  later?: object[];
}

/** Run the real channel against a fake Telegram that delivers `messages`, then goes quiet. Returns what happened, in order. */
export async function deliver(messages: object[], options: Options = {}): Promise<{ events: string[]; requests: IncomingMessage[] }> {
  const { transcriber, images = new ImageReader(), chatId = CHAT, userId = chatId, later = [] } = options;
  const channel = new TelegramChannel(TOKEN, CHAT, images, transcriber);
  const bot = (channel as any).bot;
  const events: string[] = [];
  const requests: IncomingMessage[] = [];
  const batches = [messages, ...(later.length > 0 ? [later] : [])];
  let sent = 0;
  let polls = 0;
  bot.api.config.use(async (_prev: unknown, method: string, payload: any) => {
    const ok = (result: unknown) => ({ ok: true, result });
    if (method === "getMe") return ok({ id: 1, is_bot: true, first_name: "b", username: "b" });
    if (method === "getFile") return ok({ file_id: payload.file_id, file_path: `files/${payload.file_id}` });
    if (method === "sendMessage") events.push(`reply: ${payload.text}`);
    if (method === "getUpdates") {
      const batch = batches[polls++];
      if (!batch) {
        await new Promise((r) => setTimeout(r, 5));
        return ok([]);
      }
      if (polls > 1) await new Promise((r) => setTimeout(r, 500));
      const chat = { id: chatId, type: "private", first_name: "u" };
      const from = { ...chat, id: userId };
      return ok(batch.map((m) => ({ update_id: ++sent, message: { message_id: sent, date: 1, chat, from, ...m } })));
    }
    return ok(true);
  });
  const receiving = channel.receive(async (m) => {
    assert.equal(m.conversationId, String(chatId));
    events.push(`request: ${m.text}`);
    requests.push(m);
  });
  // The bot asks for more only when it has taken in every message. Then wait for the work it queued.
  while (polls <= batches.length) await new Promise((r) => setTimeout(r, 5));
  await (channel as any).queue;
  await bot.stop();
  await receiving;
  return { events, requests };
}
