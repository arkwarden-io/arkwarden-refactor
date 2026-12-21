resource "azurerm_storage_account" "data" {
  name                     = "acmedata"
  resource_group_name      = azurerm_resource_group.main.name
  location                 = "westeurope"
  account_tier             = "Standard"
  account_replication_type = "LRS"
  https_traffic_only_enabled = true
}
