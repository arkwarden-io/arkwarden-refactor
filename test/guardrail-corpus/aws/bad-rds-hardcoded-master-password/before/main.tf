resource "aws_rds_cluster" "main" {
  cluster_identifier = "acme"
  master_username    = "app"
  master_password    = var.master_password
}
