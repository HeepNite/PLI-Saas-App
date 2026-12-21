# Resolved contract

Use the existing text normalization as the basis for the name-only equality check in Clerk coverage. Collapse whitespace after trimming and lowercasing; do not replace the values used in diagnostics or storage. The bulk sync uses coverage for its missing-user list only, not for name differences.
