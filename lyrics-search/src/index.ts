import { parseExportRequest, parseTrack } from "./lib/validate";
import { exportLyrics } from "./lyrics/export";
import { fetchLyrics, isSourceId, searchSources } from "./sources";
import { SOURCE_IDS, type SourceId } from "./types";

const MAX_BODY_BYTES = 4 * 1024 * 1024;

function json(data: unknown, status = 200): Response {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

function failure(message: string, status: number): Response {
  return json({ error: message }, status);
}

async function readJson(request: Request): Promise<unknown> {
  const length = Number(request.headers.get("content-length") ?? "0");
  if (length > MAX_BODY_BYTES) throw new Error("请求体过大");
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) throw new Error("请求体过大");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error("请求体不是有效的 JSON");
  }
}

async function handleApi(request: Request, url: URL): Promise<Response> {
  if (url.pathname === "/api/health" && request.method === "GET") {
    return json({ ok: true, sources: SOURCE_IDS });
  }

  if (url.pathname === "/api/search" && request.method === "GET") {
    const keyword = (url.searchParams.get("q") ?? "").trim();
    if (keyword.length === 0 || keyword.length > 100) return failure("请输入 1-100 个字符的关键词", 400);

    const rawSource = url.searchParams.get("source") ?? "all";
    const sources: SourceId[] = rawSource === "all" ? [...SOURCE_IDS] : isSourceId(rawSource) ? [rawSource] : [];
    if (sources.length === 0) return failure("无效的歌词来源", 400);

    const pageParam = Number(url.searchParams.get("page") ?? "1");
    const page = Number.isInteger(pageParam) && pageParam >= 1 && pageParam <= 20 ? pageParam : 1;
    const outcome = await searchSources(keyword, sources, page);
    return json({ ...outcome, keyword, page, sources });
  }

  if (url.pathname === "/api/lyric" && request.method === "POST") {
    const body = await readJson(request);
    const input = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
    const track = parseTrack(input.track);
    const result = await fetchLyrics(track);
    return json(result);
  }

  if (url.pathname === "/api/export" && request.method === "POST") {
    const { data, format, options } = parseExportRequest(await readJson(request));
    return json(exportLyrics(data, format, options));
  }

  return failure("Not found", 404);
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);

    try {
      return await handleApi(request, url);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(JSON.stringify({ message: "api request failed", path: url.pathname, error: message }));
      const status =
        message.includes("无效") || message.includes("过大") || message.includes("请输入") || message.includes("不支持") || message.includes("请求体")
          ? 400
          : 502;
      return failure(message, status);
    }
  },
} satisfies ExportedHandler<Env>;
