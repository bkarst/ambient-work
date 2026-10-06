"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";

const QUIET_MS = 250;

/** Re-renders the current view when the server says a visible task changed. */
export function LiveRefresh() {
  const router = useRouter();
  useEffect(() => {
    const source = new EventSource("/api/v1/stream");
    let last = 0;
    let trailing: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => {
      clearTimeout(trailing);
      trailing = undefined;
      last = Date.now();
      router.refresh();
    };
    // The first event refreshes at once; a burst from one busy agent then coalesces into one more.
    source.onmessage = () => {
      if (Date.now() - last >= QUIET_MS) refresh();
      else trailing ??= setTimeout(refresh, QUIET_MS);
    };
    // Browsers stall timers and streams in hidden tabs; catch up the moment the tab is looked at.
    const onVisible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearTimeout(trailing);
      document.removeEventListener("visibilitychange", onVisible);
      source.close();
    };
  }, [router]);
  return null;
}
