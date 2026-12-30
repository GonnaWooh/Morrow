// lightweight session mirror for secondary windows: applies commands optimistically and syncs via primary
import { applyCommand } from '../core/commands';
import type { VaultFileInfo } from './vaultBridge';
import type { Command } from '../core/commands';
import type { DocNode, FileId, FileMeta, PageId, PageMeta, Snapshot, WorkspaceState } from '../core/model';
import { fail, ok } from '../core/result';
import type { Result } from '../core/result';
import { encodePathForUrl } from '../core/vault/paths';
import { movedPath } from '../core/vault/plan';
import type { FolderMoves } from '../core/vault/plan';
import { nativeFileUrl } from '../app/platform/desktop';
import type { ExternalPatch, FilePlace, NewFile, StoredFile } from './repository';
import type { SaveStatus } from './saveQueue';
import type {
  CommandErrorPayload,
  SaveQueueLike,
  SessionDeltaPayload,
  SessionLike,
  SessionRpcMethod,
  SessionRpcReply,
  SessionSnapshotPayload,
  WindowTransport,
} from './sessionProtocol';

export class RemoteWorkspaceSession implements SessionLike {
  private state: WorkspaceState;
  readonly unreadable: Set<PageId>;
  readonly problems: readonly string[];
  readonly firstRun: boolean;
  readonly location: string | null;
  readonly supportsEncryption: boolean;
  readonly canReplaceFiles: boolean;
  readonly queue: SaveQueueLike;
  get revisionForBackup(): number {
    return this.lastSeq;
  }
  beforeExternal: () => void = () => {};

  private readonly listeners = new Set<() => void>();
  private readonly queueListeners = new Set<() => void>();
  private readonly externalListeners = new Set<(patch: ExternalPatch, accepted: PageId[]) => void>();
  private readonly fileListeners = new Set<() => void>();
  private readonly pendingRpc = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  private readonly unsubs: Array<() => void> = [];
  private readonly paths: Record<PageId, string>;
  private fileMoves: FolderMoves;
  private activityMap: Record<string, number>;
  private status: SaveStatus;
  private info: NonNullable<SessionSnapshotPayload['info']>;
  get saveStatus(): SaveStatus {
    return this.status;
  }
  private lastSeq: number;
  private originSeq = 0;
  private rpcSeq = 0;
  private readonly latestLocalDocSeq = new Map<PageId, number>();
  private readonly latestLocalPageSeq = new Map<PageId, number>();
  private readonly pendingLocalDocs = new Map<PageId, number>();
  private readonly pendingLocalPages = new Map<PageId, number>();
  private readonly localDirty = new Set<PageId>();
  private errorHandler: ((message: string) => void) | null = null;

  private constructor(
    private readonly transport: WindowTransport,
    snapshot: SessionSnapshotPayload,
  ) {
    this.state = snapshot.state;
    this.unreadable = new Set(snapshot.unreadable);
    this.problems = snapshot.problems;
    this.firstRun = snapshot.firstRun;
    this.location = snapshot.location;
    this.supportsEncryption = snapshot.supportsEncryption;
    this.canReplaceFiles = snapshot.canReplaceFiles;
    this.paths = { ...snapshot.paths };
    this.fileMoves = snapshot.fileMoves;
    this.activityMap = { ...snapshot.activity };
    this.status = snapshot.saveStatus;
    this.info = snapshot.info ?? {};
    this.lastSeq = snapshot.seq;
    const getStatus = () => this.saveStatus;
    this.queue = {
      get status(): SaveStatus {
        return getStatus();
      },
      subscribe: (listener) => {
        this.queueListeners.add(listener);
        return () => this.queueListeners.delete(listener);
      },
      hasPending: () => this.saveStatus.state === 'pending' || this.saveStatus.state === 'saving',
      isDirty: (id) => this.localDirty.has(id),
      flush: () => this.flush(),
    };
  }

  setErrorHandler(handler: (message: string) => void): void {
    this.errorHandler = handler;
  }

  static async open(transport: WindowTransport): Promise<Result<RemoteWorkspaceSession>> {
    const buffered: SessionDeltaPayload[] = [];
    let ready: RemoteWorkspaceSession | null = null;
    const stopDelta = transport.on('window:delta', (raw) => {
      const delta = raw as SessionDeltaPayload;
      if (!delta || typeof delta.seq !== 'number') return;
      if (!ready) buffered.push(delta);
      else ready.applyDelta(delta);
    });
    const stopError = transport.on('window:command-error', (raw) => {
      ready?.applyCommandError(raw as CommandErrorPayload);
    });
    const stopReply = transport.on('window:rpc-reply', (raw) => {
      ready?.handleRpcReply(raw as SessionRpcReply);
    });

    try {
      const bytes = await transport.requestSnapshot();
      const text = new TextDecoder().decode(bytes);
      const snapshot = JSON.parse(text) as SessionSnapshotPayload;
      const session = new RemoteWorkspaceSession(transport, snapshot);
      session.unsubs.push(stopDelta, stopError, stopReply);
      ready = session;
      buffered.sort((a, b) => a.seq - b.seq);
      for (const delta of buffered) {
        if (delta.seq > snapshot.seq) session.applyDelta(delta);
      }
      return ok(session);
    } catch (error) {
      stopDelta();
      stopError();
      stopReply();
      return fail(error instanceof Error ? error.message : String(error));
    }
  }

  getState = (): WorkspaceState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private notify(): void {
    for (const listener of this.listeners) listener();
  }

  private notifyQueue(): void {
    for (const listener of this.queueListeners) listener();
  }

  private applyDelta(delta: SessionDeltaPayload): void {
    if (delta.seq <= this.lastSeq) return;
    this.lastSeq = delta.seq;

    if (delta.info) Object.assign(this.info, delta.info);
    for (const id of delta.removed) delete this.info[id];
    if (delta.paths) Object.assign(this.paths, delta.paths);
    if (delta.removedPaths) {
      for (const id of delta.removedPaths) delete this.paths[id];
    }
    if (delta.saveStatus) {
      this.status = delta.saveStatus;
      this.notifyQueue();
    }
    if (delta.fileMoves) this.fileMoves = delta.fileMoves;
    if (delta.activity) this.activityMap = delta.activity;
    if (delta.unreadable) {
      for (const id of delta.unreadable) this.unreadable.add(id);
    }
    if (delta.readable) {
      for (const id of delta.readable) this.unreadable.delete(id);
    }
    if (delta.filesChanged) {
      for (const listener of this.fileListeners) listener();
    }

    const fromSelf = delta.origin === this.transport.label;
    let changed = false;
    let hasRemoteDocEdit = false;

    const pageEntries = Object.entries(delta.pages) as Array<[PageId, PageMeta]>;
    const docEntries = Object.entries(delta.docs) as Array<[PageId, DocNode]>;
    const removed = delta.removed ?? [];
    const removedDocs = delta.removedDocs ?? [];

    const needsExternalCommit = !fromSelf && docEntries.some(([id]) => !this.pendingLocalDocs.has(id));
    if (needsExternalCommit) this.beforeExternal();

    let nextPages: Record<PageId, PageMeta> | null = null;
    let nextDocs: Record<PageId, DocNode> | null = null;

    for (const [id, page] of pageEntries) {
      const latest = this.latestLocalPageSeq.get(id);
      if (fromSelf) {
        if (latest !== undefined && delta.originSeq < latest) continue;
        if (latest !== undefined && delta.originSeq === latest) {
          this.pendingLocalPages.delete(id);
          continue;
        }
      } else if (this.pendingLocalPages.has(id)) {
        continue;
      }
      nextPages ??= { ...this.state.pages };
      nextPages[id] = page;
      changed = true;
    }

    for (const [id, doc] of docEntries) {
      const latest = this.latestLocalDocSeq.get(id);
      if (fromSelf) {
        if (latest !== undefined && delta.originSeq < latest) continue;
        if (latest !== undefined && delta.originSeq === latest) {
          this.pendingLocalDocs.delete(id);
          this.localDirty.delete(id);
          // keep local object identity so PageEditor does not reset cursor or undo history
          continue;
        }
      } else if (this.pendingLocalDocs.has(id)) {
        continue;
      }
      nextDocs ??= { ...this.state.docs };
      nextDocs[id] = doc;
      changed = true;
      hasRemoteDocEdit = true;
    }

    for (const id of removed) {
      if (id in (nextPages ?? this.state.pages)) {
        nextPages ??= { ...this.state.pages };
        delete nextPages[id];
        this.pendingLocalPages.delete(id);
        this.pendingLocalDocs.delete(id);
        this.localDirty.delete(id);
        changed = true;
      }
      if (id in (nextDocs ?? this.state.docs)) {
        nextDocs ??= { ...this.state.docs };
        delete nextDocs[id];
        changed = true;
      }
    }

    for (const id of removedDocs) {
      if (fromSelf && this.pendingLocalDocs.has(id)) continue;
      if (id in (nextDocs ?? this.state.docs)) {
        nextDocs ??= { ...this.state.docs };
        delete nextDocs[id];
        this.pendingLocalDocs.delete(id);
        this.localDirty.delete(id);
        changed = true;
      }
    }

    if (changed || delta.unreadable?.length || delta.readable?.length) {
      if (changed) this.state = { pages: nextPages ?? this.state.pages, docs: nextDocs ?? this.state.docs };
      this.notify();
    }
    if (delta.externalPatch) {
      const accepted = delta.externalAccepted ?? (hasRemoteDocEdit ? Object.keys(delta.docs) : []);
      for (const listener of this.externalListeners) listener(delta.externalPatch, accepted);
    }
  }

  private applyCommandError(payload: CommandErrorPayload): void {
    const pages = { ...this.state.pages };
    const docs = { ...this.state.docs };
    for (const [id, page] of Object.entries(payload.pages)) {
      if ((this.latestLocalPageSeq.get(id) ?? 0) <= payload.originSeq) {
        pages[id] = page;
        this.pendingLocalPages.delete(id);
      }
    }
    for (const [id, doc] of Object.entries(payload.docs)) {
      if ((this.latestLocalDocSeq.get(id) ?? 0) <= payload.originSeq) {
        docs[id] = doc;
        this.pendingLocalDocs.delete(id);
        this.localDirty.delete(id);
      }
    }
    for (const id of payload.removed) {
      if ((this.latestLocalPageSeq.get(id) ?? 0) <= payload.originSeq) {
        delete pages[id];
        this.pendingLocalPages.delete(id);
      }
    }
    for (const id of payload.removedDocs) {
      if ((this.latestLocalDocSeq.get(id) ?? 0) <= payload.originSeq) {
        delete docs[id];
        this.pendingLocalDocs.delete(id);
        this.localDirty.delete(id);
      }
    }
    this.unreadable.clear();
    for (const id of payload.unreadable) this.unreadable.add(id);
    this.state = { pages, docs };
    this.notify();
    this.errorHandler?.(payload.error);
  }

  execute(command: Command): Result<WorkspaceState> {
    const id = 'id' in command ? command.id : 'pageId' in command ? command.pageId : null;
    if (
      typeof id === 'string' &&
      this.unreadable.has(id) &&
      (command.type === 'page.setDoc' || command.type === 'task.setChecked')
    ) {
      return fail('This page could not be read, so it is protected from changes.');
    }
    return this.executeAll([command]);
  }

  executeAll(commands: Command[]): Result<WorkspaceState> {
    let draft = this.state;
    const changedPages = new Set<PageId>();
    const changedDocs = new Set<PageId>();
    const removed = new Set<PageId>();
    for (const command of commands) {
      const result = applyCommand(draft, command);
      if (!result.ok) return result;
      draft = result.value.state;
      for (const id of result.value.changes.pages) changedPages.add(id);
      for (const id of result.value.changes.docs) changedDocs.add(id);
      for (const id of result.value.changes.removed) removed.add(id);
    }
    if (draft === this.state) return ok(draft);
    const originSeq = ++this.originSeq;
    for (const id of changedPages) {
      this.latestLocalPageSeq.set(id, originSeq);
      this.pendingLocalPages.set(id, originSeq);
    }
    for (const id of changedDocs) {
      this.latestLocalDocSeq.set(id, originSeq);
      this.pendingLocalDocs.set(id, originSeq);
      this.localDirty.add(id);
    }
    for (const id of removed) {
      this.latestLocalPageSeq.set(id, originSeq);
      this.pendingLocalPages.set(id, originSeq);
      this.latestLocalDocSeq.set(id, originSeq);
      this.pendingLocalDocs.set(id, originSeq);
      this.localDirty.delete(id);
    }
    this.state = draft;
    this.notify();
    void this.transport.emit('main', 'window:command', {
      origin: this.transport.label,
      originSeq,
      commands,
    });
    return ok(draft);
  }

  private rpc<T>(method: SessionRpcMethod, args: unknown[] = []): Promise<T> {
    const requestId = `${this.transport.label}-rpc-${++this.rpcSeq}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pendingRpc.has(requestId)) return;
        this.pendingRpc.delete(requestId);
        reject(new Error(`Timed out waiting for main window (${method}).`));
      }, 30_000);
      this.pendingRpc.set(requestId, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value as T);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      void this.transport
        .emit('main', 'window:rpc', {
          requestId,
          replyTo: this.transport.label,
          method,
          args,
        })
        .catch((error: unknown) => {
          clearTimeout(timer);
          this.pendingRpc.delete(requestId);
          reject(error instanceof Error ? error : new Error(String(error)));
        });
    });
  }

  private handleRpcReply(reply: SessionRpcReply): void {
    const pending = this.pendingRpc.get(reply.requestId);
    if (!pending) return;
    this.pendingRpc.delete(reply.requestId);
    if (reply.ok) pending.resolve(reply.value);
    else pending.reject(new Error(reply.error));
  }

  flush(): Promise<boolean> {
    return this.rpc<boolean>('flush');
  }

  markInitialized(): Promise<void> {
    return Promise.resolve();
  }

  allFiles(): Promise<VaultFileInfo[]> {
    return this.rpc<VaultFileInfo[]>('allFiles', []);
  }

  frontmatterOf(id: PageId): Record<string, unknown> | null {
    return this.info[id]?.frontmatter ?? null;
  }

  sizeOf(id: PageId): number {
    return this.info[id]?.size ?? 0;
  }

  pathOf(id: PageId): string | null {
    return this.paths[id] ?? null;
  }

  currentFileId(id: FileId): FileId {
    return movedPath(this.fileMoves, id);
  }

  fileMovesSnapshot(): readonly (readonly [string, string])[] {
    return [...this.fileMoves];
  }

  fileUrl(id: FileId): string | null {
    return nativeFileUrl('vault', encodePathForUrl(this.currentFileId(id)));
  }

  activity(): Record<string, number> {
    return this.activityMap;
  }

  readMeta(name: string): Promise<string | null> {
    return this.rpc<string | null>('readMeta', [name]);
  }

  writeMeta(name: string, text: string): Promise<void> {
    return this.rpc<void>('writeMeta', [name, text]);
  }

  async addFiles(files: NewFile[], place?: FilePlace): Promise<Result<FileMeta[]>> {
    try {
      const items = await Promise.all(
        files.map(async (file) => {
          if (!('data' in file)) throw new Error('Archive imports run in the main window.');
          return { meta: file.meta, blobId: await this.transport.stashBlob(file.data) };
        }),
      );
      return await this.rpc<Result<FileMeta[]>>('addFiles', [items, place]);
    } catch (error) {
      return fail(`The file could not be saved: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async getFile(id: FileId): Promise<StoredFile | null> {
    const found = await this.rpc<{ meta: FileMeta; blobId: string } | null>('getFile', [id]);
    if (!found) return null;
    const data = await this.transport.takeBlob(found.blobId);
    return { meta: found.meta, data };
  }

  listFiles(): Promise<FileMeta[]> {
    return this.rpc<FileMeta[]>('listFiles');
  }

  deleteFiles(ids: FileId[]): Promise<void> {
    return this.rpc<void>('deleteFiles', [ids]);
  }

  async replaceFile(id: FileId, data: ArrayBuffer): Promise<Result<void>> {
    try {
      const blobId = await this.transport.stashBlob(data);
      return await this.rpc<Result<void>>('replaceFile', [id, blobId]);
    } catch (error) {
      return fail(`The file could not be saved: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  onFilesChange(listener: () => void): () => void {
    this.fileListeners.add(listener);
    return () => this.fileListeners.delete(listener);
  }

  onExternal(listener: (patch: ExternalPatch, accepted: PageId[]) => void): () => void {
    this.externalListeners.add(listener);
    return () => this.externalListeners.delete(listener);
  }

  listSnapshots(pageId: PageId): Promise<Snapshot[]> {
    return this.rpc<Snapshot[]>('listSnapshots', [pageId]);
  }

  allSnapshots(): Promise<Snapshot[]> {
    return this.rpc<Snapshot[]>('allSnapshots');
  }

  changeSnapshot(pageId: PageId, id: string, change: { name: string } | null): Promise<void> {
    return this.rpc<void>('changeSnapshot', [pageId, id, change]);
  }

  importSnapshots(snapshots: Snapshot[]): Promise<void> {
    return this.rpc<void>('importSnapshots', [snapshots]);
  }

  restoreSnapshot(snapshot: Snapshot): Promise<Result<WorkspaceState>> {
    return this.rpc<Result<WorkspaceState>>('restoreSnapshot', [snapshot]);
  }

  keepVersion(pageId: PageId): Promise<void> {
    return this.rpc<void>('keepVersion', [pageId]);
  }

  async unlockPage(id: PageId, password: string): Promise<Result<WorkspaceState>> {
    const res = await this.rpc<Result<void>>('unlockPage', [id, password]);
    return res.ok ? ok(this.state) : res;
  }

  lockPage(id: PageId): Promise<void> {
    return this.rpc<void>('lockPage', [id]);
  }

  async protectPage(id: PageId, password: string): Promise<Result<WorkspaceState>> {
    const res = await this.rpc<Result<void>>('protectPage', [id, password]);
    return res.ok ? ok(this.state) : res;
  }

  async unprotectPage(id: PageId): Promise<Result<WorkspaceState>> {
    const res = await this.rpc<Result<void>>('unprotectPage', [id]);
    return res.ok ? ok(this.state) : res;
  }

  async close(): Promise<void> {
    for (const unsub of this.unsubs) unsub();
    this.unsubs.length = 0;
    for (const pending of this.pendingRpc.values()) pending.reject(new Error('Window closed.'));
    this.pendingRpc.clear();
  }
}
