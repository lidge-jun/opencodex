# ADR-9280: decision recorded under "Effort-clamp observations"

The caller uses a successful recovery as authorization to write the client catalog.
An existing discovery whose ownership or version cannot be verified gives no evidence
that another installation would be an upgrade. Recovery stops in that case and still
allows replacement of an absent absolute path.

The in-memory check in ADR-9832 keeps rejected candidates off disk. An installation can
also change between that check and the selection write. Recovery therefore repeats the
priority check and reads the effective CLI's reasoning levels after saving a replacement.
The process-local selection gate covers this final check. A failure restores the previous
bytes or absence only while the observed file still matches the replacement. An unconditional
restore could overwrite a different choice.

Recovery pays for an extra probe on the replacement path. Independent processes can
observe the provisional selection or change files between observations. Recovery cannot
guarantee that the CLI remains installed after it returns to the catalog writer.
