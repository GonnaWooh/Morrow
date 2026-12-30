// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';
import { MemoryVault } from '../../../storage/memoryVault';
import { WorkspaceSession } from '../../../storage/session';
import { VaultRepository } from '../../../storage/vaultRepository';
import { setSession } from '../../workspace';
import { SortPanel } from './Filters';

it('reorders repeated properties by grip and arrow key without losing direction or disabled state', async () => {
  const vault = new MemoryVault({
    'Books.md': `---
kind: database
database:
  properties: []
  views:
    - id: t
      name: Table
      type: table
      sorts:
        - { prop: title, dir: asc }
        - { prop: title, dir: desc, off: true }
---
`,
  });
  const opened = await WorkspaceSession.open(new VaultRepository(vault, () => crypto.randomUUID()));
  if (!opened.ok) throw new Error(opened.error);
  const session = opened.value;
  setSession(session);
  const page = Object.values(session.getState().pages)[0]!;
  const database = () => session.getState().pages[page.id]!.database!;
  const view = () => database().views[0]!;
  const original = view().sorts;
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    const render = () =>
      act(async () => {
        root.render(createElement(SortPanel, { dbId: page.id, database: database(), view: view() }));
      });
    await render();
    const grips = host.querySelectorAll<HTMLButtonElement>('.drag-grip');
    grips[1]!.focus();
    await act(async () => {
      grips[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    });
    expect(document.activeElement).toBe(grips[0]);
    expect(view().sorts).toEqual([
      { prop: 'title', dir: 'desc', off: true },
      { prop: 'title', dir: 'asc' },
    ]);
    await render();
    const drag = (type: string) =>
      Object.assign(new Event(type, { bubbles: true }), { dataTransfer: new DataTransfer() });
    await act(async () => {
      grips[0]!.dispatchEvent(drag('dragstart'));
    });
    await act(async () => {
      grips[1]!.dispatchEvent(drag('drop'));
    });
    expect(view().sorts).toEqual(original);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    await session.flush();
  }
});
