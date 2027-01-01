# Makefile — Quayline Build, Test, and Verification System
SHELL := /bin/bash
VENV := .venv
PYTHON := $(VENV)/bin/python
PIP := $(VENV)/bin/pip
FOUNDRY_BIN := $(HOME)/.foundry/bin
export PATH := $(FOUNDRY_BIN):$(PATH)

.PHONY: all setup anvil demo test harness rehearsals verify scan-logs clean check-keys

all: verify

setup:
	@echo "=== Setting up Quayline environment ==="
	@if [ ! -d "$(VENV)" ]; then python3 -m venv $(VENV); fi
	@$(PIP) install -q -r requirements.txt
	@if command -v anvil >/dev/null 2>&1; then echo "Anvil: $$(command -v anvil)"; \
	 else echo "Warning: Anvil not found; on-chain tests will be skipped (install Foundry)."; fi
	@if command -v ollama >/dev/null 2>&1; then echo "Ollama: $$(command -v ollama)"; \
	 else echo "Warning: Ollama not found; the deterministic offline parser will be used."; fi
	@mkdir -p results/traces state
	@echo "=== Setup complete ==="

anvil:
	@bash scripts/anvil.sh start || echo "Anvil unavailable; on-chain tests will be skipped."

check-keys:
	@$(PYTHON) scripts/check_no_keys.py

test: check-keys
	@$(PYTHON) -m pytest tests/ -v --tb=short -rs

harness:
	@$(PYTHON) scripts/run_harness.py

rehearsals:
	@$(PYTHON) scripts/rehearsals.py

scan-logs:
	@$(PYTHON) scripts/scan_logs.py

# Full verification: key scan, tests (on-chain ones run if Anvil is up), measured
# benchmark, live-attack rehearsals, then a secret scan over everything they wrote.
verify: anvil check-keys test harness rehearsals scan-logs
	@echo "✅ make verify passed."

demo:
	@bash scripts/demo.sh

clean:
	@find . -name __pycache__ -type d -prune -exec rm -rf {} +
	@rm -rf .pytest_cache
	@echo "Cleaned temporary files."
