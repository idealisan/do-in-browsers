import { base64ToBytes, decodeBase64Utf8, fetchJson, inflate } from "../lib/http";
import { parseKrc, parseLrc } from "../lyrics/parse";
import { SOURCE_NAMES, type LyricLine, type LyricResult, type Track } from "../types";

interface KGSong {
  hash: string;
  songname: string;
  singername?: string;
  album_name?: string;
  duration?: number;
  album_audio_id?: number;
}

interface KGSearchResponse {
  data?: { info?: KGSong[] };
}

interface KGCandidate {
  id: string;
  accesskey: string;
}

interface KGCandidateResponse {
  candidates?: KGCandidate[];
}

interface KGDownloadResponse {
  content?: string;
  contenttype?: number;
}

const SEARCH_HOSTS = ["msearch.kugou.com", "msearchcdn.kugou.com", "mobilecdnbj.kugou.com"];
const KRC_KEY = new Uint8Array([64, 71, 97, 119, 94, 50, 116, 71, 81, 54, 49, 45, 0xce, 0xd2, 110, 105]);
const HEADERS = { Referer: "https://www.kugou.com/" };

export async function search(keyword: string, page: number): Promise<Track[]> {
  const query =
    `keyword=${encodeURIComponent(keyword)}&page=${page}&pagesize=20` +
    `&showtype=14&plat=0&version=9108`;
  let lastError: unknown;
  for (const host of SEARCH_HOSTS) {
    try {
      const data = await fetchJson<KGSearchResponse>(`https://${host}/api/v3/search/song?${query}`, { headers: HEADERS });
      return (data.data?.info ?? []).map((song) => ({
        source: "kugou" as const,
        id: song.hash,
        title: song.songname || "未知歌曲",
        artist: (song.singername ?? "").split("、").filter(Boolean).join(" / "),
        album: song.album_name ?? "",
        duration: (song.duration ?? 0) * 1000,
        extra: { hash: song.hash, duration: song.duration ?? 0, albumAudioId: song.album_audio_id },
      }));
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("酷狗音乐搜索失败");
}

async function decryptKrc(content: string): Promise<string> {
  const encrypted = base64ToBytes(content).slice(4);
  const decrypted = encrypted.map((byte, index) => byte ^ KRC_KEY[index % KRC_KEY.length]!);
  return inflate(decrypted);
}

export async function getLyrics(track: Track): Promise<LyricResult> {
  const hash = String(track.extra.hash ?? track.id);
  const duration = Math.round(Number(track.extra.duration ?? track.duration / 1000) * 1000);
  const keyword = `${track.artist} - ${track.title}`;
  const candidateUrl =
    `https://lyrics.kugou.com/search?ver=1&man=yes&client=pc` +
    `&keyword=${encodeURIComponent(keyword)}&duration=${duration}&hash=${encodeURIComponent(hash)}`;
  const candidates = await fetchJson<KGCandidateResponse>(candidateUrl, { headers: HEADERS });
  const candidate = candidates.candidates?.[0];
  if (!candidate) throw new Error(`${SOURCE_NAMES.kugou} 未找到歌词`);

  const downloadUrl =
    `https://lyrics.kugou.com/download?ver=1&client=pc&fmt=krc&charset=utf8` +
    `&id=${encodeURIComponent(candidate.id)}&accesskey=${encodeURIComponent(candidate.accesskey)}`;
  const response = await fetchJson<KGDownloadResponse>(downloadUrl, { headers: HEADERS });
  if (!response.content) throw new Error(`${SOURCE_NAMES.kugou} 未返回歌词内容`);

  let orig: LyricLine[];
  let trans: LyricLine[] = [];
  let roma: LyricLine[] = [];
  let tags: Record<string, string> = { ti: track.title, ar: track.artist, al: track.album };
  let kind: "line" | "word" = "line";

  if (response.contenttype === 2) {
    const parsed = parseLrc(decodeBase64Utf8(response.content), { durationMs: track.duration });
    orig = parsed.lines;
    kind = parsed.kind === "word" ? "word" : "line";
  } else {
    try {
      const krc = parseKrc(await decryptKrc(response.content), track.duration);
      orig = krc.lines;
      trans = krc.trans;
      roma = krc.roma;
      tags = { ...krc.tags, ti: track.title, ar: track.artist, al: track.album };
      kind = "word";
    } catch {
      // Some entries only have a plain LRC payload.
      const fallbackUrl = downloadUrl.replace("fmt=krc", "fmt=lrc");
      const fallback = await fetchJson<KGDownloadResponse>(fallbackUrl, { headers: HEADERS });
      if (!fallback.content) throw new Error(`${SOURCE_NAMES.kugou} 歌词解密失败`);
      const parsed = parseLrc(decodeBase64Utf8(fallback.content), { durationMs: track.duration });
      orig = parsed.lines;
      kind = parsed.kind === "word" ? "word" : "line";
    }
  }

  return {
    track,
    tags,
    orig,
    trans,
    roma,
    kinds: { orig: kind, trans: trans.length > 0 ? "line" : "line", roma: roma.length > 0 ? "word" : "line" },
    note: kind === "line" ? "该歌词仅提供逐行版本" : undefined,
  };
}
