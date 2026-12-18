// Тревел-ассистент по Китаю: Amap + Trip.com + выписки Alipay / WeChat Pay.
// Запуск: npm start   (или: npm start -- "вопрос" для одного вопроса)
import "./env.ts";
import Anthropic from "@anthropic-ai/sdk";
import readline from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { amapTools } from "./tools/amap.ts";
import { statementTools } from "./tools/statements.ts";
import { tripcomTools } from "./tools/tripcom.ts";

const MODEL = process.env.CLAUDE_MODEL ?? "claude-opus-5-5";

const SYSTEM = `Ты — личный ассистент для поездок и жизни в Китае. Отвечай на языке пользователя (по умолчанию — по-русски).

Источники и инструменты:
- Amap (高德地图): amap_geocode, amap_search_poi, amap_weather, amap_route — места, адреса, погода, маршруты. Ключевые слова для поиска лучше переводить на китайский (火锅, 酒店, 地铁站), а в ответе давать и русское, и китайское название, чтобы его можно было показать таксисту.
- Trip.com: web_search и web_fetch, ограниченные доменами trip.com и ctrip.com — отели, авиа- и ж/д билеты, достопримечательности, отзывы. Цены на сайте меняются; называй их ориентировочными и давай ссылку на страницу.
- Alipay и WeChat Pay: statements_files, statements_query, statements_summary — операции из выписок, которые пользователь сам выгрузил в папку data/. Суммы в юанях (CNY). Если выписок нет, объясни, как их выгрузить.

Доступа к перепискам WeChat, к аккаунтам и к оплате у тебя нет: ничего не покупай и не бронируй, только находи информацию и давай ссылки.
Отвечай коротко и по делу; для маршрутов указывай время, расстояние и стоимость, если они известны.`;

const client = new Anthropic();
const tools = [...amapTools, ...statementTools, ...tripcomTools];
let history: Anthropic.Beta.BetaMessageParam[] = [];

async function ask(question: string): Promise<void> {
  const runner = client.beta.messages.toolRunner({
    model: MODEL,
    max_tokens: 16000,
    max_iterations: 15,
    system: SYSTEM,
    output_config: { effort: "medium" },
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default", // если модель откажет по политике безопасности, запрос продолжит резервная модель
    tools,
    messages: [...history, { role: "user", content: question }],
  });

  let last: Anthropic.Beta.BetaMessage | undefined;
  for await (const message of runner) {
    last = message;
    for (const block of message.content) {
      if (block.type === "tool_use") stdout.write(`  · ${block.name} ${JSON.stringify(block.input)}\n`);
      else if (block.type === "server_tool_use") stdout.write(`  · ${block.name} ${JSON.stringify(block.input)}\n`);
    }
  }
  if (!last) return;

  const text = last.content
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
  if (last.stop_reason === "refusal") stdout.write("\nЗапрос отклонён моделью.\n");
  else if (last.stop_reason === "max_tokens") stdout.write(`\n${text}\n\n(ответ обрезан по лимиту токенов)\n`);
  else stdout.write(`\n${text}\n\n`);

  // Сохраняем всю историю (включая вызовы инструментов), чтобы продолжать диалог.
  history = [...runner.params.messages];
  if (history.at(-1)?.role !== "assistant") history.push({ role: "assistant", content: last.content });
}

async function main() {
  const once = process.argv.slice(2).join(" ").trim();
  if (once) return ask(once);

  stdout.write("Ассистент Amap · Trip.com · Alipay · WeChat Pay. Пустая строка или «выход» — завершить, «/new» — новый диалог.\n\n");
  const rl = readline.createInterface({ input: stdin, output: stdout });
  while (true) {
    const q = (await rl.question("> ")).trim();
    if (!q || q === "выход" || q === "exit") break;
    if (q === "/new") { history = []; stdout.write("Новый диалог.\n"); continue; }
    try {
      await ask(q);
    } catch (e) {
      if (e instanceof Anthropic.AuthenticationError) stdout.write("Нет доступа к Claude API: выполните `ant auth login` или задайте ANTHROPIC_API_KEY.\n");
      else if (e instanceof Anthropic.RateLimitError) stdout.write("Превышен лимит запросов, попробуйте позже.\n");
      else if (e instanceof Anthropic.APIError) stdout.write(`Ошибка API ${e.status}: ${e.message}\n`);
      else stdout.write(`Ошибка: ${(e as Error).message}\n`);
    }
  }
  rl.close();
}

main();
