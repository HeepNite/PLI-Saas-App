# Staff access removal

An authorized manager removing staff access must remove the staff profile, not the person's account. The existing staff removal actions must not report success while a staff role is still effective or the local staff directory still grants access.

- Preserve self-removal and role hierarchy protections and the existing audit trail.
- Retain unrelated metadata, the customer account, attendance, time records and payroll history.
- Reproduce the failure with a synthetic staff user under the provider's metadata merge semantics. Verify the resulting role, local state and response for both removal actions, including failure paths.
