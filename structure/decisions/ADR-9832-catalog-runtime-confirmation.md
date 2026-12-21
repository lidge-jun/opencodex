# ADR-9832: decision recorded under "Effort-clamp observations"

Client catalog recovery needs to know which CLI will read the catalog after a switch.
Full discovery can find a compatible release while the normal priority resolver would
prefer another installation over the newly saved discovery. Checking the existing pin
alone misses that handover. Saving a candidate and rolling it back after a failed check
would expose an unconfirmed selection to other readers and risk undoing a concurrent edit.

Recovery therefore supplies the proposed discovery to the priority resolver in memory.
Both passes use the same ownership checks and exclude PATH-derived candidates. Skipping
PATH when constructing npm roots keeps Windows installation lookups case-insensitive.
The proposed CLI receives no priority or trust from the previous operator pin.

Only a confirmed choice reaches the existing guarded write, which compares the saved
bytes and environment override with the original observation. When confirmation fails,
the caller keeps the previous catalog and the selection file remains unchanged or absent.
