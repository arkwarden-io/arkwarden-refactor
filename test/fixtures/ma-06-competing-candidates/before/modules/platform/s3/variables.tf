variable "bucket_name" {
  type        = string
  description = "Name of the bucket."
}

variable "versioning_enabled" {
  type        = bool
  description = "Whether object versioning is enabled."
  default     = true
}

variable "tags" {
  type        = map(string)
  description = "Tags applied to the bucket."
  default     = {}
}
