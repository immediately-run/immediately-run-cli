import { spawn } from 'node:child_process';

/**
 * Open `url` in the user's browser, best effort: the caller also prints it. On Windows
 * the URL goes to the shell's URL handler as one argument, so `&` and `%` in a
 * fragment are never read by `cmd`.
 */
export const openInBrowser = (url: string): void => {
  const [cmd, args] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
        : ['xdg-open', [url]];
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.on('error', () => {
      /* no opener: the printed URL still works */
    });
    child.unref();
  } catch {
    /* best effort */
  }
};
