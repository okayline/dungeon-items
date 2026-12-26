// Stories: chapters number themselves per day, can't be edited, and refuse anything that looks private.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeD1 } from "./helpers.mjs";
import { createHash } from "node:crypto";
import { addStory, storiesCall, listStories, sealStories } from "../src/stories.js";
import { verify } from "../src/registry.js";

test("chapters count up per day, refuse private-looking text, need the key, and read back newest first", async () => {
  const db = fakeD1(), c = (day, body = "Zoey, the Calm Scout, held the hallway.") => addStory(db, { day, server: "versus", map: "l4d_hospital01_apartment", title: "The Apartments", body });
  assert.equal((await c("2026-10-27")).chapter, 1);
  assert.equal((await c("2026-10-27")).chapter, 2);
  assert.equal((await c("2026-10-28")).chapter, 1);
  assert.ok((await c("2026-10-27", "STEAM_0:1:123 did it")).error);
  assert.ok((await c("2026-10-27", "joined from 10.1.2.3")).error);
  assert.ok((await c("27-10-2026")).error);
  assert.throws(() => db.raw.prepare("UPDATE stories SET body = 'x'").run());
  assert.throws(() => db.raw.prepare("DELETE FROM stories").run());
  const post = (key) => new Request("https://x/rpc/stories/add", { method: "POST", headers: { "x-stories-key": key }, body: JSON.stringify([{ day: "2026-10-27", server: "versus", map: "m", title: "t", body: "b" }]) });
  const env = { DB: db, STORIES_KEY: "k".repeat(20) };
  assert.equal(await storiesCall(post("wrong"), env), null);
  assert.equal(await storiesCall(post("k".repeat(20)), { DB: db }), null);
  assert.equal((await (await storiesCall(post("k".repeat(20)), env)).json()).chapter, 3);
  const l = await listStories(db, new URLSearchParams("day=2026-10-27"));
  assert.deepEqual(l.stories.map((s) => s.chapter), [3, 2, 1]);
});

test("the main page of a stories.* address is the stories page; other addresses keep no main page", async () => {
  const { default: worker } = await import("../src/worker.js");
  const env = { DB: fakeD1() };
  const home = await worker.fetch(new Request("https://stories.88x31.app/"), env);
  assert.equal(home.status, 200);
  assert.match(await home.text(), /Stories from the Safe Room/);
  assert.equal((await worker.fetch(new Request("https://dungeon-items.example.dev/"), env)).status, 404);
});

test("every chapter is sealed on the ledger as it is saved, and older ones can be sealed later", async () => {
  const db = fakeD1();
  await addStory(db, { day: "2026-10-27", server: "versus", map: "m", title: "T1", body: "Zoey held the hallway." });
  const rows = db.raw.prepare("SELECT kind, game, player_id, record FROM ledger").all();
  const fp = createHash("sha256").update("T1\nZoey held the hallway.").digest("hex");
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].kind, rows[0].game, rows[0].player_id], ["story", "l4d", 0]);
  assert.equal(rows[0].record, '{"k":"story","game":"l4d","day":"2026-10-27","chapter":1,"server":"versus","map":"m","hash":"' + fp + '"}');
  // a chapter saved before sealing existed: sealed once, then nothing more to do
  db.raw.prepare("INSERT INTO stories (day, chapter, server, map, title, body, created_at) VALUES ('2026-10-27', 2, 'versus', 'm', 'T2', 'Old one.', 1)").run();
  assert.deepEqual(await sealStories(db), { ok: true, sealed: 1 });
  assert.deepEqual(await sealStories(db), { ok: true, sealed: 0 });
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS c FROM ledger WHERE kind = 'story'").get().c, 2);
  assert.equal((await verify(db)).ok, true);
});

test("worldEvents reads the Tank and Witch from today's and yesterday's chapters only, and the mark words show", async () => {
  const { worldEvents } = await import("../src/stories.js");
  const { markWords } = await import("../src/mark-words.js");
  const db = fakeD1(), add = (day, moments) => addStory(db, { day, server: "versus", map: "m", title: "T", body: "Zoey held the hallway.", facts: { moments } });
  const noon = Date.UTC(2026, 9, 28, 22, 0);   // 12:00 Hawaii, Oct 28
  assert.deepEqual(await worldEvents(db, noon), { events: [] });
  await add("2026-10-20", [[1, "Zoey, the Calm Scout", "killed the tank with rifle"]]);
  assert.deepEqual(await worldEvents(db, noon), { events: [] });
  await add("2026-10-27", [[1, "Zoey, the Calm Scout", "killed the witch with shotgun"]]);
  assert.deepEqual(await worldEvents(db, noon), { events: ["witch_fell"] });
  await add("2026-10-28", [[1, "Bill, the Brave Falcon", "killed the tank with rifle"]]);
  assert.deepEqual(await worldEvents(db, noon), { events: ["tank_fell", "witch_fell"] });
  assert.equal(markWords({ kind: "night", value: "tank_fell" }), "was found on the day a Tank fell");
  assert.equal(markWords({ kind: "night", value: "witch_fell" }), "was found on the day a Witch fell");
});

test("pictures: one made elsewhere is saved as given in slot 1 to 3, served back, and the picture-making door is gone", async () => {
  const { uploadPicture, servePicture, storiesCall } = await import("../src/stories.js");
  const db = fakeD1(), store = new Map(), jpg = Uint8Array.from([0xff, 0xd8, 0xff, 9, 9]);
  const PICTURES = { head: async (k) => store.get(k) || null, put: async (k, b, o) => { store.set(k, { body: b, httpMetadata: o.httpMetadata }); }, get: async (k) => store.get(k) || null };
  const id = (await addStory(db, { day: "2026-10-27", server: "versus", map: "m", title: "t", body: "b" })).id, env = { DB: db, PICTURES, STORIES_KEY: "k".repeat(20) };
  assert.equal((await uploadPicture(env, new URLSearchParams(`id=${id}&slot=2`), jpg)).ok, true);
  assert.equal(store.get(`story-${id}/2`).httpMetadata.contentType, "image/jpeg");
  assert.equal((await servePicture(env, `/api/stories/picture/${id}/2`)).headers.get("content-type"), "image/jpeg");
  assert.equal(await servePicture(env, `/api/stories/picture/${id}/4`), null);
  assert.ok((await uploadPicture(env, new URLSearchParams(`id=${id}&slot=4`), jpg)).error);   // three pictures per chapter, no fourth
  assert.ok((await uploadPicture(env, new URLSearchParams(`id=${id}&slot=2`), Uint8Array.from([1, 2, 3]))).error);
  assert.ok((await uploadPicture(env, new URLSearchParams(`id=999&slot=2`), jpg)).error);
  const post = new Request("https://x/rpc/stories/picture", { method: "POST", headers: { "x-stories-key": "k".repeat(20) }, body: JSON.stringify([{ id, prompts: ["a", "b", "c"] }]) });
  assert.equal(await storiesCall(post, env), null);   // the door that made pictures from prompts no longer exists
});

test("series: a stored number is used, older chapters get their place among the same map's chapters", async () => {
  const db = fakeD1(), add = (map) => addStory(db, { day: "2026-10-27", server: "vintage", map, title: "t", body: "b" });
  await add("l4d_a"); await add("l4d_b"); await add("l4d_a");
  db.raw.prepare("INSERT INTO stories (day, chapter, server, map, title, body, created_at, series) VALUES ('2026-10-27', 4, 'vintage', 'l4d_a', 't', 'b', 9999999999, 7)").run();
  const got = (await listStories(db, new URLSearchParams())).stories.map((s) => [s.map, s.series]);
  assert.deepEqual(got, [["l4d_a", 7], ["l4d_a", 2], ["l4d_b", 1], ["l4d_a", 1]]);   // newest first
});

test("one chapter and one level can be asked for, and their pages are the stories page", async () => {
  const db = fakeD1(), add = (map, day) => addStory(db, { day, server: "versus", map, title: "Tale #1 from X: Y", body: "Zoey held the hallway." });
  await add("l4d_hospital01_apartment", "2026-10-27"); await add("l4d_smalltown04_mainstreet", "2026-10-27"); await add("l4d_hospital01_apartment", "2026-10-28");
  assert.equal((await listStories(db, new URLSearchParams("id=2"))).stories.length, 1);
  assert.equal((await listStories(db, new URLSearchParams("server=versus"))).stories.length, 3);
  assert.deepEqual((await listStories(db, new URLSearchParams("map=l4d_hospital01_apartment"))).stories.map((s) => s.series), [2, 1]);
  const { default: worker } = await import("../src/worker.js");
  for (const p of ["/story/2", "/map/l4d_hospital01_apartment", "/server/versus", "/day/2026-10-27"]) assert.match(await (await worker.fetch(new Request("https://stories.88x31.app" + p), { DB: db })).text(), /Stories from the Safe Room/);
});

test("the feed lists the newest chapters as RSS, each linking to its own page", async () => {
  const { default: worker } = await import("../src/worker.js");
  const db = fakeD1();
  await addStory(db, { day: "2026-10-27", server: "versus", map: "m", title: "Bill & the Rain", body: "Zoey held the <hallway>." });
  await addStory(db, { day: "2026-10-28", server: "classic", map: "m", title: "Second", body: "Louis kept going." });
  const r = await worker.fetch(new Request("https://stories.88x31.app/stories/feed.xml"), { DB: db });
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type"), /rss\+xml/);
  const t = await r.text();
  assert.equal(t.match(/<item>/g).length, 2);
  assert.ok(t.indexOf("<title>Second</title>") < t.indexOf("<title>Bill &amp; the Rain</title>"));
  assert.match(t, /<link>https:\/\/stories\.88x31\.app\/story\/1<\/link>/);
  assert.match(t, /Zoey held the &lt;hallway&gt;\./);
});

test("after=ID gives the newer chapters, the nearest one first", async () => {
  const db = fakeD1();
  for (const id of [1, 2, 3]) db.raw.prepare("INSERT INTO stories (id, day, chapter, server, map, title, body, created_at) VALUES (?, '2026-10-27', ?, 'versus', 'm', 't', 'b', 1)").run(id, id);
  assert.deepEqual((await listStories(db, new URLSearchParams("after=1&limit=1"))).stories.map((s) => s.id), [2]);
  assert.deepEqual((await listStories(db, new URLSearchParams("after=3"))).stories, []);
});

test("robots.txt on a stories.* address keeps Meta's AI crawler out; other addresses have none", async () => {
  const { default: worker } = await import("../src/worker.js");
  const env = { DB: fakeD1() };
  assert.equal(await (await worker.fetch(new Request("https://stories.88x31.app/robots.txt"), env)).text(), "User-agent: meta-externalagent\nDisallow: /\n");
  assert.equal((await worker.fetch(new Request("https://dungeon-items.example.dev/robots.txt"), env)).status, 404);
});
