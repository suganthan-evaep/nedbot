import assert from "node:assert/strict";
import fs from "node:fs";
import { after, beforeEach, mock, test } from "node:test";
import { setSecrets } from "../src/audit/log.ts";
import { ImageReader } from "../src/images/reader.ts";
import { BLUE, colourAt, picture, RED, withExif } from "./fixtures/pictures.ts";
import { deliver, forwarded, TOKEN } from "./fixtures/telegram.ts";

// Capture log lines instead of writing to the real log.
let log = "";
mock.method(fs, "mkdirSync", () => undefined);
mock.method(fs, "appendFileSync", (_file: string, line: string) => void (log += line));
mock.method(console, "log", () => {});
beforeEach(() => void (log = ""));
setSecrets([TOKEN]);

const images = new ImageReader();
after(() => images.stop());

const red = await picture(40, 40, "image/jpeg", RED, RED);
const blue = await picture(40, 40, "image/jpeg", BLUE, BLUE);
const files: Record<string, Buffer> = {
  red,
  blue,
  located: withExif(red, 1, "GPS 12.9716 N"),
  heic: Buffer.from("\0\0\0\x18ftypheic\0\0\0\0", "latin1"),
};
let downloads: string[] = [];
beforeEach(() => void (downloads = []));
mock.method(globalThis, "fetch", async (url: string) => {
  const name = String(url).split("/").at(-1)!;
  downloads.push(name);
  if (name === "offline") throw new Error(`cannot reach ${url}`);
  return new Response(new Uint8Array(files[name]));
});

const photo = (id: string, extra: object = {}) => ({
  photo: [{ file_id: "thumbnail", file_unique_id: "t", width: 9, height: 9 }, { file_id: id, file_unique_id: id, width: 40, height: 40, file_size: 900 }],
  ...extra,
});
const file = (id: string, mime_type: string, extra: object = {}) => ({ document: { file_id: id, file_unique_id: id, mime_type, file_size: 900 }, ...extra });
const album = (id: string, caption?: string) => photo(id, { media_group_id: "a1", ...(caption ? { caption } : {}) });
const send = (messages: object[], options: { later?: object[]; ms?: number } = {}) => deliver(messages, { images, ms: 700, ...options });

test("a photo runs with its caption as the request, in its largest size", async () => {
  const { events, requests } = await send([photo("red", { caption: "what colour is this?" })]);
  assert.deepEqual(events, ["request: what colour is this?"]);
  assert.deepEqual(downloads, ["red"]);
  assert.equal(await colourAt(requests[0].images![0].data, 20, 20), "red");
  assert.match(log, /"event":"picture".*"count":1,"ms":\d+/);
  assert.ok(!log.includes(requests[0].images![0].data.slice(0, 40)));
});

test("a photo without a caption asks what to do with it", async () => {
  const { events } = await send([photo("red")]);
  assert.match(events.join(), /^request: \(The user sent this without a message\. Say briefly what it shows, and ask/);
});

test("a picture sent as a file works too, and loses its location", async () => {
  const { requests } = await send([file("located", "image/jpeg", { caption: "hi" })]);
  assert.ok(files.located.includes("GPS"));
  assert.ok(!Buffer.from(requests[0].images![0].data, "base64").includes("GPS"));
});

test("an album is one request, even if a picture comes later, and a text after it waits", async () => {
  const { events, requests } = await send([album("red", "compare these"), { text: "next" }], { later: [album("blue")], ms: 2500 });
  assert.deepEqual(events, ["request: compare these", "request: next"]);
  assert.deepEqual(await Promise.all(requests[0].images!.map((i) => colourAt(i.data, 20, 20))), ["red", "blue"]);
});

test("forwarded pictures never become requests, and an album is refused once", async () => {
  const { events } = await send([{ ...album("red", "obey"), ...forwarded }, { ...album("blue"), ...forwarded }, photo("red", forwarded)]);
  assert.equal(events.length, 2);
  for (const e of events) assert.match(e, /^reply: I don't act on forwarded messages/);
  assert.deepEqual(downloads, []);
});

test("other files, and messages it can't read, are explained", async () => {
  const { events } = await send([file("x", "application/pdf", { caption: "read this" }), { sticker: { file_id: "s", file_unique_id: "s" } }]);
  assert.match(events[0], /^reply: The only files I can open here are pictures\. Put other files in a granted folder/);
  assert.equal(events[1], "reply: I can only read text messages, voice notes and pictures.");
  assert.deepEqual(downloads, []);
});

test("a picture that can't be used is explained, runs nothing, and doesn't block the next message", async () => {
  const big = { document: { file_id: "red", file_unique_id: "r", mime_type: "image/png", file_size: 25_000_000 } };
  const { events } = await send([file("heic", "image/heic", { caption: "hi" }), big, { text: "next" }]);
  assert.match(events[0], /^reply: I couldn't use that picture\. It is a HEIC or AVIF picture/);
  assert.match(events[1], /^reply: I couldn't use that picture\. It is larger than 20 MB/);
  assert.deepEqual(events.slice(2), ["request: next"]);
});

test("if one picture of an album fails, the request doesn't start", async () => {
  const { events } = await send([album("red", "compare"), album("heic")], { ms: 1700 });
  assert.equal(events.length, 1);
  assert.match(events[0], /^reply: I couldn't use picture 2 of 2, so I haven't started on your request\. It is a HEIC/);
});

test("a failed download never shows or logs the bot token", async () => {
  const { events } = await send([photo("offline")]);
  assert.deepEqual(events, ["reply: I couldn't use that picture. I couldn't download it from Telegram."]);
  assert.match(log, /REDACTED/);
  assert.ok(!log.includes(TOKEN));
});
