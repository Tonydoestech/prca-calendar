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
      ├── sign in ──► Cognito (4 users, 4 groups)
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

Everyone signed in can view and print every calendar. The page greys out editing on
calendars you can't save, and the Lambda refuses the save anyway if someone tries.
To add a campus later, add a group in `template.yaml` and a matching rule in `EDIT_RULES`.

## Cost and security guards

- **API throttle:** 2 requests a second, bursts of 5. Extra requests get HTTP 429 and never reach Lambda.
- **Lambda cap:** at most 2 copies run at once (`LambdaConcurrencyCap`), 5-second timeout.
- **Budget alert:** email at 80% of $5/month, and when AWS forecasts going over.
- **Sign-in required everywhere:** every API route needs a Cognito token; no self sign-up.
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
| Lambda function / logs | `prca-calendar-api`, `/aws/lambda/prca-calendar-api` |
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
2. IAM Identity Center → Enable. Create your user, a permission set `PRCA-Admins` with
   `AdministratorAccess`, and assign both to the account. Add MFA when you first sign in.
3. Install [AWS CLI v2](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html),
   [AWS SAM CLI](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/install-sam-cli.html)
   and Node.js 22, then:
   ```bash
   aws configure sso                          # profile name: prca, region: us-west-2
   aws sso login --profile prca
   aws sts get-caller-identity --profile prca  # check you're in the work account
   ```

### 2. Create everything
```bash
sam build
sam deploy --guided --profile prca
#  Stack Name: prca-calendar          AWS Region: us-west-2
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

### 3. Load the calendars
```bash
aws s3 cp data-seed/ s3://<DataBucketName>/ --recursive --profile prca
```

### 4. Add the four people
Repeat for each person, with their group (`admins`, `master-editors`, `south-editors`, `grammar-editors`):
```bash
POOL=<UserPoolId>
EMAIL=someone@prcak12.org
aws cognito-idp admin-create-user --user-pool-id $POOL --username $EMAIL \
  --user-attributes Name=email,Value=$EMAIL Name=email_verified,Value=true --profile prca
aws cognito-idp admin-add-user-to-group --user-pool-id $POOL --username $EMAIL \
  --group-name south-editors --profile prca
```
They get an email with a temporary password and choose their own when they first sign in.

### 5. Let GitHub deploy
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
| Remove someone | `aws cognito-idp admin-disable-user --user-pool-id $POOL --username $EMAIL --profile prca` |
| See API errors | CloudWatch → Log groups → `/aws/lambda/prca-calendar-api` |
| Remove everything | `sam delete --stack-name prca-calendar --profile prca` (the data bucket and user pool stay; delete them by hand if you really mean it) |

## Test the API rules locally
```bash
cd api
npm install
npm test
```
