import Link from "next/link";
import { notFound } from "next/navigation";
import SignInForm from "@/app/auth/sign-in-form";
import EventListingCards from "@/app/event-listing-cards";
import { getCurrentSession } from "@/lib/auth/session";
import { isHostProfileId } from "@/lib/events/host-profile-record";
import { HostProfiles } from "@/lib/events/host-profiles";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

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
      <section aria-label="Listed events">
        <EventListingCards cards={profile.cards} showHost={false} />
      </section>
    </main>
  );
}
