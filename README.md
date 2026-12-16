# PRCA Calendar

A private web page for building PRCA's yearly academic calendars: a master calendar
plus a calendar per campus, printed or downloaded as PDFs. Four people sign in;
everyone else gets the PDFs.

Runs on AWS in the school's account. Code lives here; nothing secret is stored in this repo.

## What's in the repo

| Path | What it is |
| --- | --- |
| `template.yaml` | Every AWS resource, with a comment on why it exists (AWS SAM / CloudFormation) |
| `api/index.mjs` | The Lambda function that loads and saves calendars and checks who may edit what |
| `api/test/` | Tests for the permission rules (`cd api && npm install && npm test`) |
| `site/index.html` | The calendar page |
| `data-seed/` | The 2027–2028 calendars, uploaded once |
| `bootstrap/github-oidc.yaml` | The role GitHub Actions uses to deploy (no AWS keys in GitHub) |
| `.github/workflows/deploy.yml` | Deploys the page and Lambda code on every push to `main` |

## How it fits together

```
Editor's browser ──► CloudFront ──► S3 site bucket (page files, private)
      │
      ├── sign in ──► Cognito ──► Google (school accounts; only people on the list)
      │
      └── load/save ──► API Gateway (checks the sign-in token) ──► Lambda ──► S3 data bucket
                                                                     (checks the group)   (versioned, private)
```

## Who can edit what

| Cognito group | Can save | Rule in `EDIT_RULES` |
| --- | --- | --- |
| `admins` | Every calendar | `*` |
| `master-editors` | Master calendars and any calendar named "Upper…" | `kind:master`, `name:upper` |
| `south-editors` | Calendars named "South…" | `name:south` |
| `grammar-editors` | Calendars named "Grammar…" | `name:grammar` |

**Who can get in:** anyone who signs in with an **@prcak12.org** Google account can view and
edit every calendar. Google only offers the sign-in to school accounts (Internal OAuth app), the
pre sign-up check refuses any other email, and the API checks the domain again on every request.
People you add by name (below) can be given a narrower group if ever needed.

 The page greys out editing on
calendars you can't save, and the Lambda refuses the save anyway if someone tries.
To add a campus later, add a group in `template.yaml` and a matching rule in `EDIT_RULES`.

## Cost and security guards

- **API throttle:** 2 requests a second, bursts of 5. Extra requests get HTTP 429 and never reach Lambda.
- **Lambda cap:** at most 2 copies run at once (`LambdaConcurrencyCap`), 5-second timeout.
- **Budget alert:** email at 80% of $5/month, and when AWS forecasts going over.
- **Sign-in required everywhere:** every API route needs a Cognito token and a listed user; no self sign-up. Google sign-in is limited to the school's accounts (Internal OAuth app).
- **Private buckets:** both refuse public access and any non-HTTPS request. Only CloudFront reads the page bucket; only the Lambda touches the data bucket.
- **Least privilege:** the Lambda can only read/write the data bucket; the GitHub role can only upload page files, update the Lambda code and refresh CloudFront.
- **Nothing lost by accident:** the data bucket and user pool are kept if the stack is deleted; every save keeps the previous version for a year.

Expected cost: about $0–1 a month.

## Names and tags

Everything is named `prca-calendar-…` and tagged `Project=prca-calendar`
(plus `Environment`, `Owner`, `ManagedBy`), so it's easy to find and cost:

| Resource | Name |
| --- | --- |
| CloudFormation stacks | `prca-calendar`, `prca-calendar-github-deploy` |
| S3 buckets | `prca-calendar-site-<account id>`, `prca-calendar-data-<account id>` |
| Lambda functions / logs | `prca-calendar-api`, `prca-calendar-presignup` (and `/aws/lambda/…` for each) |
| HTTP API | `prca-calendar-http-api` |
| Cognito | user pool `prca-calendar-users`, app client `prca-calendar-web`, sign-in domain `prca-calendar` |
| CloudFront | comment `prca-calendar`, origin access control `prca-calendar-site-oac` |
| IAM roles | `prca-calendar-CalendarApiFunctionRole-…`, `prca-calendar-github-deploy` |
| Budget | `prca-calendar-monthly` |
| Resource group | `prca-calendar` |

To see everything in one place: **Resource Groups & Tag Editor → Saved resource groups → prca-calendar**.
To see its cost: **Billing → Cost allocation tags → activate `Project`**, then filter Cost Explorer by `Project = prca-calendar` (tags show up in billing about a day after activation).

## Deploy (first time)

Everything runs in the **work** AWS account, region **us-west-2**.

### 1. Your AWS sign-in (once)
1. Root user: turn on MFA; make sure it has no access keys. Don't use it after this.
2. IAM → Users: an admin user for yourself (here `tony`) with MFA, in a group with
   `AdministratorAccess`. Use it, not root, for everything.
3. Install [AWS CLI v2](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html) (2.32+),
   [AWS SAM CLI](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/install-sam-cli.html)
   and Node.js, then (Windows: `winget install Amazon.AWSCLI Amazon.SAM-CLI OpenJS.NodeJS.LTS`):
   ```bash
   aws login --profile prca                    # browser sign-in as tony; region us-west-2
   aws sts get-caller-identity --profile prca  # Arn should end in :user/tony
   ```

### 2. Make the Google sign-in client (once)
In the school's Google Cloud console (signed in as a Workspace admin):
1. Create or pick a project, e.g. `prca-calendar`.
2. **Google Auth Platform → Branding**: app name "PRCA Calendar", support email; **Audience: Internal**
   (only @prcak12.org accounts can use it).
3. **Clients → Create client → Web application**, name "PRCA Calendar":
   - Authorized JavaScript origins: `https://<CognitoDomainPrefix>.auth.us-west-2.amazoncognito.com`
   - Authorized redirect URIs: `https://<CognitoDomainPrefix>.auth.us-west-2.amazoncognito.com/oauth2/idpresponse`
4. Copy the **Client ID** and **Client secret** for the next step. The secret stays out of Git
   (`samconfig.toml` is ignored).

### 3. Create everything
```bash
sam build
sam deploy --guided --profile prca
#  Stack Name: prca-calendar          AWS Region: us-west-2
#  Parameter GoogleClientId / GoogleClientSecret: from step 2
#  Parameter AlertEmail: you@prcak12.org
#  Confirm changes before deploy: Y   Allow SAM CLI IAM role creation: Y
#  Save arguments to configuration file: Y   (next time just: sam deploy --profile prca)
```
SAM shows the change set (everything it will create). Type `y`. CloudFront takes
5–10 minutes. At the end, note the **Outputs**: `SiteUrl`, `UserPoolId`, `DataBucketName`.

If it fails with *"Specified ReservedConcurrentExecutions … decreases account's
UnreservedConcurrentExecution below its minimum"*, your account is new and limited:
run `sam deploy --profile prca --parameter-overrides LambdaConcurrencyCap=0`. The API
throttle still protects you. You can ask AWS Support to raise the account limit later.

Confirm the budget email AWS sends you.

### 4. Load the calendars
```bash
aws s3 cp data-seed/ s3://<DataBucketName>/ --recursive --profile prca
```

### 5. Add the people
Repeat for each person, with their group (`admins`, `master-editors`, `south-editors`, `grammar-editors`).
`--message-action SUPPRESS` skips the temporary-password email, since they sign in with Google:
```bash
POOL=<UserPoolId>
EMAIL=someone@prcak12.org
aws cognito-idp admin-create-user --user-pool-id $POOL --username $EMAIL \
  --user-attributes Name=email,Value=$EMAIL Name=email_verified,Value=true \
  --message-action SUPPRESS --profile prca
aws cognito-idp admin-add-user-to-group --user-pool-id $POOL --username $EMAIL \
  --group-name south-editors --profile prca
```
They open the site and click **Sign in with Google**.

### 6. Let GitHub deploy
```bash
aws cloudformation deploy --template-file bootstrap/github-oidc.yaml \
  --stack-name prca-calendar-github-deploy --capabilities CAPABILITY_NAMED_IAM --profile prca
aws cloudformation describe-stacks --stack-name prca-calendar-github-deploy \
  --query "Stacks[0].Outputs[0].OutputValue" --output text --profile prca
```
Copy the role ARN it prints into this repo: **Settings → Secrets and variables → Actions →
Variables → New repository variable**, name `AWS_DEPLOY_ROLE_ARN`.
(If the account already has a GitHub OIDC provider from another project, add
`--parameter-overrides CreateOidcProvider=false`.)

Then **Actions → Deploy → Run workflow** (or push to `main`). The workflow tests the
API rules, uploads the page with the right `config.js`, updates the Lambda and refreshes
CloudFront. Open `SiteUrl` and sign in.

## Everyday

| Task | How |
| --- | --- |
| Change the page or API | Commit and push to `main`; the workflow deploys in about a minute |
| Change AWS resources | Edit `template.yaml`, then `sam build && sam deploy --profile prca` and read the change set |
| Undo a bad save | S3 → data bucket → the calendar's file → **Versions** → restore the earlier one |
| Remove someone | `aws cognito-idp admin-disable-user --user-pool-id $POOL --username $EMAIL --profile prca` (their Google sign-in stops working within a minute) |
| See API errors | CloudWatch → Log groups → `/aws/lambda/prca-calendar-api` |
| Remove everything | `sam delete --stack-name prca-calendar --profile prca` (the data bucket and user pool stay; delete them by hand if you really mean it) |

## Test the API rules locally
```bash
cd api
npm install
npm test
```
