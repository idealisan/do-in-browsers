import { fetchJson } from "../lib/http";
import { parseLrc, parsePlainText } from "../lyrics/parse";
import type { LyricResult, Track } from "../types";

interface LrclibItem {
  id: number;
  trackName: string;
  artistName: string;
  albumName?: string;
  duration?: number;
  instrumental?: boolean;
  syncedLyrics?: string | null;
  plainLyrics?: string | null;
}

const HEADERS = { "User-Agent": "LyricsSearch/1.0 (Cloudflare Workers; personal lyrics downloader)" };

export async function search(keyword: string, _page: number): Promise<Track[]> {
  const url = `https://lrclib.net/api/search?q=${encodeURIComponent(keyword)}`;
  const items = await fetchJson<LrclibItem[]>(url, { headers: HEADERS, timeoutMs: 15_000 });
  if (!Array.isArray(items)) return [];
  return items
    .filter((item) => !item.instrumental && (item.syncedLyrics || item.plainLyrics))
    .slice(0, 20)
    .map((item) => ({
      source: "lrclib" as const,
      id: String(item.id),
      title: item.trackName || "未知歌曲",
      artist: item.artistName || "",
      album: item.albumName ?? "",
      duration: Math.round((item.duration ?? 0) * 1000),
      extra: {
        syncedLyrics: item.syncedLyrics ?? undefined,
        plainLyrics: item.plainLyrics ?? undefined,
      },
    }));
}

export async function getLyrics(track: Track): Promise<LyricResult> {
  const synced = typeof track.extra.syncedLyrics === "string" ? track.extra.syncedLyrics : "";
  const plain = typeof track.extra.plainLyrics === "string" ? track.extra.plainLyrics : "";
  const parsed = synced
    ? parseLrc(synced, { durationMs: track.duration })
    : { lines: parsePlainText(plain), tags: {} as Record<string, string>, kind: "plain" as const };

  return {
    track,
    tags: { ...parsed.tags, ti: track.title, ar: track.artist, al: track.album },
    orig: parsed.lines,
    trans: [],
    roma: [],
    kinds: { orig: parsed.kind, trans: "line", roma: "line" },
    note: parsed.kind !== "word" ? "Lrclib 提供的是逐行或纯文本歌词" : undefined,
  };
}
