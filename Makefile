# Quayline top-level targets. llama-server is never launched from here.
PKGS := shared vault simulator session-daemon doc-reader orchestrator ui web mcp

.PHONY: build test e2e demo typecheck

build:
	cmake -S kernel -B kernel/build -DCMAKE_BUILD_TYPE=Release
	cmake --build kernel/build -j8

typecheck:
	@for p in $(PKGS); do echo "tsc $$p"; npx tsc -p packages/$$p || exit 1; done
	npx tsc -p scripts
	npx tsc -p harness

test: build typecheck
	ctest --test-dir kernel/build --output-on-failure
	sh scripts/test.sh

e2e: build
	npx tsx scripts/e2e.ts

# Starts the stack, serves the UI (packages/web; QUAYLINE_UI=classic for packages/ui) and opens its three windows in your browser.
# Alternate UI ports when 5173/5174/5176 are taken:  QUAYLINE_CHAT_PORT=5183 QUAYLINE_APPROVAL_PORT=5184 QUAYLINE_INTAKE_PORT=5186 make demo
demo: build
	npx tsx scripts/dev-stack.ts --ui --contacts
