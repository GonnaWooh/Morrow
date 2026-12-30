// runs in the primary window and mirrors the authoritative WorkspaceSession to all secondary windows
import type { Command } from '../core/commands';
import type { DocNode, FileMeta, PageId, PageMeta, Snapshot, WorkspaceState } from '../core/model';
import type { Result } from '../core/result';
import type { ExternalPatch, FilePlace } from './repository';
import type {
  CommandErrorPayload,
  CommandRelayMessage,
  SessionDeltaPayload,
  SessionLike,
  SessionRpcReply,
  SessionRpcRequest,
  SessionSnapshotPayload,
  WindowTransport,
} from './sessionProtocol';

export interface WindowHostOptions {
  commitEditors: () => void;
  // when true, start idle until a secondary window opens or requests a snapshot
  idleWhenEmpty?: boolean;
  beforeCommands?: (commands: Command[]) => void;
  onCommandApplied?: (prior: WorkspaceState, commands: Command[]) => void;
  onMetaChanged?: (kind: string) => void;
  onImport?: (parentId: PageId | null) => void;
  onSwitchVault?: (dir: string, options?: { copyLegacy?: boolean; syncAfterOpen?: string }) => void;
}

const ALL_SECONDARY = 'all-secondary';

function buildPaths(session: SessionLike, state: WorkspaceState): Record<PageId, string> {
  const paths: Record<PageId, string> = {};
  for (const id of Object.keys(state.pages)) {
    const path = session.pathOf(id);
    if (path !== null) paths[id] = path;
  }
  return paths;
}

function touchedIds(commands: Command[]): PageId[] {
  const ids = new Set<PageId>();
  for (const command of commands) {
    if ('id' in command && typeof command.id === 'string') ids.add(command.id);
    if ('pageId' in command && typeof command.pageId === 'string') ids.add(command.pageId);
    if ('parentId' in command && typeof command.parentId === 'string') ids.add(command.parentId);
  }
  return [...ids];
}

function snapshotForIds(
  session: SessionLike,
  ids: PageId[],
): Pick<CommandErrorPayload, 'pages' | 'docs' | 'removed' | 'removedDocs' | 'unreadable'> {
  const state = session.getState();
  const pages: Record<PageId, PageMeta> = {};
  const docs: Record<PageId, DocNode> = {};
  const removed: PageId[] = [];
  const removedDocs: PageId[] = [];
  for (const id of ids) {
    if (state.pages[id]) pages[id] = state.pages[id]!;
    else removed.push(id);
    if (state.docs[id]) docs[id] = state.docs[id]!;
    else removedDocs.push(id);
  }
  return { pages, docs, removed, removedDocs, unreadable: [...session.unreadable] };
}

export function startWindowHost(
  session: SessionLike,
  transport: WindowTransport,
  options: WindowHostOptions,
): () => void {
  let seq = 0;
  let hasSecondary = !options.idleWhenEmpty;
  let lastState = session.getState();
  let lastUnreadable = new Set(session.unreadable);
  let lastPaths = hasSecondary ? buildPaths(session, lastState) : {};
  let lastMoves = hasSecondary ? JSON.stringify(session.fileMovesSnapshot()) : '[]';
  let lastActivity = hasSecondary ? JSON.stringify(session.activity()) : '{}';
  let lastSaveStatus = JSON.stringify(session.queue.status);
  let pendingOrigin: { origin: string; originSeq: number } | null = null;
  let pendingExternal: { patch: ExternalPatch; accepted: PageId[] } | null = null;
  const encoder = new TextEncoder();

  const syncBaseline = (state: WorkspaceState) => {
    lastState = state;
    lastUnreadable = new Set(session.unreadable);
    lastPaths = buildPaths(session, state);
    lastMoves = JSON.stringify(session.fileMovesSnapshot());
    lastActivity = JSON.stringify(session.activity());
    lastSaveStatus = JSON.stringify(session.queue.status);
    pendingExternal = null;
  };

  const emitDelta = (delta: Omit<SessionDeltaPayload, 'seq'>) => {
    seq += 1;
    void transport.emit(ALL_SECONDARY, 'window:delta', { ...delta, seq });
  };

  // bases use the saved file size and frontmatter, which can change again after an edit is written
  const pendingInfo = new Set<PageId>();
  const infoFor = (ids: Iterable<PageId>) =>
    Object.fromEntries(
      Array.from(ids, (id) => [id, { size: session.sizeOf(id), frontmatter: session.frontmatterOf(id) }]),
    );
  const broadcastStateDelta = () => {
    if (!hasSecondary) {
      pendingExternal = null;
      return;
    }
    const next = session.getState();
    const pages: Record<PageId, PageMeta> = {};
    const docs: Record<PageId, DocNode> = {};
    const removed: PageId[] = [];
    const removedDocs: PageId[] = [];
    const paths: Record<PageId, string> = {};
    const removedPaths: PageId[] = [];

    for (const [id, page] of Object.entries(next.pages)) {
      if (lastState.pages[id] !== page) pages[id] = page;
      const path = session.pathOf(id);
      if (path !== null && lastPaths[id] !== path) paths[id] = path;
      else if (path === null && id in lastPaths) removedPaths.push(id);
    }
    for (const id of Object.keys(lastState.pages)) {
      if (!(id in next.pages)) {
        removed.push(id);
        if (id in lastPaths) removedPaths.push(id);
      }
    }
    for (const [id, doc] of Object.entries(next.docs)) {
      if (lastState.docs[id] !== doc) docs[id] = doc;
    }
    for (const id of Object.keys(lastState.docs)) {
      if (!(id in next.docs)) removedDocs.push(id);
    }

    const unreadable: PageId[] = [];
    const readable: PageId[] = [];
    for (const id of session.unreadable) {
      if (!lastUnreadable.has(id)) unreadable.push(id);
    }
    for (const id of lastUnreadable) {
      if (!session.unreadable.has(id)) readable.push(id);
    }

    const moves = session.fileMovesSnapshot();
    const movesKey = JSON.stringify(moves);
    const hasMoves = movesKey !== lastMoves;
    const hasChange =
      Object.keys(pages).length > 0 ||
      Object.keys(docs).length > 0 ||
      removed.length > 0 ||
      removedDocs.length > 0 ||
      unreadable.length > 0 ||
      readable.length > 0 ||
      Object.keys(paths).length > 0 ||
      removedPaths.length > 0 ||
      hasMoves ||
      pendingExternal !== null;

    if (!hasChange) return;

    const touched = new Set([...Object.keys(pages), ...Object.keys(docs), ...Object.keys(paths)]);
    for (const id of touched) pendingInfo.add(id);
    for (const id of removed) pendingInfo.delete(id);
    const origin = pendingOrigin?.origin ?? transport.label;
    const originSeq = pendingOrigin?.originSeq ?? 0;
    const external = pendingExternal;
    pendingExternal = null;

    lastState = next;
    lastUnreadable = new Set(session.unreadable);
    for (const [id, path] of Object.entries(paths)) lastPaths[id] = path;
    for (const id of removedPaths) delete lastPaths[id];
    lastMoves = movesKey;

    const activity = session.activity();
    const activityKey = JSON.stringify(activity);
    const hasActivity = activityKey !== lastActivity;
    if (hasActivity) lastActivity = activityKey;

    emitDelta({
      origin,
      originSeq,
      ...(touched.size ? { info: infoFor(touched) } : {}),
      pages,
      docs,
      removed,
      ...(removedDocs.length ? { removedDocs } : {}),
      ...(unreadable.length ? { unreadable } : {}),
      ...(readable.length ? { readable } : {}),
      ...(Object.keys(paths).length ? { paths } : {}),
      ...(removedPaths.length ? { removedPaths } : {}),
      ...(hasMoves ? { fileMoves: moves.map(([from, to]) => [from, to]) } : {}),
      ...(hasActivity ? { activity } : {}),
      ...(external ? { externalPatch: external.patch, externalAccepted: external.accepted } : {}),
    });
  };

  const stopSession = session.subscribe(broadcastStateDelta);
  const stopQueue = session.queue.subscribe(() => {
    if (!hasSecondary) return;
    const status = session.queue.status;
    if (status.state === 'saved') broadcastStateDelta();
    const serialized = JSON.stringify(status);
    if (serialized === lastSaveStatus) return;
    lastSaveStatus = serialized;
    const info = status.state === 'saved' && pendingInfo.size ? infoFor(pendingInfo) : undefined;
    if (info) pendingInfo.clear();
    emitDelta({
      origin: transport.label,
      originSeq: 0,
      pages: {},
      docs: {},
      removed: [],
      saveStatus: status,
      ...(info ? { info } : {}),
    });
  });
  const stopExternal = session.onExternal((patch, accepted) => {
    if (!hasSecondary) return;
    if (accepted.length > 0) {
      pendingExternal = { patch, accepted };
      broadcastStateDelta();
    } else {
      emitDelta({
        origin: transport.label,
        originSeq: 0,
        pages: {},
        docs: {},
        removed: [],
        externalPatch: patch,
        externalAccepted: accepted,
      });
    }
  });
  const stopFiles = session.onFilesChange(() => {
    if (!hasSecondary) return;
    emitDelta({
      origin: transport.label,
      originSeq: 0,
      pages: {},
      docs: {},
      removed: [],
      filesChanged: true,
    });
  });

  const stopPresence = transport.on('window:presence', (raw) => {
    const count = (raw as { count?: unknown } | null)?.count;
    if (typeof count !== 'number') return;
    const nextActive = count > 0;
    if (nextActive && !hasSecondary) syncBaseline(session.getState());
    if (!nextActive) pendingInfo.clear();
    hasSecondary = nextActive;
  });

  const stopSnapshot = transport.on('window:snapshot-requested', (payload) => {
    const requestId = (payload as { requestId?: unknown } | null)?.requestId;
    if (typeof requestId !== 'string') return;
    const state = session.getState();
    hasSecondary = true;
    syncBaseline(state);
    const snapshot: SessionSnapshotPayload = {
      seq,
      state,
      unreadable: [...session.unreadable],
      problems: [...session.problems],
      firstRun: session.firstRun,
      location: session.location,
      supportsEncryption: session.supportsEncryption,
      canReplaceFiles: session.canReplaceFiles,
      saveStatus: session.queue.status,
      paths: { ...lastPaths },
      info: infoFor(Object.keys(state.pages)),
      fileMoves: session.fileMovesSnapshot().map(([from, to]) => [from, to]),
      activity: session.activity(),
    };
    const bytes = encoder.encode(JSON.stringify(snapshot));
    void transport.provideSnapshot(requestId, bytes);
  });

  const stopCommand = transport.on('window:command', (raw) => {
    const message = raw as Partial<CommandRelayMessage> | null;
    if (!message || typeof message.origin !== 'string' || !Array.isArray(message.commands)) return;
    const originSeq = typeof message.originSeq === 'number' ? message.originSeq : 0;
    // flush main's pending editor edits first so nothing typed in main is silently dropped
    options.commitEditors();
    options.beforeCommands?.(message.commands);
    const prior = session.getState();
    pendingOrigin = { origin: message.origin, originSeq };
    let result: Result<WorkspaceState>;
    try {
      result =
        message.commands.length === 1
          ? session.execute(message.commands[0]!)
          : session.executeAll(message.commands);
    } finally {
      pendingOrigin = null;
    }
    if (!result.ok) {
      const errorPayload: CommandErrorPayload = {
        originSeq,
        error: result.error,
        ...snapshotForIds(session, touchedIds(message.commands)),
      };
      void transport.emit(message.origin, 'window:command-error', errorPayload);
      return;
    }
    // run automations and back-relations outside pendingOrigin so secondary windows receive them
    options.onCommandApplied?.(prior, message.commands);
  });

  const handleRpc = async (request: SessionRpcRequest): Promise<unknown> => {
    const { method, args } = request;
    switch (method) {
      case 'flush':
        return session.flush();
      case 'readMeta':
        return session.readMeta(args[0] as string);
      case 'writeMeta':
        return session.writeMeta(args[0] as string, args[1] as string);
      case 'allFiles':
        return session.allFiles();
      case 'listFiles':
        return session.listFiles();
      case 'deleteFiles':
        return session.deleteFiles(args[0] as string[]);
      case 'addFiles': {
        const items = args[0] as Array<{ meta: FileMeta; blobId: string }>;
        const place = args[1] as FilePlace | undefined;
        const files = await Promise.all(
          items.map(async (item) => ({
            meta: item.meta,
            data: await transport.takeBlob(item.blobId),
          })),
        );
        return session.addFiles(files, place);
      }
      case 'getFile': {
        const file = await session.getFile(args[0] as string);
        if (!file) return null;
        const blobId = await transport.stashBlob(file.data);
        return { meta: file.meta, blobId };
      }
      case 'replaceFile': {
        const id = args[0] as string;
        const blobId = args[1] as string;
        const data = await transport.takeBlob(blobId);
        return session.replaceFile(id, data);
      }
      case 'listSnapshots':
        return session.listSnapshots(args[0] as PageId);
      case 'allSnapshots':
        return session.allSnapshots();
      case 'changeSnapshot':
        return session.changeSnapshot(
          args[0] as PageId,
          args[1] as string,
          args[2] as { name: string } | null,
        );
      case 'importSnapshots':
        return session.importSnapshots(args[0] as Snapshot[]);
      case 'restoreSnapshot':
        return session.restoreSnapshot(args[0] as Snapshot);
      case 'keepVersion':
        return session.keepVersion(args[0] as PageId);
      case 'unlockPage': {
        const result = await session.unlockPage(args[0] as PageId, args[1] as string);
        return result.ok ? { ok: true } : result;
      }
      case 'lockPage':
        return session.lockPage(args[0] as PageId);
      case 'protectPage': {
        const result = await session.protectPage(args[0] as PageId, args[1] as string);
        return result.ok ? { ok: true } : result;
      }
      case 'unprotectPage': {
        const result = await session.unprotectPage(args[0] as PageId);
        return result.ok ? { ok: true } : result;
      }
    }
  };

  const stopRpc = transport.on('window:rpc', (raw) => {
    const request = raw as SessionRpcRequest | null;
    if (!request || typeof request.requestId !== 'string' || typeof request.replyTo !== 'string') return;
    void handleRpc(request).then(
      (value) => {
        const reply: SessionRpcReply = { requestId: request.requestId, ok: true, value };
        void transport.emit(request.replyTo, 'window:rpc-reply', reply);
      },
      (error: unknown) => {
        const reply: SessionRpcReply = {
          requestId: request.requestId,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
        void transport.emit(request.replyTo, 'window:rpc-reply', reply);
      },
    );
  });

  const stopMeta = transport.on('window:meta-changed', (raw) => {
    const kind = (raw as { kind?: unknown } | null)?.kind;
    if (typeof kind !== 'string') return;
    options.onMetaChanged?.(kind);
    void transport.emit(ALL_SECONDARY, 'window:meta-changed', raw);
  });

  const stopImport = transport.on('window:import', (parentId) => {
    if (
      parentId === null ||
      (typeof parentId === 'string' && Object.hasOwn(session.getState().pages, parentId))
    )
      options.onImport?.(parentId);
  });

  const stopSwitch = transport.on('window:switch-vault', (raw) => {
    const payload = raw as {
      dir?: unknown;
      options?: { copyLegacy?: boolean; syncAfterOpen?: string };
    } | null;
    if (typeof payload?.dir === 'string') options.onSwitchVault?.(payload.dir, payload.options);
  });

  return () => {
    stopSession();
    stopQueue();
    stopExternal();
    stopFiles();
    stopPresence();
    stopSnapshot();
    stopCommand();
    stopRpc();
    stopMeta();
    stopImport();
    stopSwitch();
  };
}
