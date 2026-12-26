import Link from "next/link";
import SignInForm from "@/app/auth/sign-in-form";
import EventListingCards from "@/app/event-listing-cards";
import { parseReturnPath } from "@/lib/auth/return-path";
import { getCurrentSession } from "@/lib/auth/session";
import { readEventListingCards } from "@/lib/events/event-listings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export default async function HomePage({ searchParams }: PageProps<"/">) {
  const session = await getCurrentSession();
  if (!session) {
    const { returnTo } = await searchParams;
    const returnPath = parseReturnPath(Array.isArray(returnTo) ? returnTo[0] : returnTo);
    return (
      <main className="page">
        <h1>Sign in to Taal</h1>
        <p>New here? Continue with Google or your U.S. phone number to create an account.</p>
        <SignInForm returnPath={returnPath} />
      </main>
    );
  }

  const cards = await readEventListingCards(session);
  return (
    <main className="page discovery-page">
      <header className="discovery-header">
        <h1>Discover events</h1>
        <Link href="/account">Your account</Link>
      </header>
      <EventListingCards cards={cards} />
    </main>
  );
}
