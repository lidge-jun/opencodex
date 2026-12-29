import type { OpenUrlResult } from "./open-url";

/** The one sentence a terminal login says when nothing opened. */
export const BROWSER_LAUNCH_FAILED_NOTICE =
  "⚠️  No browser could be opened here — open the URL above yourself.";

// The OAuth controller does not await `onAuth`, so a CLI login cannot simply await the launcher
// there: the flow continues, and on a callback-server provider the very next thing it does is draw a
// readline prompt.
export interface BrowserLaunchReport {
  /** Adopt a launch already in flight. Its failure is reported once, when it settles. */
  track(launch: Promise<OpenUrlResult>): void;
  settled(): Promise<void>;
}

export function createBrowserLaunchReport(
  warn: (message: string) => void = message => { console.warn(message); },
): BrowserLaunchReport {
  let pending: Promise<void> = Promise.resolve();
  return {
    track(launch) {
      pending = pending
        .then(() => launch)
        .then(
          result => {
            if (result.status !== "started") warn(`\n${BROWSER_LAUNCH_FAILED_NOTICE}`);
          },
          // openUrl is documented never to reject, and a launcher that did would mean the same
          // thing as one that failed. Swallowing it here is not politeness: this chain is what
          // `settled()` hands to a prompt, so a rejection would propagate out of a login that
          // is still perfectly able to continue, and would go unhandled in the polling flows
          // that do not reach that await until minutes later.
          () => { warn(`\n${BROWSER_LAUNCH_FAILED_NOTICE}`); },
        );
    },
    settled: () => pending,
  };
}
