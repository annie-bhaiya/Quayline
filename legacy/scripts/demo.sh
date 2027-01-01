#!/usr/bin/env bash
# scripts/demo.sh — Quayline End-to-End Demonstration Script
# Automates the 8-scene storyboard from workflow.md Phase 9

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORKSPACE_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$WORKSPACE_ROOT"

echo "=================================================================="
echo "    QUAYLINE FOR AI & ETHEREUM WALLETS  "
echo "              Automated 8-Scene Demonstration Script              "
echo "=================================================================="
echo ""

# Ensure virtual environment is active
PYTHON="$WORKSPACE_ROOT/.venv/bin/python"
if [ ! -f "$PYTHON" ]; then
    echo "Virtual environment not found at .venv. Running make setup..."
    make setup
fi

# 1. Static Keyless Architecture Scan
echo "[Step 1/3] Running Static Keyless Scan (Invariant I1)..."
$PYTHON scripts/check_no_keys.py
echo ""

# 2. Run Live-Attack Rehearsal Suite
echo "[Step 2/3] Running Live-Attack Rehearsal Suite (Section 12)..."
$PYTHON scripts/rehearsals.py
echo ""

# 3. Run the 8-Scene Storyboard Demonstration
echo "[Step 3/3] Running 8-Scene Storyboard Demonstration..."
$PYTHON scripts/demo_runner.py
echo ""

# 4. Automated Log Secret Scan
echo "Running automated log secret scan to ensure zero leaks..."
$PYTHON scripts/scan_logs.py
echo ""

echo "=================================================================="
echo "         DEMONSTRATION & VERIFICATION COMPLETED SUCCESSFULLY      "
echo "=================================================================="
