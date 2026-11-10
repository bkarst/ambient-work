// Sign-in is not built (spec, Remaining work step 11): with the development sign-in, whoever opens the
// dashboard may view as anyone in the org. While it is on, every page says so, quietly on this
// machine and as a warning when the page was reached by any other address.
import { headers } from "next/headers";
import { devAuthEnabled, isLoopbackHost } from "@/lib/viewer";

export async function DevSignInNotice({ framed = false }: { framed?: boolean }) {
  if (!devAuthEnabled()) return null;
  const host = (await headers()).get("host");
  const shape = framed ? "rounded-md border border-line px-3 py-2" : "border-b border-line px-6 py-1.5";
  if (isLoopbackHost(host)) {
    return (
      <p role="note" className={`${shape} text-meta text-muted`}>
        Pre-release, with development sign-in: anyone who can open this dashboard can view as anyone in the org. Keep it reachable from this machine only.
      </p>
    );
  }
  return (
    <p role="alert" className={`${shape} bg-attn-bg text-meta text-attn`}>
      This dashboard was opened at {host ?? "an unknown address"}. It has no sign-in yet, so anyone who can reach it can view as anyone in the org, prompts and code
      included. Keep it reachable from this machine only.
    </p>
  );
}
