resource "azurerm_linux_virtual_machine" "vm" {
  admin_username = "ops"
  admin_password = var.vm_password
}
