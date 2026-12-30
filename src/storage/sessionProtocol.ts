// shared contract between the primary window session host and secondary window session mirrors
import type { VaultFileInfo } from './vaultBridge';
import type { Command } from '../core/commands';
import type { DocNode, FileId, FileMeta, PageId, PageMeta, Snapshot, WorkspaceState } from '../core/model';
import type { Result } from '../core/result';
import type { ExternalPatch, FilePlace, NewFile, StoredFile } from './repository';
import type { SaveStatus } from './saveQueue';

export interface SaveQueueLike {
  readonly status: SaveStatus;
  subscribe(listener: () => void): () => void;
  hasPending(): boolean;
  isDirty(id: PageId): boolean;
  flush(): Promise<boolean>;
}

export interface SessionLike {
  readonly unreadable: Set<PageId>;
  readonly problems: readonly string[];
  readonly firstRun: boolean;
  readonly location: string | null;
  readonly supportsEncryption: boolean;
  readonly canReplaceFiles: boolean;
  readonly revisionForBackup: number;
  readonly queue: SaveQueueLike;
  beforeExternal: () => void;
  getState: () => WorkspaceState;
  subscribe: (listener: () => void) => () => void;
  execute(command: Command): Result<WorkspaceState>;
  executeAll(commands: Command[]): Result<WorkspaceState>;
  flush(): Promise<boolean>;
  markInitialized(): Promise<void>;
  readonly saveStatus: SaveStatus;
  allFiles(): Promise<VaultFileInfo[]>;
  sizeOf(id: PageId): number;
  frontmatterOf(id: PageId): Record<string, unknown> | null;
  pathOf(id: PageId): string | null;
  fileUrl(id: FileId): string | null;
  currentFileId(id: FileId): FileId;
  fileMovesSnapshot(): readonly (readonly [string, string])[];
  activity(): Record<string, number>;
  readMeta(name: string): Promise<string | null>;
  writeMeta(name: string, text: string): Promise<void>;
  addFiles(files: NewFile[], place?: FilePlace): Promise<Result<FileMeta[]>>;
  getFile(id: FileId): Promise<StoredFile | null>;
  listFiles(): Promise<FileMeta[]>;
  deleteFiles(ids: FileId[]): Promise<void>;
  replaceFile(id: FileId, data: ArrayBuffer): Promise<Result<void>>;
  onFilesChange(listener: () => void): () => void;
  onExternal(listener: (patch: ExternalPatch, accepted: PageId[]) => void): () => void;
  listSnapshots(pageId: PageId): Promise<Snapshot[]>;
  allSnapshots(): Promise<Snapshot[]>;
  changeSnapshot(pageId: PageId, id: string, change: { name: string } | null): Promise<void>;
  importSnapshots(snapshots: Snapshot[]): Promise<void>;
  restoreSnapshot(snapshot: Snapshot): Promise<Result<WorkspaceState>>;
  keepVersion(pageId: PageId): Promise<void>;
  unlockPage(id: PageId, password: string): Promise<Result<WorkspaceState>>;
  lockPage(id: PageId): Promise<void>;
  protectPage(id: PageId, password: string): Promise<Result<WorkspaceState>>;
  unprotectPage(id: PageId): Promise<Result<WorkspaceState>>;
  close(): Promise<void>;
}

export interface WindowTransport {
  readonly role: 'primary' | 'secondary';
  readonly label: string;
  readonly initialHash: string | null;
  emit(target: string, event: string, payload: unknown): Promise<void>;
  on(event: string, listener: (payload: unknown) => void): () => void;
  requestSnapshot(): Promise<ArrayBuffer>;
  provideSnapshot(requestId: string, bytes: Uint8Array): Promise<void>;
  stashBlob(data: ArrayBuffer): Promise<string>;
  takeBlob(id: string): Promise<ArrayBuffer>;
}

export type PageFileInfo = Record<PageId, { size: number; frontmatter: Record<string, unknown> | null }>;

export interface SessionSnapshotPayload {
  info?: PageFileInfo;
  seq: number;
  state: WorkspaceState;
  unreadable: PageId[];
  problems: string[];
  firstRun: boolean;
  location: string | null;
  supportsEncryption: boolean;
  canReplaceFiles: boolean;
  saveStatus: SaveStatus;
  paths: Record<PageId, string>;
  fileMoves: [string, string][];
  activity: Record<string, number>;
}

export interface SessionDeltaPayload {
  info?: PageFileInfo;
  seq: number;
  origin: string;
  originSeq: number;
  pages: Record<PageId, PageMeta>;
  docs: Record<PageId, DocNode>;
  removed: PageId[];
  removedDocs?: PageId[];
  unreadable?: PageId[];
  readable?: PageId[];
  paths?: Record<PageId, string>;
  removedPaths?: PageId[];
  fileMoves?: [string, string][];
  activity?: Record<string, number>;
  saveStatus?: SaveStatus;
  externalPatch?: ExternalPatch;
  externalAccepted?: PageId[];
  filesChanged?: boolean;
}

export interface CommandRelayMessage {
  origin: string;
  originSeq: number;
  commands: Command[];
}

export interface CommandErrorPayload {
  originSeq: number;
  error: string;
  pages: Record<PageId, PageMeta>;
  docs: Record<PageId, DocNode>;
  removed: PageId[];
  removedDocs: PageId[];
  unreadable: PageId[];
}

export type SessionRpcMethod =
  | 'flush'
  | 'readMeta'
  | 'writeMeta'
  | 'addFiles'
  | 'getFile'
  | 'allFiles'
  | 'listFiles'
  | 'deleteFiles'
  | 'replaceFile'
  | 'listSnapshots'
  | 'allSnapshots'
  | 'changeSnapshot'
  | 'importSnapshots'
  | 'restoreSnapshot'
  | 'keepVersion'
  | 'unlockPage'
  | 'lockPage'
  | 'protectPage'
  | 'unprotectPage';

export interface SessionRpcRequest {
  requestId: string;
  replyTo: string;
  method: SessionRpcMethod;
  args: unknown[];
}

export type SessionRpcReply =
  { requestId: string; ok: true; value: unknown } | { requestId: string; ok: false; error: string };
