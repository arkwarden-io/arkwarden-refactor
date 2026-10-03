variable "resource_group_name" {
  type        = string
  description = "Name of this environment's resource group."
}

variable "storage_account_name" {
  type        = string
  description = "Name of this environment's log storage account."
}

variable "tags" {
  type        = map(string)
  description = "Tags applied to the storage account."
}
