// pulls changes from your other computers into this vault, the files then flow in like any other outside edit
import { foldersToTidy, planPull } from '../core/sync';
import { commitEditors } from './editor/commits';
import { desktop } from './platform/desktop';
import type { SyncStatus } from './platform/desktop';
import { t, tp } from './i18n';
import { toast } from './ui';
import { restartIn } from './vaults';
import { getSession } from './workspace';

const AUTO_SYNC_MS = 90_000;
const AFTER_EDIT_MS = 3_000;

export interface SyncResult {
  ok: boolean;
  received: number;
  conflicts: number;
  error?: string;
}

let running: { peerId: string; result: Promise<SyncResult> } | null = null;

// the last things that went wrong with sync on this device, for the diagnostics copied from settings
const log: string[] = [];
export function noteSyncProblem(message: string): void {
  log.push(`${new Date().toISOString()} ${message}`);
  if (log.length > 30) log.shift();
}

// what someone helping with a sync problem needs to know about this device, as text to paste
export async function syncDiagnostics(): Promise<string> {
  const status = await desktop?.sync?.status().catch(() => null);
  const lines = [
    `Morrow ${status?.version ?? '?'} on ${desktop?.platform ?? 'web'}`,
    `Sync: ${status?.enabled ? 'on' : 'off'}, name "${status?.name ?? ''}"`,
    `Listening on port ${status?.port ?? '?'} at ${(status?.addresses ?? []).join(', ') || 'no address found'}`,
    `Pairing: ${status?.pairingCode ? 'waiting for a code' : 'not pairing'}`,
    ...(status?.peers ?? []).map(
      (peer) =>
        `Paired: ${peer.name}, ${peer.online ? 'seen on the network' : 'not seen lately'}, version ${peer.version ?? '?'}, last sync ${peer.lastSync ? new Date(peer.lastSync).toISOString() : 'never'}`,
    ),
    ...(status?.waiting ?? []).map(
      (device) =>
        `Waiting to pair: ${device.name} at ${device.address}:${device.port}, version ${device.version ?? '?'}`,
    ),
    'Problems:',
    ...(log.length ? log : ['none']),
  ];
  return lines.join('\n');
}

export async function syncWith(peerId: string, options: { askBack?: boolean } = {}): Promise<SyncResult> {
  // only share a result with the same peer, and never write two pulls into a vault at once
  while (running) {
    if (running.peerId === peerId) return running.result;
    await running.result;
  }
  const result = pullFrom(peerId, options.askBack !== false).finally(() => (running = null));
  running = { peerId, result };
  return result;
}

async function pullFrom(peerId: string, askBack: boolean): Promise<SyncResult> {
  const sync = desktop?.sync;
  const vault = desktop?.vault;
  if (!sync || !vault) return { ok: false, received: 0, conflicts: 0, error: t('toasts.syncNeedsDesktop') };
  try {
    const status = await sync.status();
    const here = await vault.identity();
    const hello = (await sync.request(peerId, { op: 'hello' })) as {
      vaultId: string | null;
      vaultName: string | null;
      name: string;
    };
    if (hello.vaultId !== here.id) {
      return {
        ok: false,
        received: 0,
        conflicts: 0,
        error: hello.vaultId
          ? t('toasts.peerDifferentVault', { name: hello.name, vault: hello.vaultName ?? '' })
          : t('toasts.peerNoVault', { name: hello.name }),
      };
    }
    commitEditors();
    if (!(await getSession().flush()))
      return { ok: false, received: 0, conflicts: 0, error: t('topBar.saveFailed') };
    const local = await vault.manifest();
    const answer = (await sync.request(peerId, { op: 'manifest', vaultId: here.id })) as {
      manifest?: Record<string, string>;
      ignore?: string;
      error?: string;
    };
    if (!answer.manifest) throw new Error(answer.error ?? t('toasts.noFileList'));
    const remote = answer.manifest;
    const base = await vault.syncBase(peerId);
    const every = [...new Set([...Object.keys(local), ...Object.keys(remote), ...Object.keys(base)])];
    const ignored = new Set(
      (await vault.syncIgnored?.(answer.ignore ?? '', every).catch(() => [] as string[])) ?? [],
    );
    const plan = planPull(local, remote, base, status.name, new Date(), ignored);
    const nextBase = { ...plan.base };
    let received = 0;
    let conflicts = 0;
    const removed: string[] = [];
    const fetchFile = async (path: string) => {
      const file = (await sync.request(peerId, { op: 'get', vaultId: here.id, path })) as {
        data?: string | null;
      };
      return file.data ?? null;
    };
    for (const action of plan.actions) {
      if (action.kind === 'delete') {
        const results = (await vault.apply([{ op: 'remove', path: action.path }])) as Array<{ ok: boolean }>;
        if (!results[0]?.ok) restore(nextBase, base, action.path);
        else removed.push(action.path);
        continue;
      }
      const data = await fetchFile(action.from ?? action.path);
      if (data === null) {
        restore(nextBase, base, action.path);
        continue;
      }
      if (action.kind === 'conflict') {
        // our version keeps living under a conflict name before theirs takes the file's name
        const ours = await vault.readSynced(action.path);
        if (ours === null || !(await vault.writeSynced(action.copy, ours, null)).ok) {
          restore(nextBase, base, action.path);
          continue;
        }
        conflicts++;
      }
      const written = await vault.writeSynced(action.path, data, local[action.path] ?? null);
      if (written.ok) received++;
      // changed here while syncing, the next sync sorts it out
      else restore(nextBase, base, action.path);
    }
    // folders left empty go too, a folder that still holds something stays
    const tidy = foldersToTidy(removed);
    if (tidy.length) await vault.apply(tidy.map((path) => ({ op: 'rmdir', path }))).catch(() => undefined);
    await vault.saveSyncBase(peerId, nextBase);
    await sync.mark(peerId);
    if (askBack) await sync.request(peerId, { op: 'pull' }).catch(() => undefined);
    return { ok: true, received, conflicts };
  } catch (error) {
    return {
      ok: false,
      received: 0,
      conflicts: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function restore(next: Record<string, string>, base: Record<string, string>, path: string): void {
  if (base[path] === undefined) delete next[path];
  else next[path] = base[path]!;
}

export async function syncAll(quiet = true): Promise<void> {
  const sync = desktop?.sync;
  if (!sync) return;
  let status: SyncStatus;
  try {
    status = await sync.status();
  } catch {
    return;
  }
  if (!status.enabled) return;
  for (const peer of status.peers.filter((item) => item.online || item.reachable)) {
    const result = await syncWith(peer.id);
    if (!result.ok && !quiet)
      toast(t('toasts.syncFailed', { name: peer.name, error: result.error ?? '' }), { tone: 'error' });
    else if (result.conflicts > 0)
      toast(tp('toasts.syncConflicts', result.conflicts), { durationMs: 12_000 });
  }
}

// syncs every so often, soon after edits, and whenever another computer says it has changes
export function startAutoSync(): () => void {
  const sync = desktop?.sync;
  if (!sync) return () => {};
  let stopped = false;
  let busy = false;
  let again = false;
  const run = async () => {
    // the network can come back while a request on the old route is still timing out
    if (busy) {
      again = true;
      return;
    }
    busy = true;
    try {
      do {
        again = false;
        await syncAll();
      } while (!stopped && again);
    } finally {
      busy = false;
    }
  };
  let soon = setTimeout(run, 0);
  const wake = () => {
    clearTimeout(soon);
    soon = setTimeout(run, 0);
  };
  const onVisible = () => {
    if (document.visibilityState === 'visible') wake();
  };
  // switching from wifi to mobile data can leave the device online throughout
  const connection = (navigator as Navigator & { connection?: EventTarget & { type?: string } }).connection;
  let network = connection?.type;
  const onChange = () => {
    if (network === connection?.type) return;
    network = connection?.type;
    if (network !== 'none') wake();
  };
  document.addEventListener('visibilitychange', onVisible);
  window.addEventListener('online', wake);
  connection?.addEventListener('change', onChange);
  const interval = setInterval(wake, AUTO_SYNC_MS);
  const stopSaves = getSession().queue.subscribe(() => {
    if (getSession().queue.status.state !== 'saved') return;
    clearTimeout(soon);
    soon = setTimeout(run, AFTER_EDIT_MS);
  });
  const stopEvents = sync.onEvent((event) => {
    if (event.type === 'pull-requested') void syncWith(event.peerId, { askBack: false });
    if (event.type === 'paired') toast(t('toasts.pairedWith', { name: event.name }));
  });
  return () => {
    stopped = true;
    clearInterval(interval);
    clearTimeout(soon);
    document.removeEventListener('visibilitychange', onVisible);
    window.removeEventListener('online', wake);
    connection?.removeEventListener('change', onChange);
    stopSaves();
    stopEvents();
  };
}

// makes a chosen empty folder a copy of the vault open on another computer, then opens it
export async function copyVaultFrom(peerId: string, dir: string): Promise<{ ok: boolean; error?: string }> {
  const sync = desktop?.sync;
  const vault = desktop?.vault;
  if (!sync || !vault) return { ok: false, error: t('toasts.syncNeedsDesktop') };
  const hello = (await sync.request(peerId, { op: 'hello' })) as { vaultId: string | null; name: string };
  if (!hello.vaultId) return { ok: false, error: t('toasts.peerNoVault', { name: hello.name }) };
  const prepared = await vault.prepareCopy(dir, hello.vaultId);
  if (!prepared.ok) return prepared;
  sessionStorage.setItem('morrow.syncAfterOpen', peerId);
  const selected = await vault.select(dir);
  if (!selected.ok) return { ok: false, error: selected.error ?? t('toasts.folderNotOpened') };
  await restartIn(dir);
  return { ok: true };
}
