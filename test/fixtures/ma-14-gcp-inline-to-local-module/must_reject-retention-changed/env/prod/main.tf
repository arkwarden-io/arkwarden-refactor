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

module "data" {
  source = "../../modules/bucket"

  name           = "infraweaver-fixture-prod-data"
  retention_days = 365
  reader         = "serviceAccount:reporting@infraweaver-fixture.iam.gserviceaccount.com"

  labels = {
    environment = "prod"
  }
}
