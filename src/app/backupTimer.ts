// wait for a pause in typing, but don't starve backups during a long editing session
export function scheduleBackups(input: EventTarget, save: () => void): () => void {
  let lastInput = -Infinity;
  let pending: ReturnType<typeof setTimeout> | undefined;
  const typing = () => {
    lastInput = Date.now();
  };
  const due = () => {
    const deadline = Date.now() + 60_000;
    const run = () => {
      const wait = Math.min(deadline, lastInput + 2000) - Date.now();
      if (wait > 0) pending = setTimeout(run, wait);
      else save();
    };
    run();
  };
  const events = ['input', 'compositionupdate', 'keydown'];
  for (const event of events) input.addEventListener(event, typing, true);
  const first = setTimeout(due, 30_000);
  const timer = setInterval(due, 10 * 60_000);
  return () => {
    for (const event of events) input.removeEventListener(event, typing, true);
    clearTimeout(pending);
    clearTimeout(first);
    clearInterval(timer);
  };
}
