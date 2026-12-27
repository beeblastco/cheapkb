import type { TextItem } from "pdfjs-dist/types/src/display/api";

// LaTeX draws an accent as its own character beside the letter, as in "Benoˆ ıt".
const ACCENTS: Record<string, string> = {
  "`": "̀",
  "´": "́",
  ˆ: "̂",
  "˜": "̃",
  "¨": "̈",
};
const NOT_NAMES =
  /\b(abstract|academy|center|centre|college|corp|corporation|department|faculty|group|inc|institute|lab|laboratory|labs|ltd|research|school|universit\w*)\b/i;
const PARTICLES = new Set([
  "al",
  "bin",
  "da",
  "de",
  "del",
  "der",
  "di",
  "dos",
  "du",
  "el",
  "la",
  "le",
  "van",
  "von",
]);

/** Two to five capitalized words with no digits, emails or affiliation words. */
export function isName(part: string): boolean {
  const words = part.split(" ");

  return (
    !NOT_NAMES.test(part) &&
    !/[\d@()]/.test(part) &&
    words.length >= 2 &&
    words.length <= 5 &&
    words.every(
      (word) =>
        PARTICLES.has(word.toLowerCase()) || /^\p{Lu}[\p{L}'’.-]*$/u.test(word),
    )
  );
}

/** Reads a paper's title and authors from its first page's layout: the title is the largest
 * text above "Abstract", the authors the name lines under it. Used when a PDF has no Info. */
export function readPaperHeader(items: TextItem[]): {
  authors: string[];
  title: string;
} {
  const lines = toLines(items);
  const abstractAt = lines.findIndex((line) => /^abstract\b/i.test(line.text));
  // Without an abstract it is not a paper, and the largest text is rarely its title.
  if (abstractAt < 1) return { authors: [], title: "" };
  const head = lines.slice(0, abstractAt);
  const size = Math.max(...head.map((line) => line.size));
  const start = head.findIndex((line) => line.size >= size - 0.5);
  let end = start;
  while (end + 1 < head.length && head[end + 1].size >= size - 0.5) end += 1;
  let title = "";
  for (const line of head.slice(start, end + 1)) {
    if (!title) title = line.text;
    else if (title.endsWith("-") && /^\p{Ll}/u.test(line.text)) {
      title = title.slice(0, -1) + line.text;
    } else if (title.endsWith("-")) title += line.text;
    else title += ` ${line.text}`;
  }
  // Author lines share one font; the affiliations under them break the run.
  const authors: string[] = [];
  let font = "";
  for (const line of head.slice(end + 1)) {
    const names = line.names.map((name) => name.trim()).filter(Boolean);
    if (names.length && names.every(isName) && (!font || line.font === font)) {
      ({ font } = line);
      authors.push(...names.map(capitalize));
    } else if (authors.length) break;
  }

  return { authors: authors, title: title };
}

/** "SANH" becomes "Sanh"; names already in mixed case stay as written. */
function capitalize(name: string): string {
  return name
    .split(" ")
    .map((word) =>
      /^\p{Lu}{2,}$/u.test(word) ? word[0] + word.slice(1).toLowerCase() : word,
    )
    .join(" ");
}

/** Joins a LaTeX spacing accent onto the letter after it: "Djam´ e" becomes "Djamé". */
function joinAccents(text: string): string {
  return text
    .replace(
      /([`´ˆ˜¨])\s?(\p{L})/gu,
      (_, accent: string, letter: string) =>
        (letter === "ı" ? "i" : letter) + ACCENTS[accent],
    )
    .normalize("NFC");
}

/** Groups upright text into lines, top first. Superscripts split names and are dropped; small
 * capitals, drawn as smaller capital letters, turn lowercase. */
function toLines(
  items: TextItem[],
): Array<{ font: string; names: string[]; size: number; text: string }> {
  const rows: Array<{ items: TextItem[]; size: number; y: number }> = [];
  for (const item of items) {
    const [scaleX, skewY, skewX, size, , y] = item.transform as number[];
    // Skips the sideways arXiv stamp and empty runs.
    if (!item.str.trim() || scaleX <= 0 || skewY || skewX) continue;
    const row = rows.find(
      (candidate) =>
        Math.abs(candidate.y - y) < Math.max(candidate.size, size) / 2,
    );
    if (row) {
      row.items.push(item);
      row.size = Math.max(row.size, size);
    } else rows.push({ items: [item], size: size, y: y });
  }

  return rows
    .sort((above, below) => below.y - above.y)
    .map((row) => {
      let font = "";
      let right: number | null = null;
      let text = "";
      const names = [""];
      const sorted = [...row.items].sort(
        (left, next) => left.transform[4] - next.transform[4],
      );
      for (const item of sorted) {
        const ratio = item.transform[3] / row.size;
        const x = item.transform[4] as number;
        if (ratio < 0.75) names.push("");
        else {
          const str =
            ratio < 0.9 && item.str === item.str.toUpperCase()
              ? item.str.toLowerCase()
              : item.str;
          if (ratio >= 0.9 && !font) font = item.fontName;
          const gap = right === null ? 0 : x - right;
          const piece =
            gap > row.size * 0.15 && !text.endsWith(" ") && !str.startsWith(" ")
              ? ` ${str}`
              : str;
          text += piece;
          const [first, ...rest] = piece.split(/,|;|&|\band\b/);
          names[names.length - 1] += first;
          names.push(...rest);
        }
        right = x + item.width;
      }

      return {
        font: font,
        names: names.map((name) => joinAccents(name).replace(/\s+/g, " ")),
        size: row.size,
        text: joinAccents(text).replace(/\s+/g, " ").trim(),
      };
    });
}
