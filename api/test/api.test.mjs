// Run with: cd api && npm install && npm test
// Uses a fake, in-memory S3 so no AWS account is needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { makeHandler, canEdit, readGroups, parseRules } from "../index.mjs";
import { makePreSignUp, NOT_LISTED } from "../presignup.mjs";

const RULES = '{"admins":["*"],"master-editors":["kind:master","name:upper"],"south-editors":["name:south"],"grammar-editors":["name:grammar"]}';

function fakeS3(initial = {}) {
  const files = new Map(Object.entries(initial).map(([k, v]) => [k, { body: JSON.stringify(v), etag: '"v1"' }]));
  let n = 1;
  const notFound = (name) => Object.assign(new Error(name), { name, $metadata: { httpStatusCode: 404 } });
  return {
    files,
    async send(cmd) {
      const { Key } = cmd.input;
      switch (cmd.constructor.name) {
        case "ListObjectsV2Command":
          return { Contents: [...files.keys()].map((k) => ({ Key: k })), IsTruncated: false };
        case "GetObjectCommand": {
          const f = files.get(Key);
          if (!f) throw notFound("NoSuchKey");
          return { ETag: f.etag, Body: { transformToString: async () => f.body } };
        }
        case "HeadObjectCommand": {
          const f = files.get(Key);
          if (!f) throw notFound("NotFound");
          return { ETag: f.etag };
        }
        case "PutObjectCommand":
          files.set(Key, { body: cmd.input.Body, etag: `"v${++n}"` });
          return { ETag: files.get(Key).etag };
        case "DeleteObjectCommand":
          files.delete(Key);
          return {};
        default:
          throw new Error("unexpected " + cmd.constructor.name);
      }
    },
  };
}

const master = { id: "master-2027-2028", name: "PRCA Master", kind: "master", events: [] };
const upper = { id: "upper-campus-2027-2028", name: "Upper Campus", kind: "campus", masterId: "master-2027-2028", events: [] };
const south = { id: "south-campus-2027-2028", name: "South Campus", kind: "campus", masterId: "master-2027-2028", events: [] };

const ev = (routeKey, { id, body, groups = [], email = "x@prcak12.org", ifMatch } = {}) => ({
  routeKey,
  pathParameters: id ? { id } : undefined,
  body: body === undefined ? undefined : JSON.stringify(body),
  headers: ifMatch ? { "if-match": ifMatch } : {},
  requestContext: { authorizer: { jwt: { claims: { email, "cognito:groups": `[${groups.join(" ")}]` } } } },
});

const setup = () => {
  const s3 = fakeS3({ "master-2027-2028.json": master, "upper-campus-2027-2028.json": upper, "south-campus-2027-2028.json": south });
  return { s3, handler: makeHandler({ s3, bucket: "b", rulesText: RULES }) };
};
const json = (res) => JSON.parse(res.body);

test("groups are read from API Gateway's string and array forms", () => {
  assert.deepEqual(readGroups({ "cognito:groups": "[admins south-editors]" }), ["admins", "south-editors"]);
  assert.deepEqual(readGroups({ "cognito:groups": ["a", "b"] }), ["a", "b"]);
  assert.deepEqual(readGroups({}), []);
});

test("edit rules match the school's four roles", () => {
  const rules = parseRules(RULES);
  assert.equal(canEdit(["master-editors"], master, rules), true);
  assert.equal(canEdit(["master-editors"], upper, rules), true);
  assert.equal(canEdit(["master-editors"], south, rules), false);
  assert.equal(canEdit(["south-editors"], south, rules), true);
  assert.equal(canEdit(["south-editors"], master, rules), false);
  assert.equal(canEdit(["grammar-editors"], south, rules), false);
  assert.equal(canEdit(["admins"], south, rules), true);
  assert.equal(canEdit([], master, rules), false);
});

test("GET /api/me returns email, groups and rules", async () => {
  const { handler } = setup();
  const res = await handler(ev("GET /api/me", { groups: ["south-editors"], email: "s@prcak12.org" }));
  assert.equal(res.statusCode, 200);
  assert.deepEqual(json(res).groups, ["south-editors"]);
  assert.equal(json(res).email, "s@prcak12.org");
});

test("GET /api/calendars returns every calendar with its version tag", async () => {
  const { handler } = setup();
  const cals = json(await handler(ev("GET /api/calendars", { groups: ["south-editors"] }))).calendars;
  assert.equal(cals.length, 3);
  assert.ok(cals.every((c) => c._etag));
});

test("south editor saves South Campus but not the master", async () => {
  const { handler, s3 } = setup();
  const ok = await handler(ev("PUT /api/calendars/{id}", { id: south.id, body: { ...south, events: [{ id: "e1" }] }, groups: ["south-editors"] }));
  assert.equal(ok.statusCode, 200);
  assert.equal(JSON.parse(s3.files.get("south-campus-2027-2028.json").body).events.length, 1);
  const no = await handler(ev("PUT /api/calendars/{id}", { id: master.id, body: master, groups: ["south-editors"] }));
  assert.equal(no.statusCode, 403);
});

test("renaming a calendar can't get around the rules", async () => {
  const { handler } = setup();
  const res = await handler(ev("PUT /api/calendars/{id}", { id: master.id, body: { ...master, name: "South Campus" }, groups: ["south-editors"] }));
  assert.equal(res.statusCode, 403);
});

test("master editor can create next year's master; grammar editor can't", async () => {
  const { handler } = setup();
  const next = { ...master, id: "prca-master-2028-2029", name: "PRCA Master 2028" };
  assert.equal((await handler(ev("PUT /api/calendars/{id}", { id: next.id, body: next, groups: ["master-editors"] }))).statusCode, 200);
  const g = { ...master, id: "x-2029", name: "X" };
  assert.equal((await handler(ev("PUT /api/calendars/{id}", { id: g.id, body: g, groups: ["grammar-editors"] }))).statusCode, 403);
});

test("a stale save is refused with 409 instead of overwriting", async () => {
  const { handler } = setup();
  const first = await handler(ev("PUT /api/calendars/{id}", { id: south.id, body: south, groups: ["south-editors"], ifMatch: '"v1"' }));
  assert.equal(first.statusCode, 200);
  const stale = await handler(ev("PUT /api/calendars/{id}", { id: south.id, body: south, groups: ["south-editors"], ifMatch: '"v1"' }));
  assert.equal(stale.statusCode, 409);
});

test("bad input is rejected with a clear message", async () => {
  const { handler } = setup();
  assert.equal((await handler(ev("PUT /api/calendars/{id}", { id: "Bad ID!", body: master, groups: ["admins"] }))).statusCode, 400);
  assert.equal((await handler(ev("PUT /api/calendars/{id}", { id: master.id, body: { ...master, id: "other" }, groups: ["admins"] }))).statusCode, 400);
  assert.equal((await handler(ev("PUT /api/calendars/{id}", { id: "c1", body: { id: "c1", name: "C", kind: "campus", events: [] }, groups: ["admins"] }))).statusCode, 400);
  const raw = { ...ev("PUT /api/calendars/{id}", { id: master.id, groups: ["admins"] }), body: "{not json" };
  assert.equal((await handler(raw)).statusCode, 400);
});

test("delete follows the same rules", async () => {
  const { handler, s3 } = setup();
  assert.equal((await handler(ev("DELETE /api/calendars/{id}", { id: master.id, groups: ["grammar-editors"] }))).statusCode, 403);
  assert.equal((await handler(ev("DELETE /api/calendars/{id}", { id: south.id, groups: ["south-editors"] }))).statusCode, 200);
  assert.equal(s3.files.has("south-campus-2027-2028.json"), false);
  assert.equal((await handler(ev("DELETE /api/calendars/{id}", { id: "missing", groups: ["admins"] }))).statusCode, 404);
});

test("unknown routes are 404", async () => {
  const { handler } = setup();
  assert.equal((await handler(ev("GET /api/nope", { groups: ["admins"] }))).statusCode, 404);
});

// ---------- Google sign-in ----------
// A fake Cognito with the users you added (and one Google-created user, which never counts).
function fakeCognito() {
  const users = [
    { Username: "u-kathy", Enabled: true, UserStatus: "CONFIRMED", email: "kathy@prcak12.org", groups: ["admins"] },
    { Username: "u-sam", Enabled: false, UserStatus: "CONFIRMED", email: "sam@prcak12.org", groups: ["admins"] },
    { Username: "google_123", Enabled: true, UserStatus: "EXTERNAL_PROVIDER", email: "pat@prcak12.org", groups: [] },
  ];
  const calls = [];
  return {
    calls,
    async send(cmd) {
      calls.push(cmd.constructor.name);
      if (cmd.constructor.name === "ListUsersCommand") {
        const email = /email = "(.*)"/.exec(cmd.input.Filter)[1];
        return { Users: users.filter((u) => u.email === email) };
      }
      if (cmd.constructor.name === "AdminListGroupsForUserCommand") {
        return { Groups: users.find((u) => u.Username === cmd.input.Username).groups.map((GroupName) => ({ GroupName })) };
      }
      throw new Error("unexpected " + cmd.constructor.name);
    },
  };
}
const googleSetup = () => {
  const s3 = fakeS3({ "south-campus-2027-2028.json": south });
  const cognito = fakeCognito();
  return { cognito, handler: makeHandler({ s3, cognito, bucket: "b", rulesText: RULES, userPoolId: "pool" }) };
};

test("a Google sign-in gets the groups of the person you added with that email", async () => {
  const { handler, cognito } = googleSetup();
  const me = json(await handler(ev("GET /api/me", { email: "Kathy@prcak12.org".toLowerCase() })));
  assert.deepEqual(me.groups, ["admins"]);
  await handler(ev("GET /api/calendars", { email: "kathy@prcak12.org" }));
  assert.equal(cognito.calls.length, 2, "second request uses the cached groups");
});

test("any school Google account can edit; outside accounts are refused everywhere", async () => {
  const { handler } = googleSetup();
  const me = json(await handler(ev("GET /api/me", { email: "pat@prcak12.org" })));
  assert.deepEqual(me.groups, ["admins"]);
  const put = await handler(ev("PUT /api/calendars/{id}", { id: "south-campus-2027-2028", email: "pat@prcak12.org", body: south }));
  assert.notEqual(put.statusCode, 403, "school account can save");
  for (const email of ["nobody@gmail.com", "x@prcak12.org.evil.com", "x@notprcak12.org"]) {
    assert.equal((await handler(ev("GET /api/calendars", { email }))).statusCode, 403, email);
    assert.equal((await handler(ev("GET /api/me", { email }))).statusCode, 403, email);
  }
});

test("an email with quotes can't change the Cognito lookup", async () => {
  const { handler, cognito } = googleSetup();
  const res = await handler(ev("GET /api/me", { email: 'x" or email ^= "' }));
  assert.equal(res.statusCode, 403);
  assert.equal(cognito.calls.length, 0);
});

test("pre sign-up lets listed Google accounts through and turns others away", async () => {
  const preSignUp = makePreSignUp({ cognito: fakeCognito() });
  const google = (email, verified = "true") => ({
    triggerSource: "PreSignUp_ExternalProvider", userPoolId: "pool",
    request: { userAttributes: { email, email_verified: verified } }, response: {},
  });
  const ok = google("kathy@prcak12.org");
  assert.equal(await preSignUp(ok), ok);
  const school = google("pat@prcak12.org");
  assert.equal(await preSignUp(school), school, "any school account");
  await assert.rejects(preSignUp(google("nobody@gmail.com")), { message: NOT_LISTED });
  await assert.rejects(preSignUp(google("x@prcak12.org.evil.com")), { message: NOT_LISTED });
  await assert.rejects(preSignUp(google("pat@prcak12.org", "false")), { message: NOT_LISTED });
  const admin = { triggerSource: "PreSignUp_AdminCreateUser", request: { userAttributes: {} } };
  assert.equal(await preSignUp(admin), admin);
});

test("Google sign-ins in Cognito's automatic _Google group still get their real groups", async () => {
  const { handler } = googleSetup();
  const me = json(await handler(ev("GET /api/me", { email: "kathy@prcak12.org", groups: ["us-west-2_qkSAXNmDV_Google"] })));
  assert.deepEqual(me.groups, ["admins"]);
  const res = await handler(ev("GET /api/me", { email: "nobody@gmail.com", groups: ["us-west-2_qkSAXNmDV_Google"] }));
  assert.equal(res.statusCode, 403, "the automatic group alone gives no access");
});
