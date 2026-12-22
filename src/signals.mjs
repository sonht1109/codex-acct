const STOP_SIGNALS = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 };

// Without a handler, these signals end Node before any cleanup can run.
// Returns a function that restores the default behavior.
export function onStopSignal(handler) {
  const entries = Object.entries(STOP_SIGNALS).map(([name, number]) => [
    name,
    () => handler(name, 128 + number),
  ]);
  for (const [name, listener] of entries) process.on(name, listener);
  return () => {
    for (const [name, listener] of entries) process.off(name, listener);
  };
}
