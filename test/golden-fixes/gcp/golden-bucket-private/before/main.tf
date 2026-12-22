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

resource "google_storage_bucket" "assets" {
  name                        = "ark-golden-assets"
  location                    = "EU"
  uniform_bucket_level_access = false
  public_access_prevention    = "inherited"
}
