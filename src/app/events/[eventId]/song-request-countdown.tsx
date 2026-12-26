"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import EventStartTime from "@/app/host/events/event-start-time";

const minuteMs = 60_000;
const firstRecheckMs = 2_000;

function remainingMinutes(closesAt: number) {
  return Math.max(0, Math.ceil((closesAt - Date.now()) / minuteMs));
}

function describe(minutes: number) {
  const days = Math.floor(minutes / 1_440);
  const hours = Math.floor((minutes % 1_440) / 60);
  const mins = minutes % 60;
  const part = (count: number, unit: string) => `${count} ${unit}${count === 1 ? "" : "s"}`;
  if (days) return hours ? `${part(days, "day")}, ${part(hours, "hour")}` : part(days, "day");
  if (hours) return mins ? `${part(hours, "hour")}, ${part(mins, "minute")}` : part(hours, "hour");
  return part(mins, "minute");
}

/**
 * Shows how long confirmed guests have left to request songs. The text changes about once a minute and
 * sits outside any live region, so screen readers read it when guests reach it rather than on each tick.
 * At the closing time the page refreshes until the server reports the close, since this device's clock
 * can run ahead of the server's.
 */
export default function SongRequestCountdown({ closesAt }: { closesAt: string }) {
  const router = useRouter();
  const closesAtMs = Date.parse(closesAt);
  const subscribe = useCallback((update: () => void) => {
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      update();
      const left = closesAtMs - Date.now();
      if (left <= 0) return;
      // Wake at the next whole-minute boundary before the close, so the count changes on time.
      timer = setTimeout(tick, Math.min(left % minuteMs || minuteMs, 2_147_483_647));
    };
    tick();
    return () => clearTimeout(timer);
  }, [closesAtMs]);
  const minutes = useSyncExternalStore(subscribe, () => remainingMinutes(closesAtMs), () => null);
  const due = minutes === 0;

  useEffect(() => {
    if (!due) return;
    let timer: ReturnType<typeof setTimeout>;
    let wait = firstRecheckMs;
    const recheck = () => {
      // Skip router.refresh() while offline so Next.js doesn't replace the event page with the browser error page.
      if (navigator.onLine) router.refresh();
      timer = setTimeout(recheck, wait);
      wait = Math.min(wait * 2, minuteMs);
    };
    const onOnline = () => {
      clearTimeout(timer);
      wait = firstRecheckMs;
      recheck();
    };
    window.addEventListener("online", onOnline);
    recheck();
    return () => {
      window.removeEventListener("online", onOnline);
      clearTimeout(timer);
    };
  }, [due, router]);

  if (due) return <p className="invite-meta">Checking whether song requests have closed…</p>;
  return (
    <p className="invite-meta song-request-countdown">
      {minutes === null ? "Song requests close" : `Song requests close in ${describe(minutes)}`}
      {" "}at <EventStartTime startAt={closesAt} />.
    </p>
  );
}
