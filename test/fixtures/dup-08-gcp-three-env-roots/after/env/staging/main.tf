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

module "logs" {
  source = "../../modules/logs"

  name   = "infraweaver-fixture-staging-logs"
  writer = "serviceAccount:logger@infraweaver-fixture-staging.iam.gserviceaccount.com"

  labels = {
    environment = "staging"
  }
}
