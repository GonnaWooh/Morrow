// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startAutoSync, syncWith } from './sync';

const fixture = vi.hoisted(() => ({
  status: vi.fn(async () => ({ enabled: true, peers: [] })),
  request: vi.fn(async (id: string) => ({ vaultId: id })),
  flush: vi.fn(async () => true),
  manifest: vi.fn(),
  saves: new Set<() => void>(),
}));

vi.mock('./platform/desktop', () => ({
  desktop: {
    sync: { status: fixture.status, request: fixture.request, onEvent: () => () => {} },
    vault: { identity: async () => ({ id: 'here' }), manifest: fixture.manifest },
  },
}));
vi.mock('./workspace', () => ({
  getSession: () => ({
    flush: fixture.flush,
    queue: {
      status: { state: 'saved' },
      subscribe(listener: () => void) {
        fixture.saves.add(listener);
        return () => fixture.saves.delete(listener);
      },
    },
  }),
}));
vi.mock('./i18n', () => ({ t: (key: string) => key }));
vi.mock('./editor/commits', () => ({ commitEditors: vi.fn() }));
vi.mock('./ui', () => ({}));
vi.mock('./vaults', () => ({}));

describe('automatic sync', () => {
  let stop: () => void;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
  });
  afterEach(() => {
    stop();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('checks immediately, after the last save and periodically, until the vault closes', async () => {
    stop = startAutoSync();
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.status).toHaveBeenCalledTimes(1);
    for (const save of fixture.saves) save();
    await vi.advanceTimersByTimeAsync(2000);
    for (const save of fixture.saves) save();
    await vi.advanceTimersByTimeAsync(2999);
    expect(fixture.status).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fixture.status).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(85_001);
    expect(fixture.status).toHaveBeenCalledTimes(3);
    window.dispatchEvent(new Event('online'));
    stop();
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(100_000);
    expect(fixture.status).toHaveBeenCalledTimes(3);
    expect(fixture.saves.size).toBe(0);
  });

  it('coalesces reconnect and resume, and notices a change of transport while online', async () => {
    const connection = Object.assign(new EventTarget(), { type: 'wifi' });
    vi.stubGlobal('navigator', { connection });
    const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    stop = startAutoSync();
    await vi.advanceTimersByTimeAsync(0);
    document.dispatchEvent(new Event('visibilitychange'));
    connection.dispatchEvent(new Event('change'));
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.status).toHaveBeenCalledTimes(1);
    visible.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.status).toHaveBeenCalledTimes(2);
    connection.type = 'cellular';
    connection.dispatchEvent(new Event('change'));
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.status).toHaveBeenCalledTimes(3);
  });

  it('keeps a single retry when the previous connection is still timing out', async () => {
    fixture.status.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500));
      return { enabled: true, peers: [] };
    });
    stop = startAutoSync();
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 3; i++) {
      window.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(fixture.status).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(fixture.status).toHaveBeenCalledTimes(2);
  });
});

it('keeps concurrent peers separate and stops before comparing files if a save failed', async () => {
  fixture.request.mockClear();
  fixture.flush.mockResolvedValueOnce(false);
  const results = await Promise.all([syncWith('other'), syncWith('other'), syncWith('here')]);
  expect(fixture.request.mock.calls.map(([id]) => id)).toEqual(['other', 'here']);
  expect(results[2]).toMatchObject({ ok: false, error: 'topBar.saveFailed' });
  expect(fixture.manifest).not.toHaveBeenCalled();
});
