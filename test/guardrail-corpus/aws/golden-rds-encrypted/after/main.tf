resource "aws_db_instance" "main" {
  identifier        = "acme"
  engine            = "postgres"
  instance_class    = "db.t3.small"
  allocated_storage = 20
  username          = "app"
  password          = var.db_password
  storage_encrypted = true
}
