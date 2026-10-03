moved {
  from = azurerm_resource_group.main
  to   = module.logs.azurerm_resource_group.main
}

moved {
  from = azurerm_storage_account.logs
  to   = module.logs.azurerm_storage_account.logs
}

moved {
  from = azurerm_storage_container.logs
  to   = module.logs.azurerm_storage_container.logs
}
