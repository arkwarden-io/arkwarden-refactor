variable "bucket_name" {
  type        = string
  description = "Name of the environment's data bucket."
}

variable "log_group_name" {
  type        = string
  description = "Name of the application log group."
}

variable "parameter_name" {
  type        = string
  description = "SSM parameter that publishes the bucket's id."
}

variable "tags" {
  type        = map(string)
  description = "Tags applied to every resource."
  default     = {}
}
