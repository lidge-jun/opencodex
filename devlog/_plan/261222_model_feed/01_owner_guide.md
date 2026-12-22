# Model feed: what it means for the owner

Status: draft for a decision. Nothing described here is switched on. The app has no trusted key, there is no publishing workflow, and the status shows `no-key`.

## What it is

A small file that every OpenCodex install can download about once an hour. It says how a new model works and what it costs: context size, reasoning levels, a few request rules from a fixed list, and prices with a date. With it, users get correct details for a new model without an app update.

It can only carry facts. It cannot carry web addresses, headers, passwords, code or prompt text.

## What you do once

1. Create a key pair for the feed. The secret half stays with you and signs the file. The public half goes into the app, so the app can check the signature. This key is separate from the key that signs app updates.
2. Keep one offline backup of the secret key and its password.
3. Decide how the publishing workflow may use the key. The recommendation is a protected GitHub environment that asks for your approval on every run.
4. Approve one app release that contains the public key. Installs without that release never use the feed.

Consider a second key pair from the start, stored offline and also trusted by the app. If the first key is lost or stolen, you can then sign with the second one at once.

## What you do for each new model

1. Run one command with the model name. It looks up the published details and prices, writes a draft with a source for each value, and lists what it could not confirm.
2. Check the draft, correct it, and merge it as a normal pull request. The checks refuse unknown rules, missing sources and duplicates.
3. Start the publishing workflow by hand. Installs pick the file up at their next hourly check.

This is needed only to fill in or correct details. A new model that a provider already lists appears without it, with safe default values.

## If the key is lost

Nothing breaks. Installs keep the last file they accepted. You cannot publish a new one until you sign with the second key, or until an app release carries a new public key. Installs that do not update keep the old file.

## If the key is stolen

The key alone is not enough. A thief also needs to change the published file on GitHub.

With both, someone could publish wrong facts. Costs could look wrong, a context size could be set too low, a request rule could make requests for a model fail, or a wrong reasoning level could be offered. Such a file cannot run code, read keys, or send requests to another address. It also cannot sign an app update, because that uses another key.

What to do:

1. Publish a corrected file with the next number. Installs then replace the wrong one.
2. If the thief used a very high number, corrected files with lower numbers are refused. Then an app release is needed that no longer trusts the stolen key.
3. Release an app version without the stolen key. Installs that do not update still trust it. Users can also turn the feed off with one setting.

## Decisions needed from you

1. Whether to use the feed at all.
2. One key or two.
3. Where the secret key is stored, and whether every publishing run needs your approval.

The current design has the feed on by default, with one extra download about once an hour and a setting to turn it off. Say so if you want it the other way round.
