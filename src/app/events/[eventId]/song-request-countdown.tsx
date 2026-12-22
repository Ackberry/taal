"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import EventStartTime from "@/app/host/events/event-start-time";

const minuteMs = 60_000;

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
 * At the closing time the page refreshes to show the server's closed state.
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
  const closed = minutes === 0;

  useEffect(() => {
    if (closed) router.refresh();
  }, [closed, router]);

  if (closed) return <p className="invite-meta">Song requests are closed.</p>;
  return (
    <p className="invite-meta song-request-countdown">
      {minutes === null ? "Song requests close" : `Song requests close in ${describe(minutes)}`}
      {" "}at <EventStartTime startAt={closesAt} />.
    </p>
  );
}
