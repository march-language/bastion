variable "do_token" {
  description = "DigitalOcean API token. Leave null to use the DIGITALOCEAN_TOKEN environment variable (recommended)."
  type        = string
  default     = null
  sensitive   = true
}

variable "ssh_key_fingerprints" {
  description = "Fingerprints (or IDs) of SSH keys already uploaded to your DigitalOcean account. These are added to every droplet's root account."
  type        = list(string)

  validation {
    condition     = length(var.ssh_key_fingerprints) > 0
    error_message = "Give at least one SSH key fingerprint, otherwise you cannot log in."
  }
}

variable "allowed_ssh_cidr" {
  description = "CIDR allowed to SSH to the droplets, for example 203.0.113.7/32 (your public IP). There is deliberately no default, and 0.0.0.0/0 is rejected."
  type        = string

  validation {
    condition     = can(cidrnetmask(var.allowed_ssh_cidr)) && var.allowed_ssh_cidr != "0.0.0.0/0" && var.allowed_ssh_cidr != "::/0"
    error_message = "allowed_ssh_cidr must be a valid IPv4 CIDR and must not be 0.0.0.0/0."
  }
}

variable "region" {
  description = "DigitalOcean region slug. Server, clients and VPC all live here."
  type        = string
  default     = "nyc3"
}

variable "server_size" {
  description = "Droplet size slug for the Bastion server (memory-optimized: 1M sockets need RAM)."
  type        = string
  default     = "m-4vcpu-32gb"
}

variable "client_size" {
  description = "Droplet size slug for each load-generator droplet."
  type        = string
  default     = "c-8"
}

variable "client_count" {
  description = "Number of load-generator droplets. Each gets an equal slice of N, so each needs about N / client_count sockets (and RAM for them)."
  type        = number
  default     = 4

  validation {
    condition     = var.client_count >= 1 && floor(var.client_count) == var.client_count
    error_message = "client_count must be a whole number >= 1."
  }
}

variable "image" {
  description = "Droplet image slug. The Ansible roles target Ubuntu 24.04."
  type        = string
  default     = "ubuntu-24-04-x64"
}

variable "march_ref" {
  description = "Git ref (tag, branch or SHA) of the March toolchain to build on the droplets. It must contain the green-thread WebSocket runtime (march-language/march#1460) and WebSocket.send_queued (#1458). The default is the March main commit Bastion's .march-version pins. Written to the Ansible inventory; override later with `make provision MARCH_REF=...`."
  type        = string
  default     = "0093b7b454f64c6beff6f944df9405215b9d4408"
}

variable "name_prefix" {
  description = "Prefix for every resource name and tag."
  type        = string
  default     = "ws-scale"
}

variable "vpc_ip_range" {
  description = "Private network range for the new VPC. Must not overlap another VPC in the region."
  type        = string
  default     = "10.110.0.0/20"
}

variable "bench_port_first" {
  description = "First bench TCP port the server listens on."
  type        = number
  default     = 9000
}

variable "bench_port_count" {
  description = "Number of consecutive bench ports (one HttpServer each). 16 ports x ~60k ephemeral ports per client IP = ~1M sockets per client IP."
  type        = number
  default     = 16
}
