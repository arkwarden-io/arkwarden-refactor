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
