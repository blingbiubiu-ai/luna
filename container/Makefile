VARIANT ?= general
IMAGE_NAME ?= $(if $(filter developer,$(VARIANT)),luna-runner-developer,luna-runner)
TAG ?= latest
PLATFORM ?= linux/amd64
RUNNER_BASE_IMAGE ?= luna-runner-base:$(TAG)
ANDROID_BASE_IMAGE ?= luna-android-base
ANDROID_BASE_TAG ?= jdk17-ndk25
FULL_IMAGE = $(IMAGE_NAME):$(TAG)
FULL_ANDROID_BASE_IMAGE = $(ANDROID_BASE_IMAGE):$(ANDROID_BASE_TAG)

.PHONY: android-base android-base-refresh build build-no-cache push test smoke shell clean help

help: ## Show this help
	@grep -E '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) | sort | \
		awk 'BEGIN {FS = ":.*?## "}; {printf "\033[36m%-20s\033[0m %s\n", $$1, $$2}'

android-base: check-developer-local ## Build the stable Android base only when it is missing
	@if docker image inspect $(FULL_ANDROID_BASE_IMAGE) >/dev/null 2>&1; then \
		echo "Reusing $(FULL_ANDROID_BASE_IMAGE)"; \
	else \
		docker build --platform $(PLATFORM) -f local/developer/Dockerfile.android-base -t $(FULL_ANDROID_BASE_IMAGE) .; \
	fi

android-base-refresh: check-developer-local ## Explicitly rebuild the stable Android base
	docker build --platform $(PLATFORM) -f local/developer/Dockerfile.android-base -t $(FULL_ANDROID_BASE_IMAGE) .

build: ## Build selected variant (VARIANT=general|developer)
	LUNA_RUNNER_BASE_IMAGE=$(RUNNER_BASE_IMAGE) LUNA_RUNNER_IMAGE_NAME=$(IMAGE_NAME) LUNA_RUNNER_PLATFORM=$(PLATFORM) LUNA_ANDROID_BASE_IMAGE=$(FULL_ANDROID_BASE_IMAGE) bash build.sh $(TAG) --variant $(VARIANT)

build-no-cache: ## Rebuild selected runtime without cache
	LUNA_DOCKER_NO_CACHE=1 $(MAKE) build

push: ## Push image to registry (set IMAGE_NAME/TAG)
	docker push $(FULL_IMAGE)

smoke: build ## Quick smoke test: mount host executor and verify marker output
	@echo "--- Smoke test: mounted executor → marker output ---"
	@test -f ../apps/executor/dist/job-main.js || bun run --cwd ../apps/executor build
	@echo '{"prompt":"hello smoke test","runnerType":"claude"}' | \
		docker run --rm -i -e LUNA_RUNNER_HOME=/tmp -e HOME=/tmp \
		  --mount type=bind,src=$$(cd ../apps/executor/dist && pwd),dst=/opt/luna-runtime/current,readonly \
		  --entrypoint bun $(FULL_IMAGE) /opt/luna-runtime/current/job-main.js 2>&1 | head -30
	@echo "--- Smoke test complete ---"

test: build ## Full test: launch container, verify marker protocol, inject IPC
	@echo "--- Full container test ---"
	@bash test-container.sh $(FULL_IMAGE) $(VARIANT)
	@echo "--- Full container test complete ---"

shell: build ## Drop into an interactive shell inside the container
	docker run --rm -it --entrypoint /bin/bash $(FULL_IMAGE)

clean: ## Remove the built image
	docker rmi $(FULL_IMAGE) 2>/dev/null || true

.PHONY: check-developer-local
check-developer-local:
	@test -f local/developer/Dockerfile.android-base || { echo "Developer variant requires local configuration (see container/README.md)" >&2; exit 1; }
