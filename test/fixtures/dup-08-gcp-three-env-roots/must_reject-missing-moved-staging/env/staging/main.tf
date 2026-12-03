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
  project      = "arkwarden-fixture"
  region       = "europe-west2"
  access_token = "fixture"
}

module "logs" {
  source = "../../modules/logs"

  name   = "arkwarden-fixture-staging-logs"
  writer = "serviceAccount:logger@arkwarden-fixture-staging.iam.gserviceaccount.com"

  labels = {
    environment = "staging"
  }
}
