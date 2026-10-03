terraform {
  required_version = "~> 1.9"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 6.0"
    }
  }
}

provider "google" {
  project      = "infraweaver-fixture"
  region       = "europe-west2"
  access_token = "fixture"
}

resource "google_storage_bucket" "logs" {
  name                        = "infraweaver-fixture-staging-logs"
  location                    = "EU"
  uniform_bucket_level_access = true

  versioning {
    enabled = true
  }

  labels = {
    environment = "staging"
  }
}

resource "google_storage_bucket_iam_member" "logs_writer" {
  bucket = google_storage_bucket.logs.name
  role   = "roles/storage.objectCreator"
  member = "serviceAccount:logger@infraweaver-fixture-staging.iam.gserviceaccount.com"
}
