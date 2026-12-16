// PRCA calendar API (AWS Lambda, Node.js 22).
//
// Routes (API Gateway has already checked the Cognito sign-in token before this runs):
//   GET    /api/me               who is signed in, their groups, and the edit rules
//   GET    /api/calendars        every saved calendar (there are only a handful)
//   PUT    /api/calendars/{id}   save one calendar (only if the editor's group allows it)
//   DELETE /api/calendars/{id}   delete one calendar (same check)
//
// Each calendar is one JSON file in the data bucket: <id>.json
//
// Only people on the list can use any route: the token must carry a group, or
// (for Google sign-in) the email must belong to a user you added. See users.mjs.

import {
  S3Client, ListObjectsV2Command, GetObjectCommand, PutObjectCommand,
  DeleteObjectCommand, HeadObjectCommand,
} from "@aws-sdk/client-s3";
import { CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";
import { listedGroups, isSchoolEmail } from "./users.mjs";

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,79}$/;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_EVENTS = 1000;

// ---------- permission rules ----------

// EDIT_RULES looks like {"admins":["*"],"south-editors":["name:south"], ...}
export function parseRules(text) {
  try {
    const rules = JSON.parse(text || "{}");
    return rules && typeof rules === "object" ? rules : {};
  } catch {
    return {};
  }
}

// API Gateway passes cognito:groups either as an array or as a string like "[admins south-editors]".
export function readGroups(claims) {
  const raw = claims?.["cognito:groups"];
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw === "string") return raw.replace(/^\[|\]$/g, "").split(/[\s,]+/).filter(Boolean);
  return [];
}

// True when any of the user's groups has a rule matching this calendar.
export function canEdit(groups, calendar, rules) {
  if (!calendar) return false;
  const name = String(calendar.name || "").toLowerCase();
  return groups.some((group) =>
    (rules[group] || []).some((rule) => {
      if (rule === "*") return true;
      if (rule.startsWith("kind:")) return calendar.kind === rule.slice(5);
      if (rule.startsWith("name:")) return name.includes(rule.slice(5).toLowerCase());
      return false;
    }),
  );
}

// ---------- request helpers ----------

const reply = (statusCode, body) => ({
  statusCode,
  headers: { "content-type": "application/json", "cache-control": "no-store" },
  body: JSON.stringify(body),
});

function readBody(event) {
  if (!event.body) return null;
  const text = event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body;
  if (Buffer.byteLength(text, "utf8") > MAX_BODY_BYTES) throw new HttpError(413, "That calendar is too large to save.");
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "The calendar data isn't valid JSON.");
  }
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Basic shape check so a broken page can't save something the calendar can't load.
function checkCalendar(cal, id) {
  if (!cal || typeof cal !== "object") throw new HttpError(400, "Missing calendar data.");
  if (cal.id !== id) throw new HttpError(400, "The calendar id in the address and the data don't match.");
  if (cal.kind !== "master" && cal.kind !== "campus") throw new HttpError(400, "A calendar must be a master or a campus calendar.");
  if (typeof cal.name !== "string" || !cal.name.trim() || cal.name.length > 100) throw new HttpError(400, "A calendar needs a name (up to 100 characters).");
  if (!Array.isArray(cal.events) || cal.events.length > MAX_EVENTS) throw new HttpError(400, `A calendar can have up to ${MAX_EVENTS} events.`);
  if (cal.kind === "campus" && (typeof cal.masterId !== "string" || !ID_PATTERN.test(cal.masterId))) {
    throw new HttpError(400, "A campus calendar must name its master calendar.");
  }
}

// ---------- the handler ----------

export function makeHandler({
  s3 = new S3Client({}),
  cognito = new CognitoIdentityProviderClient({}),
  bucket = process.env.DATA_BUCKET,
  rulesText = process.env.EDIT_RULES,
  userPoolId = process.env.USER_POOL_ID,
} = {}) {
  const rules = parseRules(rulesText);

  // Google sign-ins carry no groups, so look up the person you added (cached
  // for a minute so a burst of saves doesn't call Cognito every time).
  const groupCache = new Map();
  async function groupsFor(claims, email) {
    // Only calendar groups count. Cognito also puts Google sign-ins in its own automatic
    // group ("<pool id>_Google"), which must not stop the lookup below.
    const fromToken = readGroups(claims).filter((g) => rules[g]);
    if (fromToken.length || !userPoolId || String(claims.email_verified) === "false") return fromToken;
    const hit = groupCache.get(email);
    if (hit && hit.until > Date.now()) return hit.groups;
    let groups = await listedGroups(cognito, userPoolId, email);
    // Not added by name, but a school Google account: same rights as admins (edit everything).
    if (!groups.length && isSchoolEmail(email)) groups = ["admins"];
    groupCache.set(email, { groups, until: Date.now() + 60_000 });
    return groups;
  }
  const keyFor = (id) => `${id}.json`;

  async function getCalendar(id) {
    try {
      const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: keyFor(id) }));
      return { calendar: JSON.parse(await res.Body.transformToString()), etag: res.ETag };
    } catch (err) {
      if (err?.name === "NoSuchKey" || err?.$metadata?.httpStatusCode === 404) return null;
      throw err;
    }
  }

  async function currentEtag(id) {
    try {
      const res = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: keyFor(id) }));
      return res.ETag;
    } catch (err) {
      if (err?.name === "NotFound" || err?.$metadata?.httpStatusCode === 404) return null;
      throw err;
    }
  }

  async function listCalendars() {
    const out = [];
    let token;
    do {
      const page = await s3.send(new ListObjectsV2Command({ Bucket: bucket, ContinuationToken: token }));
      for (const obj of page.Contents || []) {
        const m = /^([a-z0-9][a-z0-9-]*)\.json$/.exec(obj.Key);
        if (!m) continue;
        const found = await getCalendar(m[1]);
        if (found) out.push({ ...found.calendar, _etag: found.etag });
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return out;
  }

  return async function handler(event) {
    const claims = event.requestContext?.authorizer?.jwt?.claims || {};
    const email = claims.email || claims["cognito:username"] || "unknown";
    const route = event.routeKey || "";
    const id = event.pathParameters?.id;

    try {
      const groups = await groupsFor(claims, email);
      if (!groups.length) throw new HttpError(403, "This account isn't on the PRCA Calendar list. Ask Antonio to add you.");
      if (route === "GET /api/me") return reply(200, { email, groups, rules });

      if (route === "GET /api/calendars") return reply(200, { calendars: await listCalendars() });

      if (route === "PUT /api/calendars/{id}" || route === "DELETE /api/calendars/{id}") {
        if (!id || !ID_PATTERN.test(id)) throw new HttpError(400, "That calendar id isn't valid.");
        const existing = await getCalendar(id);

        // Someone else saved since this page loaded it? Refuse rather than overwrite their work.
        const baseEtag = event.headers?.["if-match"];
        if (existing && baseEtag && baseEtag !== existing.etag) {
          throw new HttpError(409, `${existing.calendar.name} was changed by someone else. Reload to get their version.`);
        }

        if (route === "DELETE /api/calendars/{id}") {
          if (!existing) throw new HttpError(404, "That calendar doesn't exist.");
          if (!canEdit(groups, existing.calendar, rules)) throw new HttpError(403, `You can't delete ${existing.calendar.name}.`);
          await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: keyFor(id) }));
          console.log(JSON.stringify({ action: "delete", id, by: email }));
          return reply(200, { deleted: id });
        }

        const calendar = readBody(event);
        checkCalendar(calendar, id);
        // Check the calendar as saved AND as it would become, so renaming can't get around the rules.
        if (existing && !canEdit(groups, existing.calendar, rules)) throw new HttpError(403, `You can't edit ${existing.calendar.name}.`);
        if (!canEdit(groups, calendar, rules)) throw new HttpError(403, `You can't save ${calendar.name}.`);

        delete calendar._etag;
        const stored = { ...calendar, updatedBy: email, updatedAt: new Date().toISOString() };
        const put = await s3.send(new PutObjectCommand({
          Bucket: bucket, Key: keyFor(id), Body: JSON.stringify(stored, null, 1),
          ContentType: "application/json",
        }));
        console.log(JSON.stringify({ action: existing ? "update" : "create", id, by: email }));
        // S3 hands back the new version's ETag, so no extra request is needed to look it up.
        return reply(200, { saved: id, etag: put.ETag || (await currentEtag(id)) });
      }

      return reply(404, { message: "Not found." });
    } catch (err) {
      if (err instanceof HttpError) return reply(err.status, { message: err.message });
      console.error(err);
      return reply(500, { message: "Something went wrong saving the calendar. Try again in a moment." });
    }
  };
}

export const handler = makeHandler();
