import { useSyncExternalStore } from "react";

const minuteMs = 60_000;
const dayMs = 24 * 60 * minuteMs;
const subscribe = () => () => {};
const browserTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const serverTimeZone = () => "UTC";

export function useBrowserTimeZone() {
  return useSyncExternalStore(subscribe, browserTimeZone, serverTimeZone);
}

export function localDateTimeValue(date: Date) {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * minuteMs);
  return local.toISOString().slice(0, 16);
}

export const ambiguousStartMessage = "This time occurs twice in your time zone when the clocks go back. Choose a different start time.";

export function parseLocalDateTime(value: string) {
  const date = new Date(value);
  const time = date.getTime();
  if (!Number.isFinite(time) || localDateTimeValue(date) !== value) {
    return { status: "invalid" } as const;
  }

  // Date picks the earlier instant in an overlap. Try the offset after the
  // transition and check that it actually gives the same local time.
  const offsetAfter = new Date(time + dayMs).getTimezoneOffset();
  const offsetChange = offsetAfter - date.getTimezoneOffset();
  if (offsetChange > 0 && localDateTimeValue(new Date(time + offsetChange * minuteMs)) === value) {
    return { status: "ambiguous" } as const;
  }

  return { status: "valid", date } as const;
}

export function useLocalDateTimeValue(utc: string | null) {
  return useSyncExternalStore(
    subscribe,
    () => utc ? localDateTimeValue(new Date(utc)) : "",
    () => utc?.slice(0, 16) ?? "",
  );
}
