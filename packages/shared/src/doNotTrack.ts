// MetaMask's Smart Accounts Kit (pinned 2.0.0) sends a usage event (function name, chain id, SDK version, and so the caller's IP and
// the timing of grants and redemptions) to https://mm-sdk-analytics.api.cx.metamask.io/ on its first tracked call, unless analytics
// is disabled: DO_NOT_TRACK / CI in Node, navigator.doNotTrack or window.doNotTrack in a browser (DECISIONS residual risks). It checks
// lazily, at that first call, so turning it off when a process or page starts is enough. No dependencies: the approval window
// imports this file directly.

/** Node: set DO_NOT_TRACK=1 unless the user set DO_NOT_TRACK themselves. Returns the value now in force. */
export function optOutOfSdkAnalyticsNode(env: Record<string, string | undefined> = process.env): string {
  if (env.DO_NOT_TRACK === undefined || env.DO_NOT_TRACK === "") env.DO_NOT_TRACK = "1";
  return env.DO_NOT_TRACK;
}

/** Browser: the kit reads window.doNotTrack (a legacy property most browsers do not define). True if it now reads "1". */
export function optOutOfSdkAnalyticsBrowser(w: any = typeof window !== "undefined" ? window : undefined): boolean {
  if (!w) return false;
  if (w.doNotTrack === "1") return true;
  try { Object.defineProperty(w, "doNotTrack", { value: "1", configurable: true }); } catch { /* a read-only doNotTrack: the browser's own setting decides */ }
  return w.doNotTrack === "1";
}
