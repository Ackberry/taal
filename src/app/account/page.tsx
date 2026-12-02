import Link from "next/link";
import { redirect } from "next/navigation";
import SignOutButton from "@/app/auth/sign-out-button";
import { getCurrentSession } from "@/lib/auth/session";
import { HostProfiles } from "@/lib/events/host-profiles";
import HostDisplayNameForm from "./host-display-name-form";

export default async function AccountPage() {
  const session = await getCurrentSession();
  if (!session) redirect("/");
  const host = await new HostProfiles().readOwn(session.uid);

  return (
    <main className="page">
      <h1>You’re signed in</h1>
      <p><Link href="/">Discover events</Link></p>
      {host && (
        <>
          <p><Link href="/host/events">Manage your events</Link></p>
          {host.profileId && <p><Link href={`/hosts/${host.profileId}`} prefetch={false}>View your host profile</Link></p>}
          <HostDisplayNameForm initialDisplayName={host.displayName} />
        </>
      )}
      <SignOutButton />
    </main>
  );
}
