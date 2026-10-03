moved {
  from = azurerm_storage_account.data
  to   = module.data.azurerm_storage_account.this
}

moved {
  from = azurerm_storage_container.data
  to   = module.data.azurerm_storage_container.this
}
