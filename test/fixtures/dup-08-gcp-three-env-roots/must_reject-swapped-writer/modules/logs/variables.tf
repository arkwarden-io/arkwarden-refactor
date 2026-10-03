variable "name" {
  type        = string
  description = "Name of this environment's log bucket."
}

variable "writer" {
  type        = string
  description = "The principal allowed to write logs."
}

variable "labels" {
  type        = map(string)
  description = "Labels applied to the bucket."
}
