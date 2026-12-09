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
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  folderName,
  parentOf,
  validateFolderName,
  withAncestors,
} from "@/lib/folders";
import {
  ChevronDown,
  ChevronRight,
  Ellipsis,
  Files,
  Folder,
  FolderOpen,
  FolderPlus,
  Pencil,
  Trash2,
} from "lucide-react";
import { Fragment, useEffect, useState } from "react";

// Holding a dragged item over a closed folder this long opens it.
const HOVER_OPEN_MS = 1000;

export type FolderAction =
  | { kind: "delete"; path: string }
  | { kind: "new"; parent: string }
  | { kind: "rename"; path: string };

/** Confirms deleting a folder with everything in it. Opens for a delete FolderAction. */
export function DeleteFolderDialog({
  action,
  counts,
  onClose,
  onConfirm,
}: {
  action: FolderAction | null;
  counts: Map<string, number>;
  onClose: () => void;
  onConfirm: (path: string) => void;
}): React.JSX.Element {
  // The last folder asked about, so the text holds while the dialog fades out.
  const [shown, setShown] = useState("");
  if (action?.kind === "delete" && action.path !== shown) setShown(action.path);
  const path = shown;
  const count = counts.get(path) ?? 0;

  return (
    <AlertDialog
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      open={action?.kind === "delete"}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete folder {folderName(path)}?</AlertDialogTitle>
          <AlertDialogDescription>
            {count
              ? `${path.slice(0, -1)} and its ${count} ${count === 1 ? "document" : "documents"}, with their sources, parsed content, chunks and vectors, will be removed.`
              : `${path.slice(0, -1)} and its subfolders will be removed.`}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            onClick={() => onConfirm(path)}
            variant="destructive"
          >
            Delete
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** Names a new folder or renames one. Opens for a new or rename FolderAction; onSubmit gets
 * the folder's new path and its error shows under the field. */
export function FolderNameDialog({
  action,
  folders,
  onClose,
  onSubmit,
}: {
  action: FolderAction | null;
  folders: string[];
  onClose: () => void;
  onSubmit: (path: string) => Promise<void>;
}): React.JSX.Element {
  const open = action?.kind === "new" || action?.kind === "rename";
  // The last new or rename asked for, so the text holds while the dialog fades out.
  const [seed, setSeed] = useState<FolderAction | null>(null);
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  // Each opening starts from the folder's current name.
  if (open && seed !== action) {
    setSeed(action);
    setName(action.kind === "rename" ? folderName(action.path) : "");
    setError("");
  }
  const renaming = seed?.kind === "rename" ? seed.path : "";
  const parent = seed?.kind === "new" ? seed.parent : parentOf(renaming);

  /** Checks the name, then creates or renames and closes, or shows why it failed. */
  async function submit(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    const invalid = validateFolderName(name);
    const path = `${parent}${name.trim()}/`;
    if (invalid) return setError(invalid);
    if (path === renaming) return onClose();
    if (folders.includes(path)) {
      return setError(`${name.trim()} is already here.`);
    }
    setSaving(true);
    try {
      await onSubmit(path);
      onClose();
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      open={open}
    >
      <DialogContent>
        <form className="contents" onSubmit={submit}>
          <DialogHeader>
            <DialogTitle>
              {renaming ? "Rename folder" : "New folder"}
            </DialogTitle>
            <DialogDescription>
              In {parent ? parent.slice(0, -1) : "All documents"}
            </DialogDescription>
          </DialogHeader>
          <Field data-invalid={Boolean(error) || undefined}>
            <FieldLabel htmlFor="folder-name">Name</FieldLabel>
            <Input
              aria-invalid={Boolean(error) || undefined}
              autoFocus
              disabled={saving}
              id="folder-name"
              onChange={(event) => {
                setName(event.target.value);
                setError("");
              }}
              value={name}
            />
            <FieldDescription>
              Up to 100 characters, no &lsquo;/&rsquo;
            </FieldDescription>
            {error ? <FieldError>{error}</FieldError> : null}
          </Field>
          <DialogFooter>
            <Button
              className="cursor-pointer"
              disabled={saving}
              onClick={onClose}
              type="button"
              variant="outline"
            >
              Cancel
            </Button>
            <Button className="cursor-pointer" disabled={saving} type="submit">
              {renaming ? "Rename" : "Create"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** The folder button for phones and tablets and the panel it opens above it: the open folder's
 * subfolders as rows to step into, its path to step back up, and Open. While a row is dragged,
 * every row and path step is a drop target. */
export function FolderPanel({
  counts,
  current,
  dragging,
  dropTarget,
  folders,
  onAction,
  onOpen,
  onOpenChange,
  open,
}: {
  counts: Map<string, number>;
  current: string;
  dragging: boolean;
  dropTarget: string | null;
  folders: string[];
  onAction: (action: FolderAction) => void;
  onOpen: (path: string) => void;
  onOpenChange: (open: boolean) => void;
  open: boolean;
}): React.JSX.Element {
  const [browsing, setBrowsing] = useState(current);
  const [wasOpen, setWasOpen] = useState(open);
  // Each opening starts at the open folder.
  if (wasOpen !== open) {
    setWasOpen(open);
    if (open) setBrowsing(current);
  }
  const children = folders.filter((path) => parentOf(path) === browsing);

  // Holding a drag on a row steps into it, so a drop can reach deeper folders.
  useEffect(() => {
    if (!dropTarget || parentOf(dropTarget) !== browsing) return;
    if (!folders.some((path) => parentOf(path) === dropTarget)) return;
    const timer = window.setTimeout(
      () => setBrowsing(dropTarget),
      HOVER_OPEN_MS,
    );
    return () => window.clearTimeout(timer);
  }, [browsing, dropTarget, folders]);

  return (
    <Popover onOpenChange={onOpenChange} open={open}>
      <PopoverTrigger
        render={
          <Button className="cursor-pointer lg:hidden" variant="outline" />
        }
      >
        <Folder data-icon="inline-start" />
        <span className="max-w-24 truncate">
          {current ? folderName(current) : "All"}
        </span>
        <ChevronDown data-icon="inline-end" />
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-[min(24rem,calc(100vw-1.5rem))]"
        side={dragging ? "top" : "bottom"}
      >
        <div className="flex items-center gap-2">
          <div className="min-w-0">
            <PopoverTitle>
              <span className="block truncate">
                {browsing ? folderName(browsing) : "All documents"}
              </span>
            </PopoverTitle>
          </div>
          <span className="text-muted-foreground tabular-nums">
            {counts.get(browsing) ?? 0}
          </span>
          <Button
            className="ml-auto cursor-pointer"
            onClick={() => onAction({ kind: "new", parent: browsing })}
            size="sm"
            variant="ghost"
          >
            <FolderPlus data-icon="inline-start" />
            New
          </Button>
          {browsing ? (
            <FolderMenu
              name={folderName(browsing)}
              onAction={onAction}
              path={browsing}
            />
          ) : null}
        </div>
        <div className="flex max-h-72 flex-col overflow-y-auto">
          {children.length ? (
            children.map((path) => (
              <button
                className="flex h-12 shrink-0 cursor-pointer items-center gap-3 rounded-md px-2 text-left hover:bg-muted data-drop-over:bg-primary/20 data-drop-over:ring-1 data-drop-over:ring-primary"
                data-drop-folder={path}
                data-drop-over={dropTarget === path || undefined}
                key={path}
                onClick={() => setBrowsing(path)}
                type="button"
              >
                <Folder className="size-4 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate">
                  {folderName(path)}
                </span>
                <span className="text-muted-foreground tabular-nums">
                  {counts.get(path) ?? 0}
                </span>
                <ChevronRight className="size-4 text-muted-foreground" />
              </button>
            ))
          ) : (
            <p className="text-muted-foreground">No folders here</p>
          )}
        </div>
        <div className="flex items-center gap-2">
          <div className="no-scrollbar flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
            {withAncestors(browsing).map((path) => (
              <Fragment key={path}>
                {path ? (
                  <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
                ) : null}
                <Button
                  className="shrink-0 cursor-pointer"
                  data-drop-folder={path}
                  onClick={() => setBrowsing(path)}
                  size="sm"
                  variant={
                    dropTarget === path
                      ? "default"
                      : path === browsing
                        ? "secondary"
                        : "outline"
                  }
                >
                  {path ? folderName(path) : "All"}
                </Button>
              </Fragment>
            ))}
          </div>
          {dragging ? null : (
            <Button
              className="cursor-pointer"
              onClick={() => onOpen(browsing)}
              size="sm"
            >
              Open
            </Button>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** The folder tree beside the table on wide screens: All documents, then every folder with its
 * document count. Clicking opens a folder; dragging moves it; rows and folders drop onto it. */
export function FolderTree({
  counts,
  dropTarget,
  expanded,
  folders,
  landed,
  onAction,
  onExpand,
  onOpen,
  onStartDrag,
  open,
}: {
  counts: Map<string, number>;
  dropTarget: string | null;
  expanded: string[];
  folders: string[];
  landed: string | null;
  onAction: (action: FolderAction) => void;
  onExpand: (path: string, expand: boolean) => void;
  onOpen: (path: string) => void;
  onStartDrag: (event: React.PointerEvent, path: string) => void;
  open: string;
}): React.JSX.Element {
  const parents = new Set(folders.map(parentOf));
  const shown = folders.filter((path) =>
    withAncestors(parentOf(path)).every(
      (ancestor) => !ancestor || expanded.includes(ancestor),
    ),
  );

  // Holding a drag on a closed folder opens it, so a drop can reach its subfolders.
  useEffect(() => {
    if (!dropTarget || expanded.includes(dropTarget)) return;
    if (!folders.some((path) => parentOf(path) === dropTarget)) return;
    const timer = window.setTimeout(
      () => onExpand(dropTarget, true),
      HOVER_OPEN_MS,
    );
    return () => window.clearTimeout(timer);
  }, [dropTarget, expanded, folders, onExpand]);

  return (
    <nav
      aria-label="Folders"
      className="flex w-56 shrink-0 flex-col overflow-y-auto border-r pr-2 max-lg:hidden"
    >
      {["", ...shown].map((path) => {
        const isOpen = path === open;
        const isExpanded = expanded.includes(path);
        const depth = path.split("/").length - 2;
        const name = path ? folderName(path) : "All documents";
        return (
          <div
            className="group/folder flex h-8 shrink-0 items-center gap-1 rounded-md data-drop-over:bg-primary/20 data-drop-over:ring-1 data-drop-over:ring-primary data-landed:animate-land data-open:bg-muted pl-(--indent) motion-reduce:data-landed:animate-none"
            data-drop-folder={path}
            data-drop-over={dropTarget === path || undefined}
            data-landed={landed === path || undefined}
            data-open={isOpen || undefined}
            key={path}
            style={
              {
                "--indent": `${Math.max(depth, 0) * 0.75}rem`,
              } as React.CSSProperties
            }
          >
            {path && parents.has(path) ? (
              <Button
                aria-expanded={isExpanded}
                aria-label={`${isExpanded ? "Collapse" : "Expand"} ${name}`}
                className="cursor-pointer"
                onClick={() => onExpand(path, !isExpanded)}
                size="icon-xs"
                variant="ghost"
              >
                {isExpanded ? <ChevronDown /> : <ChevronRight />}
              </Button>
            ) : (
              <span className="size-6 shrink-0" />
            )}
            <button
              aria-current={isOpen || undefined}
              className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
              onClick={() => onOpen(path)}
              onPointerDown={
                path ? (event) => onStartDrag(event, path) : undefined
              }
              type="button"
            >
              {path ? (
                isOpen ? (
                  <FolderOpen className="size-4 shrink-0" />
                ) : (
                  <Folder className="size-4 shrink-0 text-muted-foreground" />
                )
              ) : (
                <Files className="size-4 shrink-0 text-muted-foreground" />
              )}
              <span className="truncate">{name}</span>
            </button>
            <span className="text-muted-foreground tabular-nums">
              {counts.get(path) ?? 0}
            </span>
            {path ? (
              // Shown on hover, focus or while open; always on touch, which has no hover.
              <span className="flex opacity-0 group-hover/folder:opacity-100 focus-within:opacity-100 has-data-popup-open:opacity-100 [@media(hover:none)]:opacity-100">
                <FolderMenu name={name} onAction={onAction} path={path} />
              </span>
            ) : (
              <span className="size-6 shrink-0" />
            )}
          </div>
        );
      })}
      <Button
        className="cursor-pointer justify-start"
        onClick={() => onAction({ kind: "new", parent: open })}
        size="sm"
        variant="ghost"
      >
        <FolderPlus data-icon="inline-start" />
        New folder
      </Button>
    </nav>
  );
}

/** The ⋯ menu that renames or deletes a folder, in the tree and the panel. */
function FolderMenu({
  name,
  onAction,
  path,
}: {
  name: string;
  onAction: (action: FolderAction) => void;
  path: string;
}): React.JSX.Element {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            aria-label={`Actions for ${name}`}
            className="cursor-pointer"
            size="icon-xs"
            variant="ghost"
          />
        }
      >
        <Ellipsis />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem
          onClick={() => onAction({ kind: "rename", path: path })}
        >
          <Pencil />
          Rename
        </DropdownMenuItem>
        <DropdownMenuItem
          onClick={() => onAction({ kind: "delete", path: path })}
          variant="destructive"
        >
          <Trash2 />
          Delete
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
