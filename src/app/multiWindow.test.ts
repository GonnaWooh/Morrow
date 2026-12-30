// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  desktop: {
    platform: 'darwin',
    version: '2.4.0',
    dataPath: '/tmp',
    onCommand: () => () => {},
    setTheme: () => {},
    openExternal: async () => {},
    showDataFolder: async () => {},
    writeAutoBackup: async () => ({ ok: true as const, path: '' }),
    showBackupsFolder: async () => {},
    exportPdf: async () => ({ ok: true as const, path: '' }),
    copyText: () => true,
    windows: undefined as
      | undefined
      | {
          role: 'primary' | 'secondary';
          label: string;
          initialHash: string | null;
          open: ReturnType<typeof vi.fn>;
          detachTab: ReturnType<typeof vi.fn>;
          closeSelf: ReturnType<typeof vi.fn>;
          list: ReturnType<typeof vi.fn>;
          emit: ReturnType<typeof vi.fn>;
          on: ReturnType<typeof vi.fn>;
          requestSnapshot: ReturnType<typeof vi.fn>;
          provideSnapshot: ReturnType<typeof vi.fn>;
          stashBlob: ReturnType<typeof vi.fn>;
          takeBlob: ReturnType<typeof vi.fn>;
          resetSecondary: ReturnType<typeof vi.fn>;
        },
  },
}));

vi.mock('./platform/desktop', () => ({
  desktop: state.desktop,
  isMobile: false,
  canOpenFolders: true,
  isMac: true,
  isSecondaryWindow: () => state.desktop.windows?.role === 'secondary',
  nativeFileUrl: (kind: string, path: string) => `morrow-file://localhost/${kind}/${path}`,
}));

import { openPreferences, getPreferences, setPreferences } from './platform/preferences';
import { closeTab, getTabs, openTab, resetTabsForTest } from './tabs';

describe('secondary window UI state isolation', () => {
  afterEach(() => {
    state.desktop.windows = undefined;
    localStorage.clear();
    resetTabsForTest();
    window.location.hash = '#/';
  });

  it('keeps secondary tabs in memory without reading or overwriting morrow.tabs', () => {
    const closeSelf = vi.fn().mockResolvedValue(undefined);
    const primarySaved = JSON.stringify({
      tabs: [{ id: 'primary-1', hash: '#/journal', back: [], forward: [], side: null }],
      active: 'primary-1',
      pane: 'main',
      closed: [],
    });
    localStorage.setItem('morrow.tabs', primarySaved);

    state.desktop.windows = {
      role: 'secondary',
      label: 'window-1',
      initialHash: '#/page/p1',
      open: vi.fn().mockResolvedValue('window-2'),
      detachTab: vi.fn().mockResolvedValue(null),
      closeSelf,
      list: vi.fn().mockResolvedValue(['window-1']),
      emit: vi.fn().mockResolvedValue(undefined),
      on: vi.fn(() => () => {}),
      requestSnapshot: vi.fn(),
      provideSnapshot: vi.fn(),
      stashBlob: vi.fn(),
      takeBlob: vi.fn(),
      resetSecondary: vi.fn(),
    };

    window.location.hash = '#/page/p1';
    resetTabsForTest();
    expect(getTabs().tabs).toHaveLength(1);
    expect(getTabs().tabs[0]?.hash).toBe('#/page/p1');

    openTab('#/page/p2');
    expect(getTabs().tabs).toHaveLength(2);
    expect(localStorage.getItem('morrow.tabs')).toBe(primarySaved);

    closeTab();
    expect(getTabs().tabs).toHaveLength(1);
    expect(closeSelf).not.toHaveBeenCalled();

    closeTab();
    expect(closeSelf).toHaveBeenCalledTimes(1);
  });

  it('syncs shared preferences via storage event while preserving per-window layout', () => {
    openPreferences('/A', ['/A', '/B']);
    setPreferences({ theme: 'light', sidebarOpen: false, assistantOpen: false, splitShare: 0.35 });
    const incoming = JSON.stringify({
      ...getPreferences(),
      theme: 'dark',
      font: 'mono',
      sidebarOpen: true,
      assistantOpen: true,
      splitShare: 0.75,
    });
    const change = (key: string) => {
      localStorage.setItem(key, incoming);
      window.dispatchEvent(new StorageEvent('storage', { key, newValue: incoming }));
    };
    change('morrow.preferences:/B');
    expect(getPreferences().theme).toBe('light');
    change('morrow.preferences:/A');
    expect(getPreferences().theme).toBe('dark');
    expect(getPreferences().font).toBe('mono');
    expect(getPreferences().sidebarOpen).toBe(false);
    expect(getPreferences().assistantOpen).toBe(false);
    expect(getPreferences().splitShare).toBe(0.35);
  });
});
