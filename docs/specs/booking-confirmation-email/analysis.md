# DEV compatibility

The preview branch and the original implementation have divergent histories. The preview at 7ec75d98 has no booking email module. A three-way patch check found conflicts in the Stripe webhook, package route, three checkout/package tests and both package manifests. Keep DEV's booking, kiosk, QR, payment and validation logic. Apply only the email additions and reconcile the tests against DEV's existing contracts. Do not merge the source branch wholesale.
