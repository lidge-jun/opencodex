# ADR-6973: decision recorded under "Effort-clamp observations"

On macOS, keeping a working CLI selected after automatic discovery could leave Desktop
using a shared catalog that omitted Persistent. The app's launcher can be a shell script
that fails individual signature verification even when the nested executable is signed.

The resolver probes the nested executable through the same identity and trust checks as
other app candidates. An automatic handover requires a discovered non-app CLI below
0.177.0 and a verified nested CLI at or above that version. This keeps the catalog and its
version evidence together. Borrowing another runtime's effort list could advertise a mode
the selected CLI rejects. Always choosing the newest app would also change working setups
that already support Persistent.

The bounded catalog probe can now check an additional executable in each conventional
bundle while an old discovery remains active. Manual pins and environment overrides retain
priority. A successful handover updates the saved selection for other OpenCodex consumers.
