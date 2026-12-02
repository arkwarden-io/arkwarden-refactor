locals {
  tags = {
    Environment = "prod"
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
