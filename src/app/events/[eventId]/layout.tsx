import { CanceledRsvpBoundary } from "./canceled-rsvp";

export default function EventLayout({ children }: LayoutProps<"/events/[eventId]">) {
  return <CanceledRsvpBoundary>{children}</CanceledRsvpBoundary>;
}
