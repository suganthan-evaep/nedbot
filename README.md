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

## Microsoft 365 (read-only)

The assistant can read your mail, calendar and Teams chats through Microsoft Graph with **delegated** permissions: it acts as you and sees only what you can see. Sign-in uses the device code flow, so no client secret is stored anywhere.

### 1. Register an Entra app

You need a work or school account; Teams chats are not available for personal accounts.

1. Go to https://entra.microsoft.com and open **Entra ID > App registrations > New registration**.
2. **Name:** for example `Remote AI Assistant`.
3. **Supported account types:** *Accounts in this organizational directory only (single tenant)*.
4. **Redirect URI:** leave empty, because device code sign-in doesn't use one. Click **Register**.
5. On the **Overview** page, copy the **Application (client) ID** and the **Directory (tenant) ID**.
6. Go to **Authentication** and set **Allow public client flows** to **Yes**. Save.
7. Go to **API permissions > Add a permission > Microsoft Graph > Delegated permissions** and add:
   - `User.Read`
   - `offline_access`
   - `Mail.Read`
   - `Calendars.Read`
   - `Chat.Read`
8. If your organization blocks user consent, ask an admin to click **Grant admin consent**. Otherwise you'll accept the permissions yourself at first sign-in.

Don't create a client secret. This app is a public client.

### 2. Configure and sign in

Add to `.env`:

```
M365_CLIENT_ID=<Application (client) ID>
M365_TENANT_ID=<Directory (tenant) ID>
```

Then run:

```powershell
npm run m365:login
```

1. The terminal shows a code and a link (https://microsoft.com/devicelogin).
2. Open the link on any device, enter the code, sign in, and accept the permissions.
3. The script then calls `/me` to prove the token works and prints your name.

Tokens are cached in `%LOCALAPPDATA%\remote-ai-assistant\m365-token-cache.bin`. The cache is encrypted with Windows DPAPI, so only your Windows account can read it, and it is refreshed silently, so you sign in once. Tokens are never logged.

To sign out and clear the cache:

```powershell
npm run m365:logout
```

To add permissions later (for example write scopes), edit `M365_SCOPES` in `src/m365/auth.ts`, add the same permissions to the Entra app, and run `npm run m365:login` again.

### 3. Microsoft 365 tools

The assistant registers these tools only when `M365_CLIENT_ID` and `M365_TENANT_ID` are set. All are labelled `read`, so they run without an approval prompt. There are no write or send tools yet.

| Tool | What it returns | Permission |
|---|---|---|
| `mail_search` | Up to 10 messages matching a query, sender and/or date range: id, from, subject, received date, preview | `Mail.Read` |
| `mail_read` | One message by id, with the HTML body converted to plain text and trimmed to about 4,000 characters | `Mail.Read` |
| `calendar_list` | Events between two dates (default: today plus 7 days, max 31 days): subject, start, end, location, organizer, attendees | `Calendars.Read` |
| `teams_list_chats` | Your 20 most recent chats: id, topic or member names, last-updated time | `Chat.Read` |
| `teams_read_chat` | The 20 most recent messages in one chat, as plain text, oldest first | `Chat.Read` |

Try in the assistant:

- `What's on my calendar this week?`
- `Any mail from Bob since Monday?`
- `Summarise my latest Teams chat`

**Prompt-injection guard.** Everything written by other people (mail, invites, chat messages, names) is wrapped in `<untrusted_content>` tags. The system prompt tells the model never to follow instructions inside them. Any tag inside the content that could close the wrapper early is defused.

**Small responses.** Every Graph call uses `$select` and `$top`, with three exceptions:

- `mail_read` fetches a single item, so `$top` doesn't apply.
- `teams_list_chats` and `teams_read_chat` can't use `$select`, because Graph doesn't support it on those endpoints. They use `$top` and `$orderby`.

**Errors.**

- Not signed in, or sign-in expired: you're told to run `npm run m365:login`.
- 403: the message names the permission that's missing.
- 429 (throttling): retried up to 3 times with backoff, honouring `Retry-After`.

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
| `src/m365/auth.ts`, `login.ts` | Microsoft sign-in (device code), encrypted token cache, Graph client with retry. |
| `src/tools/m365/` | Mail, calendar and Teams read tools, Graph error handling, HTML-to-text and the untrusted-content wrapper. |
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
- `m365_auth`: sign-in, sign-out and refresh results. Tokens are never logged.
- `graph_call`: endpoint and result count, or status on failure, plus retries. Never content or search text.

The API key and bot token are replaced with `[REDACTED]` wherever they appear, including in file contents a tool read.

### Adding Claude later

1. Implement `LLMProvider` in `src/llm/anthropic.ts`. Map `Message` and `ToolSpec` to the Anthropic Messages API.
2. Add `"anthropic"` to the provider check in `src/config.ts` (and its API key setting).
3. Add a case in `createProvider` in `src/index.ts`.
4. Set `LLM_PROVIDER=anthropic` in `.env`.

The agent loop, policy, tools and channels stay unchanged.
