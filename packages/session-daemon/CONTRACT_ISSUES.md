# Grant compatibility

Compare the browser grant request, the persisted permission and the redemption call. Preserve the delegator, delegate, token, recipient, start time, period duration and period amount. Document the unit of each number and reject out-of-range conversions.

Check an expired permission, a changed payee and a repeated request at the period boundary. A provider that cannot represent the expected caveats should leave the operation unavailable.
