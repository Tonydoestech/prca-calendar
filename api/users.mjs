// Who is on the PRCA Calendar list.
//
// The list is the Cognito users you add with `aws cognito-idp admin-create-user`
// (plus their group). People who sign in with Google get a second, separate
// Cognito user (username "google_<id>") with no groups, so we look up the
// person you added by email and use that person's groups.
//
// Any verified @prcak12.org Google account also gets in (see isSchoolEmail), so
// removing someone from the school's Google Workspace is what locks them out.

import { ListUsersCommand, AdminListGroupsForUserCommand } from "@aws-sdk/client-cognito-identity-provider";

// Cognito ListUsers filters are quoted strings; refuse anything that could break out of the quotes.
const SAFE_EMAIL = /^[^\s"\\]{1,254}@[^\s"\\]{1,253}$/;

// Anyone signing in with a verified Google account on the school's domain can use
// (and edit) the calendar, whether or not you added them.
export const SCHOOL_DOMAIN = (process.env.SCHOOL_DOMAIN || "prcak12.org").toLowerCase();
export function isSchoolEmail(email) {
  const clean = String(email || "").trim().toLowerCase();
  return SAFE_EMAIL.test(clean) && clean.endsWith("@" + SCHOOL_DOMAIN);
}

// The enabled user you added for this email (not a Google-created one), or null.
export async function findListedUser(cognito, userPoolId, email) {
  const clean = String(email || "").trim().toLowerCase();
  if (!SAFE_EMAIL.test(clean)) return null;
  const res = await cognito.send(new ListUsersCommand({ UserPoolId: userPoolId, Filter: `email = "${clean}"`, Limit: 10 }));
  return (res.Users || []).find((u) => u.Enabled !== false && u.UserStatus !== "EXTERNAL_PROVIDER") || null;
}

// Groups of the listed user for this email ([] if they aren't listed).
export async function listedGroups(cognito, userPoolId, email) {
  const user = await findListedUser(cognito, userPoolId, email);
  if (!user) return [];
  const res = await cognito.send(new AdminListGroupsForUserCommand({ UserPoolId: userPoolId, Username: user.Username }));
  return (res.Groups || []).map((g) => g.GroupName);
}
