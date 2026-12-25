import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import SignInForm from "@/app/auth/sign-in-form";
import EventListingCards from "@/app/event-listing-cards";
import { getCurrentSession } from "@/lib/auth/session";
import { isHostProfileId } from "@/lib/events/host-profile-record";
import { HostProfiles } from "@/lib/events/host-profiles";

import PublishAnnouncementForm from "./publish-announcement-form";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Host profile" };

const announcementDate = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" });

export default async function HostProfilePage({ params }: PageProps<"/hosts/[profileId]">) {
  const { profileId } = await params;
  if (!isHostProfileId(profileId)) notFound();

  const session = await getCurrentSession();
  if (!session) {
    return (
      <main className="page">
        <h1>Sign in to view the host profile</h1>
        <SignInForm returnPath={`/hosts/${profileId}`} />
      </main>
    );
  }

  const profile = await new HostProfiles().read(profileId, session);
  if (!profile) notFound();

  return (
    <main className="page discovery-page">
      <header className="discovery-header">
        <h1>{profile.displayName ?? "Host profile"}</h1>
        <Link href="/">Discover events</Link>
      </header>
      <section className="profile-announcements stack" aria-labelledby="profile-announcements-heading">
        <h2 id="profile-announcements-heading">Announcements</h2>
        {profile.canPublishAnnouncement && <PublishAnnouncementForm profileId={profileId} />}
        {profile.announcements.length ? (
          <ol className="profile-announcement-list stack" role="list">
            {profile.announcements.map(({ id, text, publishedAt }) => (
              <li key={id}>
                <time dateTime={publishedAt}>{announcementDate.format(new Date(publishedAt))}</time>
                <p>{text}</p>
              </li>
            ))}
          </ol>
        ) : <p>No announcements yet.</p>}
      </section>
      <section aria-label="Listed events">
        <EventListingCards cards={profile.cards} showHost={false} />
      </section>
    </main>
  );
}
