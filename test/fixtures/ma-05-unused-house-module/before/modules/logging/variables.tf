variable "name" {
  type        = string
  description = "Log group, stream and metric-filter name."
}

variable "retention_in_days" {
  type        = number
  description = "How long log events are kept."
  default     = 30
}

variable "tags" {
  type        = map(string)
  description = "Tags applied to the log group."
  default     = {}
}
