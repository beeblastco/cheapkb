import { strToU8, zipSync } from "fflate";
import { readFileSync } from "node:fs";
import { deflateSync } from "node:zlib";

// Prose for generated documents: the words of this repository's own docs, drawn in random order.
const WORDS = ["README.md", "docs/ARCHITECTURE.md", "docs/DEPLOY.md"]
  .map((file) =>
    readFileSync(`${import.meta.dirname}/../${file}`, "utf8").match(
      /\b[A-Za-z][a-z]{1,12}\b/g,
    ),
  )
  .flat()
  .filter((word) => word !== null);

/** A Word file with headings, paragraphs, lists, a table and one comment per 20 paragraphs. */
export function docx(paragraphs: number, seed: number, imageBytes = 0): Buffer {
  const random = seeded(seed);
  const body = Array.from({ length: paragraphs }, (_, i) => {
    const text = sentence(random, 60);
    if (i % 10 === 0) {
      return `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>${sentence(random, 5)}</w:t></w:r></w:p>`;
    }
    if (i % 10 === 5) {
      return `<w:tbl>${Array.from({ length: 4 }, () => `<w:tr>${Array.from({ length: 3 }, () => `<w:tc><w:tcPr><w:shd w:fill="C5E0B3"/></w:tcPr><w:p><w:r><w:t>${sentence(random, 3)}</w:t></w:r></w:p></w:tc>`).join("")}</w:tr>`).join("")}</w:tbl>`;
    }
    const comment =
      i % 20 === 1 ? `<w:r><w:commentReference w:id="${i}"/></w:r>` : "";
    const list =
      i % 10 === 7
        ? '<w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>'
        : "";
    return `<w:p>${list}<w:r><w:t xml:space="preserve">${text} </w:t></w:r><w:r><w:rPr><w:highlight w:val="yellow"/></w:rPr><w:t>${sentence(random, 4)}</w:t></w:r>${comment}</w:p>`;
  }).join("");
  const comments = Array.from(
    { length: Math.ceil(paragraphs / 20) },
    (_, i) => {
      return `<w:comment w:id="${i * 20 + 1}"><w:p><w:r><w:t>${sentence(random, 8)}</w:t></w:r></w:p></w:comment>`;
    },
  ).join("");
  const xmlns =
    'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';

  return Buffer.from(
    zipSync(
      {
        "word/document.xml": strToU8(
          `<?xml version="1.0" encoding="UTF-8"?><w:document ${xmlns}><w:body>${body}</w:body></w:document>`,
        ),
        "word/comments.xml": strToU8(
          `<?xml version="1.0" encoding="UTF-8"?><w:comments ${xmlns}>${comments}</w:comments>`,
        ),
        "word/media/image1.png": [png(imageBytes, seed), { level: 0 }],
        "word/styles.xml": strToU8(
          `<?xml version="1.0" encoding="UTF-8"?><w:styles ${xmlns}><w:style w:styleId="Heading1"><w:name w:val="heading 1"/></w:style></w:styles>`,
        ),
      },
      { mtime: new Date(2026, 0, 1) },
    ),
  );
}

/** A PDF of compressed Helvetica text, 40 lines a page, like an exported report. imageBytes
 * adds one image of that size, as a scan or a brochure carries. */
export function pdf(
  pages: number,
  seed: number,
  wordsPerLine = 12,
  imageBytes = 0,
): Buffer {
  const random = seeded(seed);
  const parts: Buffer[] = [];
  const offsets: number[] = [];
  let length = 0;
  const add = (part: Buffer | string): void => {
    const bytes = Buffer.from(part as string, "latin1");
    parts.push(bytes);
    length += bytes.length;
  };
  const object = (id: number, content: Array<Buffer | string>): void => {
    offsets[id] = length;
    add(`${id} 0 obj\n`);
    for (const part of content) add(part);
    add("\nendobj\n");
  };
  add("%PDF-1.7\n");
  object(1, ["<< /Type /Catalog /Pages 2 0 R >>"]);
  object(2, [
    `<< /Type /Pages /Count ${pages} /Kids [${Array.from({ length: pages }, (_, i) => `${4 + i * 2} 0 R`).join(" ")}] >>`,
  ]);
  object(3, [
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
  ]);
  for (let page = 0; page < pages; page += 1) {
    const lines = Array.from(
      { length: 40 },
      () => `(${sentence(random, wordsPerLine)}) Tj T*`,
    ).join("\n");
    const stream = deflateSync(
      Buffer.from(`BT /F1 10 Tf 14 TL 50 780 Td\n${lines}\nET`),
    );
    object(4 + page * 2, [
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + page * 2} 0 R >>`,
    ]);
    object(5 + page * 2, [
      `<< /Length ${stream.length} /Filter /FlateDecode >>\nstream\n`,
      stream,
      "\nendstream",
    ]);
  }
  const count = 5 + pages * 2;
  object(count - 1, [
    `<< /Type /XObject /Subtype /Image /Filter /DCTDecode /Length ${imageBytes} >>\nstream\n`,
    png(imageBytes, seed),
    "\nendstream",
  ]);
  const start = length;
  add(
    `xref\n0 ${count}\n0000000000 65535 f \n${offsets
      .slice(1)
      .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
      .join(
        "",
      )}trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`,
  );

  return Buffer.concat(parts);
}

/** A PNG header followed by noise. Only the magic bytes are read before Bedrock. */
export function png(bytes: number, seed: number): Buffer {
  const random = seeded(seed);
  const image = Buffer.alloc(bytes);
  for (let i = 0; i + 4 <= bytes; i += 4) {
    image.writeUInt32LE(Math.floor(random() * 2 ** 32), i);
  }
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(image);

  return image;
}

/** Plain text of about the given number of words, in paragraphs of 80. */
export function text(words: number, seed: number): Buffer {
  const random = seeded(seed);

  return Buffer.from(
    Array.from({ length: Math.ceil(words / 80) }, () =>
      sentence(random, 80),
    ).join("\n\n"),
  );
}

/** Mulberry32, so every run and both versions get the same documents. */
function seeded(seed: number): () => number {
  let state = seed;

  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;

    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
}

function sentence(random: () => number, words: number): string {
  return `${Array.from({ length: words }, () => WORDS[Math.floor(random() * WORDS.length)]).join(" ")}.`;
}
