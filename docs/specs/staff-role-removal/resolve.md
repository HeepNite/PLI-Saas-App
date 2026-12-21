# Removal contract

Both the team board's DELETE and PATCH `remove_staff` currently omit keys in a merge update. Omission can preserve a role. Send explicit deletion markers for staff keys in each metadata source read by PLI. Keep unrelated roles and metadata. Check the provider result before persisting success.

Use existing manager checks, forbid self-removal and protect owners on both routes. Keep the staff account as a `removed` record with null staff categories; preserve its ID and history. Persist the role transition and route-specific audit together. Fail visibly on incomplete removal, allow a retry, and prevent stale staff data from granting access or relisting the removed user. No bulk synchronization, new endpoint, schema change, customer deletion or account ban.
