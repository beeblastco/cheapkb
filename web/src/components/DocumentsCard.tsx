import {
  ActionSheet,
  DeleteFolderDialog,
  FolderSheet,
  FolderTree,
  type Naming,
  targetName,
  type TreeActions,
  type TreeFile,
  type TreeTarget,
} from "@/components/Folders";
import { RowWindow } from "@/components/RowWindow";
import { TagBadge } from "@/components/TagBadge";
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
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/components/ui/input-group";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TableRowActions,
} from "@/components/ui/table";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { startHold, useMoveDrag } from "@/hooks/use-move-drag";
import { useNowMinute } from "@/hooks/use-now-minute";
import type { TagVocabulary } from "@/hooks/use-tags";
import {
  closePdfWorkers,
  countProcessingDocuments,
  createFolder,
  delay,
  deleteFolder,
  extractMetadata,
  formatRelativeDate,
  getFileMimeType,
  formatKind,
  getStatusBadgeVariant,
  getStatusLabel,
  isActiveStatus,
  MAX_PROCESSING_DOCUMENTS,
  moveToFolder,
  renameDocument,
  uploadDocument,
  validateUploadFile,
  writePendingDocuments,
} from "@/lib/client";
import {
  folderCounts,
  folderName,
  folderPaths,
  isListed,
  isValidFolderPath,
  parentOf,
  placedIn,
  validateFolderName,
  withAncestors,
} from "@/lib/folders";
import { posthog } from "@/lib/posthog";
import type {
  Document,
  FolderSummary,
  Tag,
  TagColor,
  UploadQueueItem,
} from "@/lib/types";
import { cn, formatBytes } from "@/lib/utils";
import { AlertDialog as AlertDialogPrimitive } from "@base-ui/react/alert-dialog";
import { Tooltip as TooltipPrimitive } from "@base-ui/react/tooltip";
import {
  type Column,
  type ColumnDef,
  columnFilteringFeature,
  createFilteredRowModel,
  createPaginatedRowModel,
  createSortedRowModel,
  globalFilteringFeature,
  type PaginationState,
  rowPaginationFeature,
  rowSelectionFeature,
  type RowSelectionState,
  rowSortingFeature,
  sortFn_alphanumeric,
  sortFn_text,
  type SortingState,
  tableFeatures,
  useTable,
} from "@tanstack/react-table";
import {
  ArrowDown,
  ArrowDownUp,
  ArrowUp,
  Ellipsis,
  FileUp,
  FolderPlus,
  FolderUp,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import {
  Fragment,
  memo,
  startTransition,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";

// Rows join the table 50 at a time; scrolling near the end adds the next 50.
const PAGE_SIZE = 50;
// The API's cap on a document title, as the details sheet keeps it.
const MAX_TITLE_LENGTH = 200;
// More tags than this collapse into a "+N" badge that lists the rest on hover.
const VISIBLE_TAGS = 3;
// One tooltip and one delete dialog serve every row through detached triggers,
// so a page of 50 rows mounts 200 fewer popup roots.
const ROW_TOOLTIP = TooltipPrimitive.createHandle<string>();
const BULK_DELETE_DIALOG = AlertDialogPrimitive.createHandle<string>();
const DELETE_DIALOG = AlertDialogPrimitive.createHandle<string>();
// How long a folder that took a move glows, as long as a row's landing flash.
const LANDED_MS = 700;
// Checks before a sync without a connection gives up, about 10 minutes or 30 if each one hangs.
const NETWORK_CHECKS = 120;
const NETWORK_CHECK_TIMEOUT_MS = 10000;
// A file waiting to start keeps its state, so this line is its only sign.
const WAITING_FOR_NETWORK = "Waiting for a connection";
const WAITING_FOR_SLOT = "Waiting for a processing slot";
const PROCESSING_POLL_MS = 5000;
// Reads what the app's poll already loaded, so it costs no request.
const SLOT_CHECK_MS = 250;
// A file the server still refuses waits this long, a few times, before it fails.
const PROCESSING_RETRY_MS = 30000;
const PROCESSING_RETRIES = 3;
const STALLED_AFTER_MS = 5 * 60 * 1000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const UPLOAD_CONCURRENCY = 3;
const READ_CONCURRENCY = 3;
// Files read within this time show together, so a large drop does not render once per file.
const READ_FLUSH_MS = 250;
const SUPPORTED_EXTENSIONS = [
  ".docx",
  ".gif",
  ".jpeg",
  ".jpg",
  ".md",
  ".pdf",
  ".png",
  ".txt",
  ".webp",
];
const STATUS_FILTERS = [
  { label: "All", value: "all" },
  { label: "Indexed", value: "indexed" },
  { label: "Processing", value: "processing" },
  { label: "Failed", value: "failed" },
  { label: "Ready", value: "ready" },
] as const;

const TABLE_FEATURES = tableFeatures({
  columnFilteringFeature: columnFilteringFeature,
  filteredRowModel: createFilteredRowModel(),
  globalFilteringFeature: globalFilteringFeature,
  paginatedRowModel: createPaginatedRowModel(),
  rowPaginationFeature: rowPaginationFeature,
  rowSelectionFeature: rowSelectionFeature,
  rowSortingFeature: rowSortingFeature,
  sortedRowModel: createSortedRowModel(),
  // Every column holds a string, so auto sort only ever resolves these two.
  sortFns: { alphanumeric: sortFn_alphanumeric, text: sortFn_text },
});

const DOCUMENT_COLUMNS: ColumnDef<typeof TABLE_FEATURES, DocumentTableRow>[] = [
  { id: "select", enableSorting: false },
  {
    id: "title",
    accessorFn: (row) => {
      return row.kind === "document"
        ? row.document.title || row.document.documentId
        : row.item.title;
    },
  },
  {
    id: "status",
    // The global filter searches the whole row, so only the title column runs it.
    enableGlobalFilter: false,
    // Sorts by the label on the badge, not the stored status.
    accessorFn: (row) => {
      return getStatusLabel(
        row.kind === "document" ? row.document.status : row.item.state,
      );
    },
  },
  {
    id: "createdAt",
    enableGlobalFilter: false,
    // Text order keeps staged uploads ("\uffff") above every ISO date; auto sort
    // picks alphanumeric, which ranks any digit-led string higher.
    sortFn: "text",
    accessorFn: (row) => {
      return row.kind === "document" ? row.document.createdAt || "" : "\uffff";
    },
  },
  {
    id: "updatedAt",
    enableGlobalFilter: false,
    sortFn: "text",
    accessorFn: (row) => {
      return row.kind === "document" ? row.document.updatedAt || "" : "\uffff";
    },
  },
  { id: "actions", enableSorting: false },
];

// Rows get stable props, so a poll or keystroke re-renders only the rows that changed.
const MemoDocumentRow = memo(DocumentRow);
const MemoPlainRow = memo(PlainRow);
const MemoUploadRow = memo(UploadRow);
// The folder views skip a render when only the search, selection or rows changed.
const MemoDeleteFolderDialog = memo(DeleteFolderDialog);
const MemoFolderTree = memo(FolderTree);

type DocumentTableRow =
  | { document: Document; kind: "document" }
  | { item: UploadQueueItem; kind: "upload" };
// What a drag or a cut moves: chosen documents, or a folder with everything under it.
type MovePayload = { documentIds: string[] } | { from: string };
// A dropped file and the folders it sat in under what was dropped, "a/b/" or "".
type DroppedFile = { dir: string; file: File };
type StatusFilter = (typeof STATUS_FILTERS)[number]["value"];

/** The whole workspace: one toolbar with status filters, search, upload actions and
 * the account menu, the folder tree (a folder panel on smaller screens), and the documents
 * table, which lists the open folder and everything under it and loads more as you scroll. */
export function DocumentsCard({
  accountMenu,
  documents,
  folders,
  loadAll,
  loading,
  loadMore,
  pages,
  summaries,
  token,
  unlist,
  setDocuments,
  setFolders,
  loadDocuments,
  notify,
  onDelete,
  onDeleteSelected,
  onReindex,
  onView,
  onUsageChange,
  tagVocabulary,
}: {
  accountMenu: React.ReactNode;
  documents: Document[];
  // Every folder the API lists; loaded documents add theirs.
  folders: string[];
  loadAll: (folder: string) => Promise<void>;
  loading: boolean;
  loadMore: (folder: string) => Promise<boolean>;
  // Each listed folder's next page cursor, or null once it has every document.
  pages: Record<string, string | null>;
  // Every folder's counts from the API, which knows documents not loaded yet.
  summaries: FolderSummary[];
  token: string;
  // Called as a folder moves in under a path, which may then be missing documents.
  unlist: (path: string) => void;
  setDocuments: React.Dispatch<React.SetStateAction<Document[]>>;
  setFolders: React.Dispatch<React.SetStateAction<string[]>>;
  loadDocuments: (showLoading?: boolean) => Promise<void>;
  notify: (title: string, message: string) => void;
  onDelete: (documentId: string) => Promise<boolean>;
  onDeleteSelected: (documentIds: string[]) => Promise<string[]>;
  onReindex: (documentId: string) => void;
  onView: (documentId: string) => void;
  onUsageChange: () => void;
  tagVocabulary: TagVocabulary;
}): React.JSX.Element {
  const {
    colorOf,
    createTag: handleCreateTag,
    deleteTag: handleDeleteTag,
    error: tagError,
    recolorTag: handleRecolorTag,
    tags,
  } = tagVocabulary;
  const [items, setItems] = useState<UploadQueueItem[]>([]);
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [syncing, setSyncing] = useState(false);
  // Files this sync run has yet to finish, counting queued retries of failed ones.
  const [syncLeft, setSyncLeft] = useState(0);
  // The selection the bulk delete confirm was opened for; it closes if that changes.
  const [bulkTargets, setBulkTargets] = useState("");
  const [deletingSelected, setDeletingSelected] = useState(false);
  const [query, setQuery] = useState("");
  // Phones show search as an icon until tapped; typing keeps the field open.
  const [searchOpen, setSearchOpen] = useState(false);
  // The one row whose touch button opened its actions.
  const [actionsRowId, setActionsRowId] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [sorting, setSorting] = useState<SortingState>([
    { id: "createdAt", desc: true },
  ]);
  const [pagination, setPagination] = useState<PaginationState>({
    pageIndex: 0,
    pageSize: PAGE_SIZE,
  });
  const [rowSelection, setRowSelection] = useState<RowSelectionState>({});
  // The folder the table lists, with everything under it; "" is every document.
  const [openFolder, setOpenFolder] = useState("");
  const [expanded, setExpanded] = useState<string[]>([]);
  const [naming, setNaming] = useState<Naming | null>(null);
  // The folder whose delete confirm is open.
  const [deleting, setDeleting] = useState<string | null>(null);
  // Below lg the tree sits in a sheet; picking is what a Move from it will move.
  const [sheetOpen, setSheetOpen] = useState(false);
  const [picking, setPicking] = useState<TreeTarget | null>(null);
  // The row a touch hold opened the actions sheet for.
  const [held, setHeld] = useState<TreeTarget | null>(null);
  // The folder that just took a move, which glows once.
  const [landedFolder, setLandedFolder] = useState<string | null>(null);
  // Documents or a folder cut with ⌘X, waiting for ⌘V in another folder.
  const [cut, setCut] = useState<MovePayload | null>(null);
  const dragDepth = useRef(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement | null>(null);
  const searchButton = useRef<HTMLButtonElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const tableArea = useRef<HTMLDivElement>(null);
  const documentsRef = useRef(documents);
  const itemsRef = useRef(items);
  const openFolderRef = useRef(openFolder);
  const selectedIdsRef = useRef<string[]>([]);
  // Files a Sync worker is sending right now; removing one could no longer stop it.
  const uploadingRef = useRef(new Set<string>());
  const movingFoldersRef = useRef(
    new Map<Promise<void>, { from: string; to: string }>(),
  );
  const syncingRef = useRef(false);
  // What the load-more row does when it comes into view; set by the latest render.
  const showMore = useRef((): void => {});

  useEffect(() => {
    documentsRef.current = documents;
  }, [documents]);

  useEffect(() => {
    itemsRef.current = items;
  }, [items]);

  useEffect(() => {
    openFolderRef.current = openFolder;
  }, [openFolder]);

  // Row callbacks are shared by every row and keyed by id, so memoized rows stay memoized.
  const removeItem = useCallback(
    (id: string): void => {
      if (uploadingRef.current.has(id)) {
        notify(
          "This file is already uploading",
          "It will appear in the list when it finishes; delete it there.",
        );
        return;
      }
      // The queue ref drops it now, so a Sync worker reaching it next skips it.
      itemsRef.current = itemsRef.current.filter((item) => item.id !== id);
      setItems((current) => current.filter((item) => item.id !== id));
      setSelectedItemId((current) => (current === id ? null : current));
    },
    [notify],
  );

  // Mounts the next 50 rows, or loads the next page once all are mounted, when the "Loading
  // more" row nears the bottom of the table's scroll area, or of the page when it does not scroll.
  const observeLoadMore = useCallback(
    (row: HTMLTableRowElement): (() => void) => {
      const container = row.closest("[data-slot=table-container]");
      const observer = new IntersectionObserver(
        (entries) => {
          // A busy browser reports several crossings at once; only the last one still holds.
          if (entries[entries.length - 1]?.isIntersecting) showMore.current();
        },
        {
          root:
            container && container.scrollHeight > container.clientHeight
              ? container
              : null,
          rootMargin: "0px 0px 400px 0px",
        },
      );
      observer.observe(row);

      return () => observer.disconnect();
    },
    [],
  );

  const closeActions = useCallback((): void => {
    setActionsRowId(null);
  }, []);

  const toggleActions = useCallback((rowId: string): void => {
    setActionsRowId((current) => (current === rowId ? null : rowId));
  }, []);

  const selectRow = useCallback((rowId: string, selected: boolean): void => {
    setRowSelection((current) => {
      const next = { ...current };
      if (selected) next[rowId] = true;
      else delete next[rowId];

      return next;
    });
  }, []);

  // Files land in the open folder; a dropped folder keeps its subfolders under it.
  const addFiles = useCallback(
    async (dropped: DroppedFile[]): Promise<void> => {
      if (syncingRef.current) return;
      const files = dropped.map(({ dir, file }) => ({
        file: file,
        folder: openFolderRef.current + dir,
      }));
      const supportedFiles = files.filter(({ file }) =>
        SUPPORTED_EXTENSIONS.some((extension) =>
          file.name.toLowerCase().endsWith(extension),
        ),
      );
      if (supportedFiles.length !== files.length) {
        notify(
          "Some files were not added",
          "Only PDF, Word, Markdown, text, JPEG, PNG, WebP, and GIF files are supported.",
        );
      }
      const placeable = supportedFiles.filter(({ folder }) =>
        isValidFolderPath(folder),
      );
      if (placeable.length !== supportedFiles.length) {
        notify(
          "Some files were not added",
          "Folder names must be 100 characters or fewer, and a whole path 512 bytes or fewer.",
        );
      }
      const validFiles = placeable.filter(
        ({ file }) => !validateUploadFile(file),
      );
      const oversized = placeable.length - validFiles.length;
      if (oversized > 0) {
        notify(
          "Some files were not added",
          `${oversized} file${oversized === 1 ? " is" : "s are"} over the size limit.`,
        );
      }

      const existing = new Set(
        itemsRef.current.map(
          (item) =>
            `${item.folder}:${item.file.name}:${item.file.size}:${item.file.lastModified}`,
        ),
      );
      const queued: UploadQueueItem[] = [];
      for (const { file, folder } of validFiles) {
        const fingerprint = `${folder}:${file.name}:${file.size}:${file.lastModified}`;
        if (existing.has(fingerprint)) continue;
        existing.add(fingerprint);
        queued.push({
          authors: "",
          error: "",
          file: file,
          folder: folder,
          id: crypto.randomUUID(),
          progress: "Reading metadata",
          state: "EXTRACTING",
          tags: [],
          title: file.name.replace(/\.[^/.]+$/, ""),
          year: "",
        });
      }

      if (!queued.length) return;
      setItems((current) => [...current, ...queued]);
      const read = new Map<
        string,
        Awaited<ReturnType<typeof extractMetadata>>
      >();
      let timer: number | undefined;
      const flush = (): void => {
        timer = undefined;
        const batch = new Map(read);
        read.clear();
        setItems((current) =>
          current.map((item) => {
            const metadata = batch.get(item.id);
            return metadata ? withMetadata(item, metadata) : item;
          }),
        );
      };
      let nextIndex = 0;
      await Promise.all(
        Array.from({ length: READ_CONCURRENCY }, async () => {
          while (nextIndex < queued.length) {
            const item = queued[nextIndex];
            nextIndex += 1;
            read.set(item.id, await extractMetadata(item.file));
            timer ??= window.setTimeout(flush, READ_FLUSH_MS);
          }
        }),
      );
      window.clearTimeout(timer);
      flush();
      closePdfWorkers();
    },
    [notify],
  );

  useEffect(() => {
    function dragEnter(event: DragEvent): void {
      if (syncingRef.current || !event.dataTransfer?.types.includes("Files")) {
        return;
      }
      event.preventDefault();
      dragDepth.current += 1;
      setDragging(true);
    }

    function dragLeave(event: DragEvent): void {
      if (!event.dataTransfer?.types.includes("Files")) return;
      event.preventDefault();
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (!dragDepth.current) setDragging(false);
    }

    function dragOver(event: DragEvent): void {
      if (!event.dataTransfer?.types.includes("Files")) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = syncingRef.current ? "none" : "copy";
    }

    function drop(event: DragEvent): void {
      if (!event.dataTransfer?.files.length) return;
      // Even during a sync, which takes no files, or the browser would open them itself.
      event.preventDefault();
      dragDepth.current = 0;
      setDragging(false);
      if (syncingRef.current) return;
      // Entries must be read during the event; the drop's items are gone after it.
      const entries = Array.from(event.dataTransfer.items).map((item) =>
        item.webkitGetAsEntry(),
      );
      const files = Array.from(event.dataTransfer.files);
      void readDrop(entries, files).then(({ read, unreadable }) => {
        if (unreadable) {
          notify(
            "Some files were not added",
            `${unreadable} item${unreadable === 1 ? "" : "s"} could not be read.`,
          );
        }

        return addFiles(read);
      });
    }

    window.addEventListener("dragenter", dragEnter);
    window.addEventListener("dragover", dragOver);
    window.addEventListener("dragleave", dragLeave);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragenter", dragEnter);
      window.removeEventListener("dragover", dragOver);
      window.removeEventListener("dragleave", dragLeave);
      window.removeEventListener("drop", drop);
    };
  }, [addFiles, notify]);

  // Filters in a background render, so typing never waits on the table.
  const deferredQuery = useDeferredValue(query);
  // Keyed by their contents, so a poll that changes no folder or count renders no folder view.
  // Staged files count and show their folders before Sync, as their rows already do.
  const stagedFolders = useMemo(
    () => items.map((item) => item.folder),
    [items],
  );
  const folderKey = useMemo(
    () => folderPaths(documents, [...folders, ...stagedFolders]).join("\n"),
    [documents, folders, stagedFolders],
  );
  const folderList = useMemo(
    () => (folderKey ? folderKey.split("\n") : []),
    [folderKey],
  );
  const summaryByPath = useMemo(
    () => new Map(summaries.map((summary) => [summary.path, summary])),
    [summaries],
  );
  const localCounts = useMemo(() => folderCounts(documents, []), [documents]);
  // Until a folder is loaded, the API's count stands in for what has yet to load.
  const countsKey = useMemo(() => {
    const staged = folderCounts([], stagedFolders);
    const paths = new Set([
      ...localCounts.keys(),
      ...summaryByPath.keys(),
      ...staged.keys(),
    ]);
    return JSON.stringify(
      [...paths].map((path) => {
        const local = localCounts.get(path) ?? 0;
        const listed = isListed(pages, path)
          ? local
          : Math.max(local, summaryByPath.get(path)?.count ?? 0);
        return [path, listed + (staged.get(path) ?? 0)];
      }),
    );
  }, [localCounts, pages, stagedFolders, summaryByPath]);
  const counts = useMemo(
    () => new Map<string, number>(JSON.parse(countsKey)),
    [countsKey],
  );
  // The tree's files: loaded documents not being deleted, by folder, in name order. Keyed by
  // what the tree shows, so a poll that only changes a status renders no tree.
  const filesKey = useMemo(
    () =>
      JSON.stringify(
        documents
          .filter((document) => document.status !== "DELETING")
          .map((document) => [
            placedIn(document),
            document.documentId,
            document.title || document.documentId,
          ]),
      ),
    [documents],
  );
  const files = useMemo(() => {
    const byFolder = new Map<string, TreeFile[]>();
    const listed: [string, string, string][] = JSON.parse(filesKey);
    for (const [folder, documentId, title] of listed) {
      const file = { documentId: documentId, folder: folder, title: title };
      const list = byFolder.get(folder);
      if (list) list.push(file);
      else byFolder.set(folder, [file]);
    }
    for (const list of byFolder.values()) {
      list.sort((a, b) => (a.title ?? "").localeCompare(b.title ?? ""));
    }
    return byFolder;
  }, [filesKey]);
  // How many documents directly in each folder have yet to load.
  const more = useMemo(() => {
    const left = new Map<string, number>();
    for (const summary of summaries) {
      if (isListed(pages, summary.path)) continue;
      const count = summary.files - (files.get(summary.path)?.length ?? 0);
      if (count > 0) left.set(summary.path, count);
    }
    return left;
  }, [files, pages, summaries]);
  // The open folder has every document once its listing ends or all the API counts are here.
  const openSummary = summaryByPath.get(openFolder);
  const openComplete =
    isListed(pages, openFolder) ||
    (localCounts.get(openFolder) ?? 0) >= (openSummary?.count ?? 0);
  // The open folder lists everything under it, as search and agent keys do.
  const allRows = useMemo<DocumentTableRow[]>(
    () => [
      ...items
        .filter((item) => item.folder.startsWith(openFolder))
        .map((item) => ({ item: item, kind: "upload" as const })),
      ...documents
        .filter((document) => placedIn(document).startsWith(openFolder))
        .map((document) => ({
          document: document,
          kind: "document" as const,
        })),
    ],
    [documents, items, openFolder],
  );
  // Counts follow the search, so each tab shows how many rows it would list.
  const statusCounts = useMemo(() => {
    const search = deferredQuery.trim().toLowerCase();
    const counts: Record<StatusFilter, number> = {
      all: 0,
      failed: 0,
      indexed: 0,
      processing: 0,
      ready: 0,
    };
    // A folder still loading counts its documents from the API; a search loads them all first.
    const fromApi = !search && !openComplete ? openSummary : undefined;
    for (const row of allRows) {
      if (fromApi && row.kind === "document") continue;
      if (getSearchValue(row).includes(search)) {
        counts.all += 1;
        counts[statusBucket(row)] += 1;
      }
    }
    if (fromApi) {
      counts.all += fromApi.count;
      counts.indexed += fromApi.indexed;
      counts.failed += fromApi.failed;
      counts.processing += fromApi.count - fromApi.indexed - fromApi.failed;
    }

    return counts;
  }, [allRows, deferredQuery, openComplete, openSummary]);
  const tableData = useMemo(
    () =>
      statusFilter === "all"
        ? allRows
        : allRows.filter((row) => statusBucket(row) === statusFilter),
    [allRows, statusFilter],
  );
  const table = useTable({
    // The one page grows as you scroll; polling must not shrink it back.
    autoResetPageIndex: false,
    columns: DOCUMENT_COLUMNS,
    data: tableData,
    enableRowSelection: (row) => {
      return row.original.kind === "document"
        ? row.original.document.status !== "DELETING"
        : row.original.item.state !== "SYNCING";
    },
    features: TABLE_FEATURES,
    getRowId: (row) => {
      return row.kind === "document"
        ? `document-${row.document.documentId}`
        : `upload-${row.item.id}`;
    },
    globalFilterFn: (row, _columnId, value) =>
      getSearchValue(row.original).includes(String(value).trim().toLowerCase()),
    // Loading more mounts 50 rows; the transition keeps scrolling responsive.
    onPaginationChange: (updater): void => {
      startTransition(() => setPagination(updater));
    },
    onRowSelectionChange: setRowSelection,
    // Polling alone keeps the loaded rows and the scroll position.
    // A sort loads the rest of the folder, so its first rows are the true first.
    onSortingChange: (updater): void => {
      setSorting(updater);
      startOver();
      void loadAll(openFolderRef.current);
    },
    state: {
      globalFilter: deferredQuery,
      pagination: pagination,
      rowSelection: rowSelection,
      sorting: sorting,
    },
  });
  const totalCount = table.getFilteredRowModel().rows.length;
  const visible = table.getRowModel().rows;
  // Only loaded rows that can still be selected count, so a row a poll moves out of view, or
  // a file mid-upload, is never deleted.
  const selectedRows = visible.filter(
    (row) => row.getIsSelected() && row.getCanSelect(),
  );
  const selectedDocumentIds = selectedRows.flatMap((row) => {
    return row.original.kind === "document"
      ? [row.original.document.documentId]
      : [];
  });
  const selectedUploadIds = selectedRows.flatMap((row) => {
    return row.original.kind === "upload" ? [row.original.item.id] : [];
  });
  const selectedCount = selectedDocumentIds.length + selectedUploadIds.length;
  const selectedKey = selectedRows
    .map((row) => row.id)
    .sort()
    .join(" ");
  const hasSelectablePageRows = visible.some((row) => row.getCanSelect());
  const selectedItem = items.find((item) => item.id === selectedItemId) || null;
  const filtering = query.trim() !== "" || statusFilter !== "all";
  const readyCount = items.filter((item) =>
    ["READY", "FAILED"].includes(item.state),
  ).length;
  const waitingForNetwork = items.some(
    (item) => item.progress === WAITING_FOR_NETWORK,
  );
  // The first fetch says so instead of showing "0 documents" before it lands.
  const firstLoad = loading && !documents.length && !items.length;
  // More rows wait to mount, or more documents wait to load once the first page is in.
  const hasMore = !firstLoad && (visible.length < totalCount || !openComplete);
  const {
    chipRef,
    drag,
    startDrag,
    target: dropTarget,
  } = useMoveDrag<MovePayload>(endMove, liftMove);
  // Rows being dragged or cut dim until they land or the move is dropped.
  const dimmed = new Set([
    ...(cut && "documentIds" in cut ? cut.documentIds : []),
    ...(drag && "documentIds" in drag.payload ? drag.payload.documentIds : []),
  ]);

  useEffect(() => {
    selectedIdsRef.current = selectedDocumentIds;
  });

  useEffect(() => {
    showMore.current = () => {
      if (visible.length >= totalCount) {
        void loadMore(openFolder);
        return;
      }
      startTransition(() =>
        setPagination((current) => ({
          ...current,
          pageSize: current.pageSize + PAGE_SIZE,
        })),
      );
    };
  });

  // ⌘X cuts the selected documents and ⌘V moves them into the open folder; Escape drops the cut.
  // In the tree, ⌘X and ⌘V work on the focused row instead.
  useEffect(() => {
    function key(event: KeyboardEvent): void {
      const target = event.target as Element | null;
      // Typing and open dialogs keep their own keys.
      if (
        target?.closest(
          "input, textarea, [contenteditable=true], [role=dialog], [role=alertdialog]",
        )
      ) {
        return;
      }
      if (event.key === "Escape" && cut) return setCut(null);
      if (target?.closest("[role=tree]")) return;
      if (!(event.metaKey || event.ctrlKey)) return;
      const key = event.key.toLowerCase();
      if (key === "x" && selectedIdsRef.current.length) {
        event.preventDefault();
        setCut({ documentIds: selectedIdsRef.current });
      }
      if (key === "v" && cut) {
        event.preventDefault();
        setCut(null);
        endMove(cut, openFolderRef.current);
      }
    }
    // Captured, since a row's checkbox stops its keys from bubbling to the row.
    window.addEventListener("keydown", key, { capture: true });
    return () => window.removeEventListener("keydown", key, { capture: true });
  });

  // Drags the selection when the row is in it, or else just that row; a held finger opens the
  // row's actions instead.
  const beginRowDrag = useCallback(
    (
      event: React.PointerEvent,
      held: TreeFile & { movingTo?: string | null },
    ): void => {
      if (event.pointerType === "touch") {
        const shown = {
          documentId: held.documentId,
          folder: held.movingTo ?? held.folder ?? "",
          title: held.title,
        };
        startHold(event, () => setHeld({ document: shown }));
        return;
      }
      const selected = selectedIdsRef.current;
      const documentIds = selected.includes(held.documentId)
        ? selected
        : [held.documentId];
      startDrag(
        event,
        { documentIds: documentIds },
        documentIds.length === 1
          ? held.title || held.documentId
          : `${documentIds.length} documents`,
      );
    },
    [selectedIdsRef, startDrag],
  );

  const beginFolderDrag = useCallback(
    (event: React.PointerEvent, path: string): void => {
      startDrag(event, { from: path }, folderName(path));
    },
    [startDrag],
  );

  const expandFolder = useCallback((path: string, expand: boolean): void => {
    setExpanded((current) =>
      expand
        ? withExpanded(current, [path])
        : current.filter((open) => !open.startsWith(path)),
    );
  }, []);

  // The glow plays once; a folder not on screen when it lands just skips it.
  useEffect(() => {
    if (!landedFolder) return;
    const timer = window.setTimeout(() => setLandedFolder(null), LANDED_MS);
    return () => window.clearTimeout(timer);
  }, [landedFolder]);

  // The folder views get stable callbacks that run the latest render's handlers.
  const folderHandlers = useRef({
    deleteTarget: deleteTarget,
    dragTarget: dragTarget,
    nameTarget: nameTarget,
    openFolderAt: openFolderAt,
    openTarget: openTarget,
    paste: paste,
    removeFolder: removeFolder,
    startListing: startListing,
    submitName: submitName,
  });
  useEffect(() => {
    folderHandlers.current = {
      deleteTarget: deleteTarget,
      dragTarget: dragTarget,
      nameTarget: nameTarget,
      openFolderAt: openFolderAt,
      openTarget: openTarget,
      paste: paste,
      removeFolder: removeFolder,
      startListing: startListing,
      submitName: submitName,
    };
  });

  const closeDelete = useCallback((): void => setDeleting(null), []);

  const confirmDeleteFolder = useCallback(
    (path: string): void => {
      void folderHandlers.current.removeFolder(path);
    },
    [folderHandlers],
  );

  const openAt = useCallback(
    (path: string): void => folderHandlers.current.openFolderAt(path),
    [folderHandlers],
  );

  // A drag keeps the sheet up until it drops; closing it ends a Move's pick.
  const changeSheetOpen = useCallback(
    (next: boolean): void => {
      if (drag) return;
      setSheetOpen(next);
      if (!next) setPicking(null);
    },
    [drag],
  );

  const treeActions = useMemo<TreeActions>(
    () => ({
      delete: (target) => folderHandlers.current.deleteTarget(target),
      cut: (target) =>
        setCut(
          "path" in target
            ? { from: target.path }
            : { documentIds: [target.document.documentId] },
        ),
      drag: (event, target) => folderHandlers.current.dragTarget(event, target),
      // Opening a folder by its arrow starts its listing, so its files load.
      expand: (path, expand) => {
        expandFolder(path, expand);
        if (expand) folderHandlers.current.startListing(path);
      },
      hold: setHeld,
      loadMore: (path) => {
        void loadMore(path);
      },
      name: (next) => folderHandlers.current.nameTarget(next),
      open: (target) => folderHandlers.current.openTarget(target),
      paste: (path) => folderHandlers.current.paste(path),
      submitName: (next, name) => folderHandlers.current.submitName(next, name),
    }),
    [expandFolder, folderHandlers, loadMore],
  );

  // A tap outside the open row actions closes them, unless it lands in a popup layer
  // (a dialog or sheet they opened, or its tag picker).
  useEffect(() => {
    if (!actionsRowId) return;
    function close(event: PointerEvent): void {
      const target = event.target as Element | null;
      if (
        target?.closest("[data-slot=table-row-actions], [data-base-ui-portal]")
      ) {
        return;
      }
      setActionsRowId(null);
    }
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [actionsRowId]);

  /** Creates an empty folder from the name dialog. It shows in the tree at once and goes
   * away with a notice when the API refuses it. */
  function addFolder(path: string): void {
    setFolders((current) => [...current, path]);
    setExpanded((current) =>
      withExpanded(current, withAncestors(parentOf(path))),
    );
    setLandedFolder(path);
    // The reload replaces a poll that left before the folder existed and would hide it.
    createFolder(token, path)
      .then(() => loadDocuments(false))
      .catch((error: Error) => {
        setFolders((current) => current.filter((folder) => folder !== path));
        notify("Couldn't create the folder", error.message);
      });
  }

  /** Asks before deleting from the tree: a folder through its confirm, a document through the
   * row's. */
  function deleteTarget(target: TreeTarget): void {
    if ("path" in target) setDeleting(target.path);
    else DELETE_DIALOG.openWithPayload(target.document.documentId);
  }

  /** Starts a mouse drag of a tree row: a folder with everything in it, or one document. */
  function dragTarget(event: React.PointerEvent, target: TreeTarget): void {
    if ("path" in target) beginFolderDrag(event, target.path);
    else beginRowDrag(event, target.document);
  }

  /** Opens or closes the tree's name box, opening the folders above it so it shows, and the
   * sheet below lg, where the tree lives. */
  function nameTarget(next: Naming | null): void {
    setNaming(next);
    if (!next) return;
    const folder =
      next.kind === "new"
        ? next.parent
        : next.kind === "rename"
          ? parentOf(next.path)
          : (next.document.folder ?? "");
    setExpanded((current) => withExpanded(current, withAncestors(folder)));
    if (window.matchMedia("(width < 64rem)").matches) setSheetOpen(true);
  }

  /** Deletes a folder with everything in it, from its delete confirm. It leaves the tree at
   * once and its documents show Deleting until the next poll drops them. */
  async function removeFolder(path: string): Promise<void> {
    setDeleting(null);
    setNaming(null);
    const openBefore = openFolder;
    if (openBefore.startsWith(path)) setOpenFolder(parentOf(path));
    const removed = folders.filter((folder) => folder.startsWith(path));
    setFolders((current) =>
      current.filter((folder) => !folder.startsWith(path)),
    );
    const now = new Date().toISOString();
    const before = new Map(
      documentsRef.current
        .filter((document) => placedIn(document).startsWith(path))
        .map((document) => [document.documentId, document]),
    );
    // The new updatedAt keeps the mark through polls until the server lists it, as a single delete does.
    setDocuments((current) =>
      current.map((document) =>
        before.has(document.documentId)
          ? { ...document, lastError: null, status: "DELETING", updatedAt: now }
          : document,
      ),
    );
    try {
      await deleteFolder(token, path);
    } catch (error) {
      // A refused delete puts the rows back as they were, or the mark would hold for minutes.
      setDocuments((current) =>
        current.map((document) => before.get(document.documentId) ?? document),
      );
      setFolders((current) => [...new Set([...current, ...removed])]);
      setOpenFolder((current) =>
        openBefore.startsWith(path) && current === parentOf(path)
          ? openBefore
          : current,
      );
      notify("Couldn't delete the folder", (error as Error).message);
      return;
    }
    // Staged files bound for the folder go with it; one already sending finishes.
    itemsRef.current = itemsRef.current.filter(
      (item) =>
        !item.folder.startsWith(path) || uploadingRef.current.has(item.id),
    );
    setItems(itemsRef.current);
    await loadDocuments(false);
    onUsageChange();
  }

  /** Deletes the selected documents and drops the selected staged uploads. Wired to the
   * bulk delete confirm. */
  async function deleteSelected(): Promise<void> {
    // A poll can swap which loaded rows are selected; only the confirmed set is deleted.
    if (!selectedCount || deletingSelected || bulkTargets !== selectedKey) {
      return;
    }
    setDeletingSelected(true);
    // Staged files leave the queue before the server call, so a running Sync never uploads them.
    // A file already being sent stays; its row shows the upload.
    const uploadingIds = selectedUploadIds.filter((id) =>
      uploadingRef.current.has(id),
    );
    const stagedIds = itemsRef.current
      .filter(
        (item) =>
          selectedUploadIds.includes(item.id) &&
          !uploadingRef.current.has(item.id),
      )
      .map((item) => item.id);
    itemsRef.current = itemsRef.current.filter(
      (item) => !stagedIds.includes(item.id),
    );
    setItems((current) =>
      current.filter((item) => !stagedIds.includes(item.id)),
    );
    if (selectedItemId && stagedIds.includes(selectedItemId)) {
      setSelectedItemId(null);
    }
    const failedDocumentIds = selectedDocumentIds.length
      ? await onDeleteSelected(selectedDocumentIds)
      : [];
    // Removed rows are their own feedback; only failures and kept uploads need a message.
    if (uploadingIds.length) {
      notify(
        "Some files were already uploading",
        `${uploadingIds.length} kept uploading; delete them from the list when they finish.`,
      );
    }
    if (failedDocumentIds.length) {
      notify(
        "Some items were not deleted",
        `${failedDocumentIds.length} of ${selectedDocumentIds.length + stagedIds.length} could not be deleted.`,
      );
    }
    // Only removed rows leave the selection, so whatever the user changed meanwhile stands.
    const failedRowIds = failedDocumentIds.map((id) => `document-${id}`);
    const removed = new Set(
      selectedRows
        .map((row) => row.id)
        .filter((rowId) => !failedRowIds.includes(rowId)),
    );
    setRowSelection((current) =>
      Object.fromEntries(
        Object.entries(current).filter(([rowId]) => !removed.has(rowId)),
      ),
    );
    setDeletingSelected(false);
  }

  /** Uploads every READY or FAILED staged file, UPLOAD_CONCURRENCY at a time, then
   * reloads documents and usage. Wired to the Sync button. */
  async function syncAll(): Promise<void> {
    if (syncingRef.current) return;
    const pending = itemsRef.current.filter((item) =>
      ["READY", "FAILED"].includes(item.state),
    );
    if (!pending.length) return;

    syncingRef.current = true;
    setSyncing(true);
    setSyncLeft(pending.length);
    let succeeded = 0;
    let failed = 0;
    const failures: Array<{ code?: string; message: string }> = [];

    let nextIndex = 0;
    let uploading = 0;
    const retries = new Map<string, number>();
    const isFull = (): boolean =>
      countProcessingDocuments(documentsRef.current) + uploading >=
      MAX_PROCESSING_DOCUMENTS;
    // Files removed before a worker reached them leave the count now, not when a slot opens.
    const dropRemoved = (): void => {
      const waiting = pending.slice(nextIndex);
      const kept = waiting.filter((queued) => isStillQueued(queued.id));
      if (kept.length === waiting.length) return;
      pending.splice(nextIndex, waiting.length, ...kept);
      setSyncLeft((left) => left - (waiting.length - kept.length));
    };
    // Set only when a request gets no answer, so any other sync never checks the connection.
    let offline = false;
    let failedChecks = 0;
    let networkCheck: Promise<void> | undefined;
    /** Asks the site itself, since navigator.onLine can be wrong both ways. */
    const checkNetwork = async (): Promise<void> => {
      if (failedChecks >= NETWORK_CHECKS) {
        throw new Error("Network error. Please check your connection.");
      }
      if (failedChecks) await delay(PROCESSING_POLL_MS);
      try {
        await fetch("/", {
          cache: "no-store",
          method: "HEAD",
          signal: AbortSignal.timeout(NETWORK_CHECK_TIMEOUT_MS),
        });
        offline = false;
        failedChecks = 0;
      } catch {
        failedChecks += 1;
      }
      networkCheck = undefined;
      dropRemoved();
    };
    /** Holds a worker's file as removable until the check all workers share ends. */
    const waitForNetwork = async (item: UploadQueueItem): Promise<void> => {
      networkCheck ??= checkNetwork();
      await networkCheck;
      updateItem(item.id, {
        error: "",
        progress: offline ? WAITING_FOR_NETWORK : WAITING_FOR_SLOT,
        state: "READY",
      });
    };
    /** Waits for a connection, room or a folder move before the worker checks again. */
    const uploadWait = (
      item: UploadQueueItem,
    ): Promise<unknown> | undefined => {
      if (!isStillQueued(item.id)) return undefined;
      if (offline) return waitForNetwork(item);
      if (isFull()) {
        const wait = window.document.hidden
          ? PROCESSING_POLL_MS
          : SLOT_CHECK_MS;
        return delay(wait).then((): Promise<void> | undefined => {
          dropRemoved();
          // The app's poll pauses in hidden tabs.
          return window.document.hidden ? loadDocuments(false) : undefined;
        });
      }

      const folder = queuedFolder(item);
      const move = [...movingFoldersRef.current].find(
        ([, { from, to }]) => folder.startsWith(from) || folder.startsWith(to),
      )?.[0];

      return move ? Promise.allSettled([move]) : undefined;
    };
    const workers = Array.from(
      { length: Math.min(UPLOAD_CONCURRENCY, pending.length) },
      async () => {
        while (nextIndex < pending.length) {
          const item = pending[nextIndex];
          nextIndex += 1;
          let counted = false;
          // Files wait their turn as READY and can be removed before a worker
          // reaches them, which now takes minutes under the processing cap.
          if (!isStillQueued(item.id)) {
            setSyncLeft((left) => left - 1);
            continue;
          }
          try {
            // Each queued file keeps counting until it finishes, so wait for room
            // under the server's cap rather than spend upload requests on 429s.
            // A waiting file is READY, so it stays selectable and removable, a retried
            // failure included.
            if (isFull()) {
              updateItem(item.id, {
                error: "",
                progress: WAITING_FOR_SLOT,
                state: "READY",
              });
            }
            for (let wait = uploadWait(item); wait; wait = uploadWait(item)) {
              await wait;
            }
            if (!isStillQueued(item.id)) {
              setSyncLeft((left) => left - 1);
              continue;
            }
            // A file leaves the selection as its upload starts, so one that fails does not rejoin it.
            setRowSelection((current) =>
              current[`upload-${item.id}`]
                ? Object.fromEntries(
                    Object.entries(current).filter(
                      ([rowId]) => rowId !== `upload-${item.id}`,
                    ),
                  )
                : current,
            );
            updateItem(item.id, {
              error: "",
              progress: "Requesting upload URL",
              state: "SYNCING",
            });
            uploadingRef.current.add(item.id);
            uploading += 1;
            counted = true;
            // A rename while it waited moved it, so it uploads to the folder's new path.
            const folder = queuedFolder(item);
            const { createdAt, documentId } = await uploadDocument(
              token,
              item.file,
              {
                authors: splitList(item.authors),
                tags: item.tags.length ? item.tags : undefined,
                title: item.title.trim() || item.file.name,
                year: Number(item.year) || undefined,
              },
              folder,
              (progress) => updateItem(item.id, { progress: progress }),
            );
            const now = new Date().toISOString();
            const queued: Document = {
              // A refresh covers rows since their upload, so a replaced file needs its first one.
              createdAt: createdAt ?? now,
              documentId: documentId,
              folder: folder,
              inFlight: true,
              mimeType: getFileMimeType(item.file),
              status: "QUEUED",
              title: item.title.trim() || item.file.name,
              updatedAt: now,
            };
            // The ref catches up only after a render, and this worker checks the
            // cap again right away, so count the new document now.
            documentsRef.current = [...documentsRef.current, queued];
            setDocuments((current) => {
              const byId = new Map(
                current.map((document) => [document.documentId, document]),
              );
              byId.set(documentId, queued);
              const next = Array.from(byId.values());
              writePendingDocuments(next);
              return next;
            });
            setItems((current) =>
              current.filter((currentItem) => currentItem.id !== item.id),
            );
            succeeded += 1;
            setSyncLeft((left) => left - 1);
            posthog.capture("document_uploaded", {
              has_tags: item.tags.length > 0,
              mime_type: queued.mimeType,
              size_bytes: item.file.size,
            });
          } catch (error) {
            // Another tab or a pending replacement can still hit the cap.
            const attempts = retries.get(item.id) ?? 0;
            const { code, message, status } = error as Error & {
              code?: string;
              status?: number;
            };
            // Without an API status the connection may be lost, so the next file checks it first.
            if (!status) offline = true;
            if (code === "PROCESSING_LIMIT" && attempts < PROCESSING_RETRIES) {
              retries.set(item.id, attempts + 1);
              // The request has ended, so the file waits as removable and stops holding a slot.
              uploadingRef.current.delete(item.id);
              if (counted) uploading -= 1;
              counted = false;
              updateItem(item.id, {
                progress: WAITING_FOR_SLOT,
                state: "READY",
              });
              // Polled rather than slept, so removing the file ends the wait within a poll.
              for (
                let waited = 0;
                waited < PROCESSING_RETRY_MS && isStillQueued(item.id);
                waited += PROCESSING_POLL_MS
              ) {
                await delay(PROCESSING_POLL_MS);
                dropRemoved();
              }
              pending.push(item);
              // A file removed while it waited leaves the count now, not when a worker reaches it.
              dropRemoved();
              continue;
            }
            updateItem(item.id, {
              error: message,
              progress: "Sync failed",
              state: "FAILED",
            });
            failures.push({ code: code, message: message });
            failed += 1;
            setSyncLeft((left) => left - 1);
          } finally {
            uploadingRef.current.delete(item.id);
            if (counted) uploading -= 1;
          }
        }
      },
    );
    await Promise.all(workers);

    syncingRef.current = false;
    setSyncing(false);
    await loadDocuments();
    onUsageChange();
    // A file already stored is refused with where the stored copy is, so the notice says it.
    const duplicates = failures
      .filter((failure) => failure.code === "DUPLICATE_CONTENT")
      .map((failure) => failure.message);
    if (duplicates.length) {
      notify(
        "Already uploaded",
        duplicates.length === 1
          ? `${duplicates[0]}.`
          : `${duplicates[0]}, and ${duplicates.length - 1} more files are already stored. See the rows for where.`,
      );
    }
    if (failed > duplicates.length) {
      notify(
        "Sync failed",
        `${succeeded} synced, ${failed - duplicates.length} failed. See the rows for details.`,
      );
    }
  }

  /** Moves a drop onto a folder: documents into it, or a dragged folder under it. */
  function endMove(payload: MovePayload, folder: string | null): void {
    setSheetOpen(false);
    if (folder === null) return;
    if ("documentIds" in payload) {
      void moveDocuments(payload.documentIds, folder);
      return;
    }
    const to = `${folder}${folderName(payload.from)}/`;
    // A folder cannot go into itself, and dropping it on its own parent changes nothing.
    if (folder.startsWith(payload.from) || to === payload.from) return;
    void moveFolder(payload.from, to);
  }

  /** Below lg the tree sits in a sheet, so lifting a row raises it as drop targets. */
  function liftMove(): void {
    if (window.matchMedia("(width < 64rem)").matches) setSheetOpen(true);
  }

  /** Moves documents into a folder. They show Moving and the folder glows at once; the rows
   * return where they were when the API refuses. */
  async function moveDocuments(
    documentIds: string[],
    to: string,
  ): Promise<void> {
    const moving = documentsRef.current.filter(
      (document) =>
        documentIds.includes(document.documentId) &&
        document.status !== "DELETING" &&
        placedIn(document) !== to,
    );
    if (!moving.length) return;
    const ids = moving.map((document) => document.documentId);
    const before = new Map(
      moving.map((document) => [document.documentId, document.movingTo]),
    );
    setDocuments((current) =>
      current.map((document) =>
        ids.includes(document.documentId)
          ? { ...document, movingTo: to }
          : document,
      ),
    );
    setRowSelection({});
    setLandedFolder(to);
    try {
      await moveToFolder(token, { documentIds: ids }, to);
    } catch (error) {
      setDocuments((current) =>
        current.map((document) =>
          before.has(document.documentId)
            ? { ...document, movingTo: before.get(document.documentId) }
            : document,
        ),
      );
      notify("Couldn't move", (error as Error).message);
    }
    // No reload here: the list's index trails a move, so it would put the rows back for a
    // moment. Their movingTo keeps the app polling until they land.
  }

  /** Moves or renames a folder with everything under it. The tree, the open folder, its
   * documents and staged files take the new path at once, and go back when the API refuses. */
  async function moveFolder(from: string, to: string): Promise<void> {
    const rebase = (path: string): string =>
      path.startsWith(from) ? to + path.slice(from.length) : path;
    const unbase = (path: string): string =>
      path.startsWith(to) ? from + path.slice(to.length) : path;
    const before = new Map(
      documentsRef.current
        .filter((document) => placedIn(document).startsWith(from))
        .map((document) => [document.documentId, document.movingTo]),
    );
    const staged = new Set(
      itemsRef.current
        .filter((item) => item.folder.startsWith(from))
        .map((item) => item.id),
    );
    const moved = folders.filter((folder) => folder.startsWith(from));
    const added = new Set(
      moved.map(rebase).filter((folder) => !folders.includes(folder)),
    );
    const expandedBefore = expanded;
    const openBefore = openFolder;
    // Staged files follow the folder, so they upload to its new path.
    itemsRef.current = itemsRef.current.map((item) =>
      staged.has(item.id) ? { ...item, folder: rebase(item.folder) } : item,
    );
    setItems(itemsRef.current);
    setDocuments((current) =>
      current.map((document) =>
        before.has(document.documentId)
          ? { ...document, movingTo: rebase(placedIn(document)) }
          : document,
      ),
    );
    setFolders((current) => current.map(rebase));
    setOpenFolder(rebase);
    setExpanded((current) =>
      withExpanded(current.map(rebase), withAncestors(parentOf(to))),
    );
    setLandedFolder(to);
    unlist(to);
    const move = moveToFolder(token, { from: from }, to);
    movingFoldersRef.current.set(move, { from: from, to: to });
    try {
      await move;
    } catch (error) {
      itemsRef.current = itemsRef.current.map((item) =>
        staged.has(item.id) ? { ...item, folder: unbase(item.folder) } : item,
      );
      setItems(itemsRef.current);
      setDocuments((current) =>
        current.map((document) =>
          before.has(document.documentId)
            ? { ...document, movingTo: before.get(document.documentId) }
            : document,
        ),
      );
      setFolders((current) => [
        ...new Set([
          ...current.filter((folder) => !added.has(folder)),
          ...moved,
        ]),
      ]);
      setExpanded(expandedBefore);
      setOpenFolder((current) =>
        current === rebase(openBefore) ? openBefore : current,
      );
      setLandedFolder(null);
      notify("Couldn't move the folder", (error as Error).message);
    } finally {
      movingFoldersRef.current.delete(move);
    }
  }

  /** Opens a folder in the table and shows it in the tree; a new folder starts from the top.
   * A folder never listed and not all loaded starts its own listing, newest first. */
  function openFolderAt(path: string): void {
    setOpenFolder(path);
    setExpanded((current) =>
      withExpanded(current, withAncestors(parentOf(path))),
    );
    setSheetOpen(false);
    startOver();
    startListing(path);
  }

  /** Moves what ⌘X cut into a folder. */
  function paste(path: string): void {
    if (!cut) return;
    setCut(null);
    endMove(cut, path);
  }

  /** Starts a folder's own listing, newest first, when it was never listed and not all loaded. */
  function startListing(path: string): void {
    const loaded = localCounts.get(path) ?? 0;
    if (!(path in pages) && loaded < (summaryByPath.get(path)?.count ?? 0)) {
      void loadMore(path);
    }
  }

  /** Opens a tree row: a folder in the table, expanded, or a document's details. While a Move
   * picks its folder, a folder takes the move instead. */
  function openTarget(target: TreeTarget): void {
    if (picking) {
      if (!("path" in target)) return;
      endMove(
        "document" in picking
          ? { documentIds: [picking.document.documentId] }
          : { from: picking.path },
        target.path,
      );
      setPicking(null);
      return;
    }
    if ("document" in target) {
      setSheetOpen(false);
      onView(target.document.documentId);
      return;
    }
    openFolderAt(target.path);
    setExpanded((current) => withExpanded(current, [target.path]));
  }

  /** Renames a document from the tree. The new title shows at once and goes back when the API
   * refuses it. */
  async function renameFile(document: TreeFile, title: string): Promise<void> {
    const rename = (to: string | null | undefined, updatedAt?: string): void =>
      setDocuments((current) =>
        current.map((candidate) =>
          candidate.documentId === document.documentId
            ? {
                ...candidate,
                title: to,
                updatedAt: updatedAt ?? candidate.updatedAt,
              }
            : candidate,
        ),
      );
    rename(title);
    try {
      const saved = await renameDocument(token, document.documentId, title);
      rename(saved.title, saved.updatedAt);
    } catch (error) {
      rename(document.title);
      notify("Couldn't rename", (error as Error).message);
    }
  }

  /** Saves a name typed in the tree and returns why it is refused, or "" once taken. */
  function submitName(next: Naming, name: string): string {
    const trimmed = name.trim();
    if (next.kind === "file") {
      if (!trimmed) return "Enter a name.";
      if (trimmed.length > MAX_TITLE_LENGTH) {
        return `Up to ${MAX_TITLE_LENGTH} characters.`;
      }
      setNaming(null);
      void renameFile(next.document, trimmed);
      return "";
    }
    const invalid = validateFolderName(name);
    if (invalid) return invalid;
    const parent = next.kind === "new" ? next.parent : parentOf(next.path);
    const path = `${parent}${trimmed}/`;
    if (next.kind === "rename" && path === next.path) {
      setNaming(null);
      return "";
    }
    if (folderList.includes(path)) return `${trimmed} is already here.`;
    if (!isValidFolderPath(path)) return "The whole path is too long.";
    setNaming(null);
    if (next.kind === "new") addFolder(path);
    else void moveFolder(next.path, path);

    return "";
  }

  /** Search input handler. A search loads the rest of the folder, so it misses nothing. */
  function changeQuery(next: string): void {
    setQuery(next);
    setSearchOpen(true);
    startOver();
    if (next.trim()) void loadAll(openFolderRef.current);
  }

  /** Status tab handler. A filter loads the rest of the folder, so it misses nothing. */
  function changeStatusFilter(next: StatusFilter): void {
    setStatusFilter(next);
    startOver();
    if (next !== "all") void loadAll(openFolderRef.current);
  }

  /** Closes the empty phone search and hands keyboard focus back to its icon. */
  function closeSearch(): void {
    flushSync(() => setSearchOpen(false));
    searchButton.current?.focus();
  }

  /** Where a queued file uploads now; the worker's copy predates any rename since. */
  function queuedFolder(item: UploadQueueItem): string {
    return (
      itemsRef.current.find((current) => current.id === item.id)?.folder ??
      item.folder
    );
  }

  function isStillQueued(itemId: string): boolean {
    return itemsRef.current.some((current) => current.id === itemId);
  }

  /** Opens the phone search field and focuses it in the same tap, so the keyboard opens. */
  function openSearch(): void {
    flushSync(() => setSearchOpen(true));
    searchInput.current?.focus();
  }

  /** A new search, filter or sort starts from the top with nothing selected. */
  function startOver(): void {
    setRowSelection((current) => (Object.keys(current).length ? {} : current));
    setPagination(firstRows);
    tableArea.current?.firstElementChild?.scrollTo({ top: 0 });
    window.scrollTo({ top: 0 });
  }

  function updateItem(id: string, values: Partial<UploadQueueItem>): void {
    setItems((current) =>
      current.map((item) => (item.id === id ? { ...item, ...values } : item)),
    );
  }

  return (
    <>
      {dragging ? (
        <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center border-2 border-dashed bg-background/90">
          <p>Drop files to add them</p>
        </div>
      ) : null}
      <Card className="min-w-0 flex-1" size="sm" variant="page">
        <CardHeader>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {/* As tall as the controls beside it, so the brand sits where the boot shell paints it. */}
            <div className="flex h-9 items-center gap-2">
              <img alt="" className="size-6" src="/icon.svg" />
              <p className="font-semibold">cheapkb</p>
            </div>
            {/* Its own line below md; scrolls sideways instead of pushing the toolbar off the card. */}
            <Tabs
              className="max-w-full max-md:order-1 max-md:w-full"
              onValueChange={(value) =>
                changeStatusFilter(value as StatusFilter)
              }
              value={statusFilter}
            >
              <TabsList className="no-scrollbar max-w-full justify-start overflow-x-auto">
                {STATUS_FILTERS.map((filter) => (
                  <TabsTrigger
                    className="cursor-pointer"
                    key={filter.value}
                    value={filter.value}
                  >
                    {filter.label}
                    <span className="text-muted-foreground tabular-nums">
                      {statusCounts[filter.value]}
                    </span>
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
            {/* Search and actions share a line; on phones search is an icon until tapped. On touch
                phones and tablets the line is a bar at the bottom, under the thumbs. */}
            <div className="flex grow flex-wrap items-center gap-2 max-xl:order-2 max-xl:basis-full thumb:fixed thumb:inset-x-0 thumb:bottom-0 thumb:z-20 thumb:flex-nowrap thumb:border-t thumb:bg-card thumb:px-3 thumb:pt-2 thumb:pb-safe">
              {searchOpen ? null : (
                <Button
                  ref={searchButton}
                  aria-label="Search documents"
                  className="cursor-pointer sm:hidden"
                  onClick={openSearch}
                  size="icon"
                  variant="outline"
                >
                  <Search />
                </Button>
              )}
              {/* Below lg the tree is a button whose sheet rises from the bottom. */}
              <FolderSheet
                current={openFolder}
                onOpenChange={changeSheetOpen}
                open={sheetOpen}
                title={picking ? `Move ${targetName(picking)} to` : "Folders"}
              >
                <MemoFolderTree
                  actions={treeActions}
                  counts={counts}
                  dropTarget={dropTarget}
                  expanded={expanded}
                  files={files}
                  folders={folderList}
                  hint="No folders yet"
                  landed={landedFolder}
                  loading={!summaries.length}
                  menu={false}
                  more={more}
                  naming={naming}
                  open={openFolder}
                  pick={picking !== null}
                />
              </FolderSheet>
              <InputGroup
                className={
                  searchOpen
                    ? "w-20 min-w-0 grow xl:ml-auto xl:max-w-xs"
                    : "hidden w-20 min-w-0 grow sm:flex xl:ml-auto xl:max-w-xs"
                }
              >
                <InputGroupInput
                  ref={searchInput}
                  aria-label="Search documents"
                  onChange={(event) => changeQuery(event.target.value)}
                  placeholder={
                    openFolder
                      ? `Search in ${folderName(openFolder)} and below`
                      : "Search"
                  }
                  value={query}
                />
                <InputGroupAddon>
                  <Search />
                </InputGroupAddon>
                {/* Clears the query, or closes the empty phone search. It never closes on blur,
                    so the buttons beside it do not move under a tap. */}
                {searchOpen ? (
                  <InputGroupAddon
                    align="inline-end"
                    className={query ? undefined : "sm:hidden"}
                  >
                    <InputGroupButton
                      aria-label={query ? "Clear search" : "Close search"}
                      className="cursor-pointer"
                      onClick={() => {
                        if (!query) return closeSearch();
                        changeQuery("");
                        searchInput.current?.focus();
                      }}
                      size="icon-xs"
                    >
                      <X />
                    </InputGroupButton>
                  </InputGroupAddon>
                ) : null}
              </InputGroup>
              <div className="ml-auto flex items-center gap-2 xl:ml-0">
                {selectedCount ? (
                  <AlertDialogTrigger
                    handle={BULK_DELETE_DIALOG}
                    onClick={() => setBulkTargets(selectedKey)}
                    render={
                      <Button
                        className="cursor-pointer"
                        disabled={deletingSelected}
                        variant="destructive"
                      />
                    }
                  >
                    <Trash2 data-icon="inline-start" />
                    {/* On a phone it shows the icon and count, so the toolbar keeps one line. */}
                    <span className="max-sm:sr-only">
                      {deletingSelected ? "Deleting" : "Delete"}
                    </span>
                    {selectedCount}
                  </AlertDialogTrigger>
                ) : null}
                {readyCount || syncing ? (
                  <Button
                    disabled={syncing || deletingSelected}
                    onClick={syncAll}
                  >
                    <RefreshCw data-icon="inline-start" />
                    <span className={searchOpen ? "max-sm:sr-only" : undefined}>
                      {waitingForNetwork
                        ? "Waiting"
                        : syncing
                          ? "Syncing"
                          : "Sync"}
                    </span>
                    {syncing ? syncLeft : readyCount}
                  </Button>
                ) : null}
                {/* Last on the line, so on touch it sits under the right thumb. */}
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <Button
                        className="cursor-pointer"
                        disabled={syncing || deletingSelected}
                        variant={readyCount || syncing ? "outline" : "default"}
                      />
                    }
                  >
                    <Plus data-icon="inline-start" />
                    <span
                      className={
                        searchOpen || selectedCount
                          ? "max-sm:sr-only"
                          : undefined
                      }
                    >
                      Add
                    </span>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem
                      className="cursor-pointer"
                      onClick={() => fileInput.current?.click()}
                    >
                      <FileUp />
                      Upload files…
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      className="cursor-pointer"
                      onClick={() => folderInput.current?.click()}
                    >
                      <FolderUp />
                      Upload folder…
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      className="cursor-pointer"
                      onClick={() =>
                        nameTarget({ kind: "new", parent: openFolder })
                      }
                    >
                      <FolderPlus />
                      New folder
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </div>
            {/* Last in the toolbar, so tab order ends on it; until it all fits one line (xl), flex
                order keeps it top right, on the brand line below md and the filters' line above. */}
            <div className="ml-auto flex">{accountMenu}</div>
          </div>
          <input
            ref={fileInput}
            accept=".pdf,.docx,.txt,.md,.gif,.jpeg,.jpg,.png,.webp"
            className="hidden"
            multiple
            onChange={(event) => {
              void addFiles(
                Array.from(event.target.files || []).map((file) => ({
                  dir: "",
                  file: file,
                })),
              );
              event.target.value = "";
            }}
            type="file"
          />
          {/* React has no webkitdirectory prop, so the ref sets it on the element. */}
          <input
            ref={(input) => {
              folderInput.current = input;
              if (input) input.webkitdirectory = true;
            }}
            className="hidden"
            onChange={(event) => {
              void addFiles(readPicked(event.target.files));
              event.target.value = "";
            }}
            type="file"
          />
        </CardHeader>
        {/* Keeps the last rows clear of the bottom bar on touch phones and tablets. */}
        <CardContent className="flex min-h-0 min-w-0 flex-1 flex-col thumb:mb-bar">
          <div className="flex min-h-0 min-w-0 flex-1 gap-2">
            <nav className="flex w-60 shrink-0 flex-col border-r pr-2 max-lg:hidden">
              <MemoFolderTree
                actions={treeActions}
                counts={counts}
                dropTarget={dropTarget}
                expanded={expanded}
                files={files}
                folders={folderList}
                hint="Right-click to add a folder"
                landed={landedFolder}
                loading={!summaries.length}
                menu
                more={more}
                naming={naming}
                open={openFolder}
                pick={false}
              />
            </nav>
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              {/* Where the table is; each step opens that folder and takes drops. */}
              <div className="flex min-w-0 items-center overflow-x-auto text-muted-foreground">
                {withAncestors(openFolder).map((path) => (
                  <Fragment key={path}>
                    {parentOf(path) ? <span>/</span> : null}
                    <Button
                      aria-current={path === openFolder || undefined}
                      className="shrink-0 cursor-pointer"
                      data-drop-folder={path}
                      onClick={() => openAt(path)}
                      size="xs"
                      variant={
                        dropTarget === path
                          ? "default"
                          : path === openFolder
                            ? "secondary"
                            : "ghost"
                      }
                    >
                      {path ? folderName(path) : "/"}
                    </Button>
                  </Fragment>
                ))}
                <span className="ml-auto shrink-0 tabular-nums">
                  {counts.get(openFolder) ?? 0}{" "}
                  {counts.get(openFolder) === 1 ? "document" : "documents"}
                </span>
              </div>
              <div
                ref={tableArea}
                className="min-h-0 min-w-0 flex-1 overflow-hidden *:data-[slot=table-container]:h-full"
              >
                {/* Document stays pinned left while the other columns scroll, taking the width left:
                128px at 320px, 152px on touch phones, 248px on touch tablets, 288px with a mouse. */}
                <Table className="max-[22.5rem]:min-w-286 min-w-292 table-fixed sm:min-w-316">
                  <TableHeader className="sticky top-0 z-10">
                    <TableRow>
                      <SortableHead
                        column={table.getColumn("title")!}
                        label="Document"
                        pinned
                      >
                        <Checkbox
                          aria-label="Select loaded documents"
                          checked={table.getIsAllPageRowsSelected()}
                          disabled={!hasSelectablePageRows}
                          indeterminate={
                            table.getIsSomePageRowsSelected() &&
                            !table.getIsAllPageRowsSelected()
                          }
                          // Unchecking clears every selection, including rows that turned unselectable.
                          onCheckedChange={(checked) =>
                            checked
                              ? table.toggleAllPageRowsSelected(true)
                              : setRowSelection({})
                          }
                        />
                      </SortableHead>
                      <SortableHead
                        className="w-24"
                        column={table.getColumn("status")!}
                        label="Status"
                      />
                      <TableHead className="w-16">Type</TableHead>
                      <TableHead className="w-24">Size</TableHead>
                      <TableHead className="w-20">Chunks</TableHead>
                      <TableHead className="w-64">Tags</TableHead>
                      <TableHead className="w-40">Authors</TableHead>
                      <SortableHead
                        className="w-28"
                        column={table.getColumn("createdAt")!}
                        label="Uploaded"
                      />
                      <SortableHead
                        className="w-28"
                        column={table.getColumn("updatedAt")!}
                        label="Modified"
                      />
                      <TableHead data-pin="end">
                        <span className="sr-only">Actions</span>
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody
                    className="h-[calc(2.5rem*var(--rows))] [overflow-anchor:none]"
                    // Rows are swapped while Safari measures, so the height of them all is held here.
                    // Without it the list is briefly shorter and a jump to its end scrolls back up.
                    style={{ "--rows": visible.length } as React.CSSProperties}
                  >
                    {firstLoad ? (
                      <TableRow>
                        <TableCell colSpan={10}>
                          <div className="sticky left-2 w-fit text-muted-foreground">
                            Loading documents
                          </div>
                        </TableCell>
                      </TableRow>
                    ) : visible.length ? (
                      <RowWindow
                        rows={visible}
                        renderPlain={(row) => (
                          <MemoPlainRow
                            key={row.id}
                            path={(row.original.kind === "upload"
                              ? row.original.item.folder
                              : placedIn(row.original.document)
                            ).slice(openFolder.length)}
                            title={String(row.getValue("title"))}
                          />
                        )}
                        renderFull={(row) => {
                          const { original } = row;
                          return original.kind === "upload" ? (
                            <MemoUploadRow
                              actionsOpen={actionsRowId === row.id}
                              colorOf={colorOf}
                              item={original.item}
                              key={row.id}
                              path={original.item.folder.slice(
                                openFolder.length,
                              )}
                              onEdit={setSelectedItemId}
                              onRemove={removeItem}
                              onCloseActions={closeActions}
                              onSelectedChange={selectRow}
                              onToggleActions={toggleActions}
                              rowId={row.id}
                              selected={
                                row.getIsSelected() && row.getCanSelect()
                              }
                            />
                          ) : (
                            <MemoDocumentRow
                              actionsOpen={actionsRowId === row.id}
                              colorOf={colorOf}
                              dimmed={dimmed.has(original.document.documentId)}
                              document={original.document}
                              key={row.id}
                              onDragStart={beginRowDrag}
                              path={placedIn(original.document).slice(
                                openFolder.length,
                              )}
                              onReindex={onReindex}
                              onCloseActions={closeActions}
                              onSelectedChange={selectRow}
                              onToggleActions={toggleActions}
                              onView={onView}
                              rowId={row.id}
                              selected={
                                row.getIsSelected() && row.getCanSelect()
                              }
                            />
                          );
                        }}
                      />
                    ) : openComplete ? (
                      <TableRow>
                        <TableCell colSpan={10}>
                          {/* Centered in the visible width, not across every scrolled column. */}
                          <div className="sticky left-2 w-[calc(100cqw-1rem)]">
                            <Empty>
                              <EmptyHeader>
                                <EmptyTitle>
                                  {filtering
                                    ? "No matching documents"
                                    : openFolder
                                      ? `No documents in ${folderName(openFolder)}`
                                      : "No documents"}
                                </EmptyTitle>
                                <EmptyDescription>
                                  {filtering
                                    ? "Try a different search or filter."
                                    : openFolder
                                      ? "Drop documents, images or folders here to add them to this folder."
                                      : "Drop documents, images or folders anywhere on this page."}
                                </EmptyDescription>
                              </EmptyHeader>
                            </Empty>
                          </div>
                        </TableCell>
                      </TableRow>
                    ) : null}
                    {hasMore ? (
                      // Keyed by the row and document counts, so each mount or load re-arms the observer.
                      <TableRow
                        key={`${pagination.pageSize}-${totalCount}-${pages[openFolder]}`}
                        ref={observeLoadMore}
                      >
                        <TableCell colSpan={10}>
                          <div className="sticky left-2 w-fit text-muted-foreground">
                            {visible.length
                              ? "Loading more"
                              : "Loading documents"}
                          </div>
                        </TableCell>
                      </TableRow>
                    ) : null}
                  </TableBody>
                </Table>
              </div>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Follows the pointer through chipRef, which the drag places; above the folder panel, which
          rises under it on touch. */}
      {drag ? (
        <div
          className="pointer-events-none fixed top-0 left-0 z-60"
          ref={chipRef}
        >
          <Badge>{drag.label}</Badge>
        </div>
      ) : null}

      <MemoDeleteFolderDialog
        counts={counts}
        onClose={closeDelete}
        onConfirm={confirmDeleteFolder}
        path={deleting}
      />

      <ActionSheet
        onClose={() => setHeld(null)}
        onDelete={deleteTarget}
        onMove={(target) => {
          setPicking(target);
          setSheetOpen(true);
        }}
        onName={nameTarget}
        onOpen={openTarget}
        target={held}
      />

      <Tooltip handle={ROW_TOOLTIP}>
        {({ payload }) => <TooltipContent>{payload}</TooltipContent>}
      </Tooltip>

      <AlertDialog handle={BULK_DELETE_DIALOG}>
        <AlertDialogContent>
          {/* An upload starting, a delete finishing or a poll can change the selection while it
              is open; confirming then needs a fresh look. */}
          <CloseWhenGone
            gone={bulkTargets !== selectedKey}
            handle={BULK_DELETE_DIALOG}
          />
          <AlertDialogHeader>
            <AlertDialogTitle>
              Delete {selectedCount} selected{" "}
              {selectedCount === 1 ? "item" : "items"}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              Staged files will be removed from the upload queue. Synced
              documents and their sources, parsed content, chunks, and vectors
              will be deleted.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={deleteSelected} variant="destructive">
              Delete selected
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog handle={DELETE_DIALOG}>
        {({ payload }) => {
          const target = documents.find(
            (document) => document.documentId === payload,
          );

          return (
            <AlertDialogContent>
              <CloseWhenGone gone={!target} handle={DELETE_DIALOG} />
              <AlertDialogHeader>
                <AlertDialogTitle>Delete this document?</AlertDialogTitle>
                {/* Phone rows truncate titles, so the full one names what is deleted. */}
                <AlertDialogDescription>
                  “{target?.title || payload}” and its source, parsed content,
                  chunks, and vectors will be removed.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction
                  onClick={() => {
                    if (payload) void onDelete(payload);
                  }}
                  variant="destructive"
                >
                  Delete
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          );
        }}
      </AlertDialog>

      <UploadMetadataSheet
        colorOf={colorOf}
        item={selectedItem}
        onClose={() => setSelectedItemId(null)}
        onCreateTag={handleCreateTag}
        onDeleteTag={handleDeleteTag}
        onRecolorTag={handleRecolorTag}
        onUpdate={updateItem}
        syncing={syncing}
        tagError={tagError}
        tags={tags}
      />
    </>
  );
}

/** Icon button with a tooltip, used for the per-row actions. */
function ActionButton({
  children,
  disabled,
  label,
  onClick,
  opensDialog,
}: {
  children: React.ReactNode;
  disabled?: boolean;
  label: string;
  onClick: () => void;
  opensDialog?: boolean;
}): React.JSX.Element {
  return (
    <TooltipTrigger
      handle={ROW_TOOLTIP}
      payload={label}
      render={
        <Button
          aria-haspopup={opensDialog ? "dialog" : undefined}
          aria-label={label}
          disabled={disabled}
          onClick={onClick}
          size="icon-sm"
          variant="ghost"
        />
      }
    >
      {children}
    </TooltipTrigger>
  );
}

/** Closes a delete dialog once what it would delete is gone: a polled-away document or an emptied selection. */
function CloseWhenGone({
  gone,
  handle,
}: {
  gone: boolean;
  handle: typeof DELETE_DIALOG;
}): null {
  useEffect(() => {
    if (gone) handle.close();
  }, [gone, handle]);

  return null;
}

/** Table row for a stored document, with view, tag, reindex and delete actions. */
function DocumentRow({
  actionsOpen,
  colorOf,
  dimmed,
  document,
  onCloseActions,
  onDragStart,
  onReindex,
  onSelectedChange,
  onToggleActions,
  onView,
  path,
  rowId,
  selected,
}: {
  actionsOpen: boolean;
  colorOf: (name: string) => TagColor;
  dimmed: boolean;
  document: Document;
  onCloseActions: () => void;
  onDragStart: (event: React.PointerEvent, document: Document) => void;
  onReindex: (documentId: string) => void;
  onSelectedChange: (rowId: string, selected: boolean) => void;
  onToggleActions: (rowId: string) => void;
  onView: (documentId: string) => void;
  // Where it sits under the open folder, "a/b/", or "" when directly in it.
  path: string;
  rowId: string;
  selected: boolean;
}): React.JSX.Element {
  // Flashes when indexing finishes on screen: an indexing status becomes EMBEDDED with a newer
  // updatedAt. Rollbacks restore an older one; tag edits and deletes are not indexing.
  const [seen, setSeen] = useState({
    status: document.status,
    updatedAt: document.updatedAt,
  });
  const [landed, setLanded] = useState(false);
  if (
    seen.status !== document.status ||
    seen.updatedAt !== document.updatedAt
  ) {
    setSeen({ status: document.status, updatedAt: document.updatedAt });
    setLanded(
      document.status === "EMBEDDED" &&
        isActiveStatus(seen.status) &&
        Date.parse(document.updatedAt ?? "") > Date.parse(seen.updatedAt ?? ""),
    );
  }
  const title = document.title || document.documentId;
  const updatedAt = Date.parse(document.updatedAt || document.createdAt || "");
  // Only rows whose actions unlock with time, or whose dates read as time since,
  // re-render on the minute tick.
  const recent = useNowMinute(false) - updatedAt < WEEK_MS;
  const now = useNowMinute(recent || isActiveStatus(document.status));
  const stalled =
    isActiveStatus(document.status) && now - updatedAt > STALLED_AFTER_MS;
  return (
    <TableRow
      aria-label={`View ${title}`}
      className="group/row h-10 cursor-pointer"
      data-actions-open={actionsOpen}
      data-state={selected ? "selected" : undefined}
      dimmed={dimmed}
      landed={landed}
      // Cleared once played, so moving the row (a sort) cannot replay the flash.
      onAnimationEnd={(event) => {
        if (event.target === event.currentTarget) setLanded(false);
      }}
      onClick={() => onView(document.documentId)}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        onView(document.documentId);
      }}
      onPointerDown={(event) => {
        if (document.status !== "DELETING") onDragStart(event, document);
      }}
      role="button"
      tabIndex={0}
    >
      <TableCell className="max-w-0" data-pin="start">
        <div className="flex min-w-0 items-center gap-2">
          <Checkbox
            aria-label={`Select ${title}`}
            checked={selected}
            disabled={document.status === "DELETING"}
            onCheckedChange={(checked) => onSelectedChange(rowId, checked)}
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => event.stopPropagation()}
          />
          {folderPath(path)}
          <span className="truncate font-medium">{title}</span>
        </div>
      </TableCell>
      <TableCell>
        {typeof document.movingTo === "string" ? (
          <Badge variant="secondary">Moving</Badge>
        ) : (
          <StatusBadge error={document.lastError} status={document.status} />
        )}
      </TableCell>
      {detailCell(formatKind(document.mimeType))}
      {detailCell(
        typeof document.sizeBytes === "number"
          ? formatBytes(document.sizeBytes)
          : null,
      )}
      {detailCell(document.chunkCount)}
      <TableCell className="max-w-0">
        <TagList colorOf={colorOf} tags={document.tags ?? []} />
      </TableCell>
      {detailCell(document.authors?.join(", "))}
      {detailCell(formatRelativeDate(document.createdAt, now))}
      {detailCell(formatRelativeDate(document.updatedAt, now))}
      {actionsCell({
        actionsOpen: actionsOpen,
        children: (
          <>
            <ActionButton
              disabled={isActiveStatus(document.status) && !stalled}
              label="Reindex"
              onClick={() => onReindex(document.documentId)}
            >
              <RefreshCw />
            </ActionButton>
            <AlertDialogTrigger
              handle={DELETE_DIALOG}
              payload={document.documentId}
              render={
                <TooltipTrigger
                  handle={ROW_TOOLTIP}
                  payload="Delete"
                  render={
                    <Button
                      aria-label="Delete document"
                      size="icon-sm"
                      variant="ghost"
                    />
                  }
                />
              }
            >
              <Trash2 />
            </AlertDialogTrigger>
          </>
        ),
        onCloseActions: onCloseActions,
        onToggleActions: onToggleActions,
        rowId: rowId,
        title: title,
      })}
    </TableRow>
  );
}

/** A row far from the view: just its title where the full row puts it, for 3 renders instead of 43. */
function PlainRow({
  path,
  title,
}: {
  path: string;
  title: string;
}): React.JSX.Element {
  return (
    <tr className="h-10 border-b">
      <TableCell className="max-w-0" data-pin="start">
        <div className="ml-6 flex min-w-0 items-center gap-2">
          {folderPath(path)}
          <span className="truncate font-medium">{title}</span>
        </div>
      </TableCell>
      <td colSpan={9} />
    </tr>
  );
}

/** Table header that toggles sorting for its column on click. A pinned head stays at the
 * left edge and shows `children`, such as the select-all checkbox, before its label. */
function SortableHead({
  children,
  className,
  column,
  label,
  pinned = false,
}: {
  children?: React.ReactNode;
  className?: string;
  column: Column<typeof TABLE_FEATURES, DocumentTableRow, unknown>;
  label: string;
  pinned?: boolean;
}): React.JSX.Element {
  const sorted = column.getIsSorted();
  return (
    <TableHead
      aria-sort={
        sorted === "asc"
          ? "ascending"
          : sorted === "desc"
            ? "descending"
            : "none"
      }
      className={className}
      data-pin={pinned ? "start" : undefined}
    >
      {children ? (
        <div className="flex items-center gap-2">
          {children}
          <SortButton column={column} label={label} sorted={sorted} />
        </div>
      ) : (
        <SortButton column={column} label={label} sorted={sorted} />
      )}
    </TableHead>
  );
}

/** Sort toggle inside a SortableHead. A plain button keeps the label flush with the cell
 * text below it; only the sorted column shows its direction, the others hint on hover. */
function SortButton({
  column,
  label,
  sorted,
}: {
  column: Column<typeof TABLE_FEATURES, DocumentTableRow, unknown>;
  label: string;
  sorted: false | "asc" | "desc";
}): React.JSX.Element {
  return (
    <button
      className={
        sorted
          ? "inline-flex cursor-pointer items-center gap-1 font-medium text-foreground"
          : "group/sort inline-flex cursor-pointer items-center gap-1 font-medium hover:text-foreground"
      }
      onClick={column.getToggleSortingHandler()}
      type="button"
    >
      {label}
      {sorted === "asc" ? (
        <ArrowUp className="size-3.5 text-foreground" />
      ) : sorted === "desc" ? (
        <ArrowDown className="size-3.5 text-foreground" />
      ) : (
        <ArrowDownUp className="size-3.5 opacity-0 group-hover/sort:opacity-100 group-focus-visible/sort:opacity-100" />
      )}
    </button>
  );
}

/** Status badge for a row. Every status has the same shape; a failed row's error shows
 * in a tooltip on hover and in the view the row opens on tap. */
function StatusBadge({
  error,
  status,
}: {
  error?: string | null;
  status: string;
}): React.JSX.Element {
  const label = getStatusLabel(status);
  const variant = getStatusBadgeVariant(status);
  if (!error) return <Badge variant={variant}>{label}</Badge>;

  return (
    <Tooltip>
      <TooltipTrigger
        className="cursor-help"
        render={<Badge variant={variant} />}
      >
        {label}
      </TooltipTrigger>
      <TooltipContent className="max-w-80">{error}</TooltipContent>
    </Tooltip>
  );
}

/** Renders a row's first tags as colored badges and the rest as "+N", or a dash
 * when there are none. */
function TagList({
  colorOf,
  tags,
}: {
  colorOf: (name: string) => TagColor;
  tags: string[];
}): React.JSX.Element {
  if (!tags.length) return <span className="text-muted-foreground">-</span>;
  const shown = tags.slice(0, VISIBLE_TAGS);
  const hidden = tags.slice(VISIBLE_TAGS);

  return (
    <div className="flex min-w-0 gap-1 overflow-hidden">
      {/* Tags truncate only when they overflow; "+N" never shrinks, so it stays visible. */}
      {shown.map((name) => (
        <TagBadge
          className="min-w-0 shrink"
          color={colorOf(name)}
          key={name}
          name={name}
        />
      ))}
      {hidden.length ? (
        <TooltipTrigger
          handle={ROW_TOOLTIP}
          payload={hidden.join(", ")}
          render={<Badge className="cursor-help" variant="ghost" />}
        >
          +{hidden.length}
        </TooltipTrigger>
      ) : null}
    </div>
  );
}

/** Side sheet that edits a staged upload's title, authors, year and tags. */
function UploadMetadataSheet({
  colorOf,
  item,
  onClose,
  onCreateTag,
  onDeleteTag,
  onRecolorTag,
  onUpdate,
  syncing,
  tagError,
  tags,
}: {
  colorOf: (name: string) => TagColor;
  item: UploadQueueItem | null;
  onClose: () => void;
  onCreateTag: (name: string) => Promise<Tag>;
  onDeleteTag: (name: string) => Promise<void>;
  onRecolorTag: (name: string, color: TagColor) => Promise<void>;
  onUpdate: (id: string, values: Partial<UploadQueueItem>) => void;
  syncing: boolean;
  tagError: string | null;
  tags: Tag[];
}): React.JSX.Element {
  return (
    <Sheet onOpenChange={(open) => !open && onClose()} open={Boolean(item)}>
      <SheetContent className="overflow-y-auto">
        {item ? (
          <SheetHeader>
            <SheetTitle>{item.file.name}</SheetTitle>
            <SheetDescription>
              {getFileMimeType(item.file)} · {formatBytes(item.file.size)}
              {item.state === "EXTRACTING" ||
              item.state === "SYNCING" ||
              item.progress === WAITING_FOR_NETWORK ||
              item.progress === WAITING_FOR_SLOT
                ? ` · ${item.progress}`
                : ""}
              {item.error ? ` · ${item.error}` : ""}
            </SheetDescription>
            <FieldGroup>
              <Field data-disabled={syncing || undefined}>
                <FieldLabel htmlFor={`title-${item.id}`}>Title</FieldLabel>
                <Input
                  disabled={syncing}
                  id={`title-${item.id}`}
                  onChange={(event) =>
                    onUpdate(item.id, { title: event.target.value })
                  }
                  value={item.title}
                />
              </Field>
              <Field data-disabled={syncing || undefined}>
                <FieldLabel htmlFor={`authors-${item.id}`}>Authors</FieldLabel>
                <Input
                  disabled={syncing}
                  id={`authors-${item.id}`}
                  onChange={(event) =>
                    onUpdate(item.id, { authors: event.target.value })
                  }
                  placeholder="Alice, Bob"
                  value={item.authors}
                />
              </Field>
              <Field data-disabled={syncing || undefined}>
                <FieldLabel htmlFor={`year-${item.id}`}>Year</FieldLabel>
                <Input
                  disabled={syncing}
                  id={`year-${item.id}`}
                  onChange={(event) =>
                    onUpdate(item.id, { year: event.target.value })
                  }
                  placeholder="2026"
                  type="number"
                  value={item.year}
                />
              </Field>
              <Field data-disabled={syncing || undefined}>
                <FieldLabel>Tags</FieldLabel>
                <TagPicker
                  colorOf={colorOf}
                  disabled={syncing}
                  error={tagError}
                  onChange={(next) => onUpdate(item.id, { tags: next })}
                  onCreate={onCreateTag}
                  onDeleteTag={onDeleteTag}
                  onRecolor={onRecolorTag}
                  tags={tags}
                  value={item.tags}
                />
                <FieldDescription>
                  Select from your tags or create a new one.
                </FieldDescription>
              </Field>
            </FieldGroup>
          </SheetHeader>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

/** Table row for a staged upload, with edit and remove actions. */
function UploadRow({
  actionsOpen,
  colorOf,
  item,
  onCloseActions,
  onEdit,
  onRemove,
  onSelectedChange,
  onToggleActions,
  path,
  rowId,
  selected,
}: {
  actionsOpen: boolean;
  colorOf: (name: string) => TagColor;
  item: UploadQueueItem;
  onCloseActions: () => void;
  onEdit: (id: string) => void;
  onRemove: (id: string) => void;
  onSelectedChange: (rowId: string, selected: boolean) => void;
  onToggleActions: (rowId: string) => void;
  // Where it uploads under the open folder, "a/b/", or "" when directly in it.
  path: string;
  rowId: string;
  selected: boolean;
}): React.JSX.Element {
  return (
    <TableRow
      aria-label={`Edit ${item.title}`}
      className="group/row h-10 cursor-pointer"
      data-actions-open={actionsOpen}
      data-state={selected ? "selected" : undefined}
      onClick={() => onEdit(item.id)}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        onEdit(item.id);
      }}
      role="button"
      tabIndex={0}
    >
      <TableCell className="max-w-0" data-pin="start">
        <div className="flex min-w-0 items-center gap-2">
          <Checkbox
            aria-label={`Select ${item.title}`}
            checked={selected}
            disabled={item.state === "SYNCING"}
            onCheckedChange={(checked) => onSelectedChange(rowId, checked)}
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => event.stopPropagation()}
          />
          {folderPath(path)}
          <span className="truncate font-medium">{item.title}</span>
          {item.state === "EXTRACTING" ||
          item.state === "SYNCING" ||
          item.progress === WAITING_FOR_NETWORK ||
          item.progress === WAITING_FOR_SLOT ? (
            // Keyed by the step, so each new step fades in once.
            <span
              className="truncate text-xs text-muted-foreground animate-in fade-in-0 slide-in-from-bottom-1 motion-reduce:animate-none"
              key={item.progress}
            >
              {item.progress}
            </span>
          ) : null}
        </div>
      </TableCell>
      <TableCell>
        <StatusBadge error={item.error} status={item.state} />
      </TableCell>
      {detailCell(formatKind(getFileMimeType(item.file)))}
      {detailCell(formatBytes(item.file.size))}
      {detailCell()}
      <TableCell className="max-w-0">
        <TagList colorOf={colorOf} tags={item.tags} />
      </TableCell>
      {detailCell(item.authors)}
      {detailCell()}
      {detailCell()}
      {actionsCell({
        actionsOpen: actionsOpen,
        children: (
          <>
            <ActionButton
              disabled={item.state === "SYNCING"}
              label="Edit metadata"
              onClick={() => onEdit(item.id)}
              opensDialog
            >
              <Pencil />
            </ActionButton>
            <ActionButton
              disabled={item.state === "SYNCING"}
              label="Remove file"
              onClick={() => onRemove(item.id)}
            >
              <Trash2 />
            </ActionButton>
          </>
        ),
        onCloseActions: onCloseActions,
        onToggleActions: onToggleActions,
        rowId: rowId,
        title: item.title,
      })}
    </TableRow>
  );
}

/** Reads a drop into files with the folders they sat in, walking dropped folders. Without
 * entries (an old browser), the drop's flat file list is used. */
async function readDrop(
  entries: Array<FileSystemEntry | null>,
  files: File[],
): Promise<{ read: DroppedFile[]; unreadable: number }> {
  if (!entries.some(Boolean)) {
    return {
      read: files.map((file) => ({ dir: "", file: file })),
      unreadable: 0,
    };
  }
  const read: DroppedFile[] = [];
  let unreadable = 0;
  for (const entry of entries) {
    if (entry) unreadable += await readEntry(entry, "", read);
  }

  return { read: read, unreadable: unreadable };
}

/** Adds a dropped file, or every file under a dropped folder, to read, and returns how many
 * could not be read. Hidden files such as .DS_Store are skipped. */
async function readEntry(
  entry: FileSystemEntry,
  dir: string,
  read: DroppedFile[],
): Promise<number> {
  if (entry.name.startsWith(".")) return 0;
  let unreadable = 0;
  try {
    if (entry.isFile) {
      const file = await new Promise<File>((resolve, reject) => {
        (entry as FileSystemFileEntry).file(resolve, reject);
      });
      read.push({ dir: dir, file: file });
      return 0;
    }
    if (!entry.isDirectory) return 0;
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    // A folder's entries arrive in batches until an empty one.
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => {
        reader.readEntries(resolve, reject);
      });
      if (!batch.length) return unreadable;
      for (const child of batch) {
        unreadable += await readEntry(child, `${dir}${entry.name}/`, read);
      }
    }
  } catch {
    // One bad file or folder is counted, so the rest of the drop still lands.
    return unreadable + 1;
  }
}

/** Pinned last cell of a row. Its actions float over the row's right edge on hover, focus
 * or selection, so they take no column width; touch screens open them with the ⋯. */
function actionsCell({
  actionsOpen,
  children,
  onCloseActions,
  onToggleActions,
  rowId,
  title,
}: {
  actionsOpen: boolean;
  children: React.ReactNode;
  onCloseActions: () => void;
  onToggleActions: (rowId: string) => void;
  rowId: string;
  title: string;
}): React.JSX.Element {
  return (
    <TableCell
      data-pin="end"
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <button
        aria-expanded={actionsOpen}
        aria-label={`Show actions for ${title}`}
        className={cn(
          buttonVariants({ size: "icon-sm", variant: "ghost" }),
          "hidden cursor-pointer [@media(hover:none)]:inline-flex",
        )}
        onClick={() => onToggleActions(rowId)}
        type="button"
      >
        <Ellipsis />
      </button>
      {/* A click inside closes it and hands keyboard focus back to the ⋯ it covered, except
          one that opens a dialog: the strip stays so focus can return to that button. */}
      <TableRowActions
        onClick={(event) => {
          if (!(event.target as Element).closest("[aria-haspopup]")) {
            event.currentTarget.closest("td")?.querySelector("button")?.focus();
            onCloseActions();
          }
        }}
      >
        {children}
        {actionsOpen ? (
          <button
            aria-label="Hide actions"
            className={cn(
              buttonVariants({ size: "icon-sm", variant: "ghost" }),
              "cursor-pointer",
            )}
            type="button"
          >
            <X />
          </button>
        ) : null}
      </TableRowActions>
    </TableCell>
  );
}

/** Muted one-line cell for a detail column; an empty value shows a dash. A plain
 * function, not a component, so each cell adds no extra render to the row. */
function detailCell(value?: number | string | null): React.JSX.Element {
  return (
    <TableCell className="max-w-0">
      <span className="block truncate text-muted-foreground tabular-nums">
        {value || value === 0 ? value : "-"}
      </span>
    </TableCell>
  );
}

/** Back to the first 50 rows; the same state when nothing more was loaded. */
function firstRows(current: PaginationState): PaginationState {
  return current.pageIndex === 0 && current.pageSize === PAGE_SIZE
    ? current
    : { pageIndex: 0, pageSize: PAGE_SIZE };
}

/** The muted folders a row sits in under the open folder, before its title. Phones leave it
 * out, since their title cell is too narrow for both. A plain function, like detailCell, so
 * rows get no extra render. */
function folderPath(path: string): React.JSX.Element | null {
  if (!path) return null;

  return (
    <span className="max-w-1/2 shrink-0 truncate text-muted-foreground max-sm:hidden">
      {path.slice(0, -1).split("/").join(" / ")} /
    </span>
  );
}

/** Lowercased text the table's global filter matches a row against. */
function getSearchValue(row: DocumentTableRow): string {
  if (row.kind === "upload") {
    return [
      row.item.title,
      row.item.file.name,
      row.item.authors,
      row.item.state,
      getStatusLabel(row.item.state),
      ...row.item.tags,
    ]
      .join(" ")
      .toLowerCase();
  }
  return [
    row.document.title,
    row.document.documentId,
    ...(row.document.authors ?? []),
    row.document.status,
    getStatusLabel(row.document.status),
    ...(row.document.tags ?? []),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

/** Adds paths to the expanded folders, keeping the same array when all are there already. */
function withExpanded(current: string[], paths: string[]): string[] {
  const added = paths.filter(
    (path, index) => !current.includes(path) && paths.indexOf(path) === index,
  );

  return added.length ? [...current, ...added] : current;
}

/** Reads a picked folder into files with the folders they sat in, from each file's path under
 * the picked folder, skipping hidden files and folders. */
function readPicked(files: FileList | null): DroppedFile[] {
  return Array.from(files ?? [])
    .map((file) => ({ file: file, parts: file.webkitRelativePath.split("/") }))
    .filter(({ parts }) => !parts.some((part) => part.startsWith(".")))
    .map(({ file, parts }) => ({
      dir: parts
        .slice(0, -1)
        .map((part) => `${part}/`)
        .join(""),
      file: file,
    }));
}

function splitList(value: string): string[] | undefined {
  const items = value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  return items.length ? items : undefined;
}

/** Which status filter tab a table row falls under. */
function statusBucket(row: DocumentTableRow): StatusFilter {
  if (row.kind === "upload") {
    if (row.item.state === "READY") return "ready";
    return row.item.state === "FAILED" ? "failed" : "processing";
  }
  if (row.document.status === "EMBEDDED") return "indexed";

  return row.document.status === "FAILED" ? "failed" : "processing";
}

/** A staged file with the metadata read from it, keeping what the user typed meanwhile. */
function withMetadata(
  item: UploadQueueItem,
  metadata: Awaited<ReturnType<typeof extractMetadata>>,
): UploadQueueItem {
  const edited = item.title !== item.file.name.replace(/\.[^/.]+$/, "");

  return {
    ...item,
    authors: item.authors || metadata.authors.join(", "),
    progress: "Ready to sync",
    state: "READY",
    title: edited ? item.title : metadata.title || item.title,
    year: item.year || metadata.year?.toString() || "",
  };
}
