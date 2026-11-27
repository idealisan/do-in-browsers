import { sanitizeFilename } from "../lib/http";
import type { ExportFormat, ExportOptions, LyricLine, LyricResult } from "../types";

export const FORMATS: { id: ExportFormat; label: string; extension: string }[] = [
  { id: "lrc-line", label: "逐行 LRC", extension: "lrc" },
  { id: "lrc-word", label: "逐字 LRC", extension: "lrc" },
  { id: "lrc-enhanced", label: "增强 LRC", extension: "lrc" },
  { id: "srt", label: "SRT 字幕", extension: "srt" },
  { id: "ass", label: "ASS 卡拉OK", extension: "ass" },
  { id: "txt", label: "纯文本 TXT", extension: "txt" },
];

export function lineText(line: LyricLine): string {
  return line.words.map((word) => word.text).join("");
}

function pad(value: number, length = 2): string {
  return String(Math.floor(value)).padStart(length, "0");
}

function lrcTime(ms: number | null): string {
  const time = Math.max(0, ms ?? 0);
  const minutes = Math.floor(time / 60_000);
  const seconds = Math.floor((time % 60_000) / 1000);
  const centiseconds = Math.floor((time % 1000) / 10);
  return `${pad(minutes)}:${pad(seconds)}.${pad(centiseconds)}`;
}

function srtTime(ms: number): string {
  const time = Math.max(0, ms);
  const hours = Math.floor(time / 3_600_000);
  const minutes = Math.floor((time % 3_600_000) / 60_000);
  const seconds = Math.floor((time % 60_000) / 1000);
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)},${pad(time % 1000, 3)}`;
}

function assTime(ms: number): string {
  const time = Math.max(0, ms);
  const hours = Math.floor(time / 3_600_000);
  const minutes = Math.floor((time % 3_600_000) / 60_000);
  const seconds = Math.floor((time % 60_000) / 1000);
  const centiseconds = Math.floor((time % 1000) / 10);
  return `${hours}:${pad(minutes)}:${pad(seconds)}.${pad(centiseconds)}`;
}

/** Match translation/romaji lines to original lines by nearest start time. */
function alignAux(orig: LyricLine[], aux: LyricLine[]): (LyricLine | undefined)[] {
  const used = new Set<number>();
  return orig.map((line, index) => {
    if (aux[index] && !used.has(index) && Math.abs((aux[index]!.start ?? -9999) - (line.start ?? -9999)) < 2000) {
      used.add(index);
      return aux[index];
    }
    let bestIndex = -1;
    let bestDistance = Infinity;
    for (let i = 0; i < aux.length; i += 1) {
      const auxStart = aux[i]?.start ?? null;
      const origStart = line.start;
      if (used.has(i) || auxStart === null || origStart === null) continue;
      const distance = Math.abs(auxStart - origStart);
      if (distance < bestDistance && distance < 2000) {
        bestDistance = distance;
        bestIndex = i;
      }
    }
    if (bestIndex >= 0) {
      used.add(bestIndex);
      return aux[bestIndex];
    }
    return undefined;
  });
}

function lrcBodyLine(line: LyricLine, format: ExportFormat): string {
  const timestamp = line.start === null ? "" : `[${lrcTime(line.start)}]`;
  if (format === "lrc-line" || line.words.length <= 1) {
    return `${timestamp}${lineText(line)}`;
  }
  if (format === "lrc-enhanced") {
    const parts: string[] = [];
    let lastTag = "";
    const emitTag = (ms: number | null) => {
      if (ms === null) return;
      const time = lrcTime(ms);
      if (time === lastTag) return;
      parts.push(`<${time}>`);
      lastTag = time;
    };
    if (line.start !== null) {
      parts.push(timestamp);
      lastTag = lrcTime(line.start);
    }
    for (const word of line.words) {
      emitTag(word.start);
      parts.push(word.text);
      emitTag(word.end);
    }
    emitTag(line.end);
    return parts.join("");
  }
  // Verbatim LRC: a timestamp before every word.
  let text = timestamp;
  let lastStart: number | null = line.start;
  for (const word of line.words) {
    if (word.start !== null && word.start !== lastStart) {
      text += `[${lrcTime(word.start)}]`;
      lastStart = word.start;
    }
    text += word.text;
  }
  return text;
}

function buildLrc(data: LyricResult, format: ExportFormat, options: ExportOptions): string {
  const header = ["ti", "ar", "al", "by", "offset"]
    .filter((key) => data.tags[key])
    .map((key) => `[${key}:${data.tags[key]}]`);
  const text = header.length > 0 ? `${header.join("\n")}\n\n` : "";

  const trans = options.trans ? alignAux(data.orig, data.trans) : [];
  const roma = options.roma ? alignAux(data.orig, data.roma) : [];
  const lines: string[] = [];
  data.orig.forEach((line, index) => {
    lines.push(lrcBodyLine(line, format));
    const extras = [trans[index], roma[index]].filter((aux) => aux && lineText(aux) !== "");
    for (const aux of extras) {
      lines.push(`[${lrcTime(aux!.start)}]${lineText(aux!)}`);
    }
  });
  return text + lines.join("\n") + (lines.length > 0 ? "\n" : "");
}

function buildSrt(data: LyricResult, options: ExportOptions): string {
  const trans = options.trans ? alignAux(data.orig, data.trans) : [];
  const roma = options.roma ? alignAux(data.orig, data.roma) : [];
  const blocks: string[] = [];
  data.orig.forEach((line, index) => {
    if (line.start === null) {
      const text = [lineText(line), trans[index] && lineText(trans[index]!), roma[index] && lineText(roma[index]!)]
        .filter(Boolean)
        .join("\n");
      if (text) blocks.push(text);
      return;
    }
    const end = line.end ?? line.start + 3000;
    const extraLines = [trans[index] && lineText(trans[index]!), roma[index] && lineText(roma[index]!)].filter((value): value is string => Boolean(value));
    blocks.push(`${blocks.length + 1}\n${srtTime(line.start)} --> ${srtTime(end)}\n${[lineText(line), ...extraLines].filter(Boolean).join("\n")}`);
  });
  return blocks.join("\n\n") + (blocks.length > 0 ? "\n" : "");
}

function buildAss(data: LyricResult, options: ExportOptions): string {
  const trans = options.trans ? alignAux(data.orig, data.trans) : [];
  const roma = options.roma ? alignAux(data.orig, data.roma) : [];
  const title = data.tags.ti || data.track.title;
  const header = [
    "[Script Info]",
    `Title: ${title}`,
    "ScriptType: v4.00+",
    "WrapStyle: 0",
    "ScaledBorderAndShadow: yes",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    "Style: Default,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,2,0,2,10,10,10,1",
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ];

  for (let index = 0; index < data.orig.length; index += 1) {
    const line = data.orig[index]!;
    if (line.start === null) continue;
    const end = line.end ?? line.start + 3000;
    let body = "";
    if (data.kinds.orig === "word" && line.words.length > 1) {
      body = line.words
        .map((word) => {
          const duration = Math.max(1, Math.round(((word.end ?? word.start ?? 0) - (word.start ?? 0)) / 10));
          return `{\\kf${duration}}${word.text}`;
        })
        .join("");
    } else {
      body = lineText(line);
    }
    const extras = [trans[index] && lineText(trans[index]!), roma[index] && lineText(roma[index]!)].filter((value): value is string => Boolean(value));
    if (extras.length > 0) body += `\\N${extras.join("\\N")}`;
    header.push(`Dialogue: 0,${assTime(line.start)},${assTime(end)},Default,,0,0,0,,${body}`);
  }
  return header.join("\n") + "\n";
}

function buildTxt(data: LyricResult, options: ExportOptions): string {
  const trans = options.trans ? alignAux(data.orig, data.trans) : [];
  const roma = options.roma ? alignAux(data.orig, data.roma) : [];
  return (
    data.orig
      .map((line, index) => {
        const extras = [trans[index] && lineText(trans[index]!), roma[index] && lineText(roma[index]!)].filter((value): value is string => Boolean(value));
        return [lineText(line), ...extras].filter(Boolean).join(" / ");
      })
      .join("\n") + "\n"
  );
}

export function exportLyrics(data: LyricResult, format: ExportFormat, options: ExportOptions): { text: string; filename: string } {
  let text: string;
  switch (format) {
    case "lrc-line":
    case "lrc-word":
    case "lrc-enhanced":
      text = buildLrc(data, format, options);
      break;
    case "srt":
      text = buildSrt(data, options);
      break;
    case "ass":
      text = buildAss(data, options);
      break;
    case "txt":
      text = buildTxt(data, options);
      break;
  }
  const extension = FORMATS.find((item) => item.id === format)?.extension ?? "txt";
  const name = sanitizeFilename(`${data.track.artist} - ${data.track.title}`);
  return { text, filename: `${name}.${extension}` };
}
