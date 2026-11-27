export const SOURCE_IDS = ["qq", "kugou", "netease", "lrclib"] as const;

export type SourceId = (typeof SOURCE_IDS)[number];

export const SOURCE_NAMES: Record<SourceId, string> = {
  qq: "QQ音乐",
  kugou: "酷狗音乐",
  netease: "网易云音乐",
  lrclib: "Lrclib",
};

/** A song returned by a source's search endpoint. */
export interface Track {
  source: SourceId;
  id: string;
  title: string;
  artist: string;
  album: string;
  /** Duration in milliseconds. */
  duration: number;
  /** Source-specific fields needed when fetching the lyrics. */
  extra: Record<string, string | number | undefined>;
}

export interface LyricWord {
  start: number | null;
  end: number | null;
  text: string;
}

export interface LyricLine {
  start: number | null;
  end: number | null;
  words: LyricWord[];
}

export type LyricKind = "plain" | "line" | "word";

/** Normalized lyrics, ready for previewing or exporting. */
export interface LyricResult {
  track: Track;
  tags: Record<string, string>;
  orig: LyricLine[];
  trans: LyricLine[];
  roma: LyricLine[];
  kinds: { orig: LyricKind; trans: LyricKind; roma: LyricKind };
  /** Human readable hint, e.g. "the source only provides plain lyrics". */
  note?: string;
}

export type ExportFormat =
  | "lrc-line"
  | "lrc-word"
  | "lrc-enhanced"
  | "srt"
  | "ass"
  | "txt";

export interface ExportOptions {
  trans: boolean;
  roma: boolean;
}

export interface SearchError {
  source: SourceId;
  message: string;
}
