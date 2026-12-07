SHELL := /bin/bash
.DEFAULT_GOAL := help
ENV_DIR := infra/environments/lab
PROFILE ?=
SERVICE ?= control

.PHONY: help init doctor lint test test-e2e build release bootstrap-state preflight plan apply deploy verify \
        gpu-start gpu-stop status logs backup restore benchmark destroy-plan

help: ## Show this help
	@grep -E '^[a-z-]+:.*## ' $(MAKEFILE_LIST) | awk -F ':.*## ' '{ printf "  %-16s %s\n", $$1, $$2 }'

init: ## Interactive setup: AWS profile, settings, state bucket, secrets (./init.sh)
	@./init.sh

doctor: ## Check local tools
	@scripts/doctor.sh

lint: ## Typecheck, ruff, shellcheck, terraform fmt/validate (no AWS)
	bun x tsc -p tsconfig.json --noEmit
	cd apps/dashboard && bun x vue-tsc --noEmit
	cd gpu && uv run ruff check .
	terraform -chdir=infra fmt -check -recursive
	terraform -chdir=infra/bootstrap init -backend=false -input=false >/dev/null && terraform -chdir=infra/bootstrap validate
	terraform -chdir=$(ENV_DIR) init -backend=false -input=false >/dev/null && terraform -chdir=$(ENV_DIR) validate
	@if command -v shellcheck >/dev/null; then shellcheck -x init.sh start-worker.sh scripts/*.sh scripts/host/*.sh cloud-init/lab-bootstrap.sh worker/bin/lab worker/sandbox/entrypoint.sh; else echo "shellcheck not installed: skipped"; fi
	@if command -v tflint >/dev/null; then cd $(ENV_DIR) && tflint --recursive; else echo "tflint not installed: skipped"; fi

test: ## All local tests: TypeScript, Python, Terraform (mock provider). Never touches AWS
	bun test
	cd gpu && uv run pytest
	terraform -chdir=$(ENV_DIR) init -backend=false -input=false >/dev/null && terraform -chdir=$(ENV_DIR) test

test-e2e: ## Dashboard browser tests against the labelled mock control plane (needs: bun x playwright install chromium-headless-shell)
	cd apps/dashboard && bun run build && BUN="$$(command -v bun)" bun x playwright test -c ../../tests/e2e/playwright.config.ts

build: ## Build the release bundle into dist/ (local only)
	@scripts/build-release.sh

release: build ## [AWS] Upload the bundle to S3 under its hash and pin it for Terraform
	@scripts/publish-release.sh

bootstrap-state: ## [AWS] Create the Terraform state and artifact buckets
	@scripts/bootstrap-state.sh

preflight: ## [AWS, read-only] Account, quotas, instance offerings, AMIs, secrets
	@scripts/preflight.sh

plan: ## [AWS, read-only] Write and show the Terraform plan
	@scripts/tf.sh plan

apply: ## [AWS, costs start] Apply the reviewed plan after confirmation
	@scripts/tf.sh apply

deploy: ## [AWS] Roll the pinned release out to the worker (GPU updates at its next boot)
	@scripts/deploy.sh

verify: ## [AWS, read-only] Check the deployment; never starts the GPU (scripts/verify-deployment.sh --wake to include it)
	@scripts/verify-deployment.sh

status: ## [AWS, read-only] Lab status from the worker; never starts the GPU
	@scripts/lab-remote.sh status

gpu-start: ## [AWS, paid] Start the GPU through the lab (PROFILE=<id> to preload a model)
	@scripts/lab-remote.sh gpu start --wait $(if $(PROFILE),--model $(PROFILE),)

gpu-stop: ## [AWS] Gracefully stop the GPU (scripts/stop-gpu.sh --ec2 for the emergency path)
	@scripts/stop-gpu.sh

logs: ## [AWS, read-only] Service logs: SERVICE=control|gateway|supervisor|idle-guard|engine|firstboot
	@scripts/lab-remote.sh logs $(SERVICE)

backup: ## [AWS] Back up worker databases and research records to S3 now
	@scripts/backup.sh

restore: ## [AWS] List backups (scripts/restore.sh <name> [--apply] to restore one)
	@scripts/restore.sh --list

benchmark: ## [AWS, paid] How to run a benchmark for PROFILE (uses GPU time; needs a loaded, verified profile)
	@test -n "$(PROFILE)" || { echo "usage: make benchmark PROFILE=<profile-id>"; exit 64; }
	@echo "Benchmarks are started from the dashboard's Benchmarks page (workload, repetitions, cost confirmation)."
	@echo "Profile $(PROFILE) must be loaded first: make gpu-start PROFILE=$(PROFILE)"
	@scripts/lab-remote.sh model status

destroy-plan: ## [AWS, read-only] Show what a destroy would remove; never destroys
	@scripts/tf.sh destroy-plan
