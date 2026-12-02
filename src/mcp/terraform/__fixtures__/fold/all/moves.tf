moved {
  from = aws_sqs_queue.billing
  to   = aws_sqs_queue.sqs_queues["billing"]
}

moved {
  from = aws_sqs_queue.emails
  to   = aws_sqs_queue.sqs_queues["emails"]
}

moved {
  from = aws_sqs_queue.orders
  to   = aws_sqs_queue.sqs_queues["orders"]
}

moved {
  from = aws_cloudwatch_log_group.api
  to   = aws_cloudwatch_log_group.cloudwatch_log_groups["api"]
}

moved {
  from = aws_cloudwatch_log_group.web
  to   = aws_cloudwatch_log_group.cloudwatch_log_groups["web"]
}

moved {
  from = aws_cloudwatch_log_group.worker
  to   = aws_cloudwatch_log_group.cloudwatch_log_groups["worker"]
}
