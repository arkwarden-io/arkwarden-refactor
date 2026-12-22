terraform {
  required_version = "~> 1.5"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 8.0"
    }
  }
}

provider "google" {
  project = "ark-golden"
  region  = "europe-west2"
}

resource "google_sql_database_instance" "main" {
  name             = "ark-golden-sql"
  database_version = "POSTGRES_16"
  region           = "europe-west2"

  deletion_protection = false

  settings {
    tier = "db-f1-micro"

    ip_configuration {
      ipv4_enabled = false
      ssl_mode     = "TRUSTED_CLIENT_CERTIFICATE_REQUIRED"
    }
  }
}
