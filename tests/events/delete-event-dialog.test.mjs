import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import process from "node:process";
import test from "node:test";
import { getFirestore } from "firebase-admin/firestore";
import { chromium } from "playwright";
import { getFirebaseAdminApp } from "../../src/lib/firebase/admin.ts";
import { appOrigin, signIn } from "./emulator-session.mjs";

process.env.FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:9099";
process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = "demo-taal";

test("keyboard confirmation preserves playlists by default and keeps removal warnings after refresh", async (t) => {
  const db = getFirestore(getFirebaseAdminApp());
  const owner = await signIn();
  const host = db.collection("hostAccounts").doc(owner.uid);
  const events = ["Acoustic", "Dance", "Jazz"].map(() => db.collection("events").doc(`test-${randomUUID()}`));
  t.after(() => Promise.all([host.delete(), ...events.map((event) => event.delete())]));
  const fields = { ownerUid: owner.uid, startAt: null, listed: false };
  const spotifyPlaylist = { id: "party", name: "Party songs", accountId: "disconnected" };
  await db.batch().create(host, {})
    .create(events[0], { ...fields, name: "Acoustic" })
    .create(events[1], { ...fields, name: "Dance", spotifyPlaylist })
    .create(events[2], { ...fields, name: "Jazz", spotifyPlaylist })
    .commit();

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 320, height: 640 } });
  const [name, value] = owner.cookie.split("=");
  await page.context().addCookies([{ name, value, url: appOrigin }]);
  const requests = [];
  page.on("request", (request) => {
    if (request.method() === "DELETE") requests.push(request.postDataJSON());
  });
  await page.goto(appOrigin + "/host/events", { waitUntil: "networkidle" });

  const dialog = page.getByRole("dialog");
  const checkbox = dialog.getByRole("checkbox", { name: /Party songs/ });
  const trigger = (name) => page.getByRole("button", { name: `Delete event: ${name}` });
  const press = (key) => page.keyboard.press(key);
  async function open(name) {
    await trigger(name).press("Enter");
    await page.getByRole("dialog", { name: `Delete ${name}?` }).waitFor();
    assert.equal(await dialog.locator(":focus").innerText(), "Cancel");
    assert.match(await dialog.innerText(), /close permanently.*Confirmed and waitlisted guests.*emailed/);
    assert.ok(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth));
  }

  await open("Acoustic");
  assert.equal(await dialog.getByRole("checkbox").count(), 0);
  await press("Enter");
  assert.ok(await trigger("Acoustic").and(page.locator(":focus")).isVisible());

  await open("Dance");
  assert.equal(await checkbox.isChecked(), false);
  await press("Shift+Tab");
  await press("Space");
  assert.ok(await checkbox.isChecked());
  await press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.ok(await trigger("Dance").and(page.locator(":focus")).isVisible());
  assert.deepEqual(requests, []);

  await open("Dance");
  assert.equal(await checkbox.isChecked(), false);
  await press("Tab");
  await press("Enter");
  await trigger("Dance").waitFor({ state: "detached" });
  assert.deepEqual(requests, [{ deletePlaylist: false }]);
  assert.ok(await page.locator("#host-event-list-title:focus").isVisible());

  await page.setViewportSize({ width: 1280, height: 800 });
  await open("Jazz");
  await press("Shift+Tab");
  await press("Space");
  await press("Tab");
  await press("Tab");
  await press("Enter");
  await trigger("Jazz").waitFor({ state: "detached" });
  assert.deepEqual(requests[1], { deletePlaylist: true, playlistId: "party" });
  assert.match(await page.locator("section[aria-labelledby='host-event-list-title'] [role=alert]").innerText(),
    /event was deleted.*playlist could not be removed from Spotify/);
  assert.ok(await page.locator("#host-event-list-title:focus").isVisible());
});
