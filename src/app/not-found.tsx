import Link from "next/link";

export default function NotFound() {
  return (
    <main className="page">
      <h1>This page is unavailable</h1>
      <p>Check the link or return to the Taal homepage.</p>
      <Link className="text-button" href="/">Back to homepage</Link>
    </main>
  );
}
