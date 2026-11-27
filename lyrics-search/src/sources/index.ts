import { SOURCE_NAMES, SOURCE_IDS, type SearchError, type SourceId, type Track, type LyricResult } from "../types";
import * as kugou from "./kugou";
import * as lrclib from "./lrclib";
import * as netease from "./netease";
import * as qq from "./qq";

const SEARCHERS: Record<SourceId, (keyword: string, page: number) => Promise<Track[]>> = {
  qq: qq.search,
  kugou: kugou.search,
  netease: netease.search,
  lrclib: lrclib.search,
};

const LYRIC_FETCHERS: Record<SourceId, (track: Track) => Promise<LyricResult>> = {
  qq: qq.getLyrics,
  kugou: kugou.getLyrics,
  netease: netease.getLyrics,
  lrclib: lrclib.getLyrics,
};

export interface SearchOutcome {
  results: Track[];
  errors: SearchError[];
}

/** Search one or all sources; a failing source never hides the others. */
export async function searchSources(keyword: string, sources: SourceId[], page: number): Promise<SearchOutcome> {
  const settled = await Promise.allSettled(sources.map((source) => SEARCHERS[source](keyword, page)));
  const results: Track[] = [];
  const errors: SearchError[] = [];
  settled.forEach((outcome, index) => {
    const source = sources[index]!;
    if (outcome.status === "fulfilled") {
      results.push(...outcome.value);
    } else {
      const reason = outcome.reason;
      errors.push({
        source,
        message: reason instanceof Error ? reason.message : String(reason),
      });
    }
  });
  return { results, errors };
}

export async function fetchLyrics(track: Track): Promise<LyricResult> {
  return LYRIC_FETCHERS[track.source](track);
}

export function isSourceId(value: unknown): value is SourceId {
  return typeof value === "string" && (SOURCE_IDS as readonly string[]).includes(value);
}

export function sourceLabel(source: SourceId): string {
  return SOURCE_NAMES[source];
}
