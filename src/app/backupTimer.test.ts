import { expect, it, vi } from 'vitest';
import { scheduleBackups } from './backupTimer';

it('waits for idle, caps postponement and stops on teardown', () => {
  vi.useFakeTimers();
  const input = new EventTarget();
  const save = vi.fn();
  const stop = scheduleBackups(input, save);
  try {
    vi.advanceTimersByTime(29_500);
    input.dispatchEvent(new Event('compositionupdate'));
    vi.advanceTimersByTime(1999);
    expect(save).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(save).toHaveBeenCalledTimes(1);
    const typing = setInterval(() => input.dispatchEvent(new Event('input')), 500);
    vi.advanceTimersByTime(660_000 - 31_500);
    expect(save).toHaveBeenCalledTimes(2);
    clearInterval(typing);
    stop();
    vi.advanceTimersByTime(600_000);
    expect(save).toHaveBeenCalledTimes(2);
  } finally {
    stop();
    vi.useRealTimers();
  }
});

it('cancels a backup already waiting for idle when the workspace unmounts', () => {
  vi.useFakeTimers();
  const input = new EventTarget();
  const save = vi.fn();
  const stop = scheduleBackups(input, save);
  try {
    vi.advanceTimersByTime(29_900);
    input.dispatchEvent(new Event('input'));
    vi.advanceTimersByTime(100);
    stop();
    vi.advanceTimersByTime(60_000);
    expect(save).not.toHaveBeenCalled();
  } finally {
    stop();
    vi.useRealTimers();
  }
});
