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

locals {
  cloudwatch_log_groups = {
    api = {
      name              = "/app/api"
      retention_in_days = 30
    }
    web = {
      name              = "/app/web"
      retention_in_days = 14
    }
    worker = {
      name              = "/app/worker"
      retention_in_days = 14
    }
  }
}
