import { FilePreview } from "@/components/FilePreview";
import { TagPicker } from "@/components/TagPicker";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Sheet,
  SheetContent,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useNowMinute } from "@/hooks/use-now-minute";
import type { TagVocabulary } from "@/hooks/use-tags";
import {
  formatDate,
  formatKind,
  getStatusBadgeVariant,
  getStatusLabel,
  renameDocument,
  updateDocumentTags,
} from "@/lib/client";
import type { Document } from "@/lib/types";
import { cn } from "@/lib/utils";
import { Check, Copy, Pencil } from "lucide-react";
import { Fragment, useRef, useState } from "react";

// The API edits only settled documents; a lease older than this belongs to a dead edit.
const EDITABLE_STATUSES = new Set(["EMBEDDED", "FAILED"]);
const EDIT_LEASE_TTL_MS = 5 * 60 * 1000;
const MAX_TITLE_LENGTH = 200;

/** Side sheet for one document: its details, an inline title, tags and delete, with the file
 * itself previewed on the blurred space to its left. Workspace opens it from a row click. */
export function DocumentDialog({
  data,
  document,
  loading,
  notify,
  onClose,
  onDelete,
  setDocuments,
  tagVocabulary,
  token,
}: {
  data: Record<string, unknown> | null;
  document: Document | null;
  loading: boolean;
  notify: (title: string, message: string) => void;
  onClose: () => void;
  onDelete: (documentId: string) => Promise<boolean>;
  setDocuments: React.Dispatch<React.SetStateAction<Document[]>>;
  tagVocabulary: TagVocabulary;
  token: string;
}): React.JSX.Element {
  return (
    <Sheet onOpenChange={(open) => !open && onClose()} open={Boolean(document)}>
      <SheetContent>
        {document ? (
          // Keyed so another document starts with no pending edits.
          <DocumentDetails
            data={data}
            document={document}
            key={document.documentId}
            loading={loading}
            notify={notify}
            onClose={onClose}
            onDelete={onDelete}
            setDocuments={setDocuments}
            tagVocabulary={tagVocabulary}
            token={token}
          />
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

/** The sheet's contents. Edits show at once, save one at a time and roll back on refusal. */
function DocumentDetails({
  data,
  document,
  loading,
  notify,
  onClose,
  onDelete,
  setDocuments,
  tagVocabulary,
  token,
}: {
  data: Record<string, unknown> | null;
  document: Document;
  loading: boolean;
  notify: (title: string, message: string) => void;
  onClose: () => void;
  onDelete: (documentId: string) => Promise<boolean>;
  setDocuments: React.Dispatch<React.SetStateAction<Document[]>>;
  tagVocabulary: TagVocabulary;
  token: string;
}): React.JSX.Element {
  const { colorOf, createTag, deleteTag, error, recolorTag, tags } =
    tagVocabulary;
  // Shown over the list's values while a save is in flight, so a poll cannot flicker them back.
  const [pending, setPending] = useState<{ tags?: string[]; title?: string }>(
    {},
  );
  // Picks made while the tag list is open save together when it closes.
  const [tagDraft, setTagDraft] = useState<string[] | null>(null);
  const [copied, setCopied] = useState(false);
  // One edit at a time: the API holds a lease per document and refuses a second edit.
  const queue = useRef(Promise.resolve());
  // What the server last saved; a refused edit goes back to this, not to a queued edit.
  const confirmed = useRef({
    tags: document.tags ?? null,
    title: document.title ?? null,
  });
  const now = useNowMinute(true);
  const { documentId } = document;
  // The list row is live; the details fetch adds what the list leaves out.
  const shown: Document = {
    ...(data?.document as Document | undefined),
    ...document,
    ...pending,
  };
  const fileUrl = typeof data?.fileUrl === "string" ? data.fileUrl : null;
  const textUrl = typeof data?.textUrl === "string" ? data.textUrl : null;
  const title = shown.title || documentId;
  const shownTags = shown.tags ?? [];
  const editable =
    EDITABLE_STATUSES.has(document.status) ||
    (document.status === "UPDATING" &&
      now - Date.parse(document.updatedAt ?? "") > EDIT_LEASE_TTL_MS);
  const fields = detailFields(shown, data, loading);

  /** Copies the document ID and shows a check in place of the icon for a moment. */
  async function copyId(): Promise<void> {
    try {
      await navigator.clipboard.writeText(documentId);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      notify("Couldn't copy", "Your browser blocked clipboard access.");
    }
  }

  /** Sends one queued edit and shows what the server saved, or puts back the field it
   * changed; then drops its pending value. */
  async function persist(
    change: { tags?: string[]; title?: string },
    request: () => Promise<Partial<Document>>,
  ): Promise<void> {
    const field = change.title === undefined ? "tags" : "title";
    try {
      const saved = await request();
      confirmed.current = { ...confirmed.current, [field]: saved[field] };
      patchRow({
        [field]: saved[field],
        ...(saved.updatedAt ? { updatedAt: saved.updatedAt } : {}),
      });
    } catch (caught) {
      patchRow({ [field]: confirmed.current[field] });
      notify(
        change.title === undefined ? "Couldn't save tags" : "Couldn't rename",
        (caught as Error).message,
      );
    } finally {
      setPending((current) => {
        const next = { ...current };
        // A later queued edit of the same field keeps its own pending value.
        if (current[field] === change[field]) delete next[field];
        return next;
      });
    }
  }

  /** Replaces this document's row fields in the shared list. */
  function patchRow(values: Partial<Document>): void {
    setDocuments((current) =>
      current.map((row) =>
        row.documentId === documentId ? { ...row, ...values } : row,
      ),
    );
  }

  /** Saves a new title unless it is empty or unchanged. */
  function rename(next: string): void {
    const trimmed = next.trim();
    if (!trimmed || trimmed === title) return;
    save({ title: trimmed }, () => renameDocument(token, documentId, trimmed));
  }

  /** Applies a change to the list row now and saves it after earlier edits; a refusal puts
   * the row back and shows why. */
  function save(
    change: { tags?: string[]; title?: string },
    request: () => Promise<Partial<Document>>,
  ): void {
    setPending((current) => ({ ...current, ...change }));
    patchRow(change);
    queue.current = queue.current.then(() => persist(change, request));
  }

  /** Saves a tag list unless it matches what is shown. */
  function saveTags(next: string[]): void {
    if (JSON.stringify(next) === JSON.stringify(shownTags)) return;
    save({ tags: next }, () => updateDocumentTags(token, documentId, next));
  }

  return (
    <>
      {fileUrl ? (
        // Beside the sheet on wider screens, above its details on phones. Clicks on the empty
        // blur pass through to the backdrop, which closes the sheet.
        <div className="pointer-events-none flex min-h-0 justify-center p-6 max-sm:max-h-[45%] max-sm:shrink-0 sm:absolute sm:inset-y-0 sm:right-full sm:w-[calc(100vw-100%)]">
          <FilePreview
            failed={shown.status === "FAILED"}
            mimeType={shown.mimeType ?? ""}
            textUrl={textUrl}
            title={title}
            url={fileUrl}
          />
        </div>
      ) : null}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <SheetHeader>
          <TitleEditor disabled={!editable} onRename={rename} title={title} />
        </SheetHeader>
        <div className="px-6">
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-4 gap-y-3">
            <dt className="text-muted-foreground">Tags</dt>
            <dd>
              <TagPicker
                colorOf={colorOf}
                disabled={!editable}
                error={error}
                onChange={(next) =>
                  tagDraft === null ? saveTags(next) : setTagDraft(next)
                }
                onCreate={createTag}
                onDeleteTag={deleteTag}
                onOpenChange={(open) => {
                  if (open) {
                    setTagDraft(shownTags);
                  } else if (tagDraft) {
                    setTagDraft(null);
                    saveTags(tagDraft);
                  }
                }}
                onRecolor={recolorTag}
                tags={tags}
                value={tagDraft ?? shownTags}
              />
              {editable ? null : (
                <p className="text-muted-foreground">
                  Editable once processing finishes.
                </p>
              )}
            </dd>
            <dt className="text-muted-foreground">Status</dt>
            <dd>
              <Badge variant={getStatusBadgeVariant(shown.status)}>
                {getStatusLabel(shown.status)}
              </Badge>
            </dd>
            {fields.map(([label, value]) => (
              <Fragment key={label}>
                <dt className="text-muted-foreground">{label}</dt>
                <dd
                  className={cn(
                    "break-words",
                    label === "Last error" && "text-destructive",
                  )}
                >
                  {value}
                </dd>
              </Fragment>
            ))}
            <dt className="text-muted-foreground">ID</dt>
            <dd className="flex items-center gap-1">
              <span className="truncate font-mono text-muted-foreground">
                {documentId}
              </span>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      aria-label="Copy ID"
                      className="-my-0.5"
                      onClick={() => void copyId()}
                      size="icon-xs"
                      variant="ghost"
                    />
                  }
                >
                  {copied ? <Check /> : <Copy />}
                </TooltipTrigger>
                <TooltipContent>{copied ? "Copied" : "Copy ID"}</TooltipContent>
              </Tooltip>
            </dd>
          </dl>
        </div>
      </div>
      <SheetFooter>
        <AlertDialog>
          <AlertDialogTrigger
            render={<Button variant="destructive">Delete document</Button>}
          />
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Delete this document?</AlertDialogTitle>
              <AlertDialogDescription>
                “{title}” and its source, parsed content, chunks, and vectors
                will be removed.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction
                onClick={() => {
                  onClose();
                  void onDelete(documentId);
                }}
                variant="destructive"
              >
                Delete
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </SheetFooter>
    </>
  );
}

/** The sheet title, which turns into a field on click. Enter or leaving the field saves,
 * Escape cancels without closing the sheet. */
function TitleEditor({
  disabled,
  onRename,
  title,
}: {
  disabled: boolean;
  onRename: (title: string) => void;
  title: string;
}): React.JSX.Element {
  const [draft, setDraft] = useState<string | null>(null);
  // Escape unmounts the focused field, which can still fire its blur; this skips that save.
  const cancelled = useRef(false);

  if (draft === null) {
    return (
      <SheetTitle>
        <button
          className="group/title flex cursor-pointer items-start gap-2 text-left disabled:cursor-default"
          disabled={disabled}
          onClick={() => {
            cancelled.current = false;
            setDraft(title);
          }}
          type="button"
        >
          <span className="break-words">{title}</span>
          {disabled ? null : (
            <Pencil className="mt-1 size-3.5 shrink-0 text-muted-foreground opacity-0 group-hover/title:opacity-100 group-focus-visible/title:opacity-100" />
          )}
        </button>
      </SheetTitle>
    );
  }

  return (
    <Input
      aria-label="Title"
      autoFocus
      maxLength={MAX_TITLE_LENGTH}
      onBlur={() => {
        setDraft(null);
        if (!cancelled.current) onRename(draft);
      }}
      onChange={(event) => setDraft(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.currentTarget.blur();
        if (event.key === "Escape") {
          // Stops the sheet from closing; the title goes back unchanged.
          event.stopPropagation();
          cancelled.current = true;
          setDraft(null);
        }
      }}
      value={draft}
    />
  );
}

/** The read-only rows between status and ID, leaving out empty ones. The list's chunk count is
 * live; the details fetch fills in for a row without one. */
function detailFields(
  shown: Document,
  data: Record<string, unknown> | null,
  loading: boolean,
): Array<[string, string]> {
  const chunks =
    typeof shown.chunkCount === "number"
      ? String(shown.chunkCount)
      : data
        ? String(Number(data.chunkCount) || 0)
        : loading
          ? "Loading"
          : "";
  const fields: Array<[string, string | null | undefined]> = [
    ["Last error", shown.lastError],
    ["Folder", shown.folder ? shown.folder.slice(0, -1) : undefined],
    ["Type", formatKind(shown.mimeType)],
    ["Chunks", chunks],
    ["Uploaded", formatDate(shown.createdAt, true)],
    ["Modified", formatDate(shown.updatedAt, true)],
    ["Authors", Array.isArray(shown.authors) ? shown.authors.join(", ") : ""],
  ];

  return fields.flatMap(([label, value]) => (value ? [[label, value]] : []));
}
