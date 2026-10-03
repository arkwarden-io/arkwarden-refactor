module "data" {
  source = "../s3"

  bucket_name        = var.bucket_name
  versioning_enabled = true
  tags               = var.tags
}

resource "aws_cloudwatch_log_group" "app" {
  name              = var.log_group_name
  retention_in_days = 30
  tags              = var.tags
}

resource "aws_ssm_parameter" "data_bucket" {
  name  = var.parameter_name
  type  = "String"
  value = module.data.bucket_id
}
