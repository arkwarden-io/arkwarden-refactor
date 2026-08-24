# Deliberately insecure Terraform spanning AWS and Azure, authored as EVAL
# GROUND TRUTH — every defect below is declared in `expected.json` beside this
# file, by canonical taxonomy class.
#
# Each block carries exactly ONE headline defect of the class it is named for,
# so a detection either maps to that class or is a false positive. Resources are
# otherwise kept minimal and valid: `terraform validate` must pass, or the
# scanners never reach the security rules at all.
#
# ⚠️ Transcribe, never invent. Every class id below exists in
# `src/mcp/terraform/taxonomy.ts`; do not add a defect here for a class that
# does not, or the ground truth asserts something the engine cannot express.

terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 3.0"
    }
  }
}

provider "aws" {
  region = "eu-west-2"
}

provider "azurerm" {
  features {}
}

# --- aws-s3-encryption -------------------------------------------------------
# No server-side encryption configuration at all.
resource "aws_s3_bucket" "unencrypted" {
  bucket = "iw-eval-unencrypted-bucket"
}

# --- aws-sg-unrestricted-ingress --------------------------------------------
# SSH open to the whole internet.
resource "aws_security_group" "wide_open" {
  name        = "iw-eval-wide-open"
  description = "eval fixture: unrestricted ingress"

  ingress {
    description = "ssh from anywhere"
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

# --- aws-rds-encryption ------------------------------------------------------
# storage_encrypted omitted (defaults false) on a data-bearing instance.
resource "aws_db_instance" "unencrypted" {
  identifier          = "iw-eval-db"
  allocated_storage   = 20
  engine              = "postgres"
  instance_class      = "db.t3.micro"
  username            = "evaladmin"
  password            = "change-me-in-real-life"
  skip_final_snapshot = true
}

# --- aws-ebs-encryption ------------------------------------------------------
resource "aws_ebs_volume" "unencrypted" {
  availability_zone = "eu-west-2a"
  size              = 8
  encrypted         = false
}

# --- azure-storage-min-tls + azure-storage-container-public-access -----------
# A deprecated TLS floor AND anonymous blob access on one account.
resource "azurerm_resource_group" "eval" {
  name     = "iw-eval-rg"
  location = "uksouth"
}

resource "azurerm_storage_account" "insecure" {
  name                            = "iwevalinsecure"
  resource_group_name             = azurerm_resource_group.eval.name
  location                        = azurerm_resource_group.eval.location
  account_tier                    = "Standard"
  account_replication_type        = "LRS"
  min_tls_version                 = "TLS1_0"
  allow_nested_items_to_be_public = true
}

# --- azure-nsg-ssh-from-internet --------------------------------------------
resource "azurerm_network_security_group" "eval" {
  name                = "iw-eval-nsg"
  location            = azurerm_resource_group.eval.location
  resource_group_name = azurerm_resource_group.eval.name

  security_rule {
    name                       = "allow-ssh-from-internet"
    priority                   = 100
    direction                  = "Inbound"
    access                     = "Allow"
    protocol                   = "Tcp"
    source_port_range          = "*"
    destination_port_range     = "22"
    source_address_prefix      = "*"
    destination_address_prefix = "*"
  }
}
