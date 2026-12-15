import type { Metadata } from "next";
import { notFound } from "next/navigation";
import SignInForm from "@/app/auth/sign-in-form";
import { getCurrentSession } from "@/lib/auth/session";
import { HostActivation } from "@/lib/events/host-activation";
import AcceptHostInvitation from "./accept-host-invitation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Host invitation | Taal",
  referrer: "no-referrer",
  robots: { index: false, follow: false },
};

export default async function HostInvitationPage({ params }: PageProps<"/host/invite/[segment]">) {
  const { segment } = await params;
  const session = await getCurrentSession();
  if (!await new HostActivation().isAvailable(segment, session)) notFound();

  return (
    <main className="page">
      <h1>Host invitation</h1>
      {session ? <AcceptHostInvitation invite={segment} /> : (
        <>
          <p>Sign in with the Google account that received the invitation.</p>
          <SignInForm returnPath={`/host/invite/${segment}`} googleOnly />
        </>
      )}
    </main>
  );
}
