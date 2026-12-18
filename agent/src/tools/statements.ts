// Выписки Alipay (支付宝) и WeChat Pay (微信支付).
// У этих сервисов нет публичного API для личных данных, поэтому агент читает
// официальные выгрузки счетов, которые пользователь сам скачивает из приложений
// и кладёт в папку data/ (см. README). Данные никуда не отправляются, кроме модели.
import { betaZodTool } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import ExcelJS from "exceljs";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

export type Source = "alipay" | "wechat";
export interface Txn {
  source: Source;
  time: string; // "YYYY-MM-DD HH:mm:ss"
  category: string; // 交易分类 (Alipay) / 交易类型 (WeChat)
  counterparty: string;
  item: string;
  direction: "expense" | "income" | "neutral";
  amount: number; // CNY, всегда положительное
  method: string;
  status: string;
  file: string;
}

export const DATA_DIR = path.resolve(process.env.DATA_DIR ?? "data");

// Колонки разных версий выгрузок -> поле Txn
const COLUMNS: Record<string, keyof Txn | "dir"> = {
  交易时间: "time", 交易创建时间: "time", 付款时间: "time",
  交易分类: "category", 交易类型: "category", 类型: "category",
  交易对方: "counterparty",
  商品说明: "item", 商品名称: "item", 商品: "item",
  "收/支": "dir",
  金额: "amount", "金额（元）": "amount", "金额(元)": "amount",
  "收/付款方式": "method", 支付方式: "method",
  交易状态: "status", 当前状态: "status",
};

/** Простой CSV-парсер (RFC 4180: кавычки, запятые и переносы внутри кавычек). */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

/** Alipay отдаёт CSV в GBK, WeChat — в UTF-8 с BOM. */
function decode(buf: Buffer): string {
  const utf8 = new TextDecoder("utf-8").decode(buf);
  if (!utf8.includes("\uFFFD")) return utf8.replace(/^\uFEFF/, "");
  return new TextDecoder("gb18030").decode(buf);
}

async function readRows(file: string): Promise<string[][]> {
  if (/\.xlsx$/i.test(file)) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(file);
    const ws = wb.worksheets[0];
    const rows: string[][] = [];
    ws?.eachRow({ includeEmpty: false }, (r) => {
      const vals = (r.values as unknown[]).slice(1);
      rows.push(vals.map((v) => (v instanceof Date ? v.toISOString().replace("T", " ").slice(0, 19) : String(v ?? ""))));
    });
    return rows;
  }
  return parseCsv(decode(await readFile(file)));
}

function toTxns(rows: string[][], file: string): Txn[] {
  const clean = (s: string | undefined) => (s ?? "").replace(/\t/g, "").trim();
  const headerIdx = rows.findIndex((r) => r.map(clean).includes("交易时间") || r.map(clean).includes("交易创建时间"));
  if (headerIdx < 0) return [];
  const header = rows[headerIdx].map(clean);
  const name = path.basename(file);
  const source: Source =
    /微信|wechat|weixin/i.test(name) || header.includes("当前状态") ? "wechat" : "alipay";
  const idx = (field: string) => header.findIndex((h) => COLUMNS[h] === field);
  const col = Object.fromEntries(["time", "category", "counterparty", "item", "dir", "amount", "method", "status"].map((f) => [f, idx(f)]));
  const out: Txn[] = [];
  for (const r of rows.slice(headerIdx + 1)) {
    const get = (f: string) => (col[f] >= 0 ? clean(r[col[f]]) : "");
    const time = get("time");
    if (!/^\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(time)) continue; // хвостовые строки-итоги
    const amount = Number(get("amount").replace(/[¥￥,\s]/g, ""));
    if (!Number.isFinite(amount)) continue;
    const dir = get("dir");
    out.push({
      source,
      time: time.replace(/\//g, "-"),
      category: get("category"),
      counterparty: get("counterparty"),
      item: get("item"),
      direction: dir === "支出" ? "expense" : dir === "收入" ? "income" : "neutral",
      amount: Math.abs(amount),
      method: get("method"),
      status: get("status"),
      file: name,
    });
  }
  return out;
}

let cache: { key: string; txns: Txn[]; files: { file: string; source?: Source; count: number }[] } | null = null;

export async function loadAll(): Promise<NonNullable<typeof cache>> {
  let names: string[] = [];
  try {
    names = (await readdir(DATA_DIR)).filter((n) => /\.(csv|xlsx)$/i.test(n) && !n.startsWith("~$"));
  } catch {
    /* папки нет */
  }
  const stats = await Promise.all(names.map(async (n) => `${n}:${(await stat(path.join(DATA_DIR, n))).mtimeMs}`));
  const key = stats.sort().join("|");
  if (cache?.key === key) return cache;
  const txns: Txn[] = [];
  const files: NonNullable<typeof cache>["files"] = [];
  for (const n of names) {
    try {
      const t = toTxns(await readRows(path.join(DATA_DIR, n)), n);
      txns.push(...t);
      files.push({ file: n, source: t[0]?.source, count: t.length });
    } catch (e) {
      files.push({ file: n, count: 0 });
      console.error(`Не удалось прочитать ${n}: ${(e as Error).message}`);
    }
  }
  txns.sort((a, b) => b.time.localeCompare(a.time));
  cache = { key, txns, files };
  return cache;
}

const Filters = z.object({
  source: z.enum(["alipay", "wechat", "all"]).optional(),
  direction: z.enum(["expense", "income", "neutral", "all"]).optional().describe("expense = 支出, income = 收入"),
  date_from: z.string().optional().describe("YYYY-MM-DD включительно"),
  date_to: z.string().optional().describe("YYYY-MM-DD включительно"),
  keyword: z.string().optional().describe("Поиск по контрагенту, товару, категории (на китайском или как в выписке)"),
  min_amount: z.number().optional(),
  max_amount: z.number().optional(),
  include_failed: z.boolean().optional().describe("Включать закрытые/отменённые/возвращённые операции"),
});
type FilterArgs = z.infer<typeof Filters>;

const FAILED = /关闭|失败|撤销|已全额退款|对方已退还/;

function applyFilters(txns: Txn[], f: FilterArgs): Txn[] {
  const kw = f.keyword?.toLowerCase();
  return txns.filter(
    (t) =>
      (!f.source || f.source === "all" || t.source === f.source) &&
      (!f.direction || f.direction === "all" || t.direction === f.direction) &&
      (!f.date_from || t.time.slice(0, 10) >= f.date_from) &&
      (!f.date_to || t.time.slice(0, 10) <= f.date_to) &&
      (f.min_amount === undefined || t.amount >= f.min_amount) &&
      (f.max_amount === undefined || t.amount <= f.max_amount) &&
      (f.include_failed || !FAILED.test(t.status)) &&
      (!kw || `${t.counterparty} ${t.item} ${t.category} ${t.method}`.toLowerCase().includes(kw)),
  );
}

const round = (n: number) => Math.round(n * 100) / 100;
function totals(txns: Txn[]) {
  const s = { expense: 0, income: 0, count: txns.length };
  for (const t of txns) if (t.direction === "expense") s.expense += t.amount; else if (t.direction === "income") s.income += t.amount;
  return { count: s.count, expense_cny: round(s.expense), income_cny: round(s.income) };
}

const NO_DATA =
  `Выписок не найдено в ${DATA_DIR}. Попросите пользователя выгрузить счёт: ` +
  "Alipay: 我的 → 账单 → ··· → 开具交易流水证明 → 用于个人对账; WeChat: 我 → 服务 → 钱包 → 账单 → 常见问题 → 下载账单 → 用于个人对账. " +
  "Файл придёт на почту (архив с паролем); распакованный CSV/XLSX нужно положить в папку data/.";

export const statementsFiles = betaZodTool({
  eager_input_streaming: true,
  name: "statements_files",
  description: "Показать, какие выписки Alipay/WeChat Pay загружены из папки data/, сколько в них операций и за какой период.",
  inputSchema: z.object({}),
  run: async () => {
    const { files, txns } = await loadAll();
    if (!files.length) return NO_DATA;
    return JSON.stringify({
      data_dir: DATA_DIR,
      files,
      period: txns.length ? { from: txns.at(-1)!.time, to: txns[0].time } : null,
    });
  },
});

export const statementsQuery = betaZodTool({
  eager_input_streaming: true,
  name: "statements_query",
  description:
    "Найти операции в выписках Alipay и WeChat Pay по фильтрам (источник, даты, сумма, ключевое слово). " +
    "Возвращает итоги по всем найденным и список последних операций (до limit).",
  inputSchema: Filters.extend({ limit: z.number().int().min(1).max(200).optional() }),
  run: async (args) => {
    const { txns } = await loadAll();
    if (!txns.length) return NO_DATA;
    const found = applyFilters(txns, args);
    return JSON.stringify({
      totals: totals(found),
      transactions: found.slice(0, args.limit ?? 30).map(({ file, ...t }) => t),
    });
  },
});

export const statementsSummary = betaZodTool({
  eager_input_streaming: true,
  name: "statements_summary",
  description:
    "Сводка по выпискам Alipay/WeChat Pay: сгруппировать суммы по категории, контрагенту, месяцу, дню, источнику или способу оплаты. " +
    "Удобно для вопросов «на что я больше всего трачу», «сколько потратил в октябре».",
  inputSchema: Filters.extend({
    group_by: z.enum(["category", "counterparty", "month", "day", "source", "method"]),
    top: z.number().int().min(1).max(100).optional(),
  }),
  run: async (args) => {
    const { txns } = await loadAll();
    if (!txns.length) return NO_DATA;
    const found = applyFilters(txns, { direction: "expense", ...args });
    const groups = new Map<string, Txn[]>();
    for (const t of found) {
      const k =
        args.group_by === "month" ? t.time.slice(0, 7)
        : args.group_by === "day" ? t.time.slice(0, 10)
        : (t[args.group_by] as string) || "(пусто)";
      groups.set(k, [...(groups.get(k) ?? []), t]);
    }
    const rows = [...groups].map(([key, g]) => ({ key, ...totals(g) }));
    const byTime = args.group_by === "month" || args.group_by === "day";
    rows.sort((a, b) => (byTime ? a.key.localeCompare(b.key) : b.expense_cny + b.income_cny - (a.expense_cny + a.income_cny)));
    return JSON.stringify({ totals: totals(found), groups: rows.slice(0, args.top ?? 20) });
  },
});

export const statementTools = [statementsFiles, statementsQuery, statementsSummary];
