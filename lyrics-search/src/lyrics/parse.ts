import type { LyricKind, LyricLine, LyricWord } from "../types";

const TAG_RE = /^\[([A-Za-z]+):([^\]]*)\]$/;
const MULTI_TS_RE = /^((?:\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\])+)(.*)$/;
const TS_TOKEN_RE = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
const ENHANCED_TOKEN_RE = /<(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))>/g;
const VERBATIM_TOKEN_RE = /\[(\d{1,3}):(\d{1,2})[.:](\d{1,3})\]/g;
const KRC_LINE_RE = /^\[(\d+),(\d+)\](.*)$/;
const KRC_WORD_RE = /<(\d+),(\d+),\d+>((?:(?!<\d+,\d+,\d+>).)*)/g;
const YRC_LINE_RE = /^\[(\d+),(\d+)\](.*)$/;
const YRC_WORD_RE = /\((\d+),(\d+),\d+\)((?:(?!\(\d+,\d+,\d+\)).)*)/g;

function timeToMs(m: string, s: string, fraction?: string): number {
  let ms = 0;
  if (fraction) {
    ms = fraction.length === 1 ? Number(fraction) * 100 : fraction.length === 2 ? Number(fraction) * 10 : Number(fraction);
  }
  return Number(m) * 60_000 + Number(s) * 1000 + ms;
}

function singleWordText(line: LyricLine): string {
  return line.words.map((word) => word.text).join("");
}

/** Fill in missing word/line end times and sort by start time. */
export function finalizeLines(lines: LyricLine[], durationMs?: number): LyricLine[] {
  const cleaned = lines
    .map((line) => {
      const words = line.words.filter((word) => word.text !== "");
      const start = line.start ?? words.find((word) => word.start !== null)?.start ?? null;
      const end = line.end ?? [...words].reverse().find((word) => word.end !== null)?.end ?? null;
      return { start, end, words } satisfies LyricLine;
    })
    .filter((line) => line.words.length > 0)
    .sort((a, b) => (a.start ?? Number.MAX_SAFE_INTEGER) - (b.start ?? Number.MAX_SAFE_INTEGER));

  for (let i = 0; i < cleaned.length; i += 1) {
    const line = cleaned[i]!;
    const next = cleaned[i + 1];
    if (line.end === null && next?.start !== null && next?.start !== undefined) {
      line.end = next.start;
    } else if (line.end === null && line.start !== null && durationMs) {
      line.end = Math.min(line.start + 4000, durationMs);
    }
    for (let j = 0; j < line.words.length; j += 1) {
      const word = line.words[j]!;
      if (word.end === null) {
        word.end = line.words[j + 1]?.start ?? line.end;
      }
      if (word.start === null) word.start = line.start;
    }
  }
  return cleaned;
}

function detectKind(lines: LyricLine[]): LyricKind {
  if (lines.some((line) => line.words.length > 1)) return "word";
  if (lines.some((line) => line.start !== null)) return "line";
  return "plain";
}

function wordsFromContent(content: string, startMs: number): LyricWord[] {
  const enhanced = [...content.matchAll(ENHANCED_TOKEN_RE)];
  if (enhanced.length > 0) {
    const tokens = content.split(/(<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})>)/);
    const words: LyricWord[] = [];
    let current: number | null = null;
    for (const token of tokens) {
      const match = /^<(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))>$/.exec(token);
      if (match) {
        current = timeToMs(match[1]!, match[2]!, match[3]);
        continue;
      }
      if (token && current !== null) words.push({ start: current, end: null, text: token });
    }
    return words.length > 0 ? words : [{ start: startMs, end: null, text: content }];
  }

  const verbatim = [...content.matchAll(VERBATIM_TOKEN_RE)];
  if (verbatim.length > 0) {
    const tokens = content.split(/(\[\d{1,3}:\d{1,2}[.:]\d{1,3}\])/);
    const words: LyricWord[] = [];
    let current: number | null = startMs;
    for (const token of tokens) {
      const match = /^\[(\d{1,3}):(\d{1,2})[.:](\d{1,3})\]$/.exec(token);
      if (match) {
        current = timeToMs(match[1]!, match[2]!, match[3]);
        continue;
      }
      if (token && current !== null) words.push({ start: current, end: null, text: token });
    }
    return words.length > 0 ? words : [{ start: startMs, end: null, text: content }];
  }

  return [{ start: startMs, end: null, text: content }];
}

/** Parse standard LRC, enhanced LRC and verbatim LRC. */
export function parseLrc(
  raw: string,
  options: { durationMs?: number; dropEmpty?: boolean } = {},
): { tags: Record<string, string>; lines: LyricLine[]; kind: LyricKind } {
  const tags: Record<string, string> = {};
  const lines: LyricLine[] = [];
  const dropEmpty = options.dropEmpty ?? true;

  for (const rawLine of raw.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const tagMatch = TAG_RE.exec(line);
    if (tagMatch) {
      tags[tagMatch[1]!.toLowerCase()] = tagMatch[2]!;
      continue;
    }

    const lineMatch = MULTI_TS_RE.exec(line);
    if (!lineMatch) continue;
    const starts = [...lineMatch[1]!.matchAll(TS_TOKEN_RE)].map((match) => timeToMs(match[1]!, match[2]!, match[3]));
    const content = lineMatch[2] ?? "";
    if (starts.length === 0) continue;
    const baseStart = starts[0]!;

    for (const start of starts) {
      const offset = start - baseStart;
      const words = wordsFromContent(content, baseStart).map((word) => ({
        ...word,
        start: word.start === null ? null : word.start + offset,
        end: word.end === null ? null : word.end + offset,
      }));
      if (!dropEmpty || singleWordText({ start, end: null, words }) !== "") {
        lines.push({ start, end: null, words });
      }
    }
  }

  const finalized = finalizeLines(lines, options.durationMs);
  return { tags, lines: finalized, kind: detectKind(finalized) };
}

/** Parse Kugou KRC (already decrypted) including its optional language payload. */
export function parseKrc(raw: string, durationMs?: number): { tags: Record<string, string>; lines: LyricLine[]; trans: LyricLine[]; roma: LyricLine[] } {
  const tags: Record<string, string> = {};
  const orig: LyricLine[] = [];

  for (const rawLine of raw.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = rawLine.trim();
    const tagMatch = TAG_RE.exec(line);
    if (tagMatch) {
      tags[tagMatch[1]!.toLowerCase()] = tagMatch[2]!;
      continue;
    }
    const lineMatch = KRC_LINE_RE.exec(line);
    if (!lineMatch) continue;
    const start = Number(lineMatch[1]);
    const end = start + Number(lineMatch[2]);
    const content = lineMatch[3] ?? "";
    const words: LyricWord[] = [];
    for (const match of content.matchAll(KRC_WORD_RE)) {
      const wordStart = start + Number(match[1]);
      words.push({ start: wordStart, end: wordStart + Number(match[2]), text: match[3] ?? "" });
    }
    orig.push({ start, end, words: words.length > 0 ? words : [{ start, end, text: content }] });
  }

  const finalOrig = finalizeLines(orig, durationMs);
  const trans: LyricLine[] = [];
  const roma: LyricLine[] = [];

  if (tags.language) {
    try {
      const payload = JSON.parse(atob(tags.language.trim())) as {
        content?: { type: number; lyricContent: string[][] }[];
      };
      for (const entry of payload.content ?? []) {
        let lineIndex = 0;
        for (const line of finalOrig) {
          const textByWord = entry.lyricContent[lineIndex] ?? [];
          if (entry.type === 0) {
            roma.push({
              start: line.start,
              end: line.end,
              words: line.words.map((word, i) => ({ start: word.start, end: word.end, text: textByWord[i] ?? "" })),
            });
          } else if (entry.type === 1) {
            trans.push({
              start: line.start,
              end: line.end,
              words: [{ start: line.start, end: line.end, text: textByWord[0] ?? "" }],
            });
          }
          lineIndex += 1;
        }
      }
    } catch {
      // Ignore malformed language metadata; original lyrics are still usable.
    }
  }

  return {
    tags,
    lines: finalOrig,
    trans: finalizeLines(trans),
    roma: finalizeLines(roma),
  };
}

/** Parse Netease YRC (word-by-word) lyrics when available. */
export function parseYrc(raw: string, durationMs?: number): LyricLine[] {
  const lines: LyricLine[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const match = YRC_LINE_RE.exec(rawLine.trim());
    if (!match) continue;
    const start = Number(match[1]);
    const end = start + Number(match[2]);
    const content = match[3] ?? "";
    const words: LyricWord[] = [];
    for (const wordMatch of content.matchAll(YRC_WORD_RE)) {
      const wordStart = start + Number(wordMatch[1]);
      words.push({ start: wordStart, end: wordStart + Number(wordMatch[2]), text: wordMatch[3] ?? "" });
    }
    lines.push({ start, end, words: words.length > 0 ? words : [{ start, end, text: content }] });
  }
  return finalizeLines(lines, durationMs);
}

/** Parse plain text lyrics (no timestamps). */
export function parsePlainText(raw: string): LyricLine[] {
  return finalizeLines(
    raw
      .split(/\r?\n/)
      .map((text) => ({ start: null, end: null, words: [{ start: null, end: null, text }] })),
  );
}
