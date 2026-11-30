// Unset in every deployment: stuck-readers.ts counts get_updates calls at least 30 seconds apart.
// Tests set it to 0 so a reader can be reported without waiting minutes.
interface Env {
  /** Seconds between get_updates calls that count as separate client checks. Default 30. */
  readonly TALKTO_STUCK_READER_SPACING_SECONDS?: string;
}
