locals {
  tags = {
    Environment = "prod"
  }
}

locals {
  sqs_queues = {
    billing = {
      message_retention_seconds  = 345600
      name                       = "billing-events"
      tags_team                  = "payments"
      visibility_timeout_seconds = 30
    }
    emails = {
      message_retention_seconds  = 86400
      name                       = "emails"
      tags_team                  = "growth"
      visibility_timeout_seconds = 30
    }
    orders = {
      message_retention_seconds  = 345600
      name                       = "orders"
      tags_team                  = "payments"
      visibility_timeout_seconds = 60
    }
  }
}
