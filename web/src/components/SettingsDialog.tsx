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
import {
  Dialog,
  DialogContent,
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
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Progress } from "@/components/ui/progress";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  apiUrl,
  formatDate,
  getMcpKey,
  revokeMcpKey,
  rotateMcpKey,
} from "@/lib/client";
import { folderPaths } from "@/lib/folders";
import type { Document, UsageSummary } from "@/lib/types";
import { formatBytes, formatPercent } from "@/lib/utils";
import { ChevronDown, Copy, Folder, KeyRound, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { parse, render } from "sugar-high/core";
import * as shell from "sugar-high/lang/shell";
import * as typescript from "sugar-high/lang/typescript";

// Only the grammars the setup snippets use, not sugar-high's full registry.
const LANGUAGES = { shell: shell, typescript: typescript };

export type SettingsTab = "usage" | "agent" | "account";

/** Settings dialog with usage, MCP agent connection and account data tabs.
 * App opens it from the account menu's Settings item. */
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
  // undefined until the key status loads, so a failed load never offers "Create key".
  const [keyCreatedAt, setKeyCreatedAt] = useState<string | null | undefined>(
    undefined,
  );
  // The folder the current key is limited to, and the one the next key will be; "" is every folder.
  const [keyFolder, setKeyFolder] = useState("");
  const [pickedFolder, setPickedFolder] = useState("");
  const [newKey, setNewKey] = useState("");
  const [savingKey, setSavingKey] = useState(false);
  const keyRequest = useRef(0);
  // Null until usage loads, so the bar reads as unknown rather than 0%.
  const usagePct = usage ? Math.min(usage.pctUsed, 100) : null;
  const shownKey = newKey || "<MCP_KEY>";

  const open = tab !== null;
  const mcpUrl = `${apiUrl()}/mcp`;
  // Only built while open, since the dialog renders on every documents poll.
  const folderChoices = open ? folderPaths(documents, folders) : [];

  // Loads the key state once per dialog open; a rotate or revoke since then wins.
  useEffect(() => {
    if (!open) return;
    keyRequest.current += 1;
    const requestId = keyRequest.current;
    getMcpKey(token)
      .then((key) => {
        if (requestId === keyRequest.current) {
          setKeyCreatedAt(key.createdAt);
          setKeyFolder(key.folder);
          setPickedFolder(key.folder);
        }
        return key;
      })
      .catch((error: Error) => notify("Couldn't load MCP key", error.message));
  }, [notify, open, token]);

  async function copy(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      notify("Couldn't copy", "Select the text and copy it manually.");
    }
  }

  async function deleteAllData(): Promise<void> {
    setDeletingData(true);
    try {
      await onDeleteAllData();
      onTabChange(null);
    } catch {
      // App already showed the error; the dialog stays open to retry.
    } finally {
      setDeletingData(false);
    }
  }

  async function revokeKey(): Promise<void> {
    keyRequest.current += 1;
    setSavingKey(true);
    try {
      await revokeMcpKey(token);
      setKeyCreatedAt(null);
      setNewKey("");
    } catch (error) {
      notify("Couldn't revoke MCP key", (error as Error).message);
    } finally {
      setSavingKey(false);
    }
  }

  async function rotateKey(): Promise<void> {
    keyRequest.current += 1;
    setSavingKey(true);
    try {
      const { apiKey, createdAt } = await rotateMcpKey(token, pickedFolder);
      setNewKey(apiKey);
      setKeyCreatedAt(createdAt);
      setKeyFolder(pickedFolder);
    } catch (error) {
      notify("Couldn't create MCP key", (error as Error).message);
    } finally {
      setSavingKey(false);
    }
  }

  return (
    <Dialog
      onOpenChange={(next) => {
        if (next) return;
        onTabChange(null);
        setKeyCreatedAt(undefined);
        setKeyFolder("");
        setPickedFolder("");
        setNewKey("");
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
            <TabsTrigger className="cursor-pointer" value="usage">
              Usage
            </TabsTrigger>
            <TabsTrigger className="cursor-pointer" value="agent">
              Connect agent
            </TabsTrigger>
            <TabsTrigger className="cursor-pointer" value="account">
              Account
            </TabsTrigger>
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
                  {keyCreatedAt === undefined
                    ? "Loading key"
                    : keyCreatedAt
                      ? `Key created ${formatDate(keyCreatedAt)}${keyFolder ? ` · limited to ${keyFolder}` : ""}`
                      : "No key yet"}
                </p>
                {keyCreatedAt ? (
                  <>
                    <ConfirmButton
                      action="Rotate"
                      description={`Agents using the current key get 401 until you give them the new one, which reaches ${pickedFolder ? `${pickedFolder} and below` : "every folder"}.`}
                      disabled={savingKey}
                      onConfirm={rotateKey}
                      title="Replace the MCP key?"
                      variant="outline"
                    >
                      <KeyRound data-icon="inline-start" />
                      Rotate
                    </ConfirmButton>
                    <ConfirmButton
                      action="Revoke"
                      description="Agents using this key get 401 from now on."
                      disabled={savingKey}
                      onConfirm={revokeKey}
                      title="Revoke the MCP key?"
                      variant="destructive"
                    >
                      Revoke
                    </ConfirmButton>
                  </>
                ) : (
                  <Button
                    className="cursor-pointer"
                    disabled={savingKey || keyCreatedAt === undefined}
                    onClick={rotateKey}
                    size="sm"
                    variant="outline"
                  >
                    <KeyRound data-icon="inline-start" />
                    Create key
                  </Button>
                )}
              </div>
              {/* A key's folder is set when it is made, so a new pick applies on Create or Rotate. */}
              <Field>
                <FieldLabel>Folder access</FieldLabel>
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <Button
                        className="cursor-pointer justify-between"
                        disabled={savingKey}
                        variant="outline"
                      />
                    }
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <Folder />
                      <span className="truncate">
                        {pickedFolder
                          ? `${pickedFolder.slice(0, -1)} and below`
                          : "Every folder"}
                      </span>
                    </span>
                    <ChevronDown data-icon="inline-end" />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start">
                    <DropdownMenuRadioGroup
                      onValueChange={(value) => setPickedFolder(String(value))}
                      value={pickedFolder}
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
                <FieldDescription>
                  {pickedFolder === keyFolder || !keyCreatedAt
                    ? "Agents using this key can only search, list, upload and delete in this folder."
                    : "Rotate the key to limit agents to this folder; the current key keeps its folder."}
                </FieldDescription>
              </Field>
              {newKey ? (
                <CodeLine
                  lang="shell"
                  note="Shown once"
                  onCopy={copy}
                  text={newKey}
                />
              ) : null}
              <Tabs defaultValue="claude">
                <TabsList variant="line">
                  <TabsTrigger className="cursor-pointer" value="claude">
                    Claude Code
                  </TabsTrigger>
                  <TabsTrigger className="cursor-pointer" value="broods">
                    Broods
                  </TabsTrigger>
                </TabsList>
                <TabsContent value="claude">
                  <div className="flex flex-col gap-2">
                    <CodeLine
                      lang="shell"
                      onCopy={copy}
                      text={`claude mcp add --transport http cheapkb ${mcpUrl} \\\n  --header "Authorization: Bearer ${shownKey}"`}
                    />
                  </div>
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
 * An optional note labels it, such as the file it belongs in. */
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
    <div className="flex items-start gap-2 rounded-md bg-muted p-2">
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
        className="cursor-pointer"
        onClick={() => onCopy(text)}
        size="icon-xs"
        variant="ghost"
      >
        <Copy />
      </Button>
    </div>
  );
}

/** Button that asks for confirmation before a destructive action: key rotate,
 * key revoke and delete all data. */
function ConfirmButton({
  action,
  children,
  description,
  disabled,
  onConfirm,
  title,
  variant,
}: {
  action: string;
  children: React.ReactNode;
  description: string;
  disabled: boolean;
  onConfirm: () => void;
  title: string;
  variant: "destructive" | "outline";
}): React.JSX.Element {
  return (
    <AlertDialog>
      <AlertDialogTrigger
        render={
          <Button
            className="cursor-pointer"
            disabled={disabled}
            size="sm"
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
