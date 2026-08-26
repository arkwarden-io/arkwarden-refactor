variable "bucket_name" {
  type        = string
  description = "Bucket name."
}

variable "versioning_enabled" {
  type        = bool
  description = "Enable object versioning."
  default     = true
}

variable "tags" {
  type        = map(string)
  description = "Bucket tags."
  default     = {}
}
