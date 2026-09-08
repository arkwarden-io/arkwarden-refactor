# The module declares its resource behind `count = var.create ? 1 : 0`, so the
# destination is the INDEXED instance. An unindexed `to` is not an address that
# exists there.
moved {
  from = aws_iam_policy.readonly
  to   = module.readonly.aws_iam_policy.policy[0]
}
