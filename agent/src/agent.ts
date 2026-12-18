// Ядро агента: системный промпт, инструменты и цикл вызовов Claude.
// Используется и консольной версией (index.ts), и сервером для телефона (server.ts).
import Anthropic from "@anthropic-ai/sdk";
import { amapTools } from "./tools/amap.ts";
import { statementTools } from "./tools/statements.ts";
import { webTools } from "./tools/web.ts";

export const MODEL = process.env.CLAUDE_MODEL ?? "claude-opus-5-5";

export const SYSTEM = `Ты — личный ассистент для поездок и жизни в Китае. Пользователь пишет с телефона. Отвечай на языке пользователя (по умолчанию — по-русски).

Инструменты:
- Amap (高德地图): amap_search_poi, amap_geocode, amap_weather, amap_route — места с рейтингом, средним чеком, фото, часами работы; маршруты и погода. Ключевые слова переводи на китайский (火锅, 咖啡, 酒店, 地铁站).
- Отзывы и рейтинги: web_search и web_fetch по сайтам Trip.com, Ctrip, Dianping (大众点评), Meituan, Xiaohongshu (小红书), Mafengwo, Tripadvisor. Ищи на китайском и английском (например «成都 春熙路 火锅 推荐», «site reviews»).
- Alipay и WeChat Pay: statements_files, statements_query, statements_summary — траты из выписок, которые пользователь загрузил.
- Если в сообщении есть «[Моё текущее местоположение…]», используй эти координаты для «рядом со мной» (параметр near в amap_search_poi, origin в amap_route).
- Пользователь может прислать фото (меню, вывеска, блюдо, билет, указатель): прочитай, переведи и объясни.

Когда подбираешь места (еда, отели, достопримечательности):
1. Найди кандидатов в Amap, затем проверь отзывы на сайтах выше.
2. Сравни по рейтингу, количеству отзывов, цене, расстоянию. Не выдумывай цифры: пиши только то, что вернули инструменты, и указывай источник (Amap, Trip.com, Dianping…).
3. Кратко перескажи, что хвалят и на что жалуются в отзывах.
4. Дай 3–5 вариантов в формате карточек:
   ### 1. Русское название · 中文名
   ⭐ 4.7 (Amap) · ~120 ¥/чел. · 650 м
   Что хвалят / минусы — 1–2 строки.
   ![фото](url фото из результата инструмента — не больше одного на место, только реальные URL)
   📍 [Открыть в Amap](https://uri.amap.com/marker?position=LNG,LAT&name=中文名&callnative=1) · [Маршрут](https://uri.amap.com/navigation?to=LNG,LAT,中文名&mode=walk&callnative=1)
   Подставляй координаты из Amap (mode: walk, car или bus). Китайское название нужно, чтобы показать таксисту.
5. В конце — короткая рекомендация, что выбрать и почему.

Ничего не покупай и не бронируй — только находи информацию и давай ссылки (например на страницу отеля на Trip.com). Цены на сайтах меняются: называй их ориентировочными.
Пиши компактно — ответ читают на экране телефона.`;

export const tools = [...amapTools, ...statementTools, ...webTools];

export type AgentEvent =
  | { type: "status"; text: string }
  | { type: "text"; delta: string }
  | { type: "done"; stop_reason: string | null };

const STATUS: Record<string, (input: any) => string> = {
  amap_search_poi: (i) => `Amap: ищу «${i.keywords}»${i.city ? ` в ${i.city}` : ""}`,
  amap_geocode: (i) => `Amap: адрес «${i.address}»`,
  amap_weather: (i) => `Amap: погода, ${i.city}`,
  amap_route: (i) => `Amap: маршрут ${i.origin} → ${i.destination}`,
  web_search: (i) => `Ищу отзывы: ${i.query ?? ""}`,
  web_fetch: (i) => `Читаю страницу ${i.url ?? ""}`,
  statements_files: () => "Смотрю выписки",
  statements_query: () => "Ищу операции в выписках",
  statements_summary: () => "Считаю траты",
};

/**
 * Один ход диалога: отправляет историю + новое сообщение, выполняет инструменты,
 * стримит события через onEvent и возвращает обновлённую историю.
 */
export async function runTurn(
  client: Anthropic,
  history: Anthropic.Beta.BetaMessageParam[],
  userContent: string | Anthropic.Beta.BetaContentBlockParam[],
  onEvent: (e: AgentEvent) => void,
  signal?: AbortSignal,
): Promise<Anthropic.Beta.BetaMessageParam[]> {
  const runner = client.beta.messages.toolRunner(
    {
      model: MODEL,
      max_tokens: 32000,
      max_iterations: 20,
      stream: true,
      system: SYSTEM,
      output_config: { effort: "medium" },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default", // при отказе по политике безопасности ответ продолжит резервная модель
      tools,
      messages: [...history, { role: "user", content: userContent }],
    },
    { signal },
  );

  let last: Anthropic.Beta.BetaMessage | undefined;
  let wroteText = false; // в текущем шаге цикла
  let anyText = false; // за весь ход
  for await (const stream of runner) {
    stream.on("contentBlock", (block) => {
      if (block.type === "tool_use" || block.type === "server_tool_use") {
        onEvent({ type: "status", text: STATUS[block.name]?.(block.input) ?? block.name });
      }
    });
    stream.on("text", (delta) => {
      // разделяем текст разных шагов цикла пустой строкой
      if (!wroteText && anyText) onEvent({ type: "text", delta: "\n\n" });
      wroteText = anyText = true;
      onEvent({ type: "text", delta });
    });
    last = await stream.finalMessage();
    wroteText = false;
  }
  if (!last) throw new Error("Модель не ответила");
  if (last.stop_reason === "refusal") onEvent({ type: "text", delta: "\n\n_Запрос отклонён моделью._" });
  if (last.stop_reason === "max_tokens") onEvent({ type: "text", delta: "\n\n_(ответ обрезан по лимиту)_" });
  onEvent({ type: "done", stop_reason: last.stop_reason });

  const next = [...runner.params.messages];
  if (next.at(-1)?.role !== "assistant") next.push({ role: "assistant", content: last.content });
  return next;
}
