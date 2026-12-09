terraform {
  required_version = ">= 1.6.0"

  required_providers {
    digitalocean = {
      source  = "digitalocean/digitalocean"
      version = "~> 2.40"
    }
    local = {
      source  = "hashicorp/local"
      version = "~> 2.5"
    }
  }
}

# The token comes from DIGITALOCEAN_TOKEN (export it, do not write it to a
# file). var.do_token exists only so it can be passed with -var / TF_VAR_do_token.
provider "digitalocean" {
  token = var.do_token
}
