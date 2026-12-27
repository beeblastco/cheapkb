import { TagBadge, TagSwatch } from "@/components/TagBadge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  useComboboxAnchor,
} from "@/components/ui/combobox";
import { TAG_COLOR_LABELS } from "@/lib/tag-colors";
import {
  DEFAULT_TAG_COLOR,
  type Tag,
  TAG_COLORS,
  type TagColor,
} from "@/lib/types";
import { cn } from "@/lib/utils";
import { Combobox as ComboboxPrimitive } from "@base-ui/react/combobox";
import { ArrowLeft, Check, Palette, Plus, Trash2 } from "lucide-react";
import {
  memo,
  startTransition,
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";

// The "create" row lives in the same item list as real tags so it is reachable
// by keyboard. The leading NUL keeps a tag named "create:x" from colliding.
const CREATE_PREFIX = "\u0000create:";
// The popup opens with this many rows; the rest mount in the background.
const FIRST_ROWS = 20;
// Beyond this many tags the rest fold behind "N more" until expanded.
const VISIBLE_TAGS = 6;

// Moving the highlight re-renders the two rows it touches, not every tag.
const MemoTagRow = memo(TagRow);

export function TagPicker({
  value,
  tags,
  error,
  colorOf,
  onChange,
  onCreate,
  onRecolor,
  onDeleteTag,
  onOpenChange,
  disabled,
}: {
  value: string[];
  tags: Tag[];
  error?: string | null;
  colorOf: (name: string) => TagColor;
  onChange: (next: string[]) => void;
  onCreate: (name: string) => Promise<Tag>;
  onRecolor: (name: string, color: TagColor) => Promise<void>;
  onDeleteTag: (name: string) => Promise<void>;
  onOpenChange?: (open: boolean) => void;
  disabled?: boolean;
}) {
  const [inputValue, setInputValue] = useState("");
  const [pendingDelete, setPendingDelete] = useState<Tag | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  // Swaps the popup's contents rather than nesting a menu: Combobox builds no
  // FloatingTree, so a portalled menu would dismiss the popup rendering it.
  const [recoloring, setRecoloring] = useState<Tag | null>(null);
  // The row's buttons sit inside a role=option, so assistive tech cannot reach
  // them. Shortcuts act on the highlighted tag to keep both actions available.
  const [highlighted, setHighlighted] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [allRows, setAllRows] = useState(false);
  // Selected tags as the popup opened; they list first and stay put while toggled.
  // They lead while it is closed too, as it opens at a selected tag's position.
  const [openedWith, setOpenedWith] = useState<string[] | null>(null);
  const pinned = openedWith ?? value;
  const shortcutHintId = useId();
  const anchor = useComboboxAnchor();

  // A request can settle after the popup closed, so it reads the selection and
  // the handler of that moment, not those from when it started.
  const latest = useRef({ onChange: onChange, value: value });
  useLayoutEffect(() => {
    latest.current = { onChange: onChange, value: value };
  });

  const shown = expanded ? value : value.slice(0, VISIBLE_TAGS);
  const hiddenCount = value.length - shown.length;
  const query = inputValue.trim();
  const lowerQuery = query.toLowerCase();

  // A document can carry a tag that is no longer in the tag list. It is listed
  // too, or there would be no row to unselect it with.
  const matches = useMemo(() => {
    const unlisted = dedupe([...pinned, ...value]).filter(
      (name) => !hasTag(tags, name),
    );
    const found = [
      ...tags,
      ...unlisted.map((name) => ({ color: colorOf(name), name: name })),
    ].filter(
      (tag) => !lowerQuery || tag.name.toLowerCase().includes(lowerQuery),
    );
    const isPinned = (tag: Tag): boolean =>
      pinned.some((name) => isSameTag(name, tag.name));

    return [
      ...found.filter((tag) => isPinned(tag)),
      ...found.filter((tag) => !isPinned(tag)),
    ];
  }, [colorOf, lowerQuery, pinned, tags, value]);

  const canCreate = query.length > 0 && !hasTag(tags, query);

  // Root needs the same list we render, in the same order, to drive keyboard
  // highlighting. Filtering is ours, so `filter` is disabled below.
  const items = useMemo(() => {
    const names = matches.map((tag) => tag.name);
    return canCreate ? [...names, `${CREATE_PREFIX}${query}`] : names;
  }, [matches, canCreate, query]);

  const selectedSet = useMemo(
    () => new Set(value.map((name) => name.toLowerCase())),
    [value],
  );

  const requestDelete = useCallback((tag: Tag) => {
    setDeleteError(null);
    setPendingDelete(tag);
  }, []);

  /** Combobox selection handler. Picking the create row adds the tag right away
   * and creates it on the server, dropping it again if that fails. */
  function handleValueChange(next: string[]) {
    setInputValue("");

    const createEntry = next.find((entry) => entry.startsWith(CREATE_PREFIX));
    if (!createEntry) {
      onChange(next);
      return;
    }

    const name = createEntry.slice(CREATE_PREFIX.length);
    onChange(dedupe([...next.filter((entry) => entry !== createEntry), name]));
    void onCreate(name)
      .then((saved) => {
        // The server owns canonical casing.
        if (saved.name !== name) {
          latest.current.onChange(
            replaceTag(latest.current.value, name, saved.name),
          );
        }
        return saved;
      })
      .catch(() => {
        latest.current.onChange(withoutTag(latest.current.value, name));
      });
  }

  /** Deletes the tag awaiting confirmation and removes it from the value. */
  async function confirmDelete() {
    const tag = pendingDelete;
    if (!tag) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await onDeleteTag(tag.name);
    } catch (caught) {
      // Stay open so the failure is visible next to the action that caused it.
      setDeleteError((caught as Error).message);
      return;
    } finally {
      setDeleting(false);
    }
    // Another tag's confirm may have opened meanwhile; it stays.
    setPendingDelete((current) => (current === tag ? null : current));
    latest.current.onChange(withoutTag(latest.current.value, tag.name));
  }

  /** Keyboard shortcuts on the highlighted tag: Ctrl+K recolors it and
   * Ctrl+Backspace asks to delete it. */
  function handleShortcut(event: React.KeyboardEvent) {
    if (!event.ctrlKey || recoloring) return;
    const tag = tags.find((candidate) => candidate.name === highlighted);
    if (!tag) return;
    if (event.key === "k") {
      event.preventDefault();
      setRecoloring(tag);
    } else if (event.key === "Backspace") {
      event.preventDefault();
      requestDelete(tag);
    }
  }

  /** Runs before the Combobox moves the highlight. A key that reaches past the
   * first rows mounts the rest now, or it would land on a wrong tag. */
  function handleKeyDown(event: React.KeyboardEvent) {
    const reachesPast =
      event.key === "ArrowDown"
        ? highlighted === matches[FIRST_ROWS - 1]?.name
        : event.key === "ArrowUp" || event.key === "End";
    if (!allRows && reachesPast) flushSync(() => setAllRows(true));
    handleShortcut(event);
  }

  return (
    <>
      <Combobox
        disabled={disabled}
        filter={null}
        inputValue={inputValue}
        isItemEqualToValue={isSameTag}
        // While the color panel is up its swatches are the only targets, so the
        // tag list is withdrawn from keyboard navigation.
        items={recoloring ? [] : items}
        multiple
        onInputValueChange={setInputValue}
        onItemHighlighted={(item) => setHighlighted(item ?? null)}
        onOpenChange={(open) => {
          if (open) setOpenedWith(value);
          else setRecoloring(null);
          onOpenChange?.(open);
        }}
        onOpenChangeComplete={(open) => {
          if (!open) setOpenedWith(null);
          startTransition(() => setAllRows(open));
        }}
        onValueChange={handleValueChange}
        value={value}
      >
        <div className="flex flex-wrap items-center gap-1" ref={anchor}>
          {shown.map((name) => (
            <TagBadge color={colorOf(name)} key={name} name={name} />
          ))}
          {/* Wrap together, so the + never sits on a line of its own. */}
          <span className="flex items-center gap-1">
            {value.length > VISIBLE_TAGS ? (
              <Button
                aria-expanded={expanded}
                className="-my-0.5"
                onClick={() => setExpanded(!expanded)}
                size="xs"
                variant="ghost"
              >
                {expanded ? "Show less" : `${hiddenCount} more`}
              </Button>
            ) : null}
            <ComboboxPrimitive.Trigger
              aria-label={value.length ? "Edit tags" : "Add tags"}
              className="-my-0.5 disabled:cursor-not-allowed"
              render={
                <Button
                  size={value.length ? "icon-xs" : "xs"}
                  variant="outline"
                />
              }
            >
              <Plus />
              {value.length ? null : "Add tags"}
            </ComboboxPrimitive.Trigger>
          </span>
        </div>
        <span className="sr-only" id={shortcutHintId}>
          Type to find or create a tag. With a tag highlighted, press Control+K
          to change its color or Control+Backspace to delete it.
        </span>

        <ComboboxContent anchor={anchor}>
          {/* Stays mounted under the color panel, so keyboard focus is never lost. */}
          <ComboboxInput
            aria-describedby={shortcutHintId}
            aria-keyshortcuts="Control+K Control+Backspace"
            aria-label="Find or create a tag"
            onKeyDown={handleKeyDown}
            placeholder="Find or create a tag"
            showTrigger={false}
          />
          {recoloring ? (
            <ColorPanel
              current={colorOf(recoloring.name)}
              name={recoloring.name}
              onBack={() => setRecoloring(null)}
              onPick={(color) => {
                setRecoloring(null);
                void onRecolor(recoloring.name, color).catch(() => {});
              }}
            />
          ) : (
            <>
              {error ? (
                <Alert variant="destructive">
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              ) : null}
              <ComboboxEmpty>
                {tags.length
                  ? "No matching tag."
                  : "Type to create your first tag."}
              </ComboboxEmpty>
              <ComboboxList>
                {matches
                  .slice(0, allRows ? undefined : FIRST_ROWS)
                  .map((tag) => (
                    <MemoTagRow
                      colorOf={colorOf}
                      disabled={disabled}
                      highlighted={highlighted === tag.name}
                      inTagList={tags.includes(tag)}
                      key={tag.name}
                      onRecolor={setRecoloring}
                      onRequestDelete={requestDelete}
                      selected={selectedSet.has(tag.name.toLowerCase())}
                      tag={tag}
                    />
                  ))}
                {canCreate ? (
                  <ComboboxItem
                    showIndicator={false}
                    value={`${CREATE_PREFIX}${query}`}
                  >
                    <Plus className="text-muted-foreground" />
                    <span className="text-muted-foreground">Create</span>
                    <TagBadge color={DEFAULT_TAG_COLOR} name={query} />
                  </ComboboxItem>
                ) : null}
              </ComboboxList>
            </>
          )}
        </ComboboxContent>
      </Combobox>

      {/* Outside the Combobox: the popup closes when this opens, which would
          unmount the dialog with it. */}
      <AlertDialog
        onOpenChange={(open) => {
          if (open) return;
          setPendingDelete(null);
          setDeleteError(null);
        }}
        open={Boolean(pendingDelete)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Delete tag “{pendingDelete?.name}”?
            </AlertDialogTitle>
            <AlertDialogDescription>
              This removes it from your tag list and unselects it here.
              Documents already tagged with it keep the tag until you edit them.
              This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {deleteError ? (
            <p className="text-sm text-destructive">{deleteError}</p>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
            {/* A plain Button, not AlertDialogAction: that renders a Close,
                which would dismiss the dialog before a failure can show. */}
            <Button
              disabled={deleting}
              onClick={() => void confirmDelete()}
              variant="destructive"
            >
              {deleting ? "Deleting…" : "Delete"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/** One tag in the picker list. Its recolor and delete buttons show on the highlighted
 * row, and on every row on touch. */
function TagRow({
  colorOf,
  disabled,
  highlighted,
  inTagList,
  onRecolor,
  onRequestDelete,
  selected,
  tag,
}: {
  colorOf: (name: string) => TagColor;
  disabled?: boolean;
  highlighted: boolean;
  inTagList: boolean;
  onRecolor: (tag: Tag) => void;
  onRequestDelete: (tag: Tag) => void;
  selected: boolean;
  tag: Tag;
}) {
  return (
    <ComboboxItem
      className="cursor-pointer"
      showIndicator={false}
      value={tag.name}
    >
      <TagSwatch color={colorOf(tag.name)} />
      <span className="min-w-0 flex-1 truncate">{tag.name}</span>

      {/* The row itself selects the tag, so the action buttons have to keep
          their clicks from reaching it. A tag outside the list has none. */}
      {inTagList ? (
        <div
          className={cn(
            "-my-1 flex items-center pointer-coarse:visible",
            highlighted ? "visible" : "invisible",
          )}
          onClick={(event) => event.stopPropagation()}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <Button
            aria-label={`Change color of ${tag.name}`}
            disabled={disabled}
            onClick={() => onRecolor(tag)}
            size="icon-xs"
            variant="ghost"
          >
            <Palette />
          </Button>
          <Button
            aria-label={`Delete tag ${tag.name}`}
            disabled={disabled}
            onClick={() => onRequestDelete(tag)}
            size="icon-xs"
            variant="ghost"
          >
            <Trash2 />
          </Button>
        </div>
      ) : null}
      {selected ? <Check className="text-muted-foreground" /> : null}
    </ComboboxItem>
  );
}

/** Color list shown in place of the tags while recoloring one. Padding matches
 * ComboboxList so the panel aligns with the list it replaces. */
function ColorPanel({
  current,
  name,
  onBack,
  onPick,
}: {
  current: TagColor;
  name: string;
  onBack: () => void;
  onPick: (color: TagColor) => void;
}) {
  return (
    <div className="flex flex-col p-1.5">
      <div className="flex items-center">
        <Button
          aria-label="Back to tags"
          onClick={onBack}
          size="icon-xs"
          variant="ghost"
        >
          <ArrowLeft />
        </Button>
        <span className="min-w-0 truncate text-xs text-muted-foreground">
          Color for “{name}”
        </span>
      </div>
      {TAG_COLORS.map((option) => (
        <Button
          className="justify-start"
          key={option}
          onClick={() => onPick(option)}
          variant="ghost"
        >
          <TagSwatch color={option} />
          <span className="flex-1 text-left">{TAG_COLOR_LABELS[option]}</span>
          {option === current ? (
            <Check className="text-muted-foreground" />
          ) : null}
        </Button>
      ))}
    </div>
  );
}

function dedupe(names: string[]): string[] {
  const next: string[] = [];
  for (const name of names) {
    if (!next.some((existing) => isSameTag(existing, name))) next.push(name);
  }
  return next;
}

function hasTag(tags: Tag[], name: string): boolean {
  return tags.some((tag) => isSameTag(tag.name, name));
}

/** The server treats tags that differ only in case as one. */
function isSameTag(first: string, second: string): boolean {
  return first.toLowerCase() === second.toLowerCase();
}

function replaceTag(names: string[], from: string, to: string): string[] {
  return dedupe(
    names.map((name) => {
      return isSameTag(name, from) ? to : name;
    }),
  );
}

function withoutTag(names: string[], name: string): string[] {
  return names.filter((entry) => !isSameTag(entry, name));
}
