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

resource "google_storage_bucket" "data" {
  name                        = "infraweaver-fixture-dev-data"
  location                    = "EU"
  uniform_bucket_level_access = true

  versioning {
    enabled = true
  }

  lifecycle_rule {
    condition {
      age = 90
    }

    action {
      type = "Delete"
    }
  }

  labels = {
    environment = "dev"
  }
}

resource "google_storage_bucket_iam_member" "data_reader" {
  bucket = google_storage_bucket.data.name
  role   = "roles/storage.objectViewer"
  member = "serviceAccount:reporting@infraweaver-fixture.iam.gserviceaccount.com"
}
