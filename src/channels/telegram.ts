import { Bot, GrammyError, InlineKeyboard, type Context } from "grammy";
import { audit, redact } from "../audit/log.ts";
import { ConfigError } from "../config.ts";
import { DocumentError } from "../documents/types.ts";
import { toImagePart, type ImageReader } from "../images/reader.ts";
import type { ImagePart } from "../llm/types.ts";
import { MAX_VOICE_SECONDS, SpeechError, type Transcriber } from "../speech/service.ts";
import { formatApproval, type ApprovalDecision, type ApprovalRequest, type Channel, type IncomingMessage } from "./types.ts";

const TELEGRAM_MAX_CHARS = 4000; // Telegram's hard limit is 4096

const DOWNLOAD_TIMEOUT_MS = 30_000;
/** Telegram doesn't let bots download more. */
const MAX_DOWNLOAD_BYTES = 20_000_000;

/** The pictures of an album arrive as separate messages. It is complete when no more came for this long. */
const ALBUM_WAIT_MS = 1_000;

const NO_CAPTION = "(The user sent this without a message. Say briefly what it shows, and ask what they want to do with it.)";

/** Telegram fetches previewed links itself, which would open a URL the user never approved. */
const NO_PREVIEW = { link_preview_options: { is_disabled: true } };

/** Shown under a request once it is settled. */
const RESULT: Record<ApprovalDecision, string> = {
  approve: "✅ Approved",
  deny: "❌ Denied",
  expired: "⌛ Not approved (no answer in time)",
};

interface PendingApproval {
  resolve: (decision: ApprovalDecision) => void;
  timer: NodeJS.Timeout;
  expiresAt: number;
  chatId: number;
  messageId: number;
  text: string;
}

interface PictureFile {
  id: string;
  bytes?: number;
}

/** One or more pictures sent together, with the text that came with them. */
interface PictureMessage {
  files: PictureFile[];
  caption: string;
  /** Resolves when all the pictures have arrived. */
  complete: Promise<void>;
  /** Starts the wait for another picture again. */
  waitForMore(): void;
}

export class TelegramChannel implements Channel {
  readonly name = "telegram";
  private bot: Bot;
  private token: string;
  private allowedChatId: number;
  private images: ImageReader;
  /** Not set when voice notes aren't installed. */
  private transcriber?: Transcriber;
  private pending = new Map<string, PendingApproval>();
  /** Albums that haven't started running, by their Telegram id. */
  private albums = new Map<string, PictureMessage>();
  /** The last album that was turned down, so the user is told once instead of once per picture. */
  private refusedAlbum?: string;
  /** Requests run one after another, so approvals never interleave. */
  private queue: Promise<void> = Promise.resolve();

  constructor(botToken: string, allowedChatId: number, images: ImageReader, transcriber?: Transcriber) {
    this.bot = new Bot(botToken);
    this.token = botToken;
    this.allowedChatId = allowedChatId;
    this.images = images;
    this.transcriber = transcriber;
  }

  async receive(handler: (message: IncomingMessage) => Promise<void>): Promise<void> {
    try {
      await this.bot.init();
    } catch (err) {
      if (err instanceof GrammyError && err.error_code === 401) {
        throw new ConfigError("Telegram rejected TELEGRAM_BOT_TOKEN (401 Unauthorized). Check the token from @BotFather.");
      }
      throw err;
    }

    // Gate first: anything not from the allowed chat stops here. In a private chat the person has
    // the same ID as the chat, so this also stops anyone else from giving instructions or approving.
    this.bot.use(async (ctx, next) => {
      const chatId = ctx.chat?.id;
      if (chatId === this.allowedChatId && ctx.from?.id === this.allowedChatId) return next();
      if (chatId !== undefined) {
        console.log(`Ignored a message from chat ${chatId} (not TELEGRAM_ALLOWED_CHAT_ID).`);
        audit("ignored_chat", { chatId });
      }
    });

    this.bot.command("start", (ctx) => ctx.reply("Hi! Send me a request as text or a voice note, or a picture with your question as its caption."));

    this.bot.on("callback_query:data", (ctx) => this.onButton(ctx));

    // The model treats what arrives here as the user's own instructions. A forwarded message
    // may be someone else's words, so it never becomes a request.
    this.bot.on("message:forward_origin", (ctx) =>
      this.refuse(ctx, "I don't act on forwarded messages, because someone else may have written them. To use one, copy its text into your own message."),
    );

    this.bot.on("message:text", async (ctx) => {
      const message = { conversationId: String(ctx.chat.id), text: ctx.message.text };
      await ctx.replyWithChatAction("typing").catch(() => {});
      // Don't await here: the approval button press arrives as a later update,
      // and grammY must keep processing updates while this request waits for it.
      this.enqueue(() => handler(message));
    });

    this.bot.on("message:voice", async (ctx) => {
      const { file_id: fileId, duration } = ctx.message.voice;
      if (!this.transcriber) {
        await ctx.reply("Voice notes aren't set up. Run `npm run speech:setup` on your laptop and restart me, or type your request.");
        return;
      }
      if (duration > MAX_VOICE_SECONDS) {
        await ctx.reply(`That voice note is too long. The limit is ${MAX_VOICE_SECONDS / 60} minutes.`);
        return;
      }
      await ctx.replyWithChatAction("typing").catch(() => {});
      // Transcribe inside the queue, so a text sent after a voice note can't overtake it.
      this.enqueue(async () => {
        const conversationId = String(ctx.chat.id);
        const text = await this.transcribeVoice(conversationId, fileId, duration);
        if (text) await handler({ conversationId, text });
      });
    });

    // The caption is the request. Text inside the picture isn't: the system prompt says so.
    this.bot.on("message:photo", async (ctx) => {
      const largest = ctx.message.photo.at(-1)!;
      this.onPicture(ctx.message, { id: largest.file_id, bytes: largest.file_size }, handler);
      await ctx.replyWithChatAction("typing").catch(() => {});
    });

    this.bot.on("message:document", async (ctx) => {
      const { file_id: id, file_size: bytes, mime_type: type } = ctx.message.document;
      if (!type?.startsWith("image/")) {
        await this.refuse(ctx, "The only files I can open here are pictures. Put other files in a granted folder on your laptop and ask me about them.");
        return;
      }
      this.onPicture(ctx.message, { id, bytes }, handler);
      await ctx.replyWithChatAction("typing").catch(() => {});
    });

    this.bot.on("message", (ctx) => this.refuse(ctx, "I can only read text messages, voice notes and pictures."));

    this.bot.catch((err) => console.error("Telegram error:", redact(String(err.error))));

    const stop = () => void this.bot.stop();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);

    await this.bot.start({
      drop_pending_updates: true, // never act on commands sent while the laptop was offline
      onStart: (me) =>
        console.log(`Telegram bot @${me.username} is listening (long polling). Accepting chat ${this.allowedChatId} only. Ctrl+C to stop.`),
    });
  }

  private enqueue(task: () => Promise<void>): void {
    this.queue = this.queue.then(task).catch((err) => console.error("Request failed:", redact(String(err))));
  }

  /** Explain why a message isn't used: once for a whole album. */
  private async refuse(ctx: Context, reason: string): Promise<void> {
    const album = ctx.message?.media_group_id;
    if (album && album === this.refusedAlbum) return;
    this.refusedAlbum = album;
    await ctx.reply(reason);
  }

  private onPicture(
    message: { chat: { id: number }; caption?: string; media_group_id?: string },
    file: PictureFile,
    handler: (message: IncomingMessage) => Promise<void>,
  ): void {
    const albumId = message.media_group_id;
    let pictures = albumId ? this.albums.get(albumId) : undefined;
    if (!pictures) {
      const created = (pictures = newPictureMessage(albumId !== undefined));
      if (albumId) this.albums.set(albumId, created);
      const conversationId = String(message.chat.id);
      // An album takes its place in the queue with its first picture, so a text sent after it can't overtake it.
      this.enqueue(async () => {
        await created.complete;
        if (albumId) this.albums.delete(albumId);
        const images = await this.readPictures(conversationId, created.files);
        if (images) await handler({ conversationId, text: created.caption || NO_CAPTION, images });
      });
    }
    pictures.files.push(file);
    pictures.caption = [pictures.caption, message.caption].filter(Boolean).join("\n");
    pictures.waitForMore();
  }

  /** Download pictures and get them ready for the model. Returns undefined, and tells the user why, if one can't be used. */
  private async readPictures(conversationId: string, files: PictureFile[]): Promise<ImagePart[] | undefined> {
    const started = Date.now();
    const results = await Promise.allSettled(
      files.map(async ({ id, bytes = 0 }) => {
        if (bytes > MAX_DOWNLOAD_BYTES) throw new DocumentError(`It is larger than ${MAX_DOWNLOAD_BYTES / 1e6} MB, the most Telegram lets me download.`);
        return toImagePart(await this.images.read({ bytes: await this.download(id) }));
      }),
    );
    const failed = results.findIndex((r) => r.status === "rejected");
    if (failed === -1) {
      audit("picture", { conversationId, count: files.length, ms: Date.now() - started });
      return results.map((r) => (r as PromiseFulfilledResult<ImagePart>).value);
    }
    const err: unknown = (results[failed] as PromiseRejectedResult).reason;
    const reason = redact(err instanceof Error ? err.message : String(err));
    audit("picture", { conversationId, count: files.length, error: reason });
    const which = files.length > 1 ? `picture ${failed + 1} of ${files.length}, so I haven't started on your request` : "that picture";
    await this.sendReply(conversationId, `I couldn't use ${which}. ${err instanceof DocumentError ? reason : "I couldn't download it from Telegram."}`);
    return undefined;
  }

  /** Turn a voice note into text and show the user what was heard. Returns undefined if there is nothing to run. */
  private async transcribeVoice(conversationId: string, fileId: string, duration: number): Promise<string | undefined> {
    const started = Date.now();
    let text: string;
    try {
      text = (await this.transcriber!.transcribe(await this.download(fileId))).trim();
    } catch (err) {
      const reason = redact(err instanceof Error ? err.message : String(err));
      audit("voice_note", { conversationId, duration, error: reason });
      const shown = err instanceof SpeechError ? reason : "I couldn't download it from Telegram.";
      await this.sendReply(conversationId, `I couldn't use that voice note. ${shown}`);
      return undefined;
    }
    audit("voice_note", { conversationId, duration, ms: Date.now() - started, chars: text.length });
    if (!text) {
      await this.sendReply(conversationId, "I didn't hear any words in that voice note. Please try again.");
      return undefined;
    }
    await this.sendReply(conversationId, `Heard: "${text}"`);
    return text;
  }

  private async download(fileId: string): Promise<Uint8Array> {
    const file = await this.bot.api.getFile(fileId);
    const response = await fetch(`https://api.telegram.org/file/bot${this.token}/${file.file_path}`, {
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Telegram file download failed (HTTP ${response.status}).`);
    return new Uint8Array(await response.arrayBuffer());
  }

  async sendReply(conversationId: string, text: string): Promise<void> {
    for (let i = 0; i < text.length || i === 0; i += TELEGRAM_MAX_CHARS) {
      await this.bot.api.sendMessage(Number(conversationId), text.slice(i, i + TELEGRAM_MAX_CHARS) || "(empty)", NO_PREVIEW);
    }
  }

  async requestApproval(conversationId: string, request: ApprovalRequest): Promise<ApprovalDecision> {
    const chatId = Number(conversationId);
    const text = formatApproval(request);
    const keyboard = new InlineKeyboard()
      .text("✅ Approve", `ap:${request.id}:y`)
      .text("❌ Deny", `ap:${request.id}:n`);
    const sent = await this.bot.api.sendMessage(chatId, text, { reply_markup: keyboard, ...NO_PREVIEW });

    return new Promise((resolve) => {
      const { id, expiresAt } = request;
      const timer = setTimeout(() => void this.settle(id, "expired"), Math.max(0, expiresAt - Date.now()));
      this.pending.set(id, { resolve, timer, expiresAt, chatId, messageId: sent.message_id, text });
    });
  }

  private async onButton(ctx: Context): Promise<void> {
    const data = ctx.callbackQuery?.data ?? "";
    const match = /^ap:([0-9a-f-]+):(y|n)$/.exec(data);
    const pending = match ? this.pending.get(match[1]) : undefined;

    // The press must come from the exact message that showed this call.
    if (!match || !pending || ctx.callbackQuery?.message?.message_id !== pending.messageId) {
      await ctx.answerCallbackQuery({ text: "This approval request has expired." }).catch(() => {});
      return;
    }

    // The timer can fire late, e.g. after the laptop slept.
    const decision = Date.now() >= pending.expiresAt ? "expired" : match[2] === "y" ? "approve" : "deny";
    await this.settle(match[1], decision);
    await ctx.answerCallbackQuery({ text: RESULT[decision] }).catch(() => {});
  }

  /** Resolve a pending approval exactly once and remove the buttons. */
  private async settle(id: string, decision: ApprovalDecision): Promise<void> {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id); // a second press (or the timeout) finds nothing
    clearTimeout(pending.timer);
    pending.resolve(decision);
    await this.bot.api
      .editMessageText(pending.chatId, pending.messageId, `${pending.text}\n\n${RESULT[decision]}`, NO_PREVIEW)
      .catch(() => {});
  }
}

function newPictureMessage(isAlbum: boolean): PictureMessage {
  if (!isAlbum) return { files: [], caption: "", complete: Promise.resolve(), waitForMore: () => {} };
  const { promise, resolve } = Promise.withResolvers<void>();
  let timer: NodeJS.Timeout | undefined;
  return {
    files: [],
    caption: "",
    complete: promise,
    waitForMore: () => {
      clearTimeout(timer);
      timer = setTimeout(resolve, ALBUM_WAIT_MS);
    },
  };
}
