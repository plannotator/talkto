import { trackCancellation } from "./cancelled-requests.js";

/**
 * Whether this browser was signed in when TalkTo last checked. public/theme.js copies it onto
 * <html data-account> before the first paint, so public pages show "Sign in" or "Dashboard"
 * without switching labels when the live session check returns. The check still decides.
 */
export type AccountState = "signed-in" | "signed-out";

export const rememberAccount = (state: AccountState) => {
  document.documentElement.dataset.account = state;
  try {
    localStorage.setItem("talkto-account", state);
  } catch {
    /* Browser storage can be unavailable. */
  }
};

/**
 * Check the session now and each time the page is shown or focused again, and pass on each answer:
 * 200 is signed in, 401 signed out, anything else leaves the remembered state. The latest check
 * wins: a new one aborts any check still waiting, so an older answer never arrives. Returns the
 * cleanup, which aborts a waiting check and stops listening.
 */
export function watchAccount(page: EventTarget, answer: (state: AccountState) => void) {
  let waiting: AbortController | undefined;
  const check = async () => {
    waiting?.abort();
    const controller = new AbortController();
    waiting = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
    trackCancellation(signal);
    try {
      // Only the authentication result is needed; keep dashboard dependencies off public pages.
      const response = await fetch("/v1/me", {
        credentials: "same-origin",
        cache: "no-store",
        signal,
      });
      // The status is the answer. Release the body, and once answered leave nothing to abort.
      void response.body?.cancel().catch(() => undefined);
      if (controller.signal.aborted) return;
      waiting = undefined;
      if (response.status === 200 || response.status === 401)
        answer(response.status === 200 ? "signed-in" : "signed-out");
    } catch {
      // An unavailable session check still leaves a working entry through the dashboard gate.
    }
  };
  const refresh = () => void check();
  refresh();
  page.addEventListener("focus", refresh);
  page.addEventListener("pageshow", refresh);
  return () => {
    waiting?.abort();
    page.removeEventListener("focus", refresh);
    page.removeEventListener("pageshow", refresh);
  };
}
