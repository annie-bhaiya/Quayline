# Connecting the local privacy sidecar

The TypeScript adapter in `packages/orchestrator/src/privacyLayer.ts` manages local filtering. The Python entry point is `privacy_layer/sidecar.py`. Keep its process lifetime separate from any hosted model session.

## Integration check

Start with a synthetic contact and a mock provider. Observe the serialized provider request at the mock boundary. Ensure the private name stays local and a returned reference resolves only within the initiating session. Restart the sidecar during a second turn and confirm unresolved references are not treated as addresses.

On an unavailable filter, keep sensitive input local. Record the error category and component version. Exclude raw input and replacement tables from diagnostic output. See [the privacy test plan](../eval/privacy/README.md).
