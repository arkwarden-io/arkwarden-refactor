terraform {
  required_version = "~> 1.9"

  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 4.0"
    }
  }
}

provider "azurerm" {
  features {}

  subscription_id                 = "00000000-0000-0000-0000-000000000000"
  resource_provider_registrations = "none"
}

resource "azurerm_resource_group" "main" {
  name     = "rg-infraweaver-fixture-prod"
  location = "uksouth"
}

module "data" {
  source = "../../modules/storage"

  account_name        = "iwfixtureproddata"
  resource_group_name = azurerm_resource_group.main.name
  location            = azurerm_resource_group.main.location
  replication_type    = "GRS"
  container_name      = "data"

  tags = {
    Environment = "prod"
  }
}
