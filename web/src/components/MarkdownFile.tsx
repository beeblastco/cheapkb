import { parseMarkdown, type MarkdownTree } from "@/lib/markdown";
import { defaultHandlers } from "mdast-util-to-hast";
import {
  Fragment,
  memo,
  startTransition,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
} from "react";
import Markdown from "react-markdown";

type ListProps = Omit<ComponentProps<"ol">, "ref"> & { node?: unknown };
type ListItemHandler = typeof defaultHandlers.listItem;
type ListItemParent = Parameters<ListItemHandler>[2];

// Shorter files draw in one go, well within a moment.
const LONG_CHARS = 64 * 1024;
// Items added to a long list at a time, so the page stays responsive while it draws.
const LIST_STEP = 1000;
const LONG_COMPONENTS = {
  ol: ({ node: _node, ...props }: ListProps) => (
    <LongList {...props} tag="ol" />
  ),
  ul: ({ node: _node, ...props }: ListProps) => (
    <LongList {...props} tag="ul" />
  ),
};
const listSpacing = new WeakMap<object, ListItemParent>();
const LONG_OPTIONS = { handlers: { listItem: renderListItem } };
const MemoBlocks = memo(Blocks);

/** Markdown without raw HTML. A long file is parsed and drawn from the top in short steps. */
export function MarkdownFile({ text }: { text: string }): React.JSX.Element {
  return text.length > LONG_CHARS ? (
    <LongMarkdown key={text} text={text} />
  ) : (
    <Markdown>{text}</Markdown>
  );
}

/** Some blocks of a long file, already parsed. */
function Blocks({ tree }: { tree: MarkdownTree }): React.JSX.Element {
  return (
    <Markdown
      components={LONG_COMPONENTS}
      remarkPlugins={[[setParsed, tree]]}
      remarkRehypeOptions={LONG_OPTIONS}
    />
  );
}

/** A list that starts with its first items and adds the rest in short steps. */
function LongList({
  children,
  tag: Tag,
  ...props
}: ListProps & { tag: "ol" | "ul" }): React.JSX.Element {
  const list = useRef<HTMLOListElement & HTMLUListElement>(null);
  const lastItem = useRef<Element | null>(null);
  const [shown, setShown] = useState(1);
  // Each group keeps its element, so a step only draws the new one.
  const groups = useMemo(() => {
    const items = Array.isArray(children) ? children : [children];
    return Array.from(
      { length: Math.ceil(items.length / LIST_STEP) },
      (_, i) => (
        <Fragment key={i}>
          {items.slice(i * LIST_STEP, (i + 1) * LIST_STEP)}
        </Fragment>
      ),
    );
  }, [children]);
  const { length } = groups;

  // Safari holds the text being read when a list above it grows only since version 27.
  useLayoutEffect(() => {
    const before = lastItem.current;
    const after = (lastItem.current = list.current!.lastElementChild);
    if (!before || CSS.supports("overflow-anchor", "none")) return;
    const view = before.closest("[data-preview-scroll]")!;
    const { bottom } = before.getBoundingClientRect();
    if (bottom <= view.getBoundingClientRect().top)
      view.scrollTop += after!.getBoundingClientRect().bottom - bottom;
  });

  useEffect(() => {
    if (shown >= length) return undefined;
    const timer = setTimeout(() => startTransition(() => setShown(shown + 1)));
    return () => clearTimeout(timer);
  }, [length, shown]);

  return (
    <Tag {...props} ref={list}>
      {groups.slice(0, shown)}
    </Tag>
  );
}

/** Parses and draws a long file between other work. Closing it or opening another stops it. */
function LongMarkdown({ text }: { text: string }): React.JSX.Element {
  const [blocks, setBlocks] = useState<MarkdownTree[]>([]);

  useEffect(() => {
    const parts = parseMarkdown(text);
    let timer = setTimeout(readNext);
    function readNext(): void {
      const { done, value } = parts.next();
      if (done) return;
      if (value) startTransition(() => setBlocks((drawn) => [...drawn, value]));
      timer = setTimeout(readNext);
    }
    return () => clearTimeout(timer);
  }, [text]);

  if (blocks.length === 0)
    return <p className="text-sm text-muted-foreground">Loading…</p>;

  // The renderer puts a line break between blocks, so searching and copying keep it here too.
  return (
    <>
      {blocks.map((tree, index) => (
        // oxlint-disable-next-line react/no-array-index-key -- blocks are only ever added at the end
        <Fragment key={index}>
          {index > 0 && "\n"}
          <MemoBlocks tree={tree} />
        </Fragment>
      ))}
    </>
  );
}

/** The usual list item, but the list is checked for spacing once, not again for every item. */
function renderListItem(
  ...[state, node, parent]: Parameters<ListItemHandler>
): ReturnType<ListItemHandler> {
  if (parent?.type !== "list")
    return defaultHandlers.listItem(state, node, parent);
  let list = listSpacing.get(parent);
  if (!list) {
    const spread =
      parent.spread ||
      parent.children.some((item) => item.spread ?? item.children.length > 1);
    list = { ...parent, children: [], spread: spread };
    listSpacing.set(parent, list);
  }
  return defaultHandlers.listItem(state, node, list);
}

/** Hands react-markdown a tree that is already parsed instead of text. */
function setParsed(this: { parser?: unknown }, tree: MarkdownTree): void {
  this.parser = () => tree;
}
