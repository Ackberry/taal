import type { EventDetails } from "@/lib/events/event-access";
import { privateDetailFields, privateDetailKeys } from "@/lib/events/event-details-input";

const timeFormat = new Intl.DateTimeFormat("en-US", {
  dateStyle: "long", timeStyle: "short", timeZone: "UTC",
});

/**
 * The event details a confirmed guest may see, as the server returned them. The start time and venue
 * show TBA until the host announces them; other unset fields are left out.
 */
export default function EventDetailsList({ details }: { details: EventDetails }) {
  return (
    <dl>
      <dt>Start time</dt>
      <dd>{details.startAt ? (
        <time dateTime={details.startAt}>
          {timeFormat.format(new Date(details.startAt))} UTC
        </time>
      ) : "TBA"}</dd>
      {privateDetailKeys.map((key) => {
        const value = details[key];
        if (!value && key !== "location") return null;
        return (
          <div key={key}>
            <dt>{key === "lastEntryTime" ? "Last entry time" : privateDetailFields[key].label}</dt>
            <dd>{value ?? "TBA"}</dd>
          </div>
        );
      })}
    </dl>
  );
}
