/** A deliberate interruption must unwind through retry/repair and review code
 * without being interpreted as a failed attempt or as verification evidence. */
export class OperatorStop extends Error {
  constructor(readonly mode: 'wrap_up' | 'force_stop' | 'boundary') {
    super(mode === 'wrap_up' ? 'Wrap up now' : mode === 'force_stop' ? 'Force stop immediately' : 'Pause at next boundary');
  }
}

export function checkInterruption(signal?: AbortSignal): void {
  if (signal?.reason instanceof OperatorStop) throw signal.reason;
}
