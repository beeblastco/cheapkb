import { fromMarkdown } from "mdast-util-from-markdown";

export type MarkdownTree = ReturnType<typeof fromMarkdown>;
type MarkdownNode = MarkdownTree["children"][number];
type Definition = Extract<MarkdownNode, { type: "definition" }>;
type Part = {
  definitions: Definition[];
  joinsList: boolean;
  source: string;
  tree: MarkdownTree;
};

// How far a part runs before it looks for a place to end; one this long parses in milliseconds.
const PART_CHARS = 32 * 1024;
// A heading, or unindented text after a blank line that is no list item: either is past any list
// or quote, so only code or HTML can still be open.
const BLOCK_START =
  /\n(?:(?=#{1,6}[ \t])|[ \t\r]*\n(?=[^\s\d])(?![-+*](?:\s|$)))/;
// A list item right under a line of text. It must hold more than markers: "- - -" is a rule.
const ITEM_START =
  /[^\s][ \t\r]*\n(?=(?:[-+*]|\d{1,9}[.)])[ \t]+[-*_ \t]*[^\s\-*_])/;

/** Parses long Markdown in short steps, as one parse slows with the square of the length. Each
 * step yields the next finished blocks or null; together they equal one parse of the whole text. */
export function* parseMarkdown(text: string): Generator<MarkdownTree | null> {
  // A link's target can sit anywhere in the file, so linked text is read through once first.
  const parts = text.includes("]:") ? linkParts(text) : splitParts(text);
  let held: Part | null = null;
  for (const part of parts) {
    if (!part) yield null;
    else if (held && part.joinsList) {
      joinLists(held.tree, part.tree);
      yield null;
    } else {
      if (held) yield withDefinitions(held);
      held = part;
    }
  }
  if (held) yield withDefinitions(held);
}

function collectDefinitions(
  node: MarkdownTree | MarkdownNode,
  found: Definition[],
): void {
  if (node.type === "definition") found.push(node);
  if ("children" in node)
    for (const child of node.children) collectDefinitions(child, found);
}

/** Whether text ends in a code or HTML block, which may still be open or count blank lines. */
function endsInCode(node: MarkdownTree | MarkdownNode): boolean {
  if (node.type === "code" || node.type === "html") return true;
  if (!("children" in node)) return false;
  const last = node.children[node.children.length - 1];
  return last !== undefined && endsInCode(last);
}

/** The first place at or after `from` that may end a part, a new block before a list item. */
function findCut(text: string, from: number): { end: number; item: boolean } {
  for (let at = from; at < text.length; at += PART_CHARS) {
    const slice = text.slice(at, at + PART_CHARS);
    const block = BLOCK_START.exec(slice);
    const match = block ?? ITEM_START.exec(slice);
    if (match) return { end: at + match.index + match[0].length, item: !block };
  }
  return { end: text.length, item: false };
}

/** Moves the blocks of `next` into `tree`, whose last list goes on in the first one of `next`. */
function joinLists(tree: MarkdownTree, next: MarkdownTree): void {
  const list = tree.children[tree.children.length - 1];
  const [first, ...rest] = next.children;
  if (list?.type !== "list" || first?.type !== "list") return;
  for (const item of first.children) list.children.push(item);
  list.spread = Boolean(list.spread) || Boolean(first.spread);
  for (const node of rest) tree.children.push(node);
}

/** Tells the parser which links the rest of the file defines; it reads "[x]" as text otherwise. */
function knowDefinitions(
  names: string[],
): NonNullable<
  NonNullable<Parameters<typeof fromMarkdown>[1]>["extensions"]
>[number] {
  return {
    flowInitial: {
      null: {
        tokenize: function (_effects, _ok, nok) {
          const { defined } = this.parser;
          if (defined.length === 0)
            for (const name of names) defined.push(name);
          return nok;
        },
      },
    },
  };
}

/** Reads every link definition, then parses again the parts that could use one. */
function* linkParts(text: string): Generator<Part | null> {
  const parts: Part[] = [];
  const definitions: Definition[] = [];
  for (const part of splitParts(text)) {
    if (part) {
      parts.push(part);
      collectDefinitions(part.tree, definitions);
    }
    yield null;
  }

  const names = definitions.map((node) => node.identifier.toUpperCase());
  const extensions = [knowDefinitions(names)];
  for (const part of parts)
    yield {
      ...part,
      definitions: definitions,
      tree:
        names.length > 0 && part.source.includes("[")
          ? fromMarkdown(part.source, { extensions: extensions })
          : part.tree,
    };
}

/** What tells two lists apart: the bullet, or the mark after the number. */
function listMarker(text: string, at: number): string | undefined {
  return /^\d*([-+*.)])/.exec(text.slice(at, at + 10))?.[1];
}

/** Cuts text where the parser has nothing open but, at most, a list the next part goes on with. */
function* splitParts(text: string): Generator<Part | null> {
  let joinsList = false;
  let length = PART_CHARS;
  for (let start = 0; start < text.length;) {
    const { end, item } = findCut(text, start + length);
    const source = text.slice(start, end);
    const tree = fromMarkdown(source);
    const last = tree.children[tree.children.length - 1];
    const open =
      end < text.length &&
      (item
        ? last?.type !== "list" ||
          listMarker(source, last.position?.start.offset ?? 0) !==
            listMarker(text, end)
        : endsInCode(tree));
    if (open) {
      // Twice as far each time, so one huge code block is not parsed again and again.
      length = 2 * (end - start);
      yield null;
      continue;
    }
    yield {
      definitions: [],
      joinsList: joinsList,
      source: source,
      tree: tree,
    };
    joinsList = item;
    length = PART_CHARS;
    start = end;
  }
}

function withDefinitions({ definitions, tree }: Part): MarkdownTree {
  return { ...tree, children: [...definitions, ...tree.children] };
}
