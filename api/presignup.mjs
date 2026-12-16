// Cognito "pre sign-up" check (runs before Cognito creates a user).
//
// Google sign-in would otherwise let any Google account create a user in the
// pool. This lets it through for verified school (@prcak12.org) accounts, or an
// email you added with admin-create-user. Everyone else is turned away before an
// account is made.

import { CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";
import { findListedUser, isSchoolEmail, SCHOOL_DOMAIN } from "./users.mjs";

export const NOT_LISTED = `Only @${SCHOOL_DOMAIN} Google accounts can use the PRCA Calendar.`;

export function makePreSignUp({ cognito = new CognitoIdentityProviderClient({}) } = {}) {
  return async function preSignUp(event) {
    // Accounts you create yourself (admin-create-user) need no check.
    if (event.triggerSource !== "PreSignUp_ExternalProvider") return event;

    const email = event.request?.userAttributes?.email;
    const verified = String(event.request?.userAttributes?.email_verified ?? "true") !== "false";
    const listed = verified && (isSchoolEmail(email) || (await findListedUser(cognito, event.userPoolId, email)));
    console.log(JSON.stringify({ action: "google-sign-up", email, allowed: Boolean(listed) }));
    if (!listed) throw new Error(NOT_LISTED);
    return event;
  };
}

export const handler = makePreSignUp();
