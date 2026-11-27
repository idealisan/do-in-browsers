import { isSourceId } from "../sources";
import type { ExportFormat, ExportOptions, LyricLine, LyricResult, Track } from "../types";

const MAX_EXTRA_KEYS = 12;
const MAX_EXTRA_STRING = 200_000;
const MAX_LINES = 2000;

function readString(value: unknown, max = 300): string {
  return typeof value === "string" ? value.slice(0, max) : "";
}

function readNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function readExtra(value: unknown): Record<string, string | number | undefined> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  const source = value as Record<string, unknown>;
  const extra: Record<string, string | number | undefined> = {};
  let count = 0;
  for (const [key, item] of Object.entries(source)) {
    if (count >= MAX_EXTRA_KEYS) break;
    if (typeof item === "string") {
      extra[key] = item.slice(0, MAX_EXTRA_STRING);
      count += 1;
    } else if (typeof item === "number" && Number.isFinite(item)) {
      extra[key] = item;
      count += 1;
    }
  }
  return extra;
}

/** Validate and clamp untrusted track data coming from the browser. */
export function parseTrack(value: unknown): Track {
  if (typeof value !== "object" || value === null) throw new Error("无效的歌曲信息");
  const input = value as Record<string, unknown>;
  if (!isSourceId(input.source)) throw new Error("无效的歌词来源");
  const id = readString(input.id, 300);
  const title = readString(input.title, 300);
  if (!id || !title) throw new Error("歌曲信息缺少 id 或标题");
  return {
    source: input.source,
    id,
    title,
    artist: readString(input.artist, 300),
    album: readString(input.album, 300),
    duration: readNumber(input.duration),
    extra: readExtra(input.extra),
  };
}

function readLines(value: unknown): LyricLine[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, MAX_LINES).map((item) => {
    const line = (typeof item === "object" && item !== null ? item : {}) as Record<string, unknown>;
    const words = Array.isArray(line.words)
      ? line.words.slice(0, 500).map((wordValue) => {
          const word = (typeof wordValue === "object" && wordValue !== null ? wordValue : {}) as Record<string, unknown>;
          return {
            start: typeof word.start === "number" && Number.isFinite(word.start) ? word.start : null,
            end: typeof word.end === "number" && Number.isFinite(word.end) ? word.end : null,
            text: readString(word.text, 500),
          };
        })
      : [];
    return {
      start: typeof line.start === "number" && Number.isFinite(line.start) ? line.start : null,
      end: typeof line.end === "number" && Number.isFinite(line.end) ? line.end : null,
      words,
    };
  });
}

const VALID_FORMATS: ExportFormat[] = ["lrc-line", "lrc-word", "lrc-enhanced", "srt", "ass", "txt"];

export function parseExportRequest(value: unknown): { data: LyricResult; format: ExportFormat; options: ExportOptions } {
  if (typeof value !== "object" || value === null) throw new Error("无效的输出请求");
  const input = value as Record<string, unknown>;
  const rawData = (typeof input.data === "object" && input.data !== null ? input.data : {}) as Record<string, unknown>;
  const format = VALID_FORMATS.find((item) => item === input.format);
  if (!format) throw new Error("不支持的导出格式");
  const options = (typeof input.options === "object" && input.options !== null ? input.options : {}) as Record<string, unknown>;
  const data: LyricResult = {
    track: parseTrack(rawData.track),
    tags: Object.fromEntries(
      Object.entries(typeof rawData.tags === "object" && rawData.tags !== null ? (rawData.tags as Record<string, unknown>) : {})
        .slice(0, 40)
        .map(([key, item]) => [key.slice(0, 40), readString(item, 300)]),
    ),
    orig: readLines(rawData.orig),
    trans: readLines(rawData.trans),
    roma: readLines(rawData.roma),
    kinds: {
      orig: rawData.kinds && typeof rawData.kinds === "object" ? readKind((rawData.kinds as Record<string, unknown>).orig) : "line",
      trans: rawData.kinds && typeof rawData.kinds === "object" ? readKind((rawData.kinds as Record<string, unknown>).trans) : "line",
      roma: rawData.kinds && typeof rawData.kinds === "object" ? readKind((rawData.kinds as Record<string, unknown>).roma) : "line",
    },
  };
  return {
    data,
    format,
    options: { trans: options.trans === true, roma: options.roma === true },
  };
}

function readKind(value: unknown): "plain" | "line" | "word" {
  return value === "word" || value === "plain" ? value : "line";
}
