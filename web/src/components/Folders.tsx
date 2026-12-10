import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { FieldError } from "@/components/ui/field";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import { startHold } from "@/hooks/use-move-drag";
import { folderName, parentOf } from "@/lib/folders";
import type { Document } from "@/lib/types";
import {
  ChevronDown,
  ChevronRight,
  Eye,
  File,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  Pencil,
  Trash2,
} from "lucide-react";
import { useEffect, useState } from "react";

// Holding a dragged item over a closed folder this long opens it.
const HOVER_OPEN_MS = 1000;
const INDENT_PX = 12;
// A folder shows this many files at first and this many more per "more" click, so a big
// folder costs no more to draw than a small one.
const FILES_SHOWN = 50;

// What the tree knows of a document: its id, title, and the folder it shows in.
export type TreeFile = Pick<Document, "documentId" | "folder" | "title">;
// A folder by its path, or a document, that a tree row, menu or action works on.
export type TreeTarget = { path: string } | { document: TreeFile };
// A name being typed in the tree: a new folder, or a new name for a folder or a document.
export type Naming =
  | { kind: "new"; parent: string }
  | { kind: "rename"; path: string }
  | { document: TreeFile; kind: "file" };

// What the tree asks of the page; one stable object, so the memoized tree skips renders.
export interface TreeActions {
  cut: (target: TreeTarget) => void;
  delete: (target: TreeTarget) => void;
  drag: (event: React.PointerEvent, target: TreeTarget) => void;
  expand: (path: string, expand: boolean) => void;
  hold: (target: TreeTarget) => void;
  loadMore: (path: string) => void;
  name: (naming: Naming | null) => void;
  open: (target: TreeTarget) => void;
  paste: (path: string) => void;
  // Saves a typed name and returns why it is refused, or "" once taken.
  submitName: (naming: Naming, name: string) => string;
}

type TreeRow =
  | { depth: number; key: string; kind: "folder"; path: string }
  | { depth: number; document: TreeFile; key: string; kind: "file" }
  | { count: number; depth: number; key: string; kind: "more"; path: string }
  | { depth: number; key: string; kind: "new"; parent: string };

/** The actions a held row offers on touch, in a sheet at the bottom of the screen within
 * reach of the thumb. Opens while target is set. */
export function ActionSheet({
  onClose,
  onDelete,
  onMove,
  onName,
  onOpen,
  target,
}: {
  onClose: () => void;
  onDelete: (target: TreeTarget) => void;
  onMove: (target: TreeTarget) => void;
  onName: (naming: Naming) => void;
  onOpen: (target: TreeTarget) => void;
  target: TreeTarget | null;
}): React.JSX.Element {
  // The last target, so the sheet keeps its text while it slides away.
  const [shown, setShown] = useState<TreeTarget | null>(null);
  if (target && target !== shown) setShown(target);
  const name = shown ? targetName(shown) : "";
  const isFolder = shown !== null && "path" in shown;
  const act = (run: (target: TreeTarget) => void): (() => void) => {
    return () => {
      onClose();
      if (shown) run(shown);
    };
  };

  return (
    <Sheet onOpenChange={(open) => !open && onClose()} open={target !== null}>
      <SheetContent side="bottom">
        <SheetHeader>
          <SheetTitle>
            <span className="block truncate">{name}</span>
          </SheetTitle>
          <div className="flex flex-col pb-safe">
            {isFolder ? (
              <Button
                className="cursor-pointer justify-start"
                onClick={act((folder) => {
                  if ("path" in folder)
                    onName({ kind: "new", parent: folder.path });
                })}
                size="lg"
                variant="ghost"
              >
                <FolderPlus data-icon="inline-start" />
                New folder inside
              </Button>
            ) : (
              <Button
                className="cursor-pointer justify-start"
                onClick={act(onOpen)}
                size="lg"
                variant="ghost"
              >
                <Eye data-icon="inline-start" />
                Open
              </Button>
            )}
            <Button
              className="cursor-pointer justify-start"
              onClick={act((renamed) => onName(namingFor(renamed)))}
              size="lg"
              variant="ghost"
            >
              <Pencil data-icon="inline-start" />
              Rename
            </Button>
            <Button
              className="cursor-pointer justify-start"
              onClick={act(onMove)}
              size="lg"
              variant="ghost"
            >
              <FolderInput data-icon="inline-start" />
              Move
            </Button>
            <Button
              className="cursor-pointer justify-start"
              onClick={act(onDelete)}
              size="lg"
              variant="destructive"
            >
              <Trash2 data-icon="inline-start" />
              Delete
            </Button>
          </div>
        </SheetHeader>
      </SheetContent>
    </Sheet>
  );
}

/** Confirms deleting a folder with everything in it, files waiting for Sync included. Opens
 * while path is set. */
export function DeleteFolderDialog({
  counts,
  onClose,
  onConfirm,
  path,
}: {
  counts: Map<string, number>;
  onClose: () => void;
  onConfirm: (path: string) => void;
  path: string | null;
}): React.JSX.Element {
  // The last folder asked about, so the text holds while the dialog fades out.
  const [shown, setShown] = useState("");
  if (path && path !== shown) setShown(path);
  const count = counts.get(shown) ?? 0;

  return (
    <AlertDialog
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      open={path !== null}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            Delete folder {folderName(shown)}?
          </AlertDialogTitle>
          <AlertDialogDescription>
            {count
              ? `${shown.slice(0, -1)} and its ${count} ${count === 1 ? "file" : "files"} will be removed, with the sources, parsed content, chunks and vectors of those already uploaded.`
              : `${shown.slice(0, -1)} and its subfolders will be removed.`}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            onClick={() => onConfirm(shown)}
            variant="destructive"
          >
            Delete
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** The folder button below lg and the sheet it raises from the bottom, holding the tree. */
export function FolderSheet({
  children,
  current,
  onOpenChange,
  open,
  title,
}: {
  children: React.ReactNode;
  current: string;
  onOpenChange: (open: boolean) => void;
  open: boolean;
  title: string;
}): React.JSX.Element {
  return (
    <Sheet onOpenChange={onOpenChange} open={open}>
      <SheetTrigger
        render={
          <Button
            className="cursor-pointer lg:hidden thumb:flex-1"
            variant="outline"
          />
        }
      >
        <Folder data-icon="inline-start" />
        <span className="max-w-32 truncate">
          {current ? folderName(current) : "Folders"}
        </span>
      </SheetTrigger>
      <SheetContent className="max-h-[80dvh]" side="bottom">
        <SheetHeader>
          <SheetTitle>
            <span className="block truncate">{title}</span>
          </SheetTitle>
          <div className="flex max-h-[60dvh] flex-col overflow-y-auto pb-safe">
            {children}
          </div>
        </SheetHeader>
      </SheetContent>
    </Sheet>
  );
}

/** The VS Code style tree of folders and loaded files, with keys and, with menu, right-click on
 * the focused row. With pick, it lists folders under a top-level row to choose a Move target. */
export function FolderTree({
  actions,
  counts,
  dropTarget,
  expanded,
  files,
  folders,
  hint,
  landed,
  loading,
  menu,
  more,
  naming,
  open,
  pick,
}: {
  actions: TreeActions;
  counts: Map<string, number>;
  dropTarget: string | null;
  expanded: string[];
  // Loaded documents not being deleted, by the folder they sit in, in name order.
  files: Map<string, TreeFile[]>;
  folders: string[];
  hint: string;
  landed: string | null;
  loading: boolean;
  menu: boolean;
  // How many documents directly in a folder have yet to load.
  more: Map<string, number>;
  naming: Naming | null;
  open: string;
  pick: boolean;
}): React.JSX.Element {
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const [menuTarget, setMenuTarget] = useState<TreeTarget | null>(null);
  // How many files each folder shows, past the first FILES_SHOWN.
  const [shown, setShown] = useState<Record<string, number>>({});
  const rows = treeRows(folders, files, more, shown, expanded, naming, pick);
  const tabKey = rows.some((row) => row.key === focusKey)
    ? focusKey
    : rows[0]?.key;

  // Holding a drag on a closed folder opens it, so a drop can reach its subfolders.
  useEffect(() => {
    if (!dropTarget || expanded.includes(dropTarget)) return;
    const timer = window.setTimeout(
      () => actions.expand(dropTarget, true),
      HOVER_OPEN_MS,
    );
    return () => window.clearTimeout(timer);
  }, [actions, dropTarget, expanded]);

  /** Shows a folder's next files, loading them first when too few are loaded. */
  function showMore(path: string): void {
    const next = (shown[path] ?? FILES_SHOWN) + FILES_SHOWN;
    setShown({ ...shown, [path]: next });
    if ((files.get(path)?.length ?? 0) < next) actions.loadMore(path);
  }

  /** Moves focus between rows and runs the row shortcuts. */
  function keyDown(event: React.KeyboardEvent): void {
    if ((event.target as Element).closest("input")) return;
    const index = rows.findIndex(
      (row) => row.key === (event.target as HTMLElement).dataset.key,
    );
    const row = rows[index];
    if (!row) return;
    const target = rowTarget(row);
    const focus = (key: string | undefined): void => {
      if (!key) return;
      event.currentTarget
        .closest("[role=tree]")
        ?.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`)
        ?.focus();
    };
    const isExpanded = row.kind === "folder" && expanded.includes(row.path);
    const parent =
      row.kind === "folder"
        ? parentOf(row.path)
        : row.kind === "file"
          ? (row.document.folder ?? "")
          : "";
    const parentKey = rows.find(
      (candidate) => candidate.kind === "folder" && candidate.path === parent,
    )?.key;
    const run: Record<string, () => void> = {
      ArrowDown: () => focus(rows[index + 1]?.key),
      ArrowLeft: () =>
        isExpanded && row.kind === "folder"
          ? actions.expand(row.path, false)
          : focus(parentKey),
      ArrowRight: () =>
        row.kind === "folder" && !isExpanded
          ? actions.expand(row.path, true)
          : focus(isExpanded ? rows[index + 1]?.key : undefined),
      ArrowUp: () => focus(rows[index - 1]?.key),
      Enter: () =>
        row.kind === "more"
          ? showMore(row.path)
          : target && actions.open(target),
      F2: () => target && !pick && actions.name(namingFor(target)),
      n: () =>
        !pick &&
        actions.name({
          kind: "new",
          parent: row.kind === "folder" ? row.path : parent,
        }),
    };
    const key =
      event.key === "Delete" || (event.metaKey && event.key === "Backspace")
        ? "Delete"
        : event.key === "N"
          ? "n"
          : event.key;
    if (key === "Delete" && target && !pick) {
      event.preventDefault();
      actions.delete(target);
      return;
    }
    const cutKey = (event.metaKey || event.ctrlKey) && !pick;
    if (cutKey && event.key.toLowerCase() === "x" && target) {
      event.preventDefault();
      actions.cut(target);
      return;
    }
    if (cutKey && event.key.toLowerCase() === "v") {
      event.preventDefault();
      actions.paste(row.kind === "folder" ? row.path : parent);
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (!run[key]) return;
    event.preventDefault();
    run[key]();
  }

  const tree = (
    <div
      aria-label="Folders"
      className="flex min-h-0 flex-1 flex-col overflow-y-auto"
      role="tree"
    >
      {rows.map((row) => {
        const focusable = row.key === tabKey;
        if (row.kind === "new") {
          return (
            <NameRow
              depth={row.depth}
              initial=""
              key={row.key}
              naming={{ kind: "new", parent: row.parent }}
              onCancel={() => actions.name(null)}
              onSubmit={actions.submitName}
            />
          );
        }
        if (row.kind === "more") {
          return (
            <div
              className="flex h-7 shrink-0 cursor-pointer items-center rounded-md text-muted-foreground hover:bg-muted focus-visible:bg-muted focus-visible:outline-none pl-(--indent) [@media(hover:none)]:h-10"
              data-key={row.key}
              key={row.key}
              onClick={() => showMore(row.path)}
              onFocus={() => setFocusKey(row.key)}
              onKeyDown={keyDown}
              role="treeitem"
              style={
                { "--indent": indent(row.depth, 1) } as React.CSSProperties
              }
              tabIndex={focusable ? 0 : -1}
            >
              {row.count} more
            </div>
          );
        }
        if (row.kind === "file") {
          const renaming =
            naming?.kind === "file" &&
            naming.document.documentId === row.document.documentId;
          return renaming ? (
            <NameRow
              depth={row.depth}
              initial={row.document.title || row.document.documentId}
              key={row.key}
              naming={naming}
              onCancel={() => actions.name(null)}
              onSubmit={actions.submitName}
            />
          ) : (
            <TreeItem
              actions={actions}
              depth={row.depth}
              dropOver={false}
              focusable={focusable}
              icon={<File />}
              key={row.key}
              label={row.document.title || row.document.documentId}
              landed={false}
              menu={menu}
              onFocus={setFocusKey}
              onKeyDown={keyDown}
              open={false}
              pick={pick}
              rowKey={row.key}
              target={{ document: row.document }}
            />
          );
        }
        const isExpanded = expanded.includes(row.path);
        const isOpen = row.path === open;
        if (naming?.kind === "rename" && naming.path === row.path) {
          return (
            <NameRow
              depth={row.depth}
              initial={folderName(row.path)}
              key={row.key}
              naming={naming}
              onCancel={() => actions.name(null)}
              onSubmit={actions.submitName}
            />
          );
        }
        return (
          <TreeItem
            actions={actions}
            count={counts.get(row.path)}
            depth={row.depth}
            dropOver={dropTarget === row.path}
            expanded={isExpanded}
            focusable={focusable}
            icon={isOpen ? <FolderOpen /> : <Folder />}
            key={row.key}
            label={row.path ? folderName(row.path) : "Top level"}
            landed={landed === row.path}
            menu={menu}
            onFocus={setFocusKey}
            onKeyDown={keyDown}
            open={isOpen}
            pick={pick}
            rowKey={row.key}
            target={{ path: row.path }}
          />
        );
      })}
      {folders.length === 0 && !pick ? (
        <p className="px-2 text-muted-foreground">
          {loading ? "Loading folders" : hint}
        </p>
      ) : null}
    </div>
  );
  if (!menu) return tree;

  return (
    <ContextMenu>
      {/* Right-click on a row works on it; anywhere else in the tree, on the top level. */}
      <ContextMenuTrigger
        className="flex min-h-0 flex-1 flex-col"
        onContextMenu={(event) => {
          const key = (event.target as Element).closest<HTMLElement>(
            "[data-key]",
          )?.dataset.key;
          const row = rows.find((candidate) => candidate.key === key);
          setMenuTarget((row && rowTarget(row)) ?? { path: "" });
          if (key) setFocusKey(key);
        }}
      >
        {tree}
      </ContextMenuTrigger>
      <ContextMenuContent>
        {menuTarget && "document" in menuTarget ? (
          <ContextMenuItem
            className="cursor-pointer"
            onClick={() => actions.open(menuTarget)}
          >
            <Eye />
            Open
            <ContextMenuShortcut>Enter</ContextMenuShortcut>
          </ContextMenuItem>
        ) : (
          <ContextMenuItem
            className="cursor-pointer"
            onClick={() =>
              actions.name({
                kind: "new",
                parent:
                  menuTarget && "path" in menuTarget ? menuTarget.path : "",
              })
            }
          >
            <FolderPlus />
            New folder
            <ContextMenuShortcut>N</ContextMenuShortcut>
          </ContextMenuItem>
        )}
        {menuTarget && !("path" in menuTarget && !menuTarget.path) ? (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem
              className="cursor-pointer"
              onClick={() => actions.name(namingFor(menuTarget))}
            >
              <Pencil />
              Rename
              <ContextMenuShortcut>F2</ContextMenuShortcut>
            </ContextMenuItem>
            <ContextMenuItem
              className="cursor-pointer"
              onClick={() => actions.delete(menuTarget)}
              variant="destructive"
            >
              <Trash2 />
              Delete
              <ContextMenuShortcut>Del</ContextMenuShortcut>
            </ContextMenuItem>
          </>
        ) : null}
      </ContextMenuContent>
    </ContextMenu>
  );
}

/** The name a target shows: a folder's last name or a document's title. */
export function targetName(target: TreeTarget): string {
  return "path" in target
    ? folderName(target.path)
    : target.document.title || target.document.documentId;
}

/** The text box a name is typed in, in place of a tree row. Enter or leaving it saves, Escape
 * cancels; a refused name says why and keeps the box open. */
function NameRow({
  depth,
  initial,
  naming,
  onCancel,
  onSubmit,
}: {
  depth: number;
  initial: string;
  naming: Naming;
  onCancel: () => void;
  onSubmit: (naming: Naming, name: string) => string;
}): React.JSX.Element {
  const [value, setValue] = useState(initial);
  const [error, setError] = useState("");

  /** Saves unless the name is unchanged; returns whether the box can close. */
  function save(): boolean {
    if (value.trim() === initial.trim()) {
      onCancel();
      return true;
    }
    const refused = onSubmit(naming, value);
    setError(refused);

    return !refused;
  }

  return (
    <div
      className="flex shrink-0 flex-col pl-(--indent)"
      style={{ "--indent": indent(depth, 1) } as React.CSSProperties}
    >
      <div className="flex h-7 items-center gap-1.5 [@media(hover:none)]:h-10">
        {naming.kind === "file" ? (
          <File className="size-4 shrink-0 text-muted-foreground" />
        ) : (
          <Folder className="size-4 shrink-0 text-muted-foreground" />
        )}
        <input
          aria-invalid={Boolean(error) || undefined}
          aria-label={naming.kind === "new" ? "New folder name" : "New name"}
          autoFocus
          className="h-6 min-w-0 flex-1 rounded-sm border border-ring bg-background px-1 outline-none aria-invalid:border-destructive"
          onBlur={() => {
            if (!save()) onCancel();
          }}
          onChange={(event) => {
            setValue(event.target.value);
            setError("");
          }}
          onFocus={(event) => event.currentTarget.select()}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              onCancel();
            }
            if (event.key === "Enter") {
              event.preventDefault();
              save();
            }
          }}
          value={value}
        />
      </div>
      {error ? <FieldError>{error}</FieldError> : null}
    </div>
  );
}

/** One folder or file row. Mice drag it, a held finger opens its actions, and a folder takes
 * drops. Not memoized: the tree renders only when its own props change. */
function TreeItem({
  actions,
  count,
  depth,
  dropOver,
  expanded,
  focusable,
  icon,
  label,
  landed,
  menu = false,
  onFocus,
  onKeyDown,
  open,
  pick,
  rowKey,
  target,
}: {
  actions: TreeActions;
  count?: number;
  depth: number;
  dropOver: boolean;
  expanded?: boolean;
  focusable: boolean;
  icon: React.ReactNode;
  label: string;
  landed: boolean;
  menu?: boolean;
  onFocus: (key: string) => void;
  onKeyDown: (event: React.KeyboardEvent) => void;
  open: boolean;
  pick: boolean;
  rowKey: string;
  target: TreeTarget;
}): React.JSX.Element {
  const folder = "path" in target ? target.path : null;

  return (
    <div
      aria-current={open || undefined}
      aria-expanded={folder ? expanded : undefined}
      aria-level={depth + 1}
      className="group/row relative flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md pr-2 hover:bg-muted focus-visible:bg-muted focus-visible:outline-none data-drop-over:bg-primary/20 data-drop-over:ring-1 data-drop-over:ring-primary data-landed:animate-land data-open:bg-muted pl-(--indent) motion-reduce:data-landed:animate-none [@media(hover:none)]:h-10 [&_svg:not([class*='size-'])]:size-4 [&_svg]:shrink-0"
      data-drop-folder={folder ?? undefined}
      data-drop-over={dropOver || undefined}
      data-key={rowKey}
      data-landed={landed || undefined}
      data-open={open || undefined}
      onClick={() => actions.open(target)}
      onFocus={() => onFocus(rowKey)}
      onPointerDown={(event) => {
        if (pick || (folder !== null && !folder)) return;
        // Touch opens the row's actions; with the right-click menu, Base UI's long press does.
        if (event.pointerType === "touch") {
          if (!menu) startHold(event, () => actions.hold(target));
          return;
        }
        actions.drag(event, target);
      }}
      role="treeitem"
      onKeyDown={onKeyDown}
      style={{ "--indent": indent(depth, 0) } as React.CSSProperties}
      tabIndex={focusable ? 0 : -1}
    >
      {Array.from({ length: depth }, (_, level) => (
        <span
          className="absolute inset-y-0 left-(--guide) w-px bg-border"
          key={level}
          style={
            {
              "--guide": `${level * INDENT_PX + INDENT_PX}px`,
            } as React.CSSProperties
          }
        />
      ))}
      {folder ? (
        <span
          aria-hidden
          className="grid size-4 place-items-center text-muted-foreground"
          onClick={(event) => {
            event.stopPropagation();
            actions.expand(folder, !expanded);
          }}
        >
          {expanded ? <ChevronDown /> : <ChevronRight />}
        </span>
      ) : (
        <span className="size-4" />
      )}
      <span className={folder === null ? "text-muted-foreground" : undefined}>
        {icon}
      </span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {count !== undefined ? (
        <span className="text-muted-foreground tabular-nums">{count}</span>
      ) : null}
    </div>
  );
}

/** Left padding for a row at a depth, past its guides; extra pads rows without an arrow. */
function indent(depth: number, extra: number): string {
  return `${(depth + extra) * INDENT_PX + 4}px`;
}

/** The name box F2 or Rename opens for a target. */
function namingFor(target: TreeTarget): Naming {
  return "path" in target
    ? { kind: "rename", path: target.path }
    : { document: target.document, kind: "file" };
}

/** What a row stands for, or null for a "more" or new folder row. */
function rowTarget(row: TreeRow): TreeTarget | null {
  if (row.kind === "folder") return { path: row.path };
  if (row.kind === "file") return { document: row.document };

  return null;
}

/** The visible rows in order: each folder's new folder box, subfolders (and what is under the
 * expanded ones), then its first files and how many more there are. The top level is always open. */
function treeRows(
  folders: string[],
  files: Map<string, TreeFile[]>,
  more: Map<string, number>,
  shown: Record<string, number>,
  expanded: string[],
  naming: Naming | null,
  pick: boolean,
): TreeRow[] {
  const children = new Map<string, string[]>();
  for (const path of folders) {
    const parent = parentOf(path);
    const siblings = children.get(parent);
    if (siblings) siblings.push(path);
    else children.set(parent, [path]);
  }
  // Picking a move target starts with the top level, as a row of its own.
  const rows: TreeRow[] = pick
    ? [{ depth: 0, key: "f:", kind: "folder", path: "" }]
    : [];
  const base = pick ? 1 : 0;
  const walk = (parent: string, depth: number): void => {
    if (naming?.kind === "new" && naming.parent === parent) {
      rows.push({
        depth: depth,
        key: `n:${parent}`,
        kind: "new",
        parent: parent,
      });
    }
    for (const path of children.get(parent) ?? []) {
      rows.push({ depth: depth, key: `f:${path}`, kind: "folder", path: path });
      if (expanded.includes(path)) walk(path, depth + 1);
    }
    if (pick) return;
    const list = files.get(parent) ?? [];
    const limit = shown[parent] ?? FILES_SHOWN;
    // A file being renamed always shows, so its name box has a row.
    const renaming = list.find(
      (document, index) =>
        index >= limit &&
        naming?.kind === "file" &&
        naming.document.documentId === document.documentId,
    );
    for (const document of [
      ...list.slice(0, limit),
      ...(renaming ? [renaming] : []),
    ]) {
      rows.push({
        depth: depth,
        document: document,
        key: `d:${document.documentId}`,
        kind: "file",
      });
    }
    const count = Math.max(list.length - limit, 0) + (more.get(parent) ?? 0);
    if (count > 0) {
      rows.push({
        count: count,
        depth: depth,
        key: `m:${parent}`,
        kind: "more",
        path: parent,
      });
    }
  };
  walk("", base);

  return rows;
}
