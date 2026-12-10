provider "aws" {
  region                      = "us-east-1"
  access_key                  = "test"
  secret_key                  = "test"
  skip_credentials_validation = true
  skip_region_validation      = true
  skip_metadata_api_check     = true
  skip_requesting_account_id  = true
}
override_data {
  target = data.aws_caller_identity.current
  values = { account_id = "000000000000" }
}
override_data {
  target = data.aws_partition.current
  values = { partition = "aws", dns_suffix = "amazonaws.com" }
}

run "dev_terrateam_trusts_only_stategraph_in_the_repository_workflow" {
  command = plan
  plan_options { refresh = false }
  module { source = "../../modules/bootstrap" }
  variables {
    environment                    = "dev"
    github_organization            = "example"
    github_oidc_subject_repository = "example@1/mcc-stats-suite@2"
    github_oidc_provider_arn       = "arn:aws:iam::000000000000:oidc-provider/token.actions.githubusercontent.com"
  }
  assert {
    condition = length(data.aws_iam_policy_document.terrateam_assume_role[0].statement) == 1 && alltrue([
      for statement in data.aws_iam_policy_document.terrateam_assume_role[0].statement :
      statement.effect == "Allow" && statement.actions == toset(["sts:AssumeRoleWithWebIdentity"]) &&
      length(statement.principals) == 1 && one(statement.principals).type == "Federated" &&
      one(statement.principals).identifiers == toset(["arn:aws:iam::000000000000:oidc-provider/token.actions.githubusercontent.com"])
    ])
    error_message = "Terrateam trust must grant only web identity assumption through the configured OIDC provider."
  }
  assert {
    condition = toset([
      for condition in one(data.aws_iam_policy_document.terrateam_assume_role[0].statement).condition :
      "${condition.test} ${trimprefix(condition.variable, "token.actions.githubusercontent.com:")} ${join(",", condition.values)}"
      ]) == toset([
      "StringEquals aud sts.amazonaws.com",
      "StringLike sub repo:example@1/mcc-stats-suite@2:*",
      "StringLike job_workflow_ref example/mcc-stats-suite/.github/workflows/terrateam.yml@*",
      "StringEquals actor stategraph[bot]",
    ])
    error_message = "Terrateam trust must require Stategraph's exact actor and preserve the audience, repository subject, and workflow restrictions."
  }
}

run "prod_terrateam_trusts_only_stategraph_in_the_repository_workflow" {
  command = plan
  plan_options { refresh = false }
  module { source = "../../modules/bootstrap" }
  variables {
    environment                    = "prod"
    github_organization            = "example"
    github_oidc_subject_repository = "example@1/mcc-stats-suite@2"
    github_oidc_provider_arn       = "arn:aws:iam::000000000000:oidc-provider/token.actions.githubusercontent.com"
  }
  assert {
    condition = length(data.aws_iam_policy_document.terrateam_assume_role[0].statement) == 1 && alltrue([
      for statement in data.aws_iam_policy_document.terrateam_assume_role[0].statement :
      statement.effect == "Allow" && statement.actions == toset(["sts:AssumeRoleWithWebIdentity"]) &&
      length(statement.principals) == 1 && one(statement.principals).type == "Federated" &&
      one(statement.principals).identifiers == toset(["arn:aws:iam::000000000000:oidc-provider/token.actions.githubusercontent.com"])
    ])
    error_message = "Terrateam trust must grant only web identity assumption through the configured OIDC provider."
  }
  assert {
    condition = toset([
      for condition in one(data.aws_iam_policy_document.terrateam_assume_role[0].statement).condition :
      "${condition.test} ${trimprefix(condition.variable, "token.actions.githubusercontent.com:")} ${join(",", condition.values)}"
      ]) == toset([
      "StringEquals aud sts.amazonaws.com",
      "StringLike sub repo:example@1/mcc-stats-suite@2:*",
      "StringLike job_workflow_ref example/mcc-stats-suite/.github/workflows/terrateam.yml@*",
      "StringEquals actor stategraph[bot]",
    ])
    error_message = "Terrateam trust must require Stategraph's exact actor and preserve the audience, repository subject, and workflow restrictions."
  }
}

