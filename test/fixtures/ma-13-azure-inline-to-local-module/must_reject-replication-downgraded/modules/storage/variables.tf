variable "account_name" {
  type        = string
  description = "Name of the storage account."
}

variable "resource_group_name" {
  type        = string
  description = "Resource group the account lives in."
}

variable "location" {
  type        = string
  description = "Azure region."
}

variable "replication_type" {
  type        = string
  description = "Account replication type."
  default     = "GRS"
}

variable "container_name" {
  type        = string
  description = "Name of the private container."
}

variable "tags" {
  type        = map(string)
  description = "Tags applied to the account."
  default     = {}
}
