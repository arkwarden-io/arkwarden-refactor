variable "vpc_id" {
  type = string
}

resource "aws_security_group" "ssh" {
  name        = "ark-golden-ssh"
  description = "SSH from the office"
  vpc_id      = var.vpc_id

  ingress {
    description = "ssh"
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["10.0.0.0/8"]
  }
}
