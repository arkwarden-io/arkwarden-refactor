resource "aws_sns_topic" "alerts" {
  name   =   "ark-golden-alerts"
  tags = {
    Team="platform"
  }
}
