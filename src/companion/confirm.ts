/*
 * Confirmation on a surface the companion controls (LOCAL_COMPANION_SPEC §4.2): the
 * terminal that started it. A stage cannot answer this prompt, so it is the place for
 * the human decision behind a consequential effect. The effect is printed as JSON
 * with control and bidi characters escaped, and the user types the action's name.
 */
import { createInterface } from 'node:readline/promises';
import type { Readable, Writable } from 'node:stream';

const UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g;

export interface ConfirmInTerminalOptions {
  /** How long the prompt waits before declining. */
  timeoutMs?: number;
  input?: Readable & { isTTY?: boolean };
  output?: Writable & { isTTY?: boolean };
}

/** Resolves true only when the user types `action` exactly; false on Enter, timeout, abort or no TTY. */
export const confirmInTerminal = async (
  action: string,
  effect: unknown,
  signal: AbortSignal,
  { timeoutMs = 60_000, input = process.stdin, output = process.stdout }: ConfirmInTerminalOptions = {},
): Promise<boolean> => {
  if (!input.isTTY || !output.isTTY || signal.aborted) return false;
  const details = (JSON.stringify(effect, null, 2) ?? 'null').replace(
    UNSAFE,
    (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'),
  );
  const prompt = createInterface({ input, output });
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), timeoutMs);
  const forward = () => stop.abort();
  signal.addEventListener('abort', forward, { once: true });
  try {
    output.write(`\nEffect awaiting approval:\n${details}\n`);
    const answer = await prompt.question(`Type ${action} to approve, or press Enter to decline: `, {
      signal: stop.signal,
    });
    return answer === action;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', forward);
    prompt.close();
  }
};
