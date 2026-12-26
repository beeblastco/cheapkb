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
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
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
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { Table, TableBody, TableCell, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  apiUrl,
  createMcpKey,
  formatDate,
  listMcpKeys,
  revokeMcpKey,
} from "@/lib/client";
import { folderPaths } from "@/lib/folders";
import {
  type Document,
  MCP_PERMISSIONS,
  type McpKey,
  type McpPermission,
  type UsageSummary,
} from "@/lib/types";
import { formatBytes, formatPercent } from "@/lib/utils";
import {
  ChevronDown,
  Copy,
  Folder,
  KeyRound,
  Plus,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { parse, render } from "sugar-high/core";
import * as shell from "sugar-high/lang/shell";
import * as typescript from "sugar-high/lang/typescript";

// Only the grammars the setup snippets use, not sugar-high's full registry.
const LANGUAGES = { shell: shell, typescript: typescript };
// One line under each permission in the new key dialog, so admin is picked knowingly.
const PERMISSION_HINTS: Record<McpPermission, string> = {
  read: "Search, list and open documents",
  write: "Add, edit and move documents, folders and tags",
  delete: "Delete documents, folders and tags",
  admin: "Manage keys, and with Delete, delete all data. Every folder only",
};

export type SettingsTab = "usage" | "agent" | "account";

/** Settings dialog with usage, MCP agent connection and account data tabs.
 * Workspace opens it from the account menu's Settings item. */
export function SettingsDialog({
  documents,
  folders,
  tab,
  usage,
  onTabChange,
  onDeleteAllData,
  notify,
  token,
}: {
  documents: Document[];
  // The empty folders the API lists, for the key's folder picker.
  folders: string[];
  tab: SettingsTab | null;
  usage: UsageSummary | null;
  onTabChange: (tab: SettingsTab | null) => void;
  onDeleteAllData: () => Promise<void>;
  notify: (title: string, message: string) => void;
  token: string;
}): React.JSX.Element {
  const [deletingData, setDeletingData] = useState(false);
  // undefined until the keys load, so a failed load never reads as "No keys yet".
  const [keys, setKeys] = useState<McpKey[] | undefined>(undefined);
  // The new key dialog's fields; created holds the key it made, shown once.
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<{
    id: string;
    name: string;
    apiKey: string;
  } | null>(null);
  const [draftName, setDraftName] = useState("");
  const [draftFolder, setDraftFolder] = useState("");
  const [draftPermissions, setDraftPermissions] = useState<McpPermission[]>([]);
  const [savingKey, setSavingKey] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const keyRequest = useRef(0);
  // Null until usage loads, so the bar reads as unknown rather than 0%.
  const usagePct = usage ? Math.min(usage.pctUsed, 100) : null;
  const shownKey = created?.apiKey || "<MCP_KEY>";

  const open = tab !== null;
  const mcpUrl = `${apiUrl()}/mcp`;
  // Only built while open, since the dialog renders on every documents poll.
  const folderChoices = open ? folderPaths(documents, folders) : [];

  // A create, a revoke or a close since the load started wins over its answer.
  const loadKeys = useCallback((): void => {
    keyRequest.current += 1;
    const requestId = keyRequest.current;
    listMcpKeys(token)
      .then((loaded) => {
        if (requestId === keyRequest.current) setKeys(loaded);
        return loaded;
      })
      .catch((error: Error) => {
        if (requestId !== keyRequest.current) return;
        setLoadFailed(true);
        notify("Couldn't load MCP keys", error.message);
      });
  }, [notify, token]);

  // Loads the keys once per dialog open.
  useEffect(() => {
    if (open) loadKeys();
  }, [loadKeys, open]);

  /** Closes the dialog and forgets the keys, including the one shown once. */
  function close(): void {
    keyRequest.current += 1;
    onTabChange(null);
    setKeys(undefined);
    setLoadFailed(false);
    setCreated(null);
  }

  async function copy(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      notify("Couldn't copy", "Select the text and copy it manually.");
    }
  }

  async function createKey(): Promise<void> {
    keyRequest.current += 1;
    setSavingKey(true);
    try {
      const { apiKey, ...key } = await createMcpKey(token, {
        name: draftName.trim(),
        folder: draftFolder,
        permissions: draftPermissions,
      });
      setKeys((current) => [...(current ?? []), key]);
      setCreated({ id: key.id, name: key.name, apiKey: apiKey });
    } catch (error) {
      notify("Couldn't create MCP key", (error as Error).message);
    } finally {
      setSavingKey(false);
    }
  }

  async function deleteAllData(): Promise<void> {
    setDeletingData(true);
    try {
      await onDeleteAllData();
      close();
    } catch {
      // App already showed the error; the dialog stays open to retry.
    } finally {
      setDeletingData(false);
    }
  }

  function retryLoad(): void {
    setLoadFailed(false);
    loadKeys();
  }

  async function revokeKey(id: string): Promise<void> {
    keyRequest.current += 1;
    setSavingKey(true);
    try {
      await revokeMcpKey(token, id);
      setKeys((current) => current?.filter((key) => key.id !== id));
      // The setup snippets stop offering a key that no longer works.
      setCreated((current) => (current?.id === id ? null : current));
    } catch (error) {
      notify("Couldn't revoke MCP key", (error as Error).message);
    } finally {
      setSavingKey(false);
    }
  }

  function openNewKey(): void {
    setDraftName("");
    setDraftFolder("");
    setDraftPermissions(["read", "write", "delete"]);
    setCreated(null);
    setCreating(true);
  }

  // An admin key reaches the whole account, so picking a folder drops admin.
  function pickFolder(folder: string): void {
    setDraftFolder(folder);
    if (folder) {
      setDraftPermissions((current) =>
        current.filter((permission) => permission !== "admin"),
      );
    }
  }

  function togglePermission(permission: McpPermission, on: boolean): void {
    setDraftPermissions((current) =>
      MCP_PERMISSIONS.filter((each) =>
        each === permission ? on : current.includes(each),
      ),
    );
  }

  return (
    <Dialog
      onOpenChange={(next) => {
        if (!next) close();
      }}
      open={open}
    >
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Settings</DialogTitle>
        </DialogHeader>
        <Tabs
          onValueChange={(value) => onTabChange(value as SettingsTab)}
          value={tab ?? "usage"}
        >
          <TabsList>
            <TabsTrigger value="usage">Usage</TabsTrigger>
            <TabsTrigger value="agent">Connect agent</TabsTrigger>
            <TabsTrigger value="account">Account</TabsTrigger>
          </TabsList>

          <TabsContent value="usage">
            {/* Dashes hold the layout until usage loads, so nothing moves when it lands. */}
            <div className="flex flex-col gap-3">
              <div className="flex items-baseline justify-between">
                <p className="text-2xl font-semibold tabular-nums">
                  {usage ? formatPercent(usage.pctUsed) : "-"}
                  <span className="ml-2 text-sm font-normal text-muted-foreground">
                    of {usage ? usage.planLabel : "-"} plan
                  </span>
                </p>
                <p className="text-muted-foreground tabular-nums">
                  Resets {usage ? formatDate(usage.resetAt) : "-"}
                </p>
              </div>
              <Progress value={usagePct} />
              <p className="text-muted-foreground tabular-nums">
                Storage {usage ? formatBytes(usage.storageBytes) : "-"}
              </p>
            </div>
          </TabsContent>

          <TabsContent value="agent">
            <div className="flex flex-col gap-3">
              <div className="flex items-center gap-2">
                <p className="flex-1 text-muted-foreground">
                  {keysLabel(keys, loadFailed)}
                </p>
                {loadFailed ? (
                  <Button onClick={retryLoad} size="sm" variant="outline">
                    Retry
                  </Button>
                ) : null}
                <Button
                  disabled={keys === undefined}
                  onClick={openNewKey}
                  size="sm"
                  variant="outline"
                >
                  <Plus data-icon="inline-start" />
                  New key
                </Button>
              </div>
              {keys?.length ? (
                <Table>
                  <TableBody>
                    {keys.map((key) => (
                      <TableRow key={key.id}>
                        {/* w-full with max-w-0 takes the free width and truncates on a phone. */}
                        <TableCell className="w-full max-w-0">
                          <div className="truncate">{key.name}</div>
                          <div className="truncate text-xs text-muted-foreground">
                            {key.folder
                              ? key.folder.slice(0, -1)
                              : "Every folder"}
                            {" · "}
                            {key.permissions.join(", ")}
                            {" · "}
                            {formatDate(key.createdAt)}
                          </div>
                        </TableCell>
                        <TableCell>
                          <ConfirmButton
                            action="Revoke"
                            description={`Agents using "${key.name}" get 401 from their next call. Other keys keep working.`}
                            disabled={savingKey}
                            label={`Revoke ${key.name}`}
                            onConfirm={() => revokeKey(key.id)}
                            title={`Revoke "${key.name}"?`}
                            variant="ghost"
                          >
                            <Trash2 />
                          </ConfirmButton>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              ) : null}
              <Tabs defaultValue="claude">
                <TabsList variant="line">
                  <TabsTrigger value="claude">Claude Code</TabsTrigger>
                  <TabsTrigger value="broods">Broods</TabsTrigger>
                </TabsList>
                <TabsContent value="claude">
                  <CodeLine
                    lang="shell"
                    onCopy={copy}
                    text={`claude mcp add --transport http cheapkb ${mcpUrl} \\\n  --header "Authorization: Bearer ${shownKey}"`}
                  />
                </TabsContent>
                <TabsContent value="broods">
                  <div className="flex flex-col gap-2">
                    <CodeLine
                      lang="shell"
                      onCopy={copy}
                      text="broods env set CHEAPKB_MCP_KEY"
                    />
                    <CodeLine
                      lang="typescript"
                      onCopy={copy}
                      text={`defineMcp({\n  name: "cheapkb",\n  url: "${mcpUrl}",\n  headers: { Authorization: "Bearer \${CHEAPKB_MCP_KEY}" },\n});`}
                    />
                  </div>
                </TabsContent>
              </Tabs>
            </div>
            <Dialog onOpenChange={setCreating} open={creating}>
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>
                    {created ? `Key for ${created.name}` : "New MCP key"}
                  </DialogTitle>
                  <DialogDescription>
                    {created
                      ? "Copy it now. It is not shown again. The setup below now uses it."
                      : "Each agent gets its own key, so making one never cuts off another."}
                  </DialogDescription>
                </DialogHeader>
                {created ? (
                  <>
                    <CodeLine
                      lang="shell"
                      note="Shown once"
                      onCopy={copy}
                      text={created.apiKey}
                    />
                    <DialogFooter>
                      <Button onClick={() => setCreating(false)}>Done</Button>
                    </DialogFooter>
                  </>
                ) : (
                  <form
                    // contents puts the fields and footer on the dialog's own spacing.
                    className="contents"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void createKey();
                    }}
                  >
                    <FieldGroup>
                      <Field>
                        <FieldLabel htmlFor="mcp-key-name">Name</FieldLabel>
                        <Input
                          id="mcp-key-name"
                          maxLength={60}
                          onChange={(event) => setDraftName(event.target.value)}
                          placeholder="Agent key"
                          value={draftName}
                        />
                      </Field>
                      <Field>
                        <FieldLabel>Folder access</FieldLabel>
                        <DropdownMenu>
                          <DropdownMenuTrigger
                            render={
                              <Button
                                className="justify-between"
                                variant="outline"
                              />
                            }
                          >
                            <span className="flex min-w-0 items-center gap-2">
                              <Folder />
                              <span className="truncate">
                                {draftFolder
                                  ? `${draftFolder.slice(0, -1)} and below`
                                  : "Every folder"}
                              </span>
                            </span>
                            <ChevronDown data-icon="inline-end" />
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="start">
                            <DropdownMenuRadioGroup
                              onValueChange={(value) =>
                                pickFolder(String(value))
                              }
                              value={draftFolder}
                            >
                              {["", ...folderChoices].map((path) => (
                                <DropdownMenuRadioItem
                                  closeOnClick
                                  key={path}
                                  value={path}
                                >
                                  {path ? path.slice(0, -1) : "Every folder"}
                                </DropdownMenuRadioItem>
                              ))}
                            </DropdownMenuRadioGroup>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </Field>
                      <FieldSet>
                        <FieldLegend variant="label">Permissions</FieldLegend>
                        {MCP_PERMISSIONS.map((permission) => {
                          // Every key can read, and an admin key has no folder.
                          const locked =
                            permission === "read" ||
                            (permission === "admin" && Boolean(draftFolder));
                          return (
                            <Field
                              data-disabled={locked || undefined}
                              key={permission}
                              orientation="horizontal"
                            >
                              <Checkbox
                                checked={draftPermissions.includes(permission)}
                                disabled={locked}
                                id={`mcp-permission-${permission}`}
                                onCheckedChange={(checked) =>
                                  togglePermission(permission, checked)
                                }
                              />
                              <FieldContent>
                                <FieldLabel
                                  className="cursor-pointer"
                                  htmlFor={`mcp-permission-${permission}`}
                                >
                                  {permission[0].toUpperCase() +
                                    permission.slice(1)}
                                </FieldLabel>
                                <FieldDescription>
                                  {PERMISSION_HINTS[permission]}
                                </FieldDescription>
                              </FieldContent>
                            </Field>
                          );
                        })}
                      </FieldSet>
                    </FieldGroup>
                    <DialogFooter>
                      <Button
                        onClick={() => setCreating(false)}
                        type="button"
                        variant="outline"
                      >
                        Cancel
                      </Button>
                      <Button disabled={savingKey} type="submit">
                        <KeyRound data-icon="inline-start" />
                        Create key
                      </Button>
                    </DialogFooter>
                  </form>
                )}
              </DialogContent>
            </Dialog>
          </TabsContent>

          <TabsContent value="account">
            <div className="flex flex-col items-start gap-3">
              <p className="text-muted-foreground">
                Delete every document, image and tag in this account and reset
                storage to 0. Usage already spent this cycle stays.
              </p>
              <ConfirmButton
                action="Delete everything"
                description="All documents, their search data and your tags are deleted. This can't be undone."
                disabled={deletingData}
                onConfirm={deleteAllData}
                title="Delete all your data?"
                variant="destructive"
              >
                <Trash2 data-icon="inline-start" />
                Delete all my data
              </ConfirmButton>
            </div>
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}

/** Syntax-highlighted snippet with a copy button, for the MCP key and agent setup.
 * An optional note labels it. */
function CodeLine({
  lang,
  note,
  onCopy,
  text,
}: {
  lang: keyof typeof LANGUAGES;
  note?: string;
  onCopy: (text: string) => void;
  text: string;
}): React.JSX.Element {
  return (
    <div className="flex items-start gap-2 rounded-xl bg-muted p-2">
      <div className="min-w-0 flex-1">
        {note ? <p className="text-xs text-muted-foreground">{note}</p> : null}
        <pre
          className="font-mono text-xs break-all whitespace-pre-wrap"
          // sugar-high escapes the code and only adds its own token spans.
          dangerouslySetInnerHTML={{
            __html: render(parse(text, LANGUAGES[lang])),
          }}
        />
      </div>
      <Button
        aria-label="Copy"
        onClick={() => onCopy(text)}
        size="icon-xs"
        variant="ghost"
      >
        <Copy />
      </Button>
    </div>
  );
}

/** Button that asks for confirmation before a destructive action: key revoke and
 * delete all data. With a label it is an icon button named by that label. */
function ConfirmButton({
  action,
  children,
  description,
  disabled,
  label,
  onConfirm,
  title,
  variant,
}: {
  action: string;
  children: React.ReactNode;
  description: string;
  disabled: boolean;
  label?: string;
  onConfirm: () => void;
  title: string;
  variant: "destructive" | "ghost";
}): React.JSX.Element {
  return (
    <AlertDialog>
      <AlertDialogTrigger
        render={
          <Button
            aria-label={label}
            disabled={disabled}
            size={label ? "icon-sm" : "sm"}
            variant={variant}
          />
        }
      >
        {children}
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm} variant="destructive">
            {action}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function keysLabel(keys: McpKey[] | undefined, loadFailed: boolean): string {
  if (keys === undefined) {
    return loadFailed ? "Couldn't load your keys" : "Loading keys";
  }
  if (keys.length === 0) return "No keys yet";

  return `${keys.length} ${keys.length === 1 ? "key" : "keys"}`;
}
