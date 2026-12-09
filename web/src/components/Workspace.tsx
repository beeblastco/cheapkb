import { AccountMenu } from "@/components/AccountMenu";
import { DocumentDialog } from "@/components/DocumentDialog";
import { DocumentsCard } from "@/components/DocumentsCard";
import { Notices, type Notice } from "@/components/Notices";
import { SettingsDialog, type SettingsTab } from "@/components/SettingsDialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useTags } from "@/hooks/use-tags";
import { signOut } from "@/lib/client";
import { loadPostHog } from "@/lib/posthog";
import type { Document, ShooIdentity, UsageSummary } from "@/lib/types";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useEffect, useState } from "react";

const queryClient = new QueryClient();

/** Signed-in documents workspace with its settings. App loads it lazily and owns
 * its state, so signed-out visitors never download it. */
export default function Workspace(
  props: React.ComponentProps<typeof WorkspaceContent>,
): React.JSX.Element {
  return (
    <QueryClientProvider client={queryClient}>
      <WorkspaceContent {...props} />
    </QueryClientProvider>
  );
}

/** Lays out the workspace inside the QueryClientProvider that useTags needs. */
function WorkspaceContent({
  closeDocument,
  deleteAllData,
  deleteDocument,
  deleteDocuments,
  dismissNotice,
  documents,
  folders,
  identity,
  loadDocuments,
  loadingDocument,
  loadingDocuments,
  notices,
  notify,
  refreshUsage,
  reindexDocument,
  selectedDocument,
  selectedDocumentData,
  setDocuments,
  setFolders,
  showDocument,
  usage,
}: {
  closeDocument: () => void;
  deleteAllData: () => Promise<void>;
  deleteDocument: (documentId: string) => Promise<boolean>;
  deleteDocuments: (documentIds: string[]) => Promise<string[]>;
  dismissNotice: (id: string) => void;
  documents: Document[];
  folders: string[];
  identity: ShooIdentity;
  loadDocuments: (showLoading?: boolean) => Promise<void>;
  loadingDocument: boolean;
  loadingDocuments: boolean;
  notices: Notice[];
  notify: (title: string, message: string) => void;
  refreshUsage: () => void;
  reindexDocument: (documentId: string) => void;
  selectedDocument: Document | null;
  selectedDocumentData: Record<string, unknown> | null;
  setDocuments: React.Dispatch<React.SetStateAction<Document[]>>;
  setFolders: React.Dispatch<React.SetStateAction<string[]>>;
  showDocument: (documentId: string) => void;
  usage: UsageSummary | null;
}): React.JSX.Element {
  const [settingsTab, setSettingsTab] = useState<SettingsTab | null>(null);
  // Lifted above DocumentsCard so the detail panel can edit tags too.
  const tagVocabulary = useTags(identity.token);

  useEffect(loadPostHog, []);

  return (
    <TooltipProvider>
      {/* One screen tall when there is room for the table; on shorter screens the page scrolls. */}
      <main className="flex min-h-dvh flex-col px-3 pt-3 [@media(min-height:30rem)]:h-dvh">
        <DocumentsCard
          accountMenu={
            <AccountMenu
              identity={identity}
              onOpenSettings={setSettingsTab}
              onSignOut={signOut}
              usage={usage}
            />
          }
          documents={documents}
          folders={folders}
          loading={loadingDocuments}
          token={identity.token}
          setDocuments={setDocuments}
          setFolders={setFolders}
          loadDocuments={loadDocuments}
          notify={notify}
          onDelete={deleteDocument}
          onDeleteSelected={deleteDocuments}
          onReindex={reindexDocument}
          onView={showDocument}
          onUsageChange={refreshUsage}
          tagVocabulary={tagVocabulary}
        />
        <SettingsDialog
          documents={documents}
          folders={folders}
          notify={notify}
          onDeleteAllData={deleteAllData}
          onTabChange={setSettingsTab}
          tab={settingsTab}
          token={identity.token}
          usage={usage}
        />
        <DocumentDialog
          data={selectedDocumentData}
          // The list row is live, so the sheet shows renames, retags and status changes.
          document={
            documents.find(
              (document) =>
                document.documentId === selectedDocument?.documentId,
            ) ?? selectedDocument
          }
          loading={loadingDocument}
          notify={notify}
          onClose={closeDocument}
          onDelete={deleteDocument}
          setDocuments={setDocuments}
          tagVocabulary={tagVocabulary}
          token={identity.token}
        />
        <Notices notices={notices} onDismiss={dismissNotice} />
      </main>
    </TooltipProvider>
  );
}
