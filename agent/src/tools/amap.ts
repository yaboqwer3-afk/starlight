// Инструменты Amap (高德地图) через официальный Web Service API.
// Ключ: https://console.amap.com/dev/key/app (тип «Web服务»), переменная AMAP_KEY.
import { betaZodTool } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";

const BASE = "https://restapi.amap.com";

async function amap(path: string, params: Record<string, string | undefined>): Promise<any> {
  const key = process.env.AMAP_KEY;
  if (!key) throw new Error("AMAP_KEY не задан в .env — получите ключ «Web服务» в console.amap.com");
  const url = new URL(path, BASE);
  url.searchParams.set("key", key);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") url.searchParams.set(k, v);
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Amap HTTP ${res.status}`);
  const data: any = await res.json();
  // v3 API: status "1" = успех; v4: errcode 0; v5: status "1"
  if (data.status === "0" || (data.errcode !== undefined && data.errcode !== 0)) {
    throw new Error(`Amap: ${data.info ?? data.errmsg ?? "ошибка"} (${data.infocode ?? data.errcode})`);
  }
  return data;
}

const LNGLAT = /^\s*-?\d+(\.\d+)?\s*,\s*-?\d+(\.\d+)?\s*$/;

/** Адрес или "lng,lat" -> { location, adcode, formatted } */
async function geocode(address: string, city?: string) {
  if (LNGLAT.test(address)) return { location: address.replace(/\s/g, ""), adcode: undefined, formatted: address };
  const data = await amap("/v3/geocode/geo", { address, city });
  const g = data.geocodes?.[0];
  if (!g) throw new Error(`Адрес не найден: ${address}`);
  return { location: g.location as string, adcode: g.adcode as string, formatted: g.formatted_address as string, city: g.city };
}

const json = (v: unknown) => JSON.stringify(v, null, 1);

export const amapGeocode = betaZodTool({
  eager_input_streaming: true,
  name: "amap_geocode",
  description:
    "Amap: преобразовать адрес или название места в координаты (lng,lat), adcode и полный адрес. " +
    "Пишите адрес по-китайски, если знаете (например 北京市朝阳区阜通东大街6号).",
  inputSchema: z.object({
    address: z.string().describe("Адрес или название места"),
    city: z.string().optional().describe("Город для уточнения, например 上海 или Shanghai"),
  }),
  run: async ({ address, city }) => json(await geocode(address, city)),
});

export const amapSearchPoi = betaZodTool({
  eager_input_streaming: true,
  name: "amap_search_poi",
  description:
    "Amap: поиск мест (рестораны, отели, музеи, станции метро и т.д.) по ключевому слову в городе " +
    "или рядом с точкой. Возвращает название, адрес, координаты, телефон, рейтинг Amap, средний чек, теги и до 3 фото.",
  inputSchema: z.object({
    keywords: z.string().describe("Что искать, лучше по-китайски: 火锅, 咖啡, 酒店, 地铁站"),
    city: z.string().optional().describe("Город, например 成都"),
    near: z.string().optional().describe("Искать рядом с этим адресом или 'lng,lat' (радиус radius_m)"),
    radius_m: z.number().int().min(100).max(50000).optional(),
    limit: z.number().int().min(1).max(25).optional(),
  }),
  run: async ({ keywords, city, near, radius_m, limit }) => {
    const common = { page_size: String(limit ?? 10), show_fields: "business,photos" };
    const data = near
      ? await amap("/v5/place/around", {
          keywords,
          location: (await geocode(near, city)).location,
          radius: String(radius_m ?? 3000),
          ...common,
        })
      : await amap("/v5/place/text", { keywords, region: city, city_limit: city ? "true" : undefined, ...common });
    return json(
      (data.pois ?? []).map((p: any) => ({
        name: p.name,
        type: p.type,
        address: [p.cityname, p.adname, p.address].filter(Boolean).join(" "),
        location: p.location,
        distance_m: p.distance,
        tel: p.business?.tel,
        rating: p.business?.rating,
        avg_cost_cny: p.business?.cost,
        open_hours: p.business?.opentime_today,
        tags: p.business?.tag || p.business?.keytag,
        photos: (p.photos ?? []).slice(0, 3).map((ph: any) => ph.url).filter(Boolean),
      })),
    );
  },
});

export const amapWeather = betaZodTool({
  eager_input_streaming: true,
  name: "amap_weather",
  description: "Amap: текущая погода и прогноз на 3–4 дня для города Китая.",
  inputSchema: z.object({
    city: z.string().describe("Город, например 杭州 или Hangzhou"),
    forecast: z.boolean().optional().describe("true — прогноз на несколько дней, false — сейчас"),
  }),
  run: async ({ city, forecast }) => {
    const { adcode } = await geocode(city);
    const data = await amap("/v3/weather/weatherInfo", { city: adcode, extensions: forecast ? "all" : "base" });
    return json(forecast ? data.forecasts : data.lives);
  },
});

export const amapRoute = betaZodTool({
  eager_input_streaming: true,
  name: "amap_route",
  description:
    "Amap: построить маршрут между двумя точками (адрес или 'lng,lat'): пешком, на машине, " +
    "на велосипеде или общественным транспортом. Возвращает расстояние, время, шаги, а для транспорта — линии метро/автобусов и стоимость.",
  inputSchema: z.object({
    origin: z.string(),
    destination: z.string(),
    mode: z.enum(["walking", "driving", "bicycling", "transit"]),
    city: z.string().optional().describe("Город (обязателен для transit и помогает геокодингу)"),
  }),
  run: async ({ origin, destination, mode, city }) => {
    const [o, d] = await Promise.all([geocode(origin, city), geocode(destination, city)]);
    const od = { origin: o.location, destination: d.location };
    const fmtSteps = (steps: any[] = []) => steps.slice(0, 25).map((s) => s.instruction);
    let result: unknown;
    if (mode === "walking") {
      const p = (await amap("/v3/direction/walking", od)).route?.paths?.[0];
      result = p && { distance_m: p.distance, duration_s: p.duration, steps: fmtSteps(p.steps) };
    } else if (mode === "driving") {
      const r = (await amap("/v3/direction/driving", { ...od, extensions: "base" })).route;
      const p = r?.paths?.[0];
      result = p && { distance_m: p.distance, duration_s: p.duration, tolls_cny: p.tolls, taxi_cost_cny: r.taxi_cost, steps: fmtSteps(p.steps) };
    } else if (mode === "bicycling") {
      const p = (await amap("/v4/direction/bicycling", od)).data?.paths?.[0];
      result = p && { distance_m: p.distance, duration_s: p.duration, steps: fmtSteps(p.steps) };
    } else {
      const cityName = city ?? (o as any).city;
      if (!cityName) throw new Error("Для transit укажите city");
      const r = (await amap("/v3/direction/transit/integrated", { ...od, city: cityName, cityd: (d as any).city })).route;
      result = (r?.transits ?? []).slice(0, 3).map((t: any) => ({
        cost_cny: t.cost,
        duration_s: t.duration,
        walking_m: t.walking_distance,
        legs: (t.segments ?? []).flatMap((s: any) =>
          (s.bus?.buslines ?? []).slice(0, 1).map((b: any) => `${b.name}: ${b.departure_stop?.name} → ${b.arrival_stop?.name}`)
            .concat(s.railway?.name ? [`${s.railway.name}: ${s.railway.departure_stop?.name} → ${s.railway.arrival_stop?.name}`] : []),
        ),
      }));
    }
    if (!result || (Array.isArray(result) && result.length === 0)) return "Маршрут не найден";
    return json({ from: o.formatted, to: d.formatted, mode, result });
  },
});

export const amapTools = [amapGeocode, amapSearchPoi, amapWeather, amapRoute];
