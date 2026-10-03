resource "azurerm_resource_group" "application" {
  name     = "rg-acme-app"
  location = "uksouth"
}

resource "azurerm_storage_account" "logs" {
  name                     = "acmelogs"
  resource_group_name      = azurerm_resource_group.application.name
  location                 = azurerm_resource_group.application.location
  account_tier             = "Standard"
  account_replication_type = "GRS"
  min_tls_version          = "TLS1_2"
}

moved {
  from = azurerm_resource_group.app
  to   = azurerm_resource_group.application
}
