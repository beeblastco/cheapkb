import type { Document } from "@/lib/types";

// The API's caps on a whole folder path and on each name in it.
const MAX_FOLDER_BYTES = 512;
const MAX_FOLDER_NAME_LENGTH = 100;

/** How many documents and staged files sit in each folder or anywhere under it, so a folder
 * counts its files before Sync; "" counts all of them. A document being deleted counts nowhere,
 * so a deleted folder empties at once. */
export function folderCounts(
  documents: Document[],
  staged: string[],
): Map<string, number> {
  const counts = new Map<string, number>();
  const kept = documents.filter((document) => document.status !== "DELETING");
  for (const folder of [...kept.map(placedIn), ...staged]) {
    for (const path of withAncestors(folder)) {
      counts.set(path, (counts.get(path) ?? 0) + 1);
    }
  }

  return counts;
}

/** The last name in a path: "b" for "a/b/". */
export function folderName(path: string): string {
  return path.slice(0, -1).split("/").pop() ?? "";
}

/** Every folder in tree order, parents before children: the empty folders the API lists and
 * the folders documents not being deleted sit in, with all their parents. */
export function folderPaths(
  documents: Document[],
  markers: string[],
): string[] {
  const paths = new Set<string>();
  const kept = documents.filter((document) => document.status !== "DELETING");
  for (const folder of [...markers, ...kept.map(placedIn)]) {
    for (const path of withAncestors(folder)) {
      if (path) paths.add(path);
    }
  }

  return [...paths].sort(comparePaths);
}

/** Whether a folder has every document loaded: its own listing or one above it has ended.
 * pages holds each listed folder's next page cursor, or null once it has every document. */
export function isListed(
  pages: Record<string, string | null>,
  folder: string,
): boolean {
  return withAncestors(folder).some((path) => pages[path] === null);
}

/** Whether the API takes a picked or dropped path such as "a/b/" ("" for the top level).
 * Mirrors the API's rule, which counts names composed, as macOS names arrive decomposed. */
export function isValidFolderPath(path: string): boolean {
  const composed = path.normalize("NFC");
  const names = composed.split("/").slice(0, -1);

  return (
    new TextEncoder().encode(composed).length <= MAX_FOLDER_BYTES &&
    names.every(
      (name) =>
        Boolean(name.trim()) &&
        name !== "." &&
        name !== ".." &&
        name.length <= MAX_FOLDER_NAME_LENGTH &&
        !/\p{Cc}/u.test(name),
    )
  );
}

/** The folder that holds a path: "a/" for "a/b/", "" for "a/". */
export function parentOf(path: string): string {
  const names = path.split("/").slice(0, -2);

  return names.length ? `${names.join("/")}/` : "";
}

/** Where a document is, counting a move still running as done, as the API does. */
export function placedIn(document: Document): string {
  return document.movingTo ?? document.folder ?? "";
}

/** Why a folder name is refused, or "" when it is fine. Mirrors the API's rule. */
export function validateFolderName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "Enter a name.";
  if (trimmed.includes("/")) return "Names can't contain /.";
  if (trimmed === "." || trimmed === "..") return "Pick another name.";
  if (/\p{Cc}/u.test(trimmed)) return "Names can't contain control characters.";
  if (trimmed.length > MAX_FOLDER_NAME_LENGTH) {
    return `Up to ${MAX_FOLDER_NAME_LENGTH} characters.`;
  }

  return "";
}

/** A path and every folder above it, top first: "", "a/", "a/b/" for "a/b/". */
export function withAncestors(path: string): string[] {
  const names = path.split("/").slice(0, -1);

  return [
    "",
    ...names.map((_, index) => `${names.slice(0, index + 1).join("/")}/`),
  ];
}

/** Orders paths name by name, so each folder comes right before its children. */
function comparePaths(left: string, right: string): number {
  const leftNames = left.split("/");
  const rightNames = right.split("/");
  for (
    let index = 0;
    index < Math.min(leftNames.length, rightNames.length);
    index += 1
  ) {
    const order = leftNames[index].localeCompare(rightNames[index]);
    if (order) return order;
  }

  return leftNames.length - rightNames.length;
}
