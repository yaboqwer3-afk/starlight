// Trip.com (携程) не даёт публичного API для частных лиц (только партнёрская программа),
// поэтому агент ищет информацию на страницах trip.com / ctrip.com через серверные
// инструменты Claude web_search и web_fetch, ограниченные этими доменами.
import type Anthropic from "@anthropic-ai/sdk";

const DOMAINS = ["trip.com", "ctrip.com"];

export const tripcomTools: Anthropic.Beta.BetaToolUnion[] = [
  { type: "web_search_20260318", name: "web_search", max_uses: 5, allowed_domains: DOMAINS },
  { type: "web_fetch_20260318", name: "web_fetch", max_uses: 5, allowed_domains: DOMAINS },
];
