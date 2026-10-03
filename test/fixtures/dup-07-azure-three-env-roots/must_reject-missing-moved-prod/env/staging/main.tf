terraform {
  required_version = "~> 1.9"

  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 4.9"
    }
  }
}

provider "azurerm" {
  features {}

  subscription_id                 = "00000000-0000-0000-0000-000000000000"
  resource_provider_registrations = "none"
}

module "logs" {
  source = "../../modules/logs"

  resource_group_name  = "rg-infraweaver-fixture-staging"
  storage_account_name = "iwfixturestaginglogs"

  tags = {
    Environment = "staging"
  }
}
