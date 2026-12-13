export {
  DEFAULT_TAG_COLOR,
  MCP_PERMISSIONS,
  TAG_COLORS,
} from "../../../functions/types";
export type {
  Document,
  FolderSummary,
  McpKey,
  McpPermission,
  Tag,
  TagColor,
  UsageSummary,
} from "../../../functions/types";

export interface Identity {
  expiresAt: number;
  token: string;
  userId: string;
  profile: UserProfile;
}

export interface UserProfile {
  email: string;
  initials: string;
  name: string;
  picture: string;
}

export interface UploadQueueItem {
  authors: string;
  error: string;
  file: File;
  // Where it uploads to, "a/b/" like a document's folder; "" is the top level.
  folder: string;
  id: string;
  progress: string;
  state: "EXTRACTING" | "READY" | "SYNCING" | "FAILED";
  tags: string[];
  title: string;
  year: string;
}
