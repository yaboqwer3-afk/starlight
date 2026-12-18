// Отзывы, рейтинги и цены: у Trip.com, Dianping, Meituan, Xiaohongshu нет открытого API
// для частных лиц, поэтому агент ищет и читает их публичные страницы через серверные
// инструменты Claude web_search и web_fetch, ограниченные этими доменами.
import type Anthropic from "@anthropic-ai/sdk";

const DOMAINS = [
  "trip.com",
  "ctrip.com",
  "dianping.com",
  "meituan.com",
  "xiaohongshu.com",
  "mafengwo.cn",
  "tripadvisor.com",
];

export const webTools: Anthropic.Beta.BetaToolUnion[] = [
  { type: "web_search_20260318", name: "web_search", max_uses: 6, allowed_domains: DOMAINS },
  { type: "web_fetch_20260318", name: "web_fetch", max_uses: 6, allowed_domains: DOMAINS },
];
