// Консольная версия агента. Запуск: npm start   (или: npm start -- "вопрос")
import "./env.ts";
import Anthropic from "@anthropic-ai/sdk";
import readline from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { runTurn, type AgentEvent } from "./agent.ts";

const client = new Anthropic();
let history: Anthropic.Beta.BetaMessageParam[] = [];

const print = (e: AgentEvent) => {
  if (e.type === "status") stdout.write(`\n  · ${e.text}\n`);
  else if (e.type === "text") stdout.write(e.delta);
  else stdout.write("\n\n");
};

async function ask(q: string) {
  try {
    history = await runTurn(client, history, q, print);
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) stdout.write("Нет доступа к Claude API: выполните `ant auth login` или задайте ANTHROPIC_API_KEY.\n");
    else if (e instanceof Anthropic.RateLimitError) stdout.write("Превышен лимит запросов, попробуйте позже.\n");
    else if (e instanceof Anthropic.APIError) stdout.write(`Ошибка API ${e.status}: ${e.message}\n`);
    else stdout.write(`Ошибка: ${(e as Error).message}\n`);
  }
}

const once = process.argv.slice(2).join(" ").trim();
if (once) {
  await ask(once);
} else {
  stdout.write("Ассистент: Amap · отзывы · Alipay · WeChat Pay. Пустая строка — выход, /new — новый диалог.\n\n");
  const rl = readline.createInterface({ input: stdin, output: stdout });
  while (true) {
    const q = (await rl.question("> ")).trim();
    if (!q || q === "выход" || q === "exit") break;
    if (q === "/new") { history = []; stdout.write("Новый диалог.\n"); continue; }
    await ask(q);
  }
  rl.close();
}
