resource "aws_rds_cluster" "main" {
  cluster_identifier = "acme"
  master_username    = "app"
  master_password    = "Sup3rS3cretPassw0rd!"
}
