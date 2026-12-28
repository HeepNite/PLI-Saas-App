# DEV decisions

1. Only codex/develop may receive the final integration. Keep the tracker in draft while reviewing the dependent changes. Reference #898 without closing it.
2. Preserve the server-owned public-web provenance, immutable recipient and class snapshot, disabled behavior and attendance-level deduplication described in requirements.md. Do not infer provenance from a request body or QR presentation.
3. Carry the additive schema definition and migration file as source only. Neither installation nor build may apply it. Do not copy credentials or enable delivery. DEV and production have separate configuration entries; this does not establish database isolation.
4. Check each change against its immediate parent. Test with fakes first. No write tests against shared or unverified databases; any live test needs separate scope and proof of isolation.
