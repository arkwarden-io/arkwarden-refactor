variable "bucket" {
  description = "Name of the log bucket for this environment."
  type        = string
}

variable "tags" {
  description = "Tags applied to the log bucket for this environment."
  type        = map(string)
}
