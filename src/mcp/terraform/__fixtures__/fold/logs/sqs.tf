resource "aws_sqs_queue" "billing" {
  name                       = "billing-events"
  message_retention_seconds  = 345600
  visibility_timeout_seconds = 30
  tags                       = merge(local.tags, { Name = "billing-events", Team = "payments" })
}

resource "aws_sqs_queue" "emails" {
  name                       = "emails"
  message_retention_seconds  = 86400
  visibility_timeout_seconds = 30
  tags                       = merge(local.tags, { Name = "emails", Team = "growth" })
}

resource "aws_sqs_queue" "orders" {
  name                       = "orders"
  message_retention_seconds  = 345600
  visibility_timeout_seconds = 60
  tags                       = merge(local.tags, { Name = "orders", Team = "payments" })
}
