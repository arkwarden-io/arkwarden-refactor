resource "azurerm_linux_virtual_machine" "vm" {
  admin_username = "ops"
  admin_password = "Passw0rd1234!"
}

locals {
  primary_access_key = "Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4"
}
