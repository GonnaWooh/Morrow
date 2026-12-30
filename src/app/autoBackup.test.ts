// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from 'vitest';
import { newPageMeta } from '../core/model';
import { MemoryVault } from '../storage/memoryVault';
import { WorkspaceSession } from '../storage/session';
import { VaultRepository } from '../storage/vaultRepository';
import { writeAutoBackup } from './operations';

const { write, flush, session } = vi.hoisted(() => ({
  write: vi.fn(),
  flush: vi.fn(),
  session: vi.fn(),
}));
vi.mock('./platform/desktop', () => ({ desktop: { writeAutoBackup: write }, isMac: false }));
vi.mock('./workspace', () => ({ getSession: session, getState: () => session().getState() }));
vi.mock('./ui', () => ({ toast: vi.fn() }));

function openVault(title: string) {
  const state = { pages: { a: newPageMeta({ id: 'a', parentId: null, title, updatedAt: 1 }) }, docs: {} };
  const vault = { getState: () => state, location: 'notes', revisionForBackup: 0, flush };
  session.mockReturnValue(vault);
  return vault;
}

beforeEach(() => {
  flush.mockReset().mockResolvedValue(true);
  write.mockReset().mockResolvedValue({ ok: true });
});

it('shares an unchanged snapshot but does not queue a closing edit behind an older write', async () => {
  const vault = openVault('before');
  let finish!: () => void;
  write.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ ok: true });
      }),
  );
  const first = writeAutoBackup();
  const same = writeAutoBackup();
  await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(1));
  const edited = openVault('edited at the same timestamp');
  vault.getState = edited.getState;
  vault.revisionForBackup++;
  session.mockReturnValue(vault);
  await writeAutoBackup();
  expect(write).toHaveBeenCalledTimes(2);
  expect(JSON.parse(write.mock.calls[1]![0]).pages[0].title).toBe('edited at the same timestamp');
  finish();
  await Promise.all([first, same]);
  await writeAutoBackup();
  expect(write).toHaveBeenCalledTimes(2);
});

it('retries a failed snapshot and backs up a new vault with the same timestamp', async () => {
  openVault('one');
  write.mockResolvedValueOnce({ ok: false, error: 'busy' });
  await writeAutoBackup();
  await writeAutoBackup();
  openVault('two');
  await writeAutoBackup();
  expect(write).toHaveBeenCalledTimes(3);
});

it('does not collect a snapshot from a vault opened during the previous flush', async () => {
  openVault('old');
  flush.mockImplementationOnce(async () => {
    openVault('new');
  });
  await writeAutoBackup();
  expect(write).not.toHaveBeenCalled();
  await writeAutoBackup();
  expect(write).toHaveBeenCalledTimes(1);
});

it('does not rotate out useful snapshots when opening an empty vault', async () => {
  const state = { pages: {}, docs: {} };
  session.mockReturnValue({ location: 'empty', revisionForBackup: 0, getState: () => state, flush });
  await writeAutoBackup();
  expect(write).not.toHaveBeenCalled();
});

it('does not write an empty snapshot when every page is encrypted', async () => {
  const vault = openVault('private');
  vault.getState().pages.a.encrypted = true;
  await writeAutoBackup();
  expect(write).not.toHaveBeenCalled();
});

it('ignores opening a note but includes the next external edit', async () => {
  const disk = new MemoryVault({ 'A.md': 'first' });
  let next = 0;
  const opened = await WorkspaceSession.open(new VaultRepository(disk, () => 'id' + ++next));
  if (!opened.ok) throw new Error(opened.error);
  const vault = opened.value;
  session.mockReturnValue(vault);
  const id = Object.keys(vault.getState().pages)[0]!;
  await writeAutoBackup();
  vault.execute({ type: 'page.markOpened', id, now: 10 });
  await writeAutoBackup();
  vault.executeAll([{ type: 'page.markOpened', id, now: 20 }]);
  await writeAutoBackup();
  expect(write).toHaveBeenCalledTimes(1);
  disk.external({ 'A.md': 'second' });
  await writeAutoBackup();
  expect(write).toHaveBeenCalledTimes(2);
  expect(write.mock.calls[1]![0]).toContain('second');
  await vault.close();
});
