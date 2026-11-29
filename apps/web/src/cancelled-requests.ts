/*
  The reasons TalkTo aborted its own fetches with: a cancelled read, a superseded check, a timeout.
  A fetch wrapper outside this code, such as a browser extension, can derive a promise from an
  aborted fetch and leave it unhandled; the browser then reports this reason as an unhandled
  rejection although TalkTo only stopped waiting. Sentry's beforeSend drops exactly these reasons.
*/
const cancelledRequests = new WeakSet<DOMException>();

const record = (signal: AbortSignal) => {
  const reason: unknown = signal.reason;
  if (reason instanceof DOMException) cancelledRequests.add(reason);
};

/** Remember the reason this fetch signal aborts with, now or whenever it does. */
export const trackCancellation = (signal: AbortSignal) => {
  if (signal.aborted) record(signal);
  else signal.addEventListener("abort", () => record(signal), { once: true });
};

/** Whether this is the abort reason of a request TalkTo cancelled itself. */
export const isCancelledRequest = (reason: DOMException): boolean => cancelledRequests.has(reason);
