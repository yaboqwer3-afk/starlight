// Сервер для телефона: отдаёт мобильное веб-приложение (public/) и API чата.
// Запуск: npm run server  → откройте http://<адрес>:3000 на телефоне.
import "./env.ts";
import Anthropic from "@anthropic-ai/sdk";
import http from "node:http";
import { readFile, writeFile, mkdir, unlink } from "node:fs/promises";
import { randomBytes, timingSafeEqual, createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runTurn } from "./agent.ts";
import { DATA_DIR, loadAll } from "./tools/statements.ts";

const PORT = Number(process.env.PORT ?? 3000);
const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../public");

// Пароль защищает ваш ключ Claude API от чужих людей, если сервер доступен из интернета.
let PASSWORD = process.env.APP_PASSWORD ?? "";
if (!PASSWORD) {
  PASSWORD = randomBytes(6).toString("base64url");
  console.warn(`APP_PASSWORD не задан. Временный пароль: ${PASSWORD}`);
}
const sha = (s: string) => createHash("sha256").update(s).digest();
const authorized = (req: http.IncomingMessage) => {
  const got = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
  return timingSafeEqual(sha(got), sha(PASSWORD));
};

const client = new Anthropic();

// Диалоги хранятся в памяти сервера (после перезапуска начинаются заново).
interface Conversation { history: Anthropic.Beta.BetaMessageParam[]; updated: number; busy: boolean }
const conversations = new Map<string, Conversation>();
setInterval(() => {
  const cutoff = Date.now() - 12 * 3600_000;
  for (const [id, c] of conversations) if (c.updated < cutoff && !c.busy) conversations.delete(id);
}, 600_000).unref();

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json",
};

async function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error("Слишком большой файл"), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function sendJson(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

const ImageTypes = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

async function handleChat(req: http.IncomingMessage, res: http.ServerResponse) {
  const body = JSON.parse((await readBody(req, 25 * 1024 * 1024)).toString("utf8"));
  const id = String(body.conversationId ?? "").slice(0, 64);
  const text = String(body.text ?? "").slice(0, 8000);
  const images = (Array.isArray(body.images) ? body.images : []).slice(0, 5);
  if (!id || (!text && !images.length)) return sendJson(res, 400, { error: "Пустое сообщение" });

  const conv = conversations.get(id) ?? { history: [], updated: Date.now(), busy: false };
  conversations.set(id, conv);
  if (conv.busy) return sendJson(res, 409, { error: "Предыдущий ответ ещё не готов" });

  const content: Anthropic.Beta.BetaContentBlockParam[] = [];
  for (const img of images) {
    if (!ImageTypes.has(img.media_type) || typeof img.data !== "string") continue;
    content.push({ type: "image", source: { type: "base64", media_type: img.media_type, data: img.data } });
  }
  let prompt = text || "Что на этом фото? Объясни и переведи, если есть текст.";
  const loc = body.location;
  if (loc && Number.isFinite(loc.lng) && Number.isFinite(loc.lat)) {
    prompt = `[Моё текущее местоположение, координаты Amap (GCJ-02): ${Number(loc.lng).toFixed(6)},${Number(loc.lat).toFixed(6)}]\n${prompt}`;
  }
  content.push({ type: "text", text: prompt });

  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  const send = (data: unknown) => res.write(`data: ${JSON.stringify(data)}\n\n`);
  const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
  const abort = new AbortController();
  res.on("close", () => { if (!res.writableEnded) abort.abort(); });

  conv.busy = true;
  try {
    conv.history = await runTurn(client, conv.history, content, send, abort.signal);
  } catch (e) {
    let msg = (e as Error).message;
    if (e instanceof Anthropic.AuthenticationError) msg = "Сервер не может войти в Claude API: проверьте ANTHROPIC_API_KEY.";
    else if (e instanceof Anthropic.RateLimitError) msg = "Слишком много запросов к Claude API, попробуйте через минуту.";
    else if (e instanceof Anthropic.APIError) msg = `Ошибка Claude API ${e.status}: ${e.message}`;
    if (!abort.signal.aborted) send({ type: "error", text: msg });
    console.error(e);
  } finally {
    conv.busy = false;
    conv.updated = Date.now();
    clearInterval(ping);
    res.end();
  }
}

async function handleUpload(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
  const name = path.basename(url.searchParams.get("name") ?? "").replace(/[\\/:*?"<>|]/g, "_");
  if (!/\.(csv|xlsx)$/i.test(name)) return sendJson(res, 400, { error: "Нужен файл выписки .csv или .xlsx" });
  const buf = await readBody(req, 20 * 1024 * 1024);
  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(path.join(DATA_DIR, name), buf);
  const { files } = await loadAll();
  const f = files.find((x) => x.file === name);
  if (!f?.count) {
    await unlink(path.join(DATA_DIR, name)).catch(() => {});
    return sendJson(res, 422, { error: "В файле не найдено операций. Это точно выписка Alipay/WeChat Pay?" });
  }
  sendJson(res, 200, { file: name, source: f.source, count: f.count });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  try {
    if (url.pathname.startsWith("/api/")) {
      if (req.method !== "POST") return sendJson(res, 405, { error: "POST only" });
      if (!authorized(req)) return sendJson(res, 401, { error: "Неверный пароль" });
      if (url.pathname === "/api/login") return sendJson(res, 200, { ok: true });
      if (url.pathname === "/api/chat") return await handleChat(req, res);
      if (url.pathname === "/api/upload") return await handleUpload(req, res, url);
      if (url.pathname === "/api/reset") {
        const { conversationId } = JSON.parse((await readBody(req, 10_000)).toString() || "{}");
        conversations.delete(String(conversationId));
        return sendJson(res, 200, { ok: true });
      }
      return sendJson(res, 404, { error: "Not found" });
    }
    // статика
    const rel = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname).replace(/^\/+/, "");
    const file = path.resolve(PUBLIC_DIR, rel);
    if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end(); }
    const data = await readFile(file).catch(() => null);
    if (!data) { res.writeHead(404); return res.end("Not found"); }
    res.writeHead(200, { "content-type": MIME[path.extname(file)] ?? "application/octet-stream", "cache-control": "no-cache" });
    res.end(data);
  } catch (e) {
    const status = (e as any).status ?? 500;
    console.error(e);
    if (!res.headersSent) sendJson(res, status, { error: (e as Error).message });
    else res.end();
  }
});

server.listen(PORT, "0.0.0.0", () => console.log(`Откройте на телефоне: http://<адрес-компьютера>:${PORT}  (локально: http://localhost:${PORT})`));
