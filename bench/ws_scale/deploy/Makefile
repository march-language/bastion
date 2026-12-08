# Reproduce the 1M-WebSocket run on DigitalOcean. Run from this directory.
#
#   export DIGITALOCEAN_TOKEN=...            # never write it to a file
#   cp terraform/terraform.tfvars.example terraform/terraform.tfvars   # then edit
#   make all N=1000000 PUSHES=10
#   make down                                # droplets bill until you run this
#
# Variables: N (default 1000000), PUSHES (10), STEPS (sweep fractions of N),
# MARCH_REF (override the March ref for `make provision`).

N         ?= 1000000
PUSHES    ?= 10
STEPS     ?= 0.01 0.1 0.5 1
MARCH_REF ?=

TF      := terraform -chdir=terraform
ANSIBLE := cd ansible && ansible-playbook
RESULTS := $(abspath ../results)
STAMP   := $(shell date -u +%Y%m%dT%H%M%SZ)

.PHONY: up provision bench results down all check-token check lint ssh-server

check-token:
	@test -n "$$DIGITALOCEAN_TOKEN" || { echo "export DIGITALOCEAN_TOKEN first (it is not stored anywhere)"; exit 1; }
	@test -f terraform/terraform.tfvars || { echo "create terraform/terraform.tfvars from terraform.tfvars.example"; exit 1; }

# terraform apply; the local_file resource writes ansible/inventory.ini
up: check-token
	$(TF) init -input=false
	$(TF) apply -input=false

provision:
	$(ANSIBLE) site.yml $(if $(MARCH_REF),-e march_ref=$(MARCH_REF))

bench:
	$(ANSIBLE) bench.yml -e n=$(N) -e pushes=$(PUSHES) -e 'steps="$(STEPS)"'

results:
	mkdir -p $(RESULTS)/$(STAMP)
	$(ANSIBLE) results.yml -e results_local=$(RESULTS)/$(STAMP)
	@echo "results in $(RESULTS)/$(STAMP)"

down: check-token
	$(TF) destroy -input=false

all: up provision bench results
	@echo ""
	@echo "*** DROPLETS ARE STILL RUNNING AND BILLING. Run 'make down' when you are done. ***"

ssh-server:
	@ssh -o StrictHostKeyChecking=no root@$$($(TF) output -raw server_public_ip)

# Local checks (no cloud access)
check:
	cd ansible && ansible-playbook --syntax-check -i inventory.example site.yml bench.yml results.yml
	shellcheck ansible/roles/*/files/*.sh

lint:
	cd ansible && ansible-lint
