// Who is on the PRCA Calendar list.
//
// The list is the Cognito users you add with `aws cognito-idp admin-create-user`
// (plus their group). People who sign in with Google get a second, separate
// Cognito user (username "google_<id>") with no groups, so we look up the
// person you added by email and use that person's groups.
//
// Removing someone = disable or delete the user you added; their Google sign-in
// stops working on the next request.

import { ListUsersCommand, AdminListGroupsForUserCommand } from "@aws-sdk/client-cognito-identity-provider";

// Cognito ListUsers filters are quoted strings; refuse anything that could break out of the quotes.
const SAFE_EMAIL = /^[^\s"\\]{1,254}@[^\s"\\]{1,253}$/;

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
