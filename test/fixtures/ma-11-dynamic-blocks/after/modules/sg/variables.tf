variable "name" {
  type        = string
  description = "Name of the security group."
}

variable "description" {
  type        = string
  description = "Description of the security group."
}

variable "vpc_id" {
  type        = string
  description = "VPC the group belongs to."
}

variable "ingress_rules" {
  type = list(object({
    description = string
    from_port   = number
    to_port     = number
    protocol    = string
    cidr_blocks = list(string)
  }))
  description = "Ingress rules, one block each."
  default     = []
}

variable "tags" {
  type        = map(string)
  description = "Tags applied to the group."
  default     = {}
}
