import Link from "next/link";
import type { EventListing } from "@/lib/events/event-listings";

export default function ListedEventHost({ hostDisplayName, hostProfileId }: Pick<EventListing, "hostDisplayName" | "hostProfileId">) {
  if (!hostProfileId) return hostDisplayName ? <p>Hosted by {hostDisplayName}</p> : null;

  return (
    <p>
      {hostDisplayName ? "Hosted by " : null}
      <Link href={`/hosts/${hostProfileId}`} prefetch={false}>{hostDisplayName ?? "Host profile"}</Link>
    </p>
  );
}
