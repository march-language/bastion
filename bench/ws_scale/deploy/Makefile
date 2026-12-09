# Reproduce the 1M-WebSocket run on DigitalOcean. Run from this directory.
#
#   export DIGITALOCEAN_TOKEN=...            # never write it to a file
#   cp terraform/terraform.tfvars.example terraform/terraform.tfvars   # then edit
#   make all N=1000000 PUSHES=10
#   make down                                # droplets bill until you run this
#
# Variables: N (default 1000000), PUSHES (10), STEPS (sweep fractions of N),
# MARCH_REF (March ref to build; also passed to terraform by `make up`),
# AUTO_APPROVE=1 (adds -auto-approve to `terraform apply`, for non-interactive
# `make all`; `make down` always asks for confirmation).

N         ?= 1000000
PUSHES    ?= 10
STEPS     ?= 0.01 0.1 0.5 1
MARCH_REF ?=
AUTO_APPROVE ?=

TF      := terraform -chdir=terraform
ANSIBLE := cd ansible && ansible-playbook
RESULTS := $(abspath ../results)
STAMP   := $(shell date -u +%Y%m%dT%H%M%SZ)

.PHONY: up provision bench results down all check-token check-ref check lint ssh-server

check-token:
	@test -n "$$DIGITALOCEAN_TOKEN" || { echo "export DIGITALOCEAN_TOKEN first (it is not stored anywhere)"; exit 1; }
	@test -f terraform/terraform.tfvars || { echo "create terraform/terraform.tfvars from terraform.tfvars.example"; exit 1; }

# Fail before any droplet exists if the March ref cannot be built later.
# Ref = MARCH_REF, else march_ref from terraform.tfvars, else the variables.tf default.
check-ref:
	@ref="$(MARCH_REF)"; \
	[ -n "$$ref" ] || ref=$$(sed -n 's/^[[:space:]]*march_ref[[:space:]]*=[[:space:]]*"\(.*\)".*/\1/p' terraform/terraform.tfvars 2>/dev/null | head -1); \
	[ -n "$$ref" ] || ref=$$(awk '/variable "march_ref"/{f=1} f && /default/{gsub(/.*= *"|".*/,""); print; exit}' terraform/variables.tf); \
	repo=$$(sed -n 's/^march_repo: *//p' ansible/group_vars/all.yml); \
	case "$$ref" in *[!0-9a-f]*|"") ;; *) echo "march_ref $$ref looks like a SHA; skipping ls-remote"; exit 0;; esac; \
	echo "checking March ref '$$ref' in $$repo"; \
	git ls-remote --exit-code "$$repo" "refs/heads/$$ref" "refs/tags/$$ref" >/dev/null || { \
	  echo "March ref '$$ref' not found upstream. The default (perf/ws-green-threads) is not published yet;"; \
	  echo "pass an existing ref: make up MARCH_REF=<tag-or-branch> (and the same for make provision)."; exit 1; }

# terraform apply (asks for confirmation unless AUTO_APPROVE=1); the local_file
# resource writes ansible/inventory.ini
up: check-token check-ref
	$(TF) init -input=false
	$(TF) apply $(if $(AUTO_APPROVE),-auto-approve) $(if $(MARCH_REF),-var march_ref=$(MARCH_REF))

provision:
	$(ANSIBLE) site.yml $(if $(MARCH_REF),-e march_ref=$(MARCH_REF))

# On any failure, cleanup.yml runs against EVERY host (stops ws-load and ws-bench,
# saves journals, writes FAILED.<ts>.json on the server), then make exits non-zero.
bench:
	cd ansible && { ansible-playbook bench.yml -e n=$(N) -e pushes=$(PUSHES) -e 'steps="$(STEPS)"' \
	  || { echo "bench failed; running cleanup.yml on all hosts"; ansible-playbook cleanup.yml; exit 1; }; }

results:
	mkdir -p $(RESULTS)/$(STAMP)
	$(ANSIBLE) results.yml -e results_local=$(RESULTS)/$(STAMP)
	@echo "results in $(RESULTS)/$(STAMP)"

down: check-token
	$(TF) destroy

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
