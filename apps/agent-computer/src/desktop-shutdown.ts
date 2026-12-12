/** Browser.close may close its pipe before Chromium sends a CDP reply. Exit is the acknowledgement. */
export function createDesktopShutdown(
  sendClose: (signal: AbortSignal) => Promise<unknown>,
  exited: () => Promise<boolean>,
  deadline: () => AbortSignal,
) {
  const closing = new AbortController();
  let result: Promise<boolean> | undefined;
  return {
    signal: closing.signal,
    close(): Promise<boolean> {
      if (result) return result;
      const timeout = deadline();
      result = new Promise((resolve) => {
        const finish = (clean: boolean) => {
          timeout.removeEventListener("abort", expired);
          resolve(clean);
        };
        const expired = () => finish(false);
        if (timeout.aborted) return expired();
        timeout.addEventListener("abort", expired, { once: true });
        void exited().then(finish);
        void Promise.resolve().then(() => sendClose(timeout)).catch(() => {
          // The pipe can end before CDP replies. Still wait for the process exit or the deadline.
        });
      });
      closing.abort();
      return result;
    },
  };
}
