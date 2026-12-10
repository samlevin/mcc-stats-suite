// Production keeps its existing sender default and all delivery/event settings.
data "aws_sesv2_email_identity" "reply_sender" {
  count          = var.environment == "prod" ? 1 : 0
  email_identity = var.email_domain
}

resource "aws_sesv2_configuration_set" "replies" {
  count                  = var.environment == "dev" ? 1 : 0
  configuration_set_name = "mcc-replies-dev"

  reputation_options {
    reputation_metrics_enabled = true
  }

  sending_options {
    sending_enabled = true
  }
}

resource "aws_ssm_parameter" "email_configuration_set_name" {
  name  = "/mcc/${var.environment}/match-to-csv/email-configuration-set-name"
  type  = "String"
  value = var.environment == "dev" ? aws_sesv2_configuration_set.replies[0].configuration_set_name : data.aws_sesv2_email_identity.reply_sender[0].configuration_set_name

  lifecycle {
    precondition {
      condition     = var.environment == "dev" || try(length(data.aws_sesv2_email_identity.reply_sender[0].configuration_set_name) > 0, false)
      error_message = "The production SES sender identity must have a default configuration set."
    }
  }
}
