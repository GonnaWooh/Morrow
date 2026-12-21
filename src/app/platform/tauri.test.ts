// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listen: vi.fn(async () => () => {}),
  invoke: vi.fn(async () => undefined),
  label: 'window-1',
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: mocks.listen,
}));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: mocks.invoke,
}));
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    label: mocks.label,
    minimize: vi.fn(),
    toggleMaximize: vi.fn(),
    close: vi.fn(),
    startDragging: vi.fn(),
  }),
}));

import { tauriBridge } from './tauri';

describe('tauriBridge event scoping', () => {
  it('binds event listeners to the current window label so close commands do not leak', () => {
    (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
    (window as { __MORROW_INFO__?: unknown }).__MORROW_INFO__ = {
      version: '2.4.0',
      dataPath: '/tmp',
      platform: 'win32',
      capturesWindow: false,
    };
    (window as { __MORROW_WINDOW__?: unknown }).__MORROW_WINDOW__ = {
      label: 'window-1',
      role: 'secondary',
      initialHash: '#/page/p1',
    };

    const bridge = tauriBridge();
    expect(bridge).not.toBeNull();
    bridge?.windows?.on('window:delta', () => {});
    bridge?.onCaptureText?.(() => {});

    expect(mocks.listen).toHaveBeenCalled();
    for (const call of mocks.listen.mock.calls as unknown as Array<[string, unknown, { target: unknown }]>) {
      expect(call[2]?.target).toEqual({ kind: 'WebviewWindow', label: 'window-1' });
    }
  });
});
