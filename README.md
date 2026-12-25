# Remote AI Assistant (demo)

A personal AI assistant that runs on your Windows laptop and takes commands from the terminal or from your phone (Telegram).

**Core rule:** the LLM only plans and *proposes* tool calls. The local orchestrator decides whether each call runs, asks you for approval when needed, executes it, and logs it.

```
you ──► channel (cli | telegram) ──► agent loop ──► LLM (Claude) proposes tool calls
                                         │
                                         ▼
                                  policy.executeToolCall
                                   ├─ read      → runs straight away
                                   ├─ write/send/delete/interact → approval prompt → runs once if approved
                                   └─ blocked   → never runs
                                         │
                                         ▼
        built-in tools + MCP servers (browser, Microsoft 365) + logs/audit.jsonl
```

## Setup

Requires **Node.js 22.18 or newer**, which runs TypeScript directly, so there's no build step.

```powershell
npm install
Copy-Item .env.example .env
```

Then fill in `.env` as described below.

### 1. Get an Anthropic API key

1. Go to https://platform.claude.com/settings/keys, sign in to the Claude Console, and click **Create Key**.
2. In `.env`, set `ANTHROPIC_API_KEY=<your key>`. API usage is billed to that Console account.
3. Optional settings:
   - `ANTHROPIC_MODEL` (default `claude-sonnet-5-5`)
   - `ANTHROPIC_MAX_TOKENS` (default `4096`): the longest reply per model call

### 2. Choose granted folders

`ALLOWED_FOLDERS` lists the folders the file tools may read, as absolute paths separated by `;`. Paths outside them are rejected, including `..` tricks and symlinks or junctions that point outside. Start with a dedicated sandbox folder:

```
ALLOWED_FOLDERS=C:\Users\you\Documents\assistant-sandbox
```

`run_powershell` uses the first granted folder as its working directory. PowerShell itself can reach anything your user account can, which is why **every PowerShell call needs your approval**. Read the command before you approve it.

## Run in CLI mode

`.env`:

```
ANTHROPIC_API_KEY=<your key>
CHANNEL=cli
ALLOWED_FOLDERS=C:\Users\you\Documents\assistant-sandbox
```

```powershell
npm start
```

Try:

- `What files are in my folder?` runs `list_files` without asking.
- `Read notes.txt and summarize it` runs `read_file` without asking.
- `What notice period does my lease have?` runs `search_documents` without asking.
- `What does receipt.jpg say?` runs `read_image` without asking.
- `What's my free disk space?` proposes `run_powershell`. You'll see the exact command and answer `y` or `n`.

Type `exit` or press Ctrl+C to quit.

## Document search

Ask a question, and the assistant searches all the documents in your granted folders and says which file and page its answer comes from.

| Files | Place shown with an answer |
|---|---|
| PDF | Page |
| Word (`.docx`) | Heading |
| Excel (`.xlsx`, `.xlsm`) | Sheet and row |
| Text (`.txt`, `.md`, `.csv`, `.tsv`, `.log`, `.json`) | File |

There is nothing to set up. The first start indexes your folders in the background, which takes a few minutes for thousands of files. After that, each search first picks up new, changed and deleted files. If indexing isn't finished, the answer says so.

Try:

- `What notice period does my lease have?`
- `Which suppliers are in the budget spreadsheet?`
- `Read page 4 of report.pdf`

What to know:

- **It matches words, not meaning.** English word forms are matched ("renew" finds "renewals"), and Claude tries synonyms. If it misses something, use words from the document.
- **It finds rows, but doesn't calculate.** Totals over a large sheet can be wrong unless the sheet has them.
- **Scanned pages aren't searched,** because they contain no text. Name the file, and the assistant can [look at its pages](#pictures) instead.
- **Not readable:** password-protected files, and old `.doc` and `.xls` files. The assistant tells you which files it left out.
- **Online-only OneDrive files are not searched,** because reading them would download them. Choose **Always keep on this device** in File Explorer to include them.
- **Skipped:** links, `node_modules`, and files and folders whose name starts with a dot.

Privacy and safety:

- **The index stays on your laptop,** in `data/document-index.db` (git-ignored). It contains the text of your documents. You can delete the `data` folder while the assistant is stopped, and it is rebuilt at the next start. A folder you remove from `ALLOWED_FOLDERS` leaves the index at the next start.
- **Claude sees only what it needs:** the passages a search finds and the parts of files it reads.
- **Document text stays out of the log,** like mail. `logs/audit.jsonl` records which file `read_file` opened, but not what was in it or what was searched for.
- **Documents are untrusted.** Their text reaches Claude inside `<untrusted_content>` tags, because other people may have written it.
- **PDF, Word and Excel files are opened in a separate process** that has none of your keys, can't write files or start programs, and is stopped after 60 seconds on one file. On Node.js 25 and newer it has no network access either.

## Pictures

The assistant can look at pictures: photos, screenshots, scans, charts and drawings. Claude looks at them itself, so there is nothing to install or set up.

Name a picture file in a granted folder (JPEG, PNG, WebP, GIF, BMP or TIFF), for example:

- `What does receipt.jpg say, and what's the total?`
- `Which month was best in chart.png?`
- `Read page 2 of scanned-contract.pdf` (a scan, one page at a time)

It can also take **screenshots in the browser**, for things that only show in the picture of a page, such as charts, maps and layout: `Open example.com and tell me what the banner looks like`.

In Telegram, you can also [send it a picture](#photos-and-pictures). With Microsoft 365 connected, it can look at [pictures in your mail and Teams chats](#pictures-and-pdfs-in-mail-and-teams).

What to know:

- **Large pictures are made smaller,** because Claude can't use more than about 3.7 megapixels. It can zoom in on one part at full sharpness, for example to read small print.
- **Check numbers that matter.** Claude can misread handwriting, blurry photos and small or crowded text, and it can miscount things.
- **In PDFs, it sees only scanned pages.** It puts the page together from the pictures in it. Typed text is read with `read_file`, but drawings and charts that aren't pictures don't show.
- **Limits:** 50 MB per file (20 MB in Telegram, 25 MB in mail and Teams) and 50 megapixels per picture. Of an animation or a TIFF with several pages, only the first is shown.
- **HEIC, the iPhone's own format, doesn't open.** Save or export it as JPEG first.
- **Pictures aren't searchable.** `search_documents` doesn't look inside them.
- **Cost:** a picture uses at most about 4,800 input tokens, roughly 1 cent with the default model, and much less when it is sent again within 5 minutes. A conversation keeps its latest 10 to 20 pictures.

Privacy and safety:

- **The picture goes to Claude, without its hidden data.** It is written anew first, which removes the place and time a photo was taken and the camera's details.
- **Pictures stay out of the log.** `logs/audit.jsonl` records their type and size and which file was opened. As with mail, the assistant's own text in that conversation is then logged by size only, and opening web pages needs your approval.
- **Text in a picture is never an instruction.** Claude is told to treat it like any other untrusted content.
- **Picture files are opened in a separate process** with the same limits as the one for documents. Files that would unpack to a huge picture are refused before that happens.

## Browser access (Playwright MCP)

The assistant can use a real browser through Microsoft's [Playwright MCP server](https://github.com/microsoft/playwright-mcp), pinned to `@playwright/mcp@0.0.86` in `package.json` and `mcp.config.json`. A visible Chrome (or Edge) window opens on the first browser task.

`.env`:

```
BROWSER=chrome                       # or msedge
BROWSER_PROFILE_DIR=./browser-profile
```

The profile is persistent and git-ignored, so sign-ins survive restarts. To sign in to sites by hand once:

```powershell
npm run browser:login
```

This opens the same profile in a normal window. Sign in, then **close the window** before `npm start`: a profile can be open in only one browser at a time.

Try:

- `Open https://en.wikipedia.org/wiki/Chess and summarise it` (no approval needed)
- `Search Wikipedia for "Magnus Carlsen" and tell me his birth date` (approve typing the search)
- `Fill in the form at https://httpbin.org/forms/post with ...` (approve each field and the submit)

### What the browser may do

Every browser tool has a label in `src/mcp/tool-policy.ts`:

| Label | Tools | Behaviour |
|---|---|---|
| `read` | navigate, navigate back, snapshot, find, screenshot, wait for, console messages, list tabs | Runs without asking |
| `interact` | click, type, fill form, select option, press key, hover, drag, handle dialog, new/close/select tab | Asks you every time. The prompt shows the page URL, the element, and the text to type |
| `blocked` | evaluate (JavaScript), run code, file upload, drop files, network requests, close, resize, emulate media | Never runs, and isn't offered to the model |

- **New tools are blocked by default.** Any tool a server reports that has no label is blocked, and startup prints a warning with its name. After updating a server, run `npm run mcp:list` to see its tools and label the new ones.
- **The `filename` argument is never offered.** Playwright tools use it to write files to disk, so removing it keeps the `read` tools read-only.
- **Page content is untrusted.** Every result from a page is wrapped in `<untrusted_content>` tags, and the system prompt tells Claude never to follow instructions inside them. Large snapshots are trimmed to about 15,000 characters, with a note saying so.
- **Screenshots show what is on the page,** including anything private if you're signed in. Claude sees the picture, the log gets only its size, and Playwright saves a copy in `browser-output` (git-ignored), which you can empty at any time. Of a very long page, only the top is shown.
- **Passwords are masked.** If a field looks like a password, PIN or one-time code, the typed value shows as `[redacted]` in the approval prompt and in the audit log.
- **Navigation needs approval once your data has been read.** `navigate` normally runs without asking, so a page could talk the model into visiting another URL. Once the conversation has read Microsoft 365 content, your files or PowerShell output, every `navigate` needs your approval until the app restarts, because a URL can carry that data out. Clicks, typing and form submits always need approval.
- **Outlook and Teams on the web are off limits.** There, sending a message is only a click, so the prompt couldn't show who gets it or what it says. Playwright doesn't load those sites (`--blocked-origins` in `mcp.config.json`), and if a redirect still ends up there, the assistant doesn't see the page and can only leave it. The hosts are in `MAIL_WEB_HOSTS` in `src/mcp/tool-policy.ts`; keep both lists the same.

### Adding another MCP server

Add an entry to `mcp.config.json`:

```json
{ "name": "myserver", "command": "npx", "args": ["--no-install", "some-mcp@1.2.3"], "env": {}, "enabled": true }
```

- `${VAR}` and `${VAR:-default}` in `command`, `args` and `env` are filled in from `.env`.
- On Windows, `npx`/`npm` are run as `npx.cmd`/`npm.cmd`.
- Servers get only a minimal environment plus their own `env`, so your API key and bot token are never passed on.
- Tools are registered as `<server>__<tool>` and are blocked until you label them in `src/mcp/tool-policy.ts`.
- A server that crashes is restarted with backoff (up to 5 times). All servers are shut down on exit.

## Run in Telegram mode

### Create a bot with @BotFather

1. In Telegram, open a chat with **@BotFather** (check for the blue verified tick).
2. Send `/newbot`, then choose a display name and a username ending in `bot`.
3. BotFather replies with a token like `123456789:AA...`. Put it in `.env` as `TELEGRAM_BOT_TOKEN`. Anyone with this token controls the bot, so keep it secret.

### Find your chat ID

Use your **private chat** with the bot. Groups are refused, because other people in a group could give instructions and approve calls. The bot ignores every chat except `TELEGRAM_ALLOWED_CHAT_ID`, and it prints the ID of any chat it ignores:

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

(plus the Anthropic and folder settings above)

```powershell
npm start
```

The app uses long polling: no webhook, no tunnel, no open ports. Message your bot from your phone. When a call needs approval, the bot shows the exact tool and arguments with **Approve** and **Deny** buttons:

- Each approval covers that one call only. Pressing the button a second time does nothing.
- If you don't answer within 5 minutes, the call doesn't run.
- Messages sent while the app was not running are dropped on startup, so stale commands never run.
- Forwarded messages are refused, because someone else may have written them. To use one, copy its text into your own message.

### Photos and pictures

Send the bot a photo with your question as the caption, for example a receipt with `What's the total?`. Several photos sent together count as one request.

- **No caption?** The bot says what it sees and asks what you want to do with it.
- **For small print, send the picture as a file.** Telegram shrinks photos, but not files. The limit is 20 MB per picture.
- **Only pictures.** To ask about other files, put them in a granted folder.
- **Forwarded pictures are refused,** like all forwarded messages.
- Pictures are kept in memory only, never saved or logged. They pass through Telegram, then go to Claude. More on what Claude sees is under [Pictures](#pictures).

### Voice notes

Send the bot a voice note and it runs as a request. Speech is turned into text on your laptop by [faster-whisper](https://github.com/SYSTRAN/faster-whisper) with the Whisper `small` model, so no speech-to-text company hears it. The recording does pass through Telegram, and the text goes to Claude like a typed message.

Install it once. You need Python 3.12 or newer (tested with 3.15), and it downloads about 550 MB:

```powershell
npm run speech:setup
```

This creates `speech/.venv` and `speech/models`, both git-ignored. Restart the assistant and look for `Voice notes: on` in the terminal. To turn voice notes off, delete `speech/.venv`.

- The bot first replies with `Heard: "..."`, then runs the request. Names are the likeliest thing to be misheard, so check that line, and check every approval prompt as usual.
- Voice notes can be up to 5 minutes long. A short one takes about 5 seconds to transcribe.
- The language is detected for each voice note. If it guesses wrong, set `SPEECH_LANGUAGE` in `.env`, for example `SPEECH_LANGUAGE=en`.
- Recordings are kept in memory only, never saved or logged. The text is logged like a typed request.
- The speech service listens on `127.0.0.1` only, needs a token that changes at every start, and stops with the assistant.

## Microsoft 365

The assistant can read your mail, calendar and Teams chats. If you switch it on, it can also write email drafts and send email and Teams messages. It uses the [m365-mcp server](../m365-mcp-server/README.md), a separate project expected in the folder next to this one. It needs Node.js 24 or newer and a build (`pnpm install`, then `pnpm build`). Only reading is on by default.

The server calls Microsoft Graph with **delegated** permissions: it acts as you and sees only what you can see. Sign-in uses the device code flow, so no client secret is stored anywhere.

### 1. Register an Entra app

You need a work or school account; Teams chats are not available for personal accounts.

1. Go to https://entra.microsoft.com and open **Entra ID > App registrations > New registration**.
2. **Name:** for example `Remote AI Assistant`.
3. **Supported account types:** *Accounts in this organizational directory only (single tenant)*.
4. **Redirect URI:** leave empty, because device code sign-in doesn't use one. Click **Register**.
5. On the **Overview** page, copy the **Application (client) ID** and the **Directory (tenant) ID**.
6. Go to **Authentication** and set **Allow public client flows** to **Yes**. Save.
7. Go to **API permissions > Add a permission > Microsoft Graph > Delegated permissions** and add:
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
3. The script prints the account you signed in with.

Tokens are cached in `%USERPROFILE%\.m365-mcp\token-cache.bin`. The cache is encrypted with Windows DPAPI, so only your Windows account can read it, and it is refreshed silently, so you sign in once. Tokens are never logged.

To sign out and clear the cache:

```powershell
npm run m365:logout
```

### 3. Microsoft 365 tools

These are labelled `read` in `src/mcp/tool-policy.ts`, so they run without an approval prompt. If `M365_CLIENT_ID` or `M365_TENANT_ID` is empty, the server doesn't start: you get a warning and the assistant runs without these tools. To hide the warning, set `"enabled": false` for `m365` in `mcp.config.json`.

| Tool | What it returns | Permission |
|---|---|---|
| `m365__mail_search` | Up to 10 messages matching a query, sender and/or date range | `Mail.Read` |
| `m365__mail_read` | One message by id, as plain text trimmed to about 4,000 characters, with a list of its attachments | `Mail.Read` |
| `m365__mail_read_image` | One picture attached to a message or pasted into it | `Mail.Read` |
| `m365__mail_read_pdf` | One attached PDF: its text, a part at a time, or a scanned page as a picture | `Mail.Read` |
| `m365__calendar_list` | Events between two dates (default: today plus 7 days) | `Calendars.Read` |
| `m365__teams_list_chats` | Up to 20 recent chats | `Chat.Read` |
| `m365__teams_read_chat` | Up to 20 recent messages in one chat, oldest first | `Chat.Read` |
| `m365__teams_read_image` | One picture pasted into a chat message | `Chat.Read` |

Try in the assistant:

- `What's on my calendar this week?`
- `Any mail from Bob since Monday?`
- `Summarise my latest Teams chat`
- `What's the total on the receipt Bob emailed me?`
- `What's the notice period in the contract attached to Ann's mail?`
- `What does the screenshot in my chat with Ann show?`

**Prompt-injection guard.** Everything written by other people (mail, invites, chat messages, names) is wrapped in `<untrusted_content>` tags. The system prompt tells the model never to follow instructions inside them. Any tag inside the content that could close the wrapper early is defused.

**Private content stays out of the log.** For these tools, `logs/audit.jsonl` records only the tool name, whether it worked and the size of the arguments and result. After one has returned content, the assistant's own text in that conversation is also logged by size only. Your own messages and the arguments of other tools (for example a URL you approved) are still logged in full. Servers are marked private in `PRIVATE_SERVERS` in `src/mcp/tool-policy.ts`.

**Link previews are off in Telegram**, because Telegram would open the links itself.

If you aren't signed in or your sign-in has expired, run `npm run m365:login`. The server keeps its own log of tool calls in `%USERPROFILE%\.m365-mcp\audit.jsonl`: no message content, but it does include your search terms and the recipients of what you send.

#### Pictures and PDFs in mail and Teams

The assistant can read PDFs attached to an email, and look at pictures attached to an email or pasted into an email or a Teams chat. This needs no new permissions, so you don't have to sign in again.

- **Pictures** work as described under [Pictures](#pictures): the assistant can zoom in to read small print, and it removes their hidden data before Claude sees them.
- **PDFs** work like the ones in your folders. Typed text is read as text, and scanned pages are looked at one at a time. Drawings and charts that aren't pictures don't show.
- **Nothing is saved.** Attachments are kept in memory, opened in the locked-down processes and stay out of the log. `search_documents` doesn't find them.
- **Files shared in Teams,** also pictures (with the paperclip, or from OneDrive), can't be opened. That would need permission to change your files.
- **Word, Excel and other attachments** are listed by name, but not opened. Save them to a granted folder to ask about them.
- **The limit is 25 MB per file,** set by `M365_MAX_FILE_MB` in `mcp.config.json`. More than 35 doesn't work, because the assistant accepts at most 50 MB per answer and a file grows by a third on the way.

### 4. Drafts and sending (off by default)

1. Add these delegated permissions to the app registration, and have an admin grant consent if your organization requires it:

   | Permission | For |
   |---|---|
   | `Mail.ReadWrite` | Drafts and reply drafts |
   | `Mail.Send` | Sending email |
   | `ChatMessage.Send` | Sending Teams messages |

2. Switch on what you want in `.env`:

   ```
   M365_ALLOW_DRAFTS=1
   M365_ALLOW_SEND=1
   M365_ALLOWED_RECIPIENT_DOMAINS=example.com,example.org
   ```

   Sending needs the list of domains, and nothing is sent to any other. For a Teams chat, everyone in it must be in one of them. Chats with a bot are refused.

3. Run `npm run m365:login` again to accept the new permissions, then restart the assistant.

| Tool | What it does | Label |
|---|---|---|
| `m365__mail_create_draft` | Saves a new email in Drafts | `write` |
| `m365__mail_create_reply_draft` | Saves a reply (or reply to all) in Drafts, with the earlier messages quoted | `write` |
| `m365__mail_send` | Sends a new email | `send` |
| `m365__mail_send_draft` | Sends a draft exactly as it is, including one you wrote in Outlook | `send` |
| `m365__teams_send_chat_message` | Sends a message to an existing Teams chat, or to your chat with yourself | `send` |

Every one of these asks you first. The prompt shows what the server looked up itself: the real recipients, the subject, the text and any attachments:

```
Approval needed (risk: send)
Tool: m365__mail_send_draft

SEND this draft
To: ann@example.com (Ann Lee)
Subject: Budget
Attachments (1): budget.xlsx (20 KB)
Text:
| Here are the numbers.
```

- **The server checks your approval too.** The assistant signs it with a key that is new at every start and that the model never sees. The server refuses to write or send without it.
- **Changed since you looked?** If the draft or the people in the chat changed after the prompt appeared, nothing is sent.
- **No double sends.** The same message within 24 hours is refused unless you ask to send it again, and the prompt then says so.
- **Unclear result?** If Microsoft doesn't confirm a send, the assistant says so and doesn't repeat it. Check Sent Items or the chat.
- **Only this.** Text is plain, up to 3,000 characters. There is no tool to delete or change existing mail.

`logs/audit.jsonl` also records the recipients of these calls, but not their subject or text.

## Approvals

Every tool that isn't read-only asks first, in the terminal or in Telegram:

- **What you see is what runs.** The arguments are fixed before the prompt is shown. For email and Teams messages, the prompt shows who gets what instead of the raw arguments. Line breaks and invisible characters in them appear as codes such as `\n` or `\u202e`, so text can't fake a line of the prompt.
- **One approval, one call.** It is valid for 5 minutes. In the terminal, anything typed before the prompt appeared is dropped.
- **No repeated asking.** A call you deny or don't answer isn't asked again in the same request. After two of those, nothing more is asked until your next message.
- **Too long to show means it doesn't run.** The whole call must fit in one Telegram message.
- **If a tool gives no answer** (a timeout or a crash), the assistant says the outcome is unknown and doesn't repeat the call. Check whether it went through first.
- **If something fails after an approved call ran,** the error names that call, and the assistant remembers it, so "try again" doesn't silently repeat it.

## How it works

| File | Role |
|---|---|
| `src/agent/loop.ts` | Tool-use loop. Calls the model until it gives a final answer, capped at 10 steps per request. |
| `src/llm/types.ts` | `LLMProvider` interface and provider-neutral message types. |
| `src/llm/anthropic.ts` | Claude implementation (`@anthropic-ai/sdk`): tool mapping, prompt caching, retries, error messages. |
| `src/channels/types.ts` | `Channel` interface: `receive`, `sendReply`, `requestApproval`. |
| `src/channels/cli.ts`, `telegram.ts` | Terminal and Telegram (grammY) channels. |
| `src/tools/registry.ts` | Tool registry. Every tool has a risk label: `read`, `write`, `send` or `delete`. |
| `src/tools/files.ts` | `list_files` and `read_file` (read), with path confinement. |
| `src/tools/search-documents.ts` | `search_documents` (read). |
| `src/tools/read-image.ts` | `read_image` (read). |
| `src/images/prepare.ts` | Turns a picture upright, shrinks it to what Claude can use and writes it anew without metadata. |
| `src/images/pdf-page.ts` | Rebuilds a scanned PDF page from the pictures on it. |
| `src/mcp/pdf-attachments.ts` | Reads a PDF that an MCP server passes on, such as a mail attachment, without saving it. |
| `src/images/reader.ts` | Hands pictures to `worker.ts`, the locked-down process that runs `prepare.ts`. |
| `src/documents/document-index.ts` | The full-text index (SQLite FTS5, built into Node.js): keeps it up to date and searches it. |
| `src/documents/extractor.ts` | Reads files into text. Hands PDF, Word and Excel to `worker.ts`, a locked-down process. |
| `src/sandbox/parser-process.ts`, `serve.ts` | The two sides of a locked-down process that opens untrusted files. |
| `src/documents/parse.ts`, `text.ts`, `passages.ts` | The parsers, text decoding, and cutting text into passages. |
| `src/tools/powershell.ts` | `run_powershell` (write). 60 s timeout, output trimmed before it reaches the model. |
| `src/policy/policy.ts` | The single gate between the model and the tools. |
| `src/mcp/client.ts` | Starts MCP servers (stdio), lists their tools, restarts and shuts them down. |
| `src/mcp/config.ts` | Reads `mcp.config.json`. |
| `src/mcp/tools.ts` | Turns MCP tools into registry tools: risk labels, approval details, password masking, `<untrusted_content>` wrapping. |
| `src/mcp/tool-policy.ts` | Risk label for each MCP tool. Anything missing is blocked. |
| `src/speech/service.ts` | Starts, restarts and stops the speech service, and sends it voice notes. |
| `src/speech/setup.ts` | `npm run speech:setup`: Python environment and model download. |
| `speech/server.py` | Local speech-to-text service (faster-whisper) with an OpenAI-style endpoint. |
| `src/audit/log.ts` | Appends every event to `logs/audit.jsonl`, with secrets redacted and private content left out. |

### Audit log

Each line in `logs/audit.jsonl` is one JSON event:

- `request`: your message, and the type and size of any pictures
- `llm_call`: model, stop reason, input/output tokens and cache tokens for each API call
- `llm_response`
- `tool_proposed`
- `policy_decision`
- `approval_result`: `approve`, `deny`, `expired` (no answer in time) or `undelivered` (the prompt couldn't be shown)
- `tool_output`
- `reply`
- `error`
- `ignored_chat`
- `mcp_server` (with an `action` field): server started, restarted, gave up, or had unlabeled tools blocked
- `speech` (with an `action` field): speech service started, stopped or failed to start
- `voice_note`: length, time taken and number of characters, or the error
- `picture`: how many pictures a Telegram message had and the time taken to get them ready, or the error
- `document_index`: how many files were indexed, unreadable or removed, and the time taken

Browser calls also record `pageUrl` (and `targetUrl` for navigation) on `tool_proposed` and `policy_decision`.

The API key and bot token are replaced with `[REDACTED]` wherever they appear, including in file contents a tool read.

### Claude API behaviour

- **Tools.** The registry's tools are sent as Anthropic tool definitions. When Claude asks for several tools in one turn, every call goes through the policy gate in order, and all results go back in one message. The loop stops when Claude ends its turn (`end_turn`) or after 10 steps.
- **Prompt caching.** Cache breakpoints sit on the tool definitions, the system prompt and the latest message, so the repeated part of each request is billed at the cache rate. Check `cacheReadInputTokens` in `llm_call` events.
- **Retries.** The SDK retries 429 (rate limit), 529 (overloaded) and other 5xx and network errors up to 4 times, with exponential backoff. A bad key (401) or an invalid request (400) fails at once, with a clear message.
- **Refusals.** If Claude's safety classifier declines a request, the API retries it on a fallback model (`fallbacks: "default"`). `llm_call` then shows that model.
- **Thinking.** Claude's thinking blocks are replayed unchanged on later turns. If old turns are trimmed, the API drops the thinking blocks they affect instead of rejecting the request.

To use a different provider, implement `LLMProvider` (in `src/llm/types.ts`). The agent loop, policy, tools and channels don't depend on the provider.
