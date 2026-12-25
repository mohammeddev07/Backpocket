// Local (IndexedDB) shapes. Field names mirror the Supabase tables in
// supabase/migrations (camelCase here, snake_case there - see supabaseStore.ts).
// Timestamps are ms since epoch; the server stores timestamptz.

export type Ms = number;

export type PlatformLabel = 'Instagram' | 'YouTube' | 'Facebook' | 'TikTok' | 'X' | 'Link';

export interface Folder {
  id: string;
  parentId: string | null;
  name: string;
  color: string;
  /** The Inbox: holds links saved without a folder, can't be deleted. */
  isSystem: boolean;
  /** Order among siblings (ascending). */
  position: number;
  createdAt: Ms;
  updatedAt: Ms;
  deletedAt: Ms | null;
}

export type LinkStatus = 'unread' | 'done';

export interface AiMeta {
  source: 'server' | 'byok' | 'rule' | 'local';
  model: string;
  at: Ms;
  output: unknown;
  /** What happened with the suggestion: moved, suggested, accepted, rejected, skipped. */
  outcome?: string;
  /** The person turned an earlier result down (personDecided in _shared/vote.ts). */
  decided?: boolean;
  suggestion?: { folderId: string | null; newFolderPath: string | null; reason: string; confidence: number;
    /** Other folders to offer beside the first. */
    more?: Array<{ folderId: string | null; newFolderPath: string | null }>;
  } | null;
}

export interface Link {
  id: string;
  folderId: string;
  url: string;
  platform: PlatformLabel;
  /** Display title. v1's "note" (shown as the card title) migrates here. */
  title: string | null;
  /** Who set the title - AI never overwrites a 'user' title. */
  titleSource: 'user' | 'oembed' | 'ai' | null;
  note: string | null;
  /** Caption/text the sharing app sent along with the link. */
  sharedText: string | null;
  thumbnailUrl: string | null;
  tags: string[];
  status: LinkStatus;
  /** Starred. Absent on rows saved before Favorites existed, which reads as false. */
  favorite?: boolean;
  openedAt: Ms | null;
  aiMeta: AiMeta | null;
  createdAt: Ms;
  updatedAt: Ms;
  deletedAt: Ms | null;
}

export interface PlanItem {
  id: string;
  text: string;
  done: boolean;
  linkIds: string[];
}

export interface Plan {
  id: string;
  folderId: string;
  title: string;
  summary: string;
  items: PlanItem[];
  model: string;
  createdAt: Ms;
  updatedAt: Ms;
  deletedAt: Ms | null;
}

export type Kind = 'folders' | 'links' | 'plans';
export interface RowByKind { folders: Folder; links: Link; plans: Plan }
export type AnyRow = Folder | Link | Plan;

export interface Snapshot {
  folders: Folder[];
  links: Link[];
  plans: Plan[];
}

export interface Settings {
  theme: 'light' | 'dark' | null;
  localIconsOnly: boolean;
  /** This device's AI switch from before accounts had one. False keeps a saved Gemini key off until a new yes. */
  aiEnabled: boolean;
  aiNoticeSeen: boolean;
  iosHelpShown: boolean;
  /** Opt-in "forgotten save" nudges (in-app, plus system notifications where supported). */
  remindersEnabled: boolean;
  /** Link list as rows or a 2-column card grid, on phones. */
  libraryLayout: 'list' | 'grid';
  /** The same choice for tablets and desktop, where cards are the default. */
  libraryLayoutWide: 'list' | 'grid';
}

export const DEFAULT_SETTINGS: Settings = {
  theme: null,
  localIconsOnly: false,
  aiEnabled: true,
  aiNoticeSeen: false,
  iosHelpShown: false,
  remindersEnabled: false,
  libraryLayout: 'list',
  libraryLayoutWide: 'grid',
};
