import { describe, expect, it, vi } from 'vitest';
import type { DocNode } from '../core/model';
import { openRepository } from './repository';

const docWithText = (text: string): DocNode => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
});
import { WorkspaceSession } from './session';
import { RemoteWorkspaceSession } from './remoteSession';
import { startWindowHost } from './windowHost';
import type { SessionDeltaPayload, WindowTransport } from './sessionProtocol';

function createBus() {
  const listeners = new Map<string, Map<string, Set<(payload: unknown) => void>>>();
  const blobs = new Map<string, ArrayBuffer>();
  const pendingSnapshots = new Map<
    string,
    { resolve: (bytes: ArrayBuffer) => void; reject: (error: Error) => void }
  >();
  let blobId = 0;
  let snapId = 0;
  const emitted: Array<{ target: string; event: string; payload: unknown }> = [];
  let delaySnapshot = false;
  let releaseSnapshot: (() => void) | null = null;

  const deliver = (label: string, event: string, payload: unknown) => {
    const bucket = listeners.get(label)?.get(event);
    if (!bucket) return;
    const cloned = payload === undefined ? undefined : JSON.parse(JSON.stringify(payload));
    for (const listener of bucket) listener(cloned);
  };

  const makeTransport = (label: string, role: 'primary' | 'secondary'): WindowTransport => ({
    role,
    label,
    initialHash: role === 'secondary' ? '#/page/p1' : null,
    async emit(target, event, payload) {
      emitted.push({ target, event, payload });
      if (target === 'all-secondary') {
        for (const key of listeners.keys()) {
          if (key !== 'main') deliver(key, event, payload);
        }
      } else {
        deliver(target, event, payload);
      }
    },
    on(event, listener) {
      let byEvent = listeners.get(label);
      if (!byEvent) {
        byEvent = new Map();
        listeners.set(label, byEvent);
      }
      let bucket = byEvent.get(event);
      if (!bucket) {
        bucket = new Set();
        byEvent.set(event, bucket);
      }
      bucket.add(listener);
      return () => bucket.delete(listener);
    },
    async requestSnapshot() {
      const requestId = `snap-${++snapId}`;
      const promise = new Promise<ArrayBuffer>((resolve, reject) => {
        pendingSnapshots.set(requestId, { resolve, reject });
      });
      if (delaySnapshot) {
        await new Promise<void>((resolve) => {
          releaseSnapshot = resolve;
        });
      }
      deliver('main', 'window:snapshot-requested', { target: label, requestId });
      return promise;
    },
    async provideSnapshot(requestId, bytes) {
      const pending = pendingSnapshots.get(requestId);
      if (!pending) return;
      pendingSnapshots.delete(requestId);
      pending.resolve(bytes.slice().buffer as ArrayBuffer);
    },
    async stashBlob(data) {
      const id = `blob-${++blobId}`;
      blobs.set(id, data.slice(0));
      return id;
    },
    async takeBlob(id) {
      const data = blobs.get(id);
      if (!data) throw new Error('missing blob');
      blobs.delete(id);
      return data;
    },
  });

  return {
    emitted,
    makeTransport,
    setDelaySnapshot: (value: boolean) => {
      delaySnapshot = value;
    },
    flushSnapshotGate: () => releaseSnapshot?.(),
  };
}

async function setupPrimary() {
  const repo = await openRepository(`mw-${crypto.randomUUID()}`);
  const opened = await WorkspaceSession.open(repo, { delayMs: 0 });
  if (!opened.ok) throw new Error(opened.error);
  const primary = opened.value;
  primary.execute({ type: 'page.create', id: 'p1', parentId: null, title: 'One', now: 1 });
  primary.execute({ type: 'page.create', id: 'p2', parentId: null, title: 'Two', now: 2 });
  await primary.flush();
  return primary;
}

describe('multi-window session host and mirror', () => {
  it('shares the file list and saved page metadata with bases in another window', async () => {
    const primary = await setupPrimary();
    const files = [{ path: 'Guide.pdf', size: 300, mtime: 1 }];
    vi.spyOn(primary, 'allFiles').mockResolvedValue(files);
    vi.spyOn(primary, 'sizeOf').mockReturnValue(27);
    vi.spyOn(primary, 'frontmatterOf').mockReturnValue({ source: 'shared' });
    const bus = createBus();
    const stop = startWindowHost(primary, bus.makeTransport('main', 'primary'), { commitEditors: vi.fn() });
    const opened = await RemoteWorkspaceSession.open(bus.makeTransport('window-1', 'secondary'));
    if (!opened.ok) throw new Error(opened.error);
    const remote = opened.value;
    expect(await remote.allFiles()).toEqual(files);
    expect(remote.sizeOf('p1')).toBe(27);
    expect(remote.frontmatterOf('p1')).toEqual({ source: 'shared' });
    vi.mocked(primary.sizeOf).mockReturnValue(52);
    primary.execute({ type: 'page.setDoc', id: 'p1', doc: docWithText('Changed'), now: 3 });
    await primary.flush();
    expect(remote.sizeOf('p1')).toBe(52);
    expect(remote.saveStatus).toEqual(primary.saveStatus);
    stop();
    await primary.close();
  });

  it('hydrates snapshot, suppresses self-echo identity, and sends minimal deltas', async () => {
    const primary = await setupPrimary();
    const bus = createBus();
    const mainTransport = bus.makeTransport('main', 'primary');
    const secondaryTransport = bus.makeTransport('window-1', 'secondary');
    const commitEditors = vi.fn();
    const onCommandApplied = vi.fn();

    const stopHost = startWindowHost(primary, mainTransport, { commitEditors, onCommandApplied });
    const opened = await RemoteWorkspaceSession.open(secondaryTransport);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const secondary = opened.value;
    const beforeExternal = vi.fn();
    secondary.beforeExternal = beforeExternal;

    expect(Object.keys(secondary.getState().pages).sort()).toEqual(['p1', 'p2']);

    // edit p1 from secondary: object identity must stay intact on self-echo
    bus.emitted.length = 0;
    const nextDoc = docWithText('Edited in window 2');
    const result = secondary.execute({ type: 'page.setDoc', id: 'p1', doc: nextDoc, now: 10 });
    expect(result.ok).toBe(true);
    await Promise.resolve();
    await Promise.resolve();

    expect(secondary.getState().docs.p1).toBe(nextDoc);
    expect(primary.getState().docs.p1).toEqual(nextDoc);
    expect(beforeExternal).not.toHaveBeenCalled();
    expect(commitEditors).toHaveBeenCalled();
    expect(onCommandApplied).toHaveBeenCalledTimes(1);

    const deltaEvent = bus.emitted.find(
      (item) =>
        item.event === 'window:delta' && Object.keys((item.payload as SessionDeltaPayload).docs).length > 0,
    );
    const delta = deltaEvent?.payload as SessionDeltaPayload;
    expect(Object.keys(delta.pages)).toEqual(['p1']);
    expect(Object.keys(delta.docs)).toEqual(['p1']);

    // edit p2 from primary: secondary receives it and calls beforeExternal
    const remoteDoc = docWithText('Edited in main');
    primary.execute({ type: 'page.setDoc', id: 'p2', doc: remoteDoc, now: 20 });
    await Promise.resolve();
    expect(beforeExternal).toHaveBeenCalledTimes(1);
    expect(secondary.getState().docs.p2).toEqual(remoteDoc);

    await secondary.close();
    stopHost();
    await primary.close();
  });

  it('buffers pre-snapshot deltas and skips ones already included in snapshot', async () => {
    const primary = await setupPrimary();
    const bus = createBus();
    const mainTransport = bus.makeTransport('main', 'primary');
    const secondaryTransport = bus.makeTransport('window-1', 'secondary');
    const stopHost = startWindowHost(primary, mainTransport, { commitEditors: () => {} });

    bus.setDelaySnapshot(true);
    const openPromise = RemoteWorkspaceSession.open(secondaryTransport);
    // mutation happens before snapshot is taken, so it is already in the snapshot
    primary.execute({ type: 'page.rename', id: 'p1', title: 'Renamed Before Snapshot', now: 10 });
    bus.flushSnapshotGate();

    const opened = await openPromise;
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(opened.value.getState().pages.p1?.title).toBe('Renamed Before Snapshot');

    await opened.value.close();
    stopHost();
    await primary.close();
  });

  it('rolls back optimistic state and reports error when primary refuses a command', async () => {
    const primary = await setupPrimary();
    const bus = createBus();
    const mainTransport = bus.makeTransport('main', 'primary');
    const secondaryTransport = bus.makeTransport('window-1', 'secondary');
    const stopHost = startWindowHost(primary, mainTransport, { commitEditors: () => {} });

    const opened = await RemoteWorkspaceSession.open(secondaryTransport);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const secondary = opened.value;
    const errors: string[] = [];
    secondary.setErrorHandler((msg) => errors.push(msg));

    // primary marks p1 unreadable after secondary opened it
    primary.unreadable.add('p1');
    const original = secondary.getState().docs.p1;
    secondary.execute({ type: 'page.setDoc', id: 'p1', doc: docWithText('Should rollback'), now: 30 });
    await Promise.resolve();
    await Promise.resolve();

    expect(errors.length).toBe(1);
    expect(secondary.unreadable.has('p1')).toBe(true);
    expect(secondary.getState().docs.p1).toEqual(original);

    await secondary.close();
    stopHost();
    await primary.close();
  });

  it('routes archive imports to the main window with the selected parent', async () => {
    const primary = await setupPrimary();
    const bus = createBus();
    const onImport = vi.fn();
    const stop = startWindowHost(primary, bus.makeTransport('main', 'primary'), {
      commitEditors: () => {},
      onImport,
    });
    const other = bus.makeTransport('window-1', 'secondary');
    for (const parent of ['p1', 'missing', null]) await other.emit('main', 'window:import', parent);
    expect(onImport.mock.calls).toEqual([['p1'], [null]]);
    stop();
    await primary.close();
  });

  it('relays binary files and runs post-effects outside pendingOrigin', async () => {
    const primary = await setupPrimary();
    const bus = createBus();
    const mainTransport = bus.makeTransport('main', 'primary');
    const secondaryTransport = bus.makeTransport('window-1', 'secondary');
    const stopHost = startWindowHost(primary, mainTransport, {
      commitEditors: () => {},
      onCommandApplied: () => {
        primary.execute({ type: 'page.rename', id: 'p1', title: 'By Host', now: 50 });
      },
    });

    const opened = await RemoteWorkspaceSession.open(secondaryTransport);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const secondary = opened.value;

    secondary.execute({ type: 'page.rename', id: 'p1', title: 'By Secondary', now: 40 });
    await Promise.resolve();
    await Promise.resolve();
    expect(secondary.getState().pages.p1?.title).toBe('By Host');

    const bytes = new Uint8Array([1, 2, 3, 4]).buffer;
    const added = await secondary.addFiles([
      {
        meta: { id: 'f1', name: 'a.bin', type: 'application/octet-stream', size: 4, createdAt: 1 },
        data: bytes,
      },
    ]);
    expect(added.ok).toBe(true);
    const fetched = await secondary.getFile('f1');
    expect(fetched).not.toBeNull();
    expect([...new Uint8Array(fetched!.data)]).toEqual([1, 2, 3, 4]);

    await secondary.close();
    stopHost();
    await primary.close();
  });

  it('skips delta broadcasts while zero secondary windows are open and omits unchanged activity', async () => {
    const primary = await setupPrimary();
    const bus = createBus();
    const mainTransport = bus.makeTransport('main', 'primary');
    const secondaryTransport = bus.makeTransport('window-1', 'secondary');
    const stopHost = startWindowHost(primary, mainTransport, {
      commitEditors: () => {},
      idleWhenEmpty: true,
    });

    bus.emitted.length = 0;
    primary.execute({ type: 'page.rename', id: 'p1', title: 'While Alone', now: 10 });
    expect(bus.emitted).toHaveLength(0);

    // opening a secondary window activates syncing and resets baseline to current state
    const opened = await RemoteWorkspaceSession.open(secondaryTransport);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(opened.value.getState().pages.p1?.title).toBe('While Alone');

    bus.emitted.length = 0;
    primary.execute({ type: 'page.rename', id: 'p2', title: 'Synced Edit', now: 20 });
    const delta = bus.emitted.find(
      (item) =>
        item.event === 'window:delta' && Object.keys((item.payload as SessionDeltaPayload).pages).length > 0,
    )?.payload as SessionDeltaPayload | undefined;
    expect(delta?.pages.p2?.title).toBe('Synced Edit');
    expect(delta?.activity).toBeUndefined();

    // closing the last secondary window returns host to idle
    await mainTransport.emit('main', 'window:presence', { count: 0 });
    bus.emitted.length = 0;
    primary.execute({ type: 'page.rename', id: 'p2', title: 'Alone Again', now: 30 });
    expect(bus.emitted.filter((item) => item.event === 'window:delta')).toHaveLength(0);

    await opened.value.close();
    stopHost();
    await primary.close();
  });
});
