import { useEffect } from "react";

/**
 * Keep the screen on while the page is in view. A phone that locks itself
 * stops sending its location, and the other person sees "last seen".
 */
export function useScreenOn(wanted: boolean): void {
  useEffect(() => {
    // Compatibility: not in every in-app browser, nor in iOS before 16.4.
    if (!wanted || !("wakeLock" in navigator)) return;
    let done = false;
    let held: WakeLockSentinel | null = null;
    const hold = async () => {
      if (document.visibilityState !== "visible") return;
      if (held !== null && !held.released) return;
      try {
        const lock = await navigator.wakeLock.request("screen");
        if (done) await lock.release();
        else held = lock;
      } catch {
        // Refused, on a low battery for one. The session goes on without it.
      }
    };
    void hold();
    // The browser lets go of it whenever the page is hidden.
    document.addEventListener("visibilitychange", hold);
    return () => {
      done = true;
      document.removeEventListener("visibilitychange", hold);
      void held?.release();
    };
  }, [wanted]);
}
