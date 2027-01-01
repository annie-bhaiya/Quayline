# From an invoice to a draft

Open **Scan** from the assistant. The intake page runs on port 5176. It receives the document reference, displays the candidate and asks the user to check it. It has no transaction approval action.

1. Send an image as binary data or a payment request as a JSON text field. The HTTP handler caps binary uploads at 3 MB.
2. Read the QR or invoice locally using [the document reader](../packages/doc-reader/README.md). Compare the network, asset, payee and amount with the original.
3. Stop on disagreement, unreadable fields or an unsupported request. Ask the sender to confirm the destination through a separate channel.
4. Inspect the final payment in the approval window. A recognized QR does not establish merchant identity.

For regression coverage use the clean, conflicting-address, malformed-image and unsupported-network fixtures. Verify that the assistant never receives raw pixels or unfiltered invoice text.
