import { Bot, GrammyError, InlineKeyboard, type Context } from "grammy";
import { audit, redact } from "../audit/log.ts";
import { ConfigError } from "../config.ts";
import { MAX_VOICE_SECONDS, SpeechError, type Transcriber } from "../speech/service.ts";
import { formatApproval, type ApprovalDecision, type ApprovalRequest, type Channel, type IncomingMessage } from "./types.ts";

const TELEGRAM_MAX_CHARS = 4000; // Telegram's hard limit is 4096

const DOWNLOAD_TIMEOUT_MS = 30_000;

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

export class TelegramChannel implements Channel {
  readonly name = "telegram";
  private bot: Bot;
  private token: string;
  private allowedChatId: number;
  /** Not set when voice notes aren't installed. */
  private transcriber?: Transcriber;
  private pending = new Map<string, PendingApproval>();
  /** Requests run one after another, so approvals never interleave. */
  private queue: Promise<void> = Promise.resolve();

  constructor(botToken: string, allowedChatId: number, transcriber?: Transcriber) {
    this.bot = new Bot(botToken);
    this.token = botToken;
    this.allowedChatId = allowedChatId;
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

    this.bot.command("start", (ctx) => ctx.reply("Hi! Send me a request as text or a voice note."));

    this.bot.on("callback_query:data", (ctx) => this.onButton(ctx));

    // The model treats what arrives here as the user's own instructions. A forwarded message
    // may be someone else's words, so it never becomes a request.
    this.bot.on("message:forward_origin", (ctx) =>
      ctx.reply("I don't act on forwarded messages, because someone else may have written them. To use one, copy its text into your own message."),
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

    this.bot.on("message", (ctx) => ctx.reply("I can only read text messages and voice notes."));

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
