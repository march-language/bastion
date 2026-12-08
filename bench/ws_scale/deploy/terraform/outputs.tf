output "server_public_ip" {
  description = "Public address of the server droplet (SSH)."
  value       = digitalocean_droplet.server.ipv4_address
}

output "server_private_ip" {
  description = "VPC address the clients connect to."
  value       = digitalocean_droplet.server.ipv4_address_private
}

output "client_public_ips" {
  description = "Public addresses of the load-generator droplets (SSH)."
  value       = digitalocean_droplet.client[*].ipv4_address
}

output "client_private_ips" {
  description = "VPC addresses of the load-generator droplets."
  value       = digitalocean_droplet.client[*].ipv4_address_private
}

output "bench_ports" {
  description = "Server bench ports."
  value       = "${var.bench_port_first}-${local.bench_port_last}"
}

output "reminder" {
  value = "These droplets bill by the hour until you run `make down`."
}
