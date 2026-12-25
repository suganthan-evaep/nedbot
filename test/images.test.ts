import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, mock, test } from "node:test";
import { Agent } from "../src/agent/loop.ts";
import type { ApprovalRequest, Channel } from "../src/channels/types.ts";
import { Extractor } from "../src/documents/extractor.ts";
import { fit } from "../src/images/prepare.ts";
import { ImageReader } from "../src/images/reader.ts";
import { AnthropicProvider } from "../src/llm/anthropic.ts";
import type { ImagePart, LLMResponse, Message, ToolCall } from "../src/llm/types.ts";
import { McpManager, type McpCallResult } from "../src/mcp/client.ts";
import { MCP_TOOL_POLICY } from "../src/mcp/tool-policy.ts";
import { buildMcpTools } from "../src/mcp/tools.ts";
import { PROJECT_ROOT } from "../src/config.ts";
import { readFileTool } from "../src/tools/files.ts";
import { readImageTool } from "../src/tools/read-image.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { BLUE, colourAt, picture, pngClaiming, RED, scannedPdf, sizeOf, withExif } from "./fixtures/pictures.ts";

// Capture log lines instead of writing to the real log.
let log = "";
const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "assistant-images-")));
const reader = new ImageReader();
const documents = new Extractor();
after(() => {
  reader.stop();
  documents.stop();
  fs.rmSync(base, { recursive: true, force: true });
});
mock.method(fs, "mkdirSync", () => undefined);
mock.method(fs, "appendFileSync", (_file: string, line: string) => void (log += line));
beforeEach(() => void (log = ""));

const tool = readImageTool([base], reader);
/** Save a picture and look at it with read_image. */
async function look(name: string, bytes: Uint8Array, region?: object, page?: unknown) {
  fs.writeFileSync(path.join(base, name), bytes);
  const { text, images } = await tool.run({ path: name, ...(region ? { region } : {}), ...(page === undefined ? {} : { page }) });
  assert.equal(images.length, 1);
  return { text, ...images[0] };
}

// --- read_image -----------------------------------------------------------------

test("read_image opens every format", async () => {
  for (const [type, format] of [["png", "PNG"], ["jpeg", "JPEG"], ["webp", "WebP"], ["gif", "GIF"], ["bmp", "BMP"], ["tiff", "TIFF"]] as const) {
    const shown = await look(`a.${type}`, await picture(60, 40, `image/${type}`));
    assert.equal(shown.text, `${format} picture, 60 x 40 pixels.`);
    assert.deepEqual(await sizeOf(shown.data), { width: 60, height: 40 }, type);
    assert.deepEqual([await colourAt(shown.data, 5, 20), await colourAt(shown.data, 55, 20)], ["red", "blue"], type);
    assert.equal(shown.mediaType, format === "JPEG" || format === "WebP" ? "image/jpeg" : "image/png", type);
  }
});

test("the file's contents count, not its name", async () => {
  assert.match((await look("really-a-png.jpg", await picture(20, 20, "image/png"))).text, /^PNG picture/);
});

test("a photo taken sideways is turned upright, and where it was taken is removed", async () => {
  const photo = withExif(await picture(64, 32, "image/jpeg"), 6, "GPS 12.9716 N, 77.5946 E");
  assert.ok(photo.includes("GPS 12.9716"));
  const { text, data } = await look("sideways.jpg", photo);
  assert.equal(text, "JPEG picture, 32 x 64 pixels.");
  assert.deepEqual([await colourAt(data, 16, 8), await colourAt(data, 16, 56)], ["red", "blue"]);
  const sent = Buffer.from(data, "base64");
  assert.ok(!sent.includes("GPS") && !sent.includes("Exif"));
});

test("see-through parts become white, not black", async () => {
  const { data } = await look("clear.png", await picture(20, 20, "image/png", 0x00000000, BLUE));
  assert.deepEqual([await colourAt(data, 2, 2), await colourAt(data, 18, 2)], ["white", "blue"]);
});

test("a large picture is shown smaller, and a region shows part of it sharply", async () => {
  const file = await picture(4000, 3000, "image/png");
  const { text, data } = await look("large.png", file);
  const { width, height } = await sizeOf(data);
  assert.equal(text, `PNG picture, 4000 x 3000 pixels, shown smaller at ${width} x ${height} pixels. Use a region to see part of it more sharply.`);
  assert.ok(width < 2576 && Math.abs(width / height - 4 / 3) < 0.01);

  // The middle of the shown picture is where red meets blue.
  const middle = Math.round(width / 2);
  const part = await look("large.png", file, { left: middle - 100, top: 0, width: 200, height: 100 });
  const size = await sizeOf(part.data);
  assert.ok(size.width > 300, "the region has the original's detail");
  assert.deepEqual([await colourAt(part.data, 10, 10), await colourAt(part.data, size.width - 10, 10)], ["red", "blue"]);
  assert.match(part.text, new RegExp(`^PNG picture, only the part at left ${middle - 100}, top 0: 200 x 100 pixels of ${width} x ${height} pixels, shown at `));
});

test("a region is cut off at the picture's edge, and one outside it is refused", async () => {
  const file = await picture(100, 50, "image/png");
  assert.deepEqual(await sizeOf((await look("small.png", file, { left: 90, top: 40, width: 500, height: 500 })).data), { width: 10, height: 10 });
  await assert.rejects(look("small.png", file, { left: 100, top: 0, width: 10, height: 10 }), /outside the picture, which is 100 x 50 pixels/);
  await assert.rejects(look("small.png", file, { left: 0, top: 0, width: "all", height: 10 }), /region needs whole numbers/);
});

test("an ordinary scanned page isn't taken for a very tall picture", async () => {
  for (const [width, height] of [[2480, 3508], [1654, 2339], [2550, 3300], [3508, 2480]]) {
    const { text } = await look("a4.png", await picture(width, height, "image/png"));
    assert.match(text, new RegExp(`^PNG picture, ${width} x ${height} pixels(, shown smaller at .*)?\\.$`));
    assert.doesNotMatch(text, /only the top/);
  }
});

test("only the top of a very tall picture is shown, and a region reaches the rest", async () => {
  const file = await picture(100, 1000, "image/png");
  const { text, data } = await look("tall.png", file);
  assert.deepEqual(await sizeOf(data), { width: 100, height: 300 });
  assert.match(text, /only the top is shown: 100 x 300 pixels of 100 x 1000 pixels\. To see further down, use a region with top 300 or more\./);
  assert.deepEqual(await sizeOf((await look("tall.png", file, { left: 0, top: 900, width: 100, height: 300 })).data), { width: 100, height: 100 });
});

test("sizes stay within what the model uses, and small pictures aren't touched", () => {
  for (const [width, height] of [[4032, 3024], [3024, 4032], [2576, 2576], [8000, 200], [200, 600], [1920, 1080], [9000, 5000], [1, 3]]) {
    const size = fit({ width, height });
    const [w, h] = [Math.ceil(size.width / 28), Math.ceil(size.height / 28)];
    assert.ok(w * h <= 4784 && w * 28 <= 2576 && h * 28 <= 2576, `${width} x ${height} became ${size.width} x ${size.height}`);
  }
  assert.deepEqual(fit({ width: 1920, height: 1080 }), { width: 1920, height: 1080 });
});

test("read_image says why a picture can't be shown", async () => {
  const good = await picture(400, 400, "image/jpeg");
  await assert.rejects(look("cut.jpg", good.subarray(0, 700)), /Can't show "cut\.jpg"\. It is damaged/);
  await assert.rejects(look("text.png", Buffer.from("hello")), /not a picture I can open/);
  await assert.rejects(look("empty.png", Buffer.alloc(0)), /not a picture I can open/);
  await assert.rejects(look("iphone.heic", Buffer.from("\0\0\0\x18ftypheic\0\0\0\0", "latin1")), /HEIC or AVIF picture.*Save or export it as JPEG/);
  await assert.rejects(look("huge.png", Buffer.concat([await picture(9, 9, "image/png"), Buffer.alloc(50_000_000)])), /too large \(\d+ bytes, limit 50000000\)/);
  await assert.rejects(tool.run({ path: "../elsewhere.png" }), /outside the granted folders/);
  await assert.rejects(tool.run({ path: "." }), /Not a file/);
  await assert.rejects(tool.run({ path: "missing.png" }), /Not found/);
});

test("a small file can't unpack to a huge picture", async () => {
  await assert.rejects(look("claims.png", pngClaiming(60_000, 60_000, Buffer.alloc(100))), /too many pixels \(the limit is 50 megapixels\)/);
  // More data than the size it claims: the rest is never unpacked.
  assert.equal((await look("lies.png", pngClaiming(10, 10, Buffer.alloc(300_000_000)))).text, "PNG picture, 10 x 10 pixels.");
});

test("a picture that takes too long is given up", async () => {
  const slow = new ImageReader(1);
  await assert.rejects(slow.read({ bytes: await picture(20, 20, "image/png") }), /took too long/);
  slow.stop();
});

// --- Scanned PDFs -----------------------------------------------------------------

const FULL: [number, number, number, number] = [0, 0, 200, 300];
const scan = { image: await picture(400, 600, "image/jpeg"), width: 400, height: 600, at: FULL };

test("a page of a scanned PDF is shown at its full sharpness", async () => {
  const other = { ...scan, image: await picture(400, 600, "image/jpeg", BLUE, RED) };
  const file = scannedPdf([{ pictures: [scan] }, { pictures: [other] }]);
  const second = await look("scan.pdf", file, undefined, 2);
  assert.equal(second.text, "PDF page 2 of 2, 400 x 600 pixels.");
  assert.deepEqual(await sizeOf(second.data), { width: 400, height: 600 });
  assert.deepEqual([await colourAt(second.data, 50, 300), await colourAt(second.data, 350, 300)], ["blue", "red"]);
  assert.match((await look("scan.pdf", file)).text, /^PDF page 1 of 2,/);
  assert.match((await look("scan.pdf", file, { left: 0, top: 0, width: 100, height: 50 }, 2)).text, /^PDF page 2 of 2, only the part at left 0, top 0: 100 x 50 pixels of 400 x 600 pixels/);
});

test("a page that is marked as turned is shown upright", async () => {
  const colours = async (rotate: number) => {
    const { data } = await look("turned.pdf", scannedPdf([{ pictures: [scan], rotate }]));
    const { width, height } = await sizeOf(data);
    return [width, height, await colourAt(data, 20, 20), await colourAt(data, width - 20, height - 20), await colourAt(data, width - 20, 20)];
  };
  // Red is on the left, blue on the right. A quarter turn to the right puts red on top.
  assert.deepEqual(await colours(90), [600, 400, "red", "blue", "red"]);
  assert.deepEqual(await colours(180), [400, 600, "blue", "red", "red"]);
  assert.deepEqual(await colours(270), [600, 400, "blue", "red", "blue"]);
});

test("a page that the scanner cut into strips and layers is put together", async () => {
  const strip = async (colour: number, y: number) => ({ image: await picture(400, 200, "image/jpeg", colour, colour), width: 400, height: 200, at: [0, y, 200, 100] as [number, number, number, number] });
  // The letters are a mask over the strips: a black square in the middle, nothing around it.
  const letters = { image: ["....", ".##.", ".##.", "...."], width: 4, height: 4, at: FULL };
  const { text, data } = await look("strips.pdf", scannedPdf([{ pictures: [await strip(RED, 200), await strip(BLUE, 100), await strip(RED, 0), letters] }]));
  assert.equal(text, "PDF page 1 of 1, 400 x 600 pixels.");
  assert.deepEqual(await Promise.all([[20, 100], [20, 300], [20, 500], [200, 300]].map(([x, y]) => colourAt(data, x, y))), ["red", "blue", "red", "black"]);
});

test("black-and-white scans with fax compression are shown", async () => {
  // In CCITT G4, a 1 bit is a row that is the same as the one above, and the row above the first is white.
  const blank = Buffer.concat([Buffer.alloc(75, 0xff), Buffer.from([0x00, 0x10, 0x01])]);
  const fax = { ...scan, image: blank, filter: "/ColorSpace /DeviceGray /BitsPerComponent 1 /Decode [1 0] /Filter /CCITTFaxDecode /DecodeParms << /K -1 /Columns 400 /Rows 600 >>" };
  const { data } = await look("fax.pdf", scannedPdf([{ pictures: [fax] }]));
  assert.deepEqual([await sizeOf(data), await colourAt(data, 200, 300)], [{ width: 400, height: 600 }, "black"]);
});

test("a PDF page says what its picture leaves out", async () => {
  const small = { ...scan, at: [10, 10, 50, 75] as [number, number, number, number] };
  const { text } = await look("mixed.pdf", scannedPdf([{ pictures: [small], text: "Invoice 42" }]));
  assert.match(text, /This page also has text to read. Only the pictures on this page are shown/);
  await assert.rejects(look("typed.pdf", scannedPdf([{ pictures: [], text: "Invoice 42" }])), /Page 1 has no picture that can be shown. It has text to read instead./);
});

test("read_image says why a PDF page can't be shown", async () => {
  const file = scannedPdf([{ pictures: [scan] }]);
  await assert.rejects(look("scan.pdf", file, undefined, 2), /It has no page 2: its pages are 1 to 1./);
  await assert.rejects(look("scan.pdf", file, undefined, 0), /It has no page 0/);
  await assert.rejects(look("broken.pdf", Buffer.from("%PDF-1.4 nothing")), /damaged or not a real PDF/);
  await assert.rejects(look("a.png", await picture(9, 9, "image/png"), undefined, 1), /Only a PDF has pages/);
  const huge = { ...scan, width: 60_000, height: 60_000 };
  await assert.rejects(look("huge.pdf", scannedPdf([{ pictures: [huge] }])), /Can't show/);
});

test("read_file sends scans to read_image", async () => {
  const extractor = new Extractor();
  const read = readFileTool([base], extractor);
  fs.writeFileSync(path.join(base, "scan2.pdf"), scannedPdf([{ pictures: [scan] }, { pictures: [scan] }]));
  await assert.rejects(read.run({ path: "scan2.pdf" }), /probably a scan\. Its pages \(1 to 2\) can be shown as pictures instead/);
  fs.writeFileSync(path.join(base, "half.pdf"), scannedPdf([{ pictures: [], text: "typed" }, { pictures: [scan] }]));
  assert.match(await read.run({ path: "half.pdf" }), /No text on 1 of 2 pages \(blank or scanned\): 2\. They can be shown as pictures instead\./);
  extractor.stop();
});

// --- What the model and the log get -----------------------------------------------

const PIXEL: ImagePart = { mediaType: "image/png", data: (await picture(1, 1, "image/png")).toString("base64") };

/** `results` are what the MCP servers answer, in order. What they were asked ends up in `asked`. */
function setup(turns: LLMResponse[], results: McpCallResult[] = []) {
  const asked: Array<[string, Record<string, unknown>]> = [];
  const seen: Message[][] = [];
  const approvals: ApprovalRequest[] = [];
  const registry = new ToolRegistry();
  registry.register(tool);
  registry.register({ name: "open_page", description: "", risk: "read", outbound: true, parameters: { type: "object", properties: {} }, run: async () => "opened" });
  const info = (server: string, name: string) => ({ server, name, qualifiedName: `${server}__${name}`, description: "", inputSchema: { type: "object", properties: { image_id: { type: "string" }, pdf_id: { type: "string" } } } });
  const manager = {
    tools: () => [info("playwright", "browser_take_screenshot"), info("m365", "mail_read_image"), info("m365", "mail_read_pdf")],
    call: async (_server: string, tool: string, args: Record<string, unknown>) => (asked.push([tool, args]), results.shift()!),
  } as unknown as McpManager;
  for (const t of buildMcpTools(manager, MCP_TOOL_POLICY, reader, documents).tools) registry.register(t);
  const llm = { name: "fake", generate: async ({ messages }: { messages: Message[] }) => (seen.push(structuredClone(messages)), turns.shift()!) };
  const channel: Channel = { name: "fake", receive: async () => {}, sendReply: async () => {}, requestApproval: async (_id, r) => (approvals.push(r), "deny") };
  return { agent: new Agent(llm, registry, [base], 60), channel, seen, approvals, asked, registry };
}
let calls = 0;
const call = (name: string, args: Record<string, unknown> = {}): LLMResponse => ({ text: "", toolCalls: [{ id: String(++calls), name, args } satisfies ToolCall] });
const say = (text: string): LLMResponse => ({ text, toolCalls: [] });

test("the model gets the picture, and the log gets only its size", async () => {
  fs.writeFileSync(path.join(base, "secret.png"), await picture(30, 30, "image/png"));
  const { agent, channel, seen, approvals } = setup([call("read_image", { path: "secret.png" }), call("open_page"), say("A red and blue square")]);
  await agent.handle({ conversationId: "a", text: "what is this?" }, channel);

  const result = seen[1].at(-1)!;
  assert.ok(result.role === "tool");
  const { data } = result.results[0].images![0];
  assert.deepEqual(await sizeOf(data), { width: 30, height: 30 });
  assert.ok(!log.includes(data.slice(0, 40)));
  assert.match(log, new RegExp(`"event":"tool_output".*"tool":"read_image".*"output":"\\[omitted: \\d+ chars\\]","images":\\[\\{"mediaType":"image/png","bytes":${Buffer.from(data, "base64").length}\\}\\]`));
  assert.match(log, /"path":"secret\.png"/);
  assert.doesNotMatch(log, /red and blue/i);
  assert.equal(approvals.length, 1, "after a picture was read, opening a page needs approval");
});

test("a picture the user sends reaches the model and counts as private", async () => {
  const { agent, channel, seen, approvals } = setup([call("open_page"), say("It is a passport")]);
  await agent.handle({ conversationId: "a", text: "what is this?", images: [PIXEL] }, channel);
  assert.deepEqual(seen[0], [{ role: "user", text: "what is this?", images: [PIXEL] }]);
  assert.equal(approvals.length, 1);
  assert.match(log, /"event":"request".*"images":\[\{"mediaType":"image\/png","bytes":\d+\}\]/);
  assert.ok(!log.includes(PIXEL.data));
  assert.doesNotMatch(log, /passport/);
});

test("old pictures leave the history, many at a time, and the latest stay", async () => {
  const views = Array.from({ length: 25 }, () => call("read_image", { path: "secret.png" }));
  const { agent, channel, seen } = setup([...views, say("done"), say("again")]);
  await agent.handle({ conversationId: "a", text: "look", images: [PIXEL, PIXEL] }, channel);
  const count = (messages: Message[]) =>
    messages.reduce((sum, m) => sum + (m.role === "user" ? (m.images?.length ?? 0) : m.role === "tool" ? m.results.reduce((n, r) => n + (r.images?.length ?? 0), 0) : 0), 0);
  const counts = seen.map(count);
  assert.deepEqual(counts.slice(0, 21), [...Array.from({ length: 19 }, (_, i) => i + 2), 10, 11]);
  assert.ok(Math.max(...counts) <= 20);

  const last = seen[20];
  assert.ok(last[0].role === "user" && last[0].text.startsWith("look\n[The pictures that came with this were removed") && !last[0].images);
  const latest = last.at(-1)!;
  assert.ok(latest.role === "tool" && latest.results[0].images?.length === 1);
});

test("Claude gets pictures before the question, and marks around those from a tool", async () => {
  let body: any;
  const fake = mock.method(globalThis, "fetch", async (_url: string, init: { body: string }) => {
    body = JSON.parse(init.body);
    return Response.json({ id: "m", type: "message", role: "assistant", model: "x", content: [{ type: "text", text: "hi" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
  });
  const provider = new AnthropicProvider({ apiKey: "test", model: "x", maxTokens: 10 });
  await provider.generate({
    system: "",
    tools: [],
    messages: [
      { role: "user", text: "compare", images: [PIXEL, PIXEL] },
      { role: "assistant", text: "", toolCalls: [{ id: "1", name: "read_image", args: {} }] },
      { role: "tool", results: [{ callId: "1", name: "read_image", output: "PNG picture.", images: [PIXEL], isError: false }, { callId: "2", name: "other", output: "", isError: false }] },
    ],
  });
  fake.mock.restore();

  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: PIXEL.data } };
  const text = (t: string) => ({ type: "text", text: t });
  assert.deepEqual(body.messages[0].content, [text("Picture 1:"), image, text("Picture 2:"), image, text("compare")]);
  assert.deepEqual(body.messages[2].content.map((c: any) => c.content), [
    [text("PNG picture."), text('<untrusted_content source="read_image">'), image, text("</untrusted_content>")],
    "(empty)",
  ]);
});

// --- Browser screenshots -------------------------------------------------------------

const page = (url: string, ...images: Buffer[]): McpCallResult => ({ text: `### Page\n- Page URL: ${url}`, images, isError: false });
/** Take screenshots, and return what the model gets for each. */
async function screenshots(...results: McpCallResult[]) {
  const { agent, channel, seen, approvals } = setup([...results.map(() => call("playwright__browser_take_screenshot")), say("done")], results);
  await agent.handle({ conversationId: "a", text: "how does it look?" }, channel);
  assert.equal(approvals.length, 0);
  return seen.at(-1)!.flatMap((m) => (m.role === "tool" ? m.results : []));
}

test("a screenshot reaches the model, and the log gets only its size", async () => {
  const [result] = await screenshots(page("https://example.com/", await picture(1280, 720, "image/png")));
  assert.match(result.output, /^<untrusted_content source="playwright__browser_take_screenshot">\n### Page\n- Page URL: https:\/\/example\.com\/\n<\/untrusted_content>$/);
  assert.deepEqual(await sizeOf(result.images![0].data), { width: 1280, height: 720 });
  assert.match(log, /"tool":"playwright__browser_take_screenshot".*"images":\[\{"mediaType":"image\/png","bytes":\d+\}\]/);
  assert.ok(!log.includes(result.images![0].data.slice(0, 60)));
});

test("a screenshot of a long page shows its top and says so", async () => {
  const [result] = await screenshots(page("https://example.com/", await picture(200, 6000, "image/png")));
  assert.match(result.output, /^The picture is very tall \(200 x 6000 pixels\), so only the top 10% of it is shown\./);
  assert.deepEqual(await sizeOf(result.images![0].data), { width: 200, height: 600 });
});

test("a screenshot of Outlook or Teams never reaches the model", async () => {
  const [landed, next] = await screenshots(page("https://outlook.office.com/mail/", await picture(50, 50, "image/png")), page("https://outlook.office.com/mail/", await picture(50, 50, "image/png")));
  assert.match(landed.output, /The browser is now on Outlook or Teams, so the page is not shown/);
  assert.match(next.output, /off limits/);
  assert.ok(!landed.images && !next.images);
});

test("a picture from a server that can't be opened becomes a note", async () => {
  const [result] = await screenshots(page("https://example.com/", Buffer.from("not a picture"), await picture(20, 20, "image/png")));
  assert.equal(result.isError, false);
  assert.match(result.output, /^A picture can't be shown\. It is not a picture I can open/);
  assert.equal(result.images!.length, 1);
});

test("pictures come through from a real MCP server", async () => {
  const manager = new McpManager([{ name: "fixture", command: process.execPath, args: [path.join(PROJECT_ROOT, "test", "fixtures", "mcp-server.mjs")], env: {}, enabled: true }]);
  mock.method(console, "log", () => {});
  await manager.startAll();
  const { text, images } = await manager.call("fixture", "picture", {});
  const large = await manager.call("fixture", "large_picture", {});
  const document = await manager.call("fixture", "pdf", {});
  await manager.shutdown();
  assert.equal(text, "a dot\n[audio audio/wav omitted]");
  assert.deepEqual(await sizeOf(images![0]), { width: 1, height: 1 });
  assert.ok(large.images![0].length > 25_000_000, "larger than the MCP SDK allows by default");
  assert.equal(Buffer.from(document.pdf!).toString(), "%PDF-1.7");
});

// --- Pictures in mail and Teams ------------------------------------------------------

test("a picture from mail reaches the model, can be zoomed into, and stays private", async () => {
  const photo: McpCallResult = { text: "PNG picture, 90 KB.", images: [await picture(4000, 3000, "image/png")], isError: false };
  const region = { left: 0, top: 0, width: 200, height: 100 };
  const turns = [call("m365__mail_read_image", { image_id: "photo-1" }), call("m365__mail_read_image", { image_id: "photo-1", region }), call("open_page"), say("It is a passport")];
  const { agent, channel, seen, approvals, asked, registry } = setup(turns, [photo, photo]);
  await agent.handle({ conversationId: "a", text: "what did Bob send?" }, channel);

  assert.ok("region" in registry.get("m365__mail_read_image")!.parameters.properties);
  assert.ok(!("region" in registry.get("playwright__browser_take_screenshot")!.parameters.properties));
  assert.deepEqual(asked, [["mail_read_image", { image_id: "photo-1" }], ["mail_read_image", { image_id: "photo-1" }]], "the server isn't asked for a region it doesn't know");

  const [whole, part] = seen.at(-1)!.flatMap((m) => (m.role === "tool" ? m.results : []));
  assert.match(whole.output, /^PNG picture, 4000 x 3000 pixels, shown smaller at \d+ x \d+ pixels\. Use a region to see part of it more sharply\.\n<untrusted_content source="m365__mail_read_image">/);
  assert.match(part.output, /^PNG picture, only the part at left 0, top 0: 200 x 100 pixels of /);
  const { width, height } = await sizeOf(part.images![0].data);
  assert.ok(width > 200 && Math.abs(width / height - 2) < 0.05, "the part is shown with all the pixels it has");

  assert.equal(approvals.length, 1, "opening a page now needs approval");
  assert.ok(!log.includes(whole.images![0].data.slice(0, 60)));
  assert.doesNotMatch(log, /passport|photo-1/);
});

test("a picture from mail that can't be opened says why", async () => {
  const { agent, channel, seen } = setup([call("m365__mail_read_image", { image_id: "a" }), say("ok")], [{ text: "TIFF picture, 1 KB.", images: [Buffer.from("II*\0 broken", "latin1")], isError: false }]);
  await agent.handle({ conversationId: "a", text: "look" }, channel);
  const [result] = seen.at(-1)!.flatMap((m) => (m.role === "tool" ? m.results : []));
  assert.match(result.output, /^A picture can't be shown\. /);
  assert.ok(!result.images);
});

// --- PDFs in mail ----------------------------------------------------------------------

const pdf = (bytes: Buffer): McpCallResult => ({ text: "PDF, 90 KB.", pdf: bytes, isError: false });
/** Call the tool for a PDF from mail, and return what the model gets for each call. */
async function readPdfs(calls: Array<Record<string, unknown>>, results: McpCallResult[]) {
  const { agent, channel, seen, approvals, asked } = setup([...calls.map((args) => call("m365__mail_read_pdf", args)), call("open_page"), say("It is a payslip")], results);
  await agent.handle({ conversationId: "a", text: "what does it say?" }, channel);
  return { outputs: seen.at(-1)!.flatMap((m) => (m.role === "tool" ? m.results : [])).slice(0, calls.length), approvals, asked };
}

test("a PDF from mail is read a part at a time, fetched once, and stays private", async () => {
  const file = scannedPdf(Array.from({ length: 500 }, (_, i) => ({ pictures: [], text: `alpha beta gamma delta ${i + 1}` })));
  const { outputs, approvals, asked } = await readPdfs([{ pdf_id: "slip" }, { pdf_id: "slip", offset: 11_900 }, { pdf_id: "slip", page: 300 }, { pdf_id: "slip", page: 501 }], [pdf(file)]);
  assert.match(outputs[0].output, /^PDF file, characters 0 to \d+ of \d+\. To read on, call m365__mail_read_pdf with offset \d+\.\n<untrusted_content source="m365__mail_read_pdf">\n\[page 1\]\nalpha beta gamma delta 1\n/);
  assert.match(outputs[1].output, /characters 11900 to /);
  assert.match(outputs[2].output, /<untrusted_content source="m365__mail_read_pdf">\n\[page 300\]\nalpha beta gamma delta 300\n/);
  assert.match(outputs[3].output, /There is no section "501" with text\. This file has: 1, 2, 3, .*\.\.\./);
  assert.deepEqual(asked, [["mail_read_pdf", { pdf_id: "slip" }]], "the server is asked once, without the app's own arguments");
  assert.equal(approvals.length, 1, "opening a page now needs approval");
  assert.doesNotMatch(log, /alpha|slip/);
});

test("another PDF from mail isn't mixed up with the last one", async () => {
  const [one, two] = ["first letter", "second letter"].map((text) => pdf(scannedPdf([{ pictures: [], text }])));
  const { outputs } = await readPdfs([{ pdf_id: "1" }, { pdf_id: "2" }], [one, two]);
  assert.match(outputs[0].output, /first letter/);
  assert.match(outputs[1].output, /second letter/);
});

test("a scanned page of a PDF from mail is shown as a picture, with zoom", async () => {
  const file = pdf(scannedPdf([{ pictures: [], text: "cover letter" }, { pictures: [scan] }]));
  const region = { left: 0, top: 0, width: 100, height: 50 };
  const { outputs, asked } = await readPdfs([{ pdf_id: "s" }, { pdf_id: "s", look_at_page: 2 }, { pdf_id: "s", look_at_page: 2, region }], [file, file, file]);
  assert.match(outputs[0].output, /No text on 1 of 2 pages \(blank or scanned\): 2\. They can be shown as pictures instead\.\n[^]*cover letter/);
  assert.equal(outputs[1].output, "PDF page 2 of 2, 400 x 600 pixels.");
  assert.deepEqual(await sizeOf(outputs[1].images![0].data), { width: 400, height: 600 });
  assert.match(outputs[2].output, /only the part at left 0, top 0: 100 x 50 pixels/);
  assert.ok(asked.every(([, args]) => Object.keys(args).join() === "pdf_id"));
});

test("a PDF from mail that can't be read says why", async () => {
  const { outputs } = await readPdfs(
    [{ pdf_id: "1" }, { pdf_id: "2" }, { pdf_id: "3" }, { pdf_id: "4", region: { left: 0, top: 0, width: 9, height: 9 } }, { pdf_id: "5", look_at_page: 7 }],
    [pdf(scannedPdf([{ pictures: [scan] }])), pdf(Buffer.from("%PDF-1.7 broken")), { text: "Error: That isn't a PDF.", isError: true }, pdf(scannedPdf([{ pictures: [scan] }]))],
  );
  assert.ok(outputs.every((o) => o.isError && !o.images));
  assert.match(outputs[0].output, /probably a scan\. Its pages \(1 to 1\) can be shown as pictures instead/);
  assert.match(outputs[1].output, /damaged or not a real PDF/);
  assert.match(outputs[2].output, /<untrusted_content source="m365__mail_read_pdf">\nError: That isn't a PDF\./);
  assert.match(outputs[3].output, /region only works together with look_at_page/);
  assert.match(outputs[4].output, /has no page 7: its pages are 1 to 1/);
});
