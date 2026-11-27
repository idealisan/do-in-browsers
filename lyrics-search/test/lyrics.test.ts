import { describe, expect, it } from "vitest";
import { exportLyrics } from "../src/lyrics/export";
import { parseKrc, parseLrc, parsePlainText, parseYrc } from "../src/lyrics/parse";
import type { LyricResult } from "../src/types";

const track = {
  source: "qq" as const,
  id: "1",
  title: "稻香",
  artist: "周杰伦",
  album: "魔杰座",
  duration: 223_000,
  extra: {},
};

function result(lines: LyricResult["orig"], overrides: Partial<LyricResult> = {}): LyricResult {
  return {
    track,
    tags: { ti: "稻香", ar: "周杰伦", al: "魔杰座" },
    orig: lines,
    trans: [],
    roma: [],
    kinds: { orig: "line", trans: "line", roma: "line" },
    ...overrides,
  };
}

describe("parseLrc", () => {
  it("parses tags, standard lines and fills end times", () => {
    const parsed = parseLrc("[ti:稻香]\n[ar:周杰伦]\n[00:01.50]第一句\n[00:05.00]第二句\n");
    expect(parsed.tags.ti).toBe("稻香");
    expect(parsed.lines).toHaveLength(2);
    expect(parsed.lines[0]!.start).toBe(1500);
    expect(parsed.lines[0]!.end).toBe(5000);
    expect(parsed.lines[0]!.words[0]!.text).toBe("第一句");
    expect(parsed.kind).toBe("line");
  });

  it("parses enhanced LRC into word-level lines", () => {
    const parsed = parseLrc("[00:01.00]<00:01.00>周<00:01.50>杰<00:02.00>伦<00:02.50>\n");
    expect(parsed.kind).toBe("word");
    expect(parsed.lines[0]!.words.map((word) => word.text).join("")).toBe("周杰伦");
    expect(parsed.lines[0]!.words[1]!.end).toBe(2000);
  });

  it("parses verbatim LRC", () => {
    const parsed = parseLrc("[00:01.00]周[00:01.50]杰[00:02.00]伦\n");
    expect(parsed.kind).toBe("word");
    expect(parsed.lines[0]!.words).toHaveLength(3);
  });

  it("duplicates Netease multi-timestamp lines", () => {
    const parsed = parseLrc("[00:01.00][01:01.00]同一句\n[00:05.00]下一句\n");
    expect(parsed.lines.map((line) => line.start)).toEqual([1000, 5000, 61_000]);
    expect(parsed.lines.find((line) => line.start === 61_000)?.words[0]?.text).toBe("同一句");
  });
});

describe("parseKrc / parseYrc", () => {
  it("parses KRC words and translation metadata", () => {
    const language = btoa(JSON.stringify({ content: [{ type: 1, lyricContent: [["first line"]] }] }));
    const parsed = parseKrc(`[ar:周杰伦]\n[language:${language}]\n[0,1000]<0,500,0>周<500,500,0>杰\n`, 10_000);
    expect(parsed.lines[0]!.words.map((word) => word.text).join("")).toBe("周杰");
    expect(parsed.trans[0]!.words[0]!.text).toBe("first line");
  });

  it("parses YRC word timestamps", () => {
    const lines = parseYrc("[100,1000](0,500,0)周(500,500,0)杰\n");
    expect(lines[0]!.words[1]!.start).toBe(600);
  });
});

describe("exportLyrics", () => {
  const lines = parseLrc("[00:01.00]第一句\n[00:05.00]第二句\n").lines;
  const trans = parseLrc("[00:01.20]first\n[00:05.20]second\n").lines;

  it("exports line-by-line LRC with translation", () => {
    const { text, filename } = exportLyrics(result(lines, { trans }), "lrc-line", { trans: true, roma: false });
    expect(text).toContain("[00:01.00]第一句");
    expect(text).toContain("[00:01.20]first");
    expect(filename).toBe("周杰伦 - 稻香.lrc");
  });

  it("exports verbatim and enhanced LRC", () => {
    const wordLines = parseLrc("[00:01.00]<00:01.00>周<00:01.50>杰<00:02.00>伦<00:02.50>\n").lines;
    const data = result(wordLines, { kinds: { orig: "word", trans: "line", roma: "line" } });
    expect(exportLyrics(data, "lrc-word", { trans: false, roma: false }).text).toContain("[00:01.50]杰");
    const enhanced = exportLyrics(data, "lrc-enhanced", { trans: false, roma: false }).text;
    expect(enhanced).toContain("<00:01.50>杰<00:02.00>");
    expect(enhanced).not.toContain("<00:01.50><00:01.50>");
  });

  it("exports SRT and ASS", () => {
    const srt = exportLyrics(result(lines), "srt", { trans: false, roma: false }).text;
    expect(srt).toContain("00:00:01,000 --> 00:00:05,000");
    const ass = exportLyrics(result(lines), "ass", { trans: false, roma: false }).text;
    expect(ass).toContain("[V4+ Styles]");
    expect(ass).toContain("Dialogue: 0,0:00:01.00,0:00:05.00");
  });

  it("exports plain text", () => {
    const { text, filename } = exportLyrics(result(parsePlainText("第一行\n第二行")), "txt", { trans: false, roma: false });
    expect(text).toBe("第一行\n第二行\n");
    expect(filename).toBe("周杰伦 - 稻香.txt");
  });
});
