resource "google_sql_database_instance" "main" {
  name                = "acme-main"
  database_version    = "POSTGRES_16"
  region              = "europe-west2"
  deletion_protection = false

  settings {
    tier = "db-custom-2-7680"

    backup_configuration {
      enabled                        = false
      point_in_time_recovery_enabled = false
    }

    ip_configuration {
      ipv4_enabled = false
    }
  }
}
