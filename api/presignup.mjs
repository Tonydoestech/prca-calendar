// Cognito "pre sign-up" check (runs before Cognito creates a user).
//
// Google sign-in would otherwise let any Google account create a user in the
// pool. This only lets it through when that email is already on the list
// (a user you added with admin-create-user). Everyone else is turned away
// before an account is made.

import { CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";
import { findListedUser } from "./users.mjs";

export const NOT_LISTED = "This Google account isn't on the PRCA Calendar list. Ask Antonio to add you.";

export function makePreSignUp({ cognito = new CognitoIdentityProviderClient({}) } = {}) {
  return async function preSignUp(event) {
    // Accounts you create yourself (admin-create-user) need no check.
    if (event.triggerSource !== "PreSignUp_ExternalProvider") return event;

    const email = event.request?.userAttributes?.email;
    const verified = String(event.request?.userAttributes?.email_verified ?? "true") !== "false";
    const listed = verified && (await findListedUser(cognito, event.userPoolId, email));
    console.log(JSON.stringify({ action: "google-sign-up", email, allowed: Boolean(listed) }));
    if (!listed) throw new Error(NOT_LISTED);
    return event;
  };
}

export const handler = makePreSignUp();
