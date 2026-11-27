import { fetchJson } from "../lib/http";
import { parseLrc, parseYrc } from "../lyrics/parse";
import { SOURCE_NAMES, type LyricKind, type LyricResult, type Track } from "../types";

interface NESong {
  id: number;
  name: string;
  artists?: { name: string }[];
  album?: { name?: string };
  duration?: number;
}

interface NESearchResponse {
  result?: { songs?: NESong[] };
}

interface NEWord {
  lyric?: string;
}

interface NELyricResponse {
  lrc?: NEWord;
  tlyric?: NEWord;
  romalrc?: NEWord;
  yrc?: NEWord;
  lyricUser?: { nickname?: string };
}

const HEADERS = { Referer: "https://music.163.com/" };

export async function search(keyword: string, page: number): Promise<Track[]> {
  const offset = (page - 1) * 20;
  const url =
    `https://music.163.com/api/search/get/web?s=${encodeURIComponent(keyword)}` +
    `&type=1&offset=${offset}&limit=20`;
  const data = await fetchJson<NESearchResponse>(url, { headers: HEADERS });
  return (data.result?.songs ?? []).map((song) => ({
    source: "netease" as const,
    id: String(song.id),
    title: song.name || "未知歌曲",
    artist: (song.artists ?? []).map((artist) => artist.name).filter(Boolean).join(" / "),
    album: song.album?.name ?? "",
    duration: song.duration ?? 0,
    extra: { id: song.id },
  }));
}

export async function getLyrics(track: Track): Promise<LyricResult> {
  const id = String(track.extra.id ?? track.id);
  const url = `https://music.163.com/api/song/lyric?id=${encodeURIComponent(id)}&lv=1&kv=1&tv=-1&rv=-1&yv=-1`;
  const response = await fetchJson<NELyricResponse>(url, { headers: HEADERS });

  const hasYrc = Boolean(response.yrc?.lyric);
  const origParsed = hasYrc
    ? { lines: parseYrc(response.yrc!.lyric!, track.duration), tags: {} as Record<string, string>, kind: "word" as LyricKind }
    : parseLrc(response.lrc?.lyric ?? "", { durationMs: track.duration });
  if (origParsed.lines.length === 0) throw new Error(`${SOURCE_NAMES.netease} 未返回歌词`);

  const trans = parseLrc(response.tlyric?.lyric ?? "", { durationMs: track.duration });
  const roma = parseLrc(response.romalrc?.lyric ?? "", { durationMs: track.duration });
  const tags: Record<string, string> = {
    ...origParsed.tags,
    ti: track.title,
    ar: track.artist,
    al: track.album,
  };
  const author = response.lyricUser?.nickname;
  if (author) tags.by = author;

  return {
    track,
    tags,
    orig: origParsed.lines,
    trans: trans.lines,
    roma: roma.lines,
    kinds: { orig: origParsed.kind, trans: trans.kind, roma: roma.kind },
    note: origParsed.kind === "line" ? "该来源仅提供逐行歌词" : undefined,
  };
}
