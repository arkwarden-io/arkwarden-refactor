variable "name" {
  type        = string
  description = "Name of the bucket."
}

variable "retention_days" {
  type        = number
  description = "Days an object is kept before deletion."
}

variable "reader" {
  type        = string
  description = "The principal granted read access to the bucket's objects."
}

variable "labels" {
  type        = map(string)
  description = "Labels applied to the bucket."
  default     = {}
}
