# Following a reference payment

Begin with the CLI entry point in src/ui. Follow the request through src/pipeline.py and compare the selected recipient with the configured contacts. Inspect the effective policy before calling the wallet adapter.

To trace a regression, record which stage first changed the expected action. Keep a record of the input fixture identifier and policy version. Consult [the component view](docs/ARCHITECTURE.md) for a boundary-oriented checklist.
