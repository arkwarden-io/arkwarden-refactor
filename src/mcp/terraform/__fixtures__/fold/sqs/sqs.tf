resource "aws_sqs_queue" "sqs_queues" {
  for_each = local.sqs_queues

  name                       = each.value.name
  message_retention_seconds  = each.value.message_retention_seconds
  visibility_timeout_seconds = each.value.visibility_timeout_seconds
  tags                       = merge(local.tags, { Name = each.value.name, Team = each.value.tags_team })
}
