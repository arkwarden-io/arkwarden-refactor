resource "aws_cloudwatch_log_group" "cloudwatch_log_groups" {
  for_each = local.cloudwatch_log_groups

  name              = each.value.name
  retention_in_days = each.value.retention_in_days
}
