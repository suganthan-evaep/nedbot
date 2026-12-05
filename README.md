# Remote AI Assistant (demo)

A personal AI assistant that runs on your Windows laptop and takes commands from the terminal or from your phone (Telegram).

**Core rule:** the LLM only plans and *proposes* tool calls. The local orchestrator decides whether each call runs, asks you for approval when needed, executes it, and logs it.

```
you ──► channel (cli | telegram) ──► agent loop ──► LLM (Gemini) proposes tool calls
                                         │
                                         ▼
                                  policy.executeToolCall
                                   ├─ read      → runs straight away
                                   └─ write/send/delete → approval prompt → runs once if approved
                                         │
                                         ▼
                                   tools + logs/audit.jsonl
```

## Setup

Requires **Node.js 22.18 or newer**, which runs TypeScript directly, so there's no build step.

```powershell
npm install
Copy-Item .env.example .env
```

Then fill in `.env` as described below.

### 1. Get a Gemini API key (free)

1. Go to https://aistudio.google.com/apikey and sign in with a Google account.
2. Click **Create API key** and copy it.
3. In `.env`, set `GEMINI_API_KEY=<your key>`. Keep `GEMINI_MODEL=gemini-3.8-flash`, or set another free-tier model that supports function calling.

Note: on the free tier Google may use your prompts to improve its products, and requests are rate-limited.

### 2. Choose granted folders

`ALLOWED_FOLDERS` lists the folders the file tools may read, as absolute paths separated by `;`. Paths outside them are rejected, including `..` tricks and symlinks or junctions that point outside. Start with a dedicated sandbox folder:

```
ALLOWED_FOLDERS=C:\Users\you\Documents\assistant-sandbox
```

`run_powershell` uses the first granted folder as its working directory. PowerShell itself can reach anything your user account can, which is why **every PowerShell call needs your approval**. Read the command before you approve it.

## Run in CLI mode

`.env`:

```
LLM_PROVIDER=gemini
GEMINI_API_KEY=<your key>
GEMINI_MODEL=gemini-3.8-flash
CHANNEL=cli
ALLOWED_FOLDERS=C:\Users\you\Documents\assistant-sandbox
```

```powershell
npm start
```

Try:

- `What files are in my folder?` runs `list_files` without asking.
- `Read notes.txt and summarize it` runs `read_file` without asking.
- `What's my free disk space?` proposes `run_powershell`. You'll see the exact command and answer `y` or `n`.

Type `exit` or press Ctrl+C to quit.

## Run in Telegram mode

### Create a bot with @BotFather

1. In Telegram, open a chat with **@BotFather** (check for the blue verified tick).
2. Send `/newbot`, then choose a display name and a username ending in `bot`.
3. BotFather replies with a token like `123456789:AA...`. Put it in `.env` as `TELEGRAM_BOT_TOKEN`. Anyone with this token controls the bot, so keep it secret.

### Find your chat ID

The bot ignores every chat except `TELEGRAM_ALLOWED_CHAT_ID`, and it prints the ID of any chat it ignores:

1. In `.env`, set `CHANNEL=telegram`, your `TELEGRAM_BOT_TOKEN`, and temporarily `TELEGRAM_ALLOWED_CHAT_ID=0`.
2. Run `npm start`, open your bot in Telegram, and send it any message.
3. The terminal prints `Ignored a message from chat 123456789 ...`. That number is your chat ID.
4. Put it in `.env` as `TELEGRAM_ALLOWED_CHAT_ID=123456789` and restart.

Alternatively, stop the app, message the bot, and open `https://api.telegram.org/bot<TOKEN>/getUpdates` in a browser. Your ID is under `"chat":{"id":...}`.

### Run

`.env`:

```
CHANNEL=telegram
TELEGRAM_BOT_TOKEN=<token from BotFather>
TELEGRAM_ALLOWED_CHAT_ID=<your chat id>
```

(plus the Gemini and folder settings above)

```powershell
npm start
```

The app uses long polling: no webhook, no tunnel, no open ports. Message your bot from your phone. When a call needs approval, the bot shows the exact tool and arguments with **Approve** and **Deny** buttons:

- Each approval covers that one call only. Pressing the button a second time does nothing.
- If you don't answer within 5 minutes, the call is denied.
- Messages sent while the app was not running are dropped on startup, so stale commands never run.

## How it works

| File | Role |
|---|---|
| `src/agent/loop.ts` | Tool-use loop. Calls the model until it gives a final answer, capped at 10 steps per request. |
| `src/llm/types.ts` | `LLMProvider` interface and provider-neutral message types. |
| `src/llm/gemini.ts` | Gemini implementation (`@google/genai`). |
| `src/channels/types.ts` | `Channel` interface: `receive`, `sendReply`, `requestApproval`. |
| `src/channels/cli.ts`, `telegram.ts` | Terminal and Telegram (grammY) channels. |
| `src/tools/registry.ts` | Tool registry. Every tool has a risk label: `read`, `write`, `send` or `delete`. |
| `src/tools/files.ts` | `list_files` and `read_file` (read), with path confinement. |
| `src/tools/powershell.ts` | `run_powershell` (write). 60 s timeout, output trimmed before it reaches the model. |
| `src/policy/policy.ts` | The single gate between the model and the tools. |
| `src/audit/log.ts` | Appends every event to `logs/audit.jsonl`, with secrets redacted. |

### Audit log

Each line in `logs/audit.jsonl` is one JSON event:

- `request`
- `llm_response`
- `tool_proposed`
- `policy_decision`
- `approval_result`
- `tool_output`
- `reply`
- `error`
- `ignored_chat`

The API key and bot token are replaced with `[REDACTED]` wherever they appear, including in file contents a tool read.

### Adding Claude later

1. Implement `LLMProvider` in `src/llm/anthropic.ts`. Map `Message` and `ToolSpec` to the Anthropic Messages API.
2. Add `"anthropic"` to the provider check in `src/config.ts` (and its API key setting).
3. Add a case in `createProvider` in `src/index.ts`.
4. Set `LLM_PROVIDER=anthropic` in `.env`.

The agent loop, policy, tools and channels stay unchanged.
