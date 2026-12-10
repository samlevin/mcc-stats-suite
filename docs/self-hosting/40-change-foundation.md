# Apply and change the foundation

The foundation roots, `infrastructure/dev/foundation` and `infrastructure/prod/foundation`, hold KMS keys, durable storage, the gamertag roster and CSV recipient tables, the SES receipt rule set and dev reply configuration set, the Turbo cache bucket and role, and the SSM parameters that applications read. They are ordinary OpenTofu roots. Apply them by hand from an administrator session, or from any infrastructure CI/CD system that can run OpenTofu with AWS credentials for the target account. The commands below are the manual path; a CI/CD system runs the same `init`, `plan`, and `apply` steps with the same inputs. The merged commit is the foundation version; there is no separate release ID.

Whatever runs OpenTofu, keep these rules:

- Apply dev before prod, from the same commit, and compare the prod plan with the applied dev plan before applying prod.
- Review every plan before applying it.
- Only people trusted with production apply prod.
- Never run the foundation without its S3 backend.

## Inputs

Each root's ignored `.envrc`, created from the `.envrc.example` in that directory, supplies every input, so `tofu init`, `plan`, and `apply` need nothing else. [Configure local inputs](10-bootstrap-accounts.md#configure-local-inputs) explains its layout.

| Input | Where it comes from | Notes |
| --- | --- | --- |
| Backend `bucket` and `region` | `TF_CLI_ARGS_init`, derived from the profile | `mcc-stats-suite-tofu-state-<account>-<region>`, the bucket the bootstrap created. The key, `operational/foundation.tfstate`, is in `versions.tf`. |
| `aws_region` | `TF_VAR_aws_region`, derived from the profile | The profile's Region, or `AWS_REGION` when the profile has none. |
| `email_domain` | `TF_VAR_email_domain`, read from the SSM parameter `/mcc/<environment>/match-to-csv/email-domain` | Verified SES domain for that environment, in lowercase. Required and sensitive. The applied foundation owns the parameter, so a local plan sees the applied domain and never changes it. The read needs a signed-in profile; when it fails, the `.envrc` warns and leaves the input unset. In CI/CD, store the domain as a secret, never a plain variable, and never commit it. |
| `email_alias` | `TF_VAR_email_alias`, read from the SSM parameter `/mcc/<environment>/match-to-csv/email-alias` | The part of the submission address `<alias>@<domain>` before the @: lowercase letters, digits, `_`, `-`, and single dots, with no `+`. Required and sensitive, and read the same way as the domain. Ephemeral stacks use `<alias>+<name>@<domain>`. |
| `github_oidc_subject_repository` | `TF_VAR_github_oidc_subject_repository`, which you edit | `OWNER@OWNER_ID/REPOSITORY@REPOSITORY_ID`, or `OWNER/REPOSITORY` with mutable OIDC subjects, matching the bootstrap. The Turbo cache role trusts only this repository, and a root without it creates no cache role. |
| `force_destroy` | variable default | `true` in dev, `false` in prod. |
| `cache_service_role_arns` | optional | Extra same-account roles allowed to use the Turbo cache bucket. Defaults to none. |

The identity that applies the foundation needs to manage KMS, S3, DynamoDB tables, SES receipt rules and configuration sets, SSM parameters, and the `mcc-stats-suite-<environment>-github-turbo-cache` IAM role (plus `mcc-stats-suite-dev-github-turbo-cache-read` in dev) with the `mcc-stats-suite-workload-boundary` permissions boundary, plus read and write access to the state bucket. The administrator permission sets from [prerequisites](00-prerequisites.md) are enough. For a CI/CD identity, see [CI roles for the foundation](10-bootstrap-accounts.md#ci-roles-for-the-foundation). To use Terrateam, as the upstream repository does, follow [Apply the foundation with Terrateam](70-optional-terrateam.md).

## Apply dev

From the repository root, with the dev administrator profile:

```console
cd infrastructure/dev/foundation
cp .envrc.example .envrc
```

Edit the first section of `.envrc`, then load it and sign in:

```console
direnv allow
aws sso login --profile "$AWS_PROFILE"
aws sts get-caller-identity --profile "$AWS_PROFILE"
```

Stop unless STS reports the dev account. Run `direnv reload` after signing in, so the `.envrc` can read the email domain and alias. The apply that creates a parameter, such as the first apply in a new environment, has nothing to read yet. For that apply only, set `email_domain_override` in the `.envrc` to the lowercase domain verified for SES, or `email_alias_override` to the alias, and remove it afterwards. Then plan and apply:

```console
tofu init
tofu plan -out=foundation.tfplan
tofu apply foundation.tfplan
```

Read every planned action. Reject unexpected replacements, deletions, or policy changes, a plan for the wrong account, and creation of a named resource that already exists. Run `tofu plan` again afterwards; it must report no changes.

## Apply prod

Repeat at the same commit from `infrastructure/prod/foundation`:

```console
cd infrastructure/prod/foundation
cp .envrc.example .envrc
```

Edit the first section of `.envrc`, then run `direnv allow`, sign in, and check the identity as for dev. Stop unless STS reports the prod account. Never reuse the dev `.envrc` or bucket. Compare the prod plan with the applied dev plan, allowing for environment names, account IDs, and values, before applying.

Each environment's foundation must exist before anything deploys there, including ephemeral stacks in dev. The `infrastructure/<environment>/data-platform` roots are inactive; skip them. See [Configure GitHub](30-configure-github.md#variables-and-secrets).

## Change the foundation later

1. Put reusable behavior in `infrastructure/modules/foundation` and environment-only values in the environment root.
2. Run the full infrastructure formatting, validation, and module-test loop in [TESTING.md](../../TESTING.md), along with `npm run check`.
3. Open a pull request. Plan dev and prod at the pull request's head commit, by hand or in your CI/CD, and review both plans. A module change affects both roots; a change to one environment root affects only that root.
4. Apply dev, validate it, then apply prod, both from that commit. If dev needs fixing, push a new commit, plan again, and reapply dev before prod.
5. Merge the pull request once every affected root has applied.

Apply from the pull request before merging, or from `main` right after merging. Pick one and keep to it, so `main` always matches what is deployed. If two changes can reach the same root at once, lock the root for the whole dev-then-prod sequence. The S3 lock file covers only a single `apply`.

If initialization reports a missing backend or a plan proposes recreating the foundation, stop and follow [Recover and troubleshoot](60-recover-and-troubleshoot.md#a-plan-wants-to-create-resources-that-already-exist).

Bootstrap changes are separate; see [Update bootstrap later](10-bootstrap-accounts.md#update-bootstrap-later).

## Outbound reply configuration sets

The foundation publishes `/mcc/<environment>/match-to-csv/email-configuration-set-name`. Both reply Lambdas use that parameter at deployment to select `ConfigurationSetName` explicitly and grant their own send action on exactly that set in the same account and Region. The match-date reply uses `ses:SendEmail`; CSV attachments use `ses:SendRawEmail`. Both retain the `ses:FromAddress` restriction and the identity grant needed for verified sandbox recipients. [AWS lists configuration sets as send resources](https://docs.aws.amazon.com/service-authorization/latest/reference/list_ses.html).

Dev's foundation owns `mcc-replies-dev`, with sending and reputation metrics enabled, the default delivery options, and no event destinations. Prod's foundation reads the sender domain identity's existing default set and publishes its name without taking ownership of the set, its delivery options, or its event destinations. This preserves production delivery and event settings. A prod sender without a default set fails the foundation plan. If that default changes, apply the foundation and redeploy the application so the explicit selection and grant change together.

The environments keep separate accounts, Regions as configured, domains, sender allowlists, and recipient lists. SES sandbox status and recipient verification remain account-specific. Dev smoke recipients must be verified while that account is in the sandbox. Ephemeral stacks share dev's configuration set but keep their own recipient namespace and From-domain restriction. None of these differences bypasses configuration-set authorization.

Apply the foundation in dev then prod before deploying the application in either environment. Before deploying ephemeral stacks, also apply the [local CDK bootstrap](20-bootstrap-cdk.md#bootstrap-local-deployments-separately) so its workload boundary permits both reply actions on dev's configuration set. Before applying, inspect prod's `get-configuration-set` and `get-configuration-set-event-destinations` output privately and compare it with the proposed dev configuration. Confirm prod has sending and reputation metrics enabled, default delivery options, and no custom event destinations to match dev. If production uses additional settings, mirror the relevant settings in dev before using it as the promotion smoke test. Keep configured domains and account identifiers out of published logs and PR comments.

After deployment, verify each Lambda's `EMAIL_CONFIGURATION_SET` equals the SSM value and its role grants its send action on that exact set ARN, alongside identities and the From-address condition. Confirm the production identity still has the same default and the set's delivery and event settings are unchanged. With explicit approval for live mail, confirm the active recipient list privately, submit a controlled valid match in dev, and check that `export/csv-email.json` records `SENT` with a nonempty `sesMessageId`. Repeat in prod. For an eligible failed production execution, confirm that the failure is at `Email gamertag CSVs`, that no delivery record already reports a send, and that the current recipients are intended before redriving from that step. Otherwise use a fresh controlled submission. Never overwrite existing evidence. Also submit an allowlisted message with an invalid match date in each environment and confirm the match-date reply is accepted by SES. Record only environment, outcome, and message ID in the validation report, without addresses, configured domains, or account identifiers.

## Change an external input

The email domain is set in one place, the `DEV_MCC_EMAIL_DOMAIN` or `PROD_MCC_EMAIL_DOMAIN` repository secret, and so is the email alias, in `DEV_MCC_EMAIL_ALIAS` or `PROD_MCC_EMAIL_ALIAS`. Terrateam writes them to AWS, including the SSM parameters that local `.envrc` files, application deploys, and ephemeral stacks read. Terrateam's change detection cannot see a secret, so a change to either, or to any other secret that feeds a foundation root, goes through a pull request. To switch an environment to a new domain:

1. Prepare the new domain in that environment's account and workload Region, as in [Inbound email](00-prerequisites.md#inbound-email). Its SES identity must show `Success`, and its MX record must point at `inbound-smtp.<region>.amazonaws.com`. Without both, mail to the new domain never arrives, and every `match-to-csv` deploy fails its identity and MX checks.
2. Update the secret, for example `gh secret set PROD_MCC_EMAIL_DOMAIN`.
3. Open a pull request that adds a line with the date and the reason to `infrastructure/<environment>/foundation/external-inputs.revision`. Never write the value or a hash of it there.
4. Comment `terrateam plan`, review the `(sensitive value)` changes, and apply as in [Change the foundation with Terrateam](70-optional-terrateam.md#change-the-foundation-with-terrateam). The apply moves the shared `<alias>@<domain>` receipt rule and the SSM parameter to the new domain.
5. Nothing needs a redeploy. The stable stacks receive mail at the new domain as soon as the foundation applies, because the foundation owns the shared `<alias>@<domain>` rule and the stable `match-to-csv` stack does not use the domain. The next `match-to-csv` deploy runs the SES identity and MX checks again. Each dev [ephemeral stack](50-deploy-and-release-applications.md#ephemeral-stacks) keeps its `<alias>+<name>@` rule on the old domain until you redeploy or destroy it, but its `process-email` rejects any message whose SES recipients do not include the current address, so mail to the old address is rejected.
6. In each foundation root you plan from locally, run `direnv reload`, after `aws sso login --profile "$AWS_PROFILE"` if the session has expired. The `.envrc` reads the domain from SSM only when the directory loads. Until you reload it, a local plan proposes changing the domain back.

To change the alias, skip step 1, set the alias secret in step 2, and follow the remaining steps. Every sender needs the new address, because mail to the old alias no longer matches the shared rule. Steps 2 to 4 apply to every secret that feeds a foundation root.

Terrateam checks the foundation roots for drift daily and never reconciles, so a secret changed without a revision pull request shows up as a drift issue within a day and is never applied without review.

## Detect drift

Run `tofu plan` against each root on a schedule, or use your CI/CD system's drift detection. A non-empty plan with no pending change means drift; see [Foundation drift](60-recover-and-troubleshoot.md#foundation-drift).

Next: [Deploy, release, and roll back applications](50-deploy-and-release-applications.md).
