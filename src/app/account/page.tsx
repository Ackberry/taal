import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import ContactEmailForm from "@/app/auth/contact-email-form";
import SignOutButton from "@/app/auth/sign-out-button";
import { GuestContacts } from "@/lib/auth/guest-contacts";
import { getCurrentSession } from "@/lib/auth/session";
import { HostEvents } from "@/lib/events/host-events";
import { isProjectOwner } from "@/lib/events/host-invitations";
import { HostProfiles } from "@/lib/events/host-profiles";
import HideEventButton from "./hide-event-button";
import HostDisplayNameForm from "./host-display-name-form";

export const metadata: Metadata = { title: "Account" };

export default async function AccountPage() {
  const session = await getCurrentSession();
  if (!session) redirect("/");
  const signedInByPhone = session.signInProvider === "phone";
  const [host, contactEmail] = await Promise.all([
    new HostProfiles().readOwn(session.uid),
    signedInByPhone ? new GuestContacts().readEmail(session.uid) : null,
  ]);
  const listedEvents = host ? [] : await new HostEvents().listOwnedDiscoverableEvents(session.uid);

  return (
    <main className="page">
      <h1>You’re signed in</h1>
      <p><Link href="/">Discover events</Link></p>
      {isProjectOwner(session.uid) && <p><Link href="/host/invitations" prefetch={false}>Invite hosts</Link></p>}
      {host && (
        <>
          <p><Link href="/host/events">Manage your events</Link></p>
          {host.profileId && <p><Link href={`/hosts/${host.profileId}`} prefetch={false}>View your host profile</Link></p>}
          <HostDisplayNameForm initialDisplayName={host.displayName} />
        </>
      )}
      {listedEvents.length > 0 && (
        <section aria-labelledby="listed-events-title">
          <h2 id="listed-events-title">Your listed events</h2>
          <ul className="stack invite-list">
            {listedEvents.map(({ eventId, name }) => (
              <li className="stack invite-panel" key={eventId}>
                <h3>{name}</h3>
                <HideEventButton eventId={eventId} name={name} />
              </li>
            ))}
          </ul>
        </section>
      )}
      {signedInByPhone && <ContactEmailForm initialContactEmail={contactEmail} />}
      <SignOutButton />
    </main>
  );
}
