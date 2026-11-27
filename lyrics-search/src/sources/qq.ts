import { decodeBase64Utf8, fetchJson } from "../lib/http";
import { parseLrc } from "../lyrics/parse";
import { SOURCE_NAMES, type LyricResult, type Track } from "../types";

interface QQSearchResponse {
  data?: {
    song?: {
      list?: {
        songmid: string;
        songname: string;
        singer?: { name: string }[];
        albumname?: string;
        interval?: number;
      }[];
    };
  };
}

interface QQLyricResponse {
  retcode?: number;
  lyric?: string;
  trans?: string;
}

const HEADERS = { Referer: "https://y.qq.com/" };

export async function search(keyword: string, page: number): Promise<Track[]> {
  const url =
    `https://c.y.qq.com/soso/fcgi-bin/client_search_cp?p=${page}&n=20` +
    `&w=${encodeURIComponent(keyword)}&format=json&inCharset=utf-8&outCharset=utf-8`;
  const data = await fetchJson<QQSearchResponse>(url, { headers: HEADERS });
  return (data.data?.song?.list ?? []).map((song) => ({
    source: "qq" as const,
    id: song.songmid,
    title: song.songname || "未知歌曲",
    artist: (song.singer ?? []).map((singer) => singer.name).filter(Boolean).join(" / "),
    album: song.albumname ?? "",
    duration: (song.interval ?? 0) * 1000,
    extra: { songmid: song.songmid },
  }));
}

export async function getLyrics(track: Track): Promise<LyricResult> {
  const songmid = String(track.extra.songmid ?? track.id);
  const url =
    `https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=${encodeURIComponent(songmid)}` +
    `&format=json&inCharset=utf-8&outCharset=utf-8&notice=0&platform=yqq.json&needNewCode=0&g_tk=5381`;
  const response = await fetchJson<QQLyricResponse>(url, {
    headers: { ...HEADERS, Cookie: "tmeLoginType=-1;" },
  });
  if (response.retcode !== 0 || !response.lyric) {
    throw new Error(`${SOURCE_NAMES.qq} 未返回歌词`);
  }

  const orig = parseLrc(decodeBase64Utf8(response.lyric), { durationMs: track.duration });
  const trans = response.trans ? parseLrc(decodeBase64Utf8(response.trans), { durationMs: track.duration, dropEmpty: true }) : null;
  const tags = { ...orig.tags, ti: track.title, ar: track.artist, al: track.album };
  return {
    track,
    tags,
    orig: orig.lines,
    trans: trans?.lines ?? [],
    roma: [],
    kinds: { orig: orig.kind, trans: trans?.kind ?? "line", roma: "line" },
    note: orig.kind === "line" ? "该来源仅提供逐行歌词" : undefined,
  };
}
