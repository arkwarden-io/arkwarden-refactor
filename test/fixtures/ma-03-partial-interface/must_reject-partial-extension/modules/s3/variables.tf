variable "bucket_name" {
  type        = string
  description = "Name of the bucket."
}

variable "tags" {
  type        = map(string)
  description = "Tags applied to the bucket."
  default     = {}
}

variable "force_destroy" {
  type        = bool
  description = "Delete every object in the bucket when the bucket is destroyed."
  default     = false
}
