import '@tessera/core/testing/setup-dom';
import { COMMANDS, type AppContext } from '@tessera/core';
import { createTestAppContext } from '@tessera/core/testing';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation, useNavigate } from 'react-router';
import { expect, it, vi } from 'vitest';
import { useShellCommands } from './AppLayout';

function Harness({ ctx }: { ctx: AppContext }) {
  useShellCommands(ctx);
  const location = useLocation();
  const navigate = useNavigate();
  const state = location.state as { focusTitle?: boolean } | null;
  return (
    <>
      <button type="button" onClick={() => void navigate('/p/second')}>
        Change route
      </button>
      <output data-testid="path">{location.pathname}</output>
      <output data-testid="focus-title">{String(state?.focusTitle === true)}</output>
    </>
  );
}

it('keeps shell commands registered across navigation and opens a new page with title focus', async () => {
  const app = await createTestAppContext();
  const { ctx } = app;
  const changed = vi.fn();
  const off = ctx.commands.subscribe(changed);
  const user = userEvent.setup();
  const view = render(
    <MemoryRouter initialEntries={['/p/first']}>
      <Harness ctx={ctx} />
    </MemoryRouter>,
  );
  try {
    const command = ctx.commands.get(COMMANDS.newPage);
    expect(command).toBeDefined();
    changed.mockClear();
    await user.click(screen.getByRole('button', { name: 'Change route' }));
    expect(screen.getByTestId('path').textContent).toBe('/p/second');
    expect(ctx.commands.get(COMMANDS.newPage)).toBe(command);
    expect(changed).not.toHaveBeenCalled();

    await act(async () => {
      expect(await ctx.commands.execute(COMMANDS.newPage, { source: 'shortcut' })).toBe(true);
    });
    const path = screen.getByTestId('path').textContent ?? '';
    expect(path).toMatch(/^\/p\//);
    expect(path).not.toBe('/p/second');
    expect(ctx.workspace.getPage(path.slice('/p/'.length))).toBeTruthy();
    expect(screen.getByTestId('focus-title').textContent).toBe('true');
    expect(ctx.commands.get(COMMANDS.newPage)).toBe(command);
    expect(changed).not.toHaveBeenCalled();
  } finally {
    view.unmount();
    expect(ctx.commands.has(COMMANDS.newPage)).toBe(false);
    off();
    await app.dispose();
  }
});
