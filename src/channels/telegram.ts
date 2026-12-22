import { Bot, GrammyError, InlineKeyboard, type Context } from "grammy";
import { audit, redact } from "../audit/log.ts";
import { ConfigError } from "../config.ts";
import { formatApproval, type ApprovalDecision, type ApprovalRequest, type Channel, type IncomingMessage } from "./types.ts";

const APPROVAL_TIMEOUT_MS = 5 * 60_000;
const TELEGRAM_MAX_CHARS = 4000; // Telegram's hard limit is 4096

/** Telegram fetches previewed links itself, which would open a URL the user never approved. */
const NO_PREVIEW = { link_preview_options: { is_disabled: true } };

interface PendingApproval {
  resolve: (decision: ApprovalDecision) => void;
  timer: NodeJS.Timeout;
  chatId: number;
  messageId: number;
  text: string;
}

export class TelegramChannel implements Channel {
  readonly name = "telegram";
  private bot: Bot;
  private allowedChatId: number;
  private pending = new Map<string, PendingApproval>();
  /** Requests run one after another, so approvals never interleave. */
  private queue: Promise<void> = Promise.resolve();

  constructor(botToken: string, allowedChatId: number) {
    this.bot = new Bot(botToken);
    this.allowedChatId = allowedChatId;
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

    // Gate first: anything not from the allowed chat stops here.
    this.bot.use(async (ctx, next) => {
      const chatId = ctx.chat?.id;
      if (chatId === this.allowedChatId) return next();
      if (chatId !== undefined) {
        console.log(`Ignored a message from chat ${chatId} (not TELEGRAM_ALLOWED_CHAT_ID).`);
        audit("ignored_chat", { chatId });
      }
    });

    this.bot.command("start", (ctx) => ctx.reply("Hi! Send me a request in plain text."));

    this.bot.on("callback_query:data", (ctx) => this.onButton(ctx));

    this.bot.on("message:text", async (ctx) => {
      const message = { conversationId: String(ctx.chat.id), text: ctx.message.text };
      await ctx.replyWithChatAction("typing").catch(() => {});
      // Don't await here: the approval button press arrives as a later update,
      // and grammY must keep processing updates while this request waits for it.
      this.queue = this.queue
        .then(() => handler(message))
        .catch((err) => console.error("Request failed:", redact(String(err))));
    });

    this.bot.on("message", (ctx) => ctx.reply("I can only read text messages."));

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
      const timer = setTimeout(() => void this.settle(request.id, "deny", "Denied (no answer within 5 minutes)"), APPROVAL_TIMEOUT_MS);
      this.pending.set(request.id, { resolve, timer, chatId, messageId: sent.message_id, text });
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

    const approved = match[2] === "y";
    await this.settle(match[1], approved ? "approve" : "deny", approved ? "✅ Approved" : "❌ Denied");
    await ctx.answerCallbackQuery({ text: approved ? "Approved" : "Denied" }).catch(() => {});
  }

  /** Resolve a pending approval exactly once and remove the buttons. */
  private async settle(id: string, decision: ApprovalDecision, label: string): Promise<void> {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id); // a second press (or the timeout) finds nothing
    clearTimeout(pending.timer);
    pending.resolve(decision);
    await this.bot.api
      .editMessageText(pending.chatId, pending.messageId, `${pending.text}\n\n${label}`, NO_PREVIEW)
      .catch(() => {});
  }
}
