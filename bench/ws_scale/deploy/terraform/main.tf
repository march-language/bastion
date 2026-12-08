locals {
  bench_port_last = var.bench_port_first + var.bench_port_count - 1
  tag             = "${var.name_prefix}-bench"
  clients         = [
    for d in digitalocean_droplet.client : {
      name    = d.name
      public  = d.ipv4_address
      private = d.ipv4_address_private
    }
  ]
}

# Everything sits in its own VPC; all load traffic uses the private addresses.
resource "digitalocean_vpc" "bench" {
  name     = "${var.name_prefix}-vpc"
  region   = var.region
  ip_range = var.vpc_ip_range
}

resource "digitalocean_tag" "bench" {
  name = local.tag
}

resource "digitalocean_droplet" "server" {
  name       = "${var.name_prefix}-server"
  region     = var.region
  size       = var.server_size
  image      = var.image
  vpc_uuid   = digitalocean_vpc.bench.id
  ssh_keys   = var.ssh_key_fingerprints
  monitoring = true
  tags       = [digitalocean_tag.bench.id]
}

resource "digitalocean_droplet" "client" {
  count      = var.client_count
  name       = "${var.name_prefix}-client-${count.index + 1}"
  region     = var.region
  size       = var.client_size
  image      = var.image
  vpc_uuid   = digitalocean_vpc.bench.id
  ssh_keys   = var.ssh_key_fingerprints
  monitoring = true
  tags       = [digitalocean_tag.bench.id]
}

# SSH only from allowed_ssh_cidr; bench ports only from inside the VPC.
# Outbound is open (apt, git, opam, forge registry).
resource "digitalocean_firewall" "bench" {
  name = "${var.name_prefix}-fw"
  tags = [digitalocean_tag.bench.id]

  inbound_rule {
    protocol         = "tcp"
    port_range       = "22"
    source_addresses = [var.allowed_ssh_cidr]
  }

  inbound_rule {
    protocol         = "tcp"
    port_range       = "${var.bench_port_first}-${local.bench_port_last}"
    source_addresses = [digitalocean_vpc.bench.ip_range]
  }

  inbound_rule {
    protocol         = "icmp"
    source_addresses = [digitalocean_vpc.bench.ip_range]
  }

  outbound_rule {
    protocol              = "tcp"
    port_range            = "1-65535"
    destination_addresses = ["0.0.0.0/0", "::/0"]
  }

  outbound_rule {
    protocol              = "udp"
    port_range            = "1-65535"
    destination_addresses = ["0.0.0.0/0", "::/0"]
  }

  outbound_rule {
    protocol              = "icmp"
    destination_addresses = ["0.0.0.0/0", "::/0"]
  }
}

# Ansible inventory (git-ignored: it contains addresses).
resource "local_file" "inventory" {
  filename        = "${path.module}/../ansible/inventory.ini"
  file_permission = "0644"
  content         = templatefile("${path.module}/inventory.tftpl", {
    server_public    = digitalocean_droplet.server.ipv4_address
    server_private   = digitalocean_droplet.server.ipv4_address_private
    clients          = local.clients
    march_ref        = var.march_ref
    bench_port_first = var.bench_port_first
    bench_port_count = var.bench_port_count
    server_size      = var.server_size
    client_size      = var.client_size
    region           = var.region
  })
}
