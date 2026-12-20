---
title: Codex Desktop routed mode
description: Keep Send available in Codex Desktop on an exhausted ChatGPT account while another OpenCodex provider is available, set up with one confirmation.
---

This page continues
[Experimental Windows desktop compatibility](/guides/codex-integration/#experimental-windows-desktop-compatibility)
in the Codex integration guide. The certificate, Desktop authorization, routing checks and startup
preference described there apply here unchanged.

## Set up everything

To keep Send open while the ChatGPT account is exhausted and another provider is available,
use **Set up everything** after authorizing Desktop actions. One confirmation prepares and trusts
the certificate, starts the service, turns on **Resume observation when OpenCodex starts** and
**Keep Send open while another provider is available**, and starts that routed policy immediately.
An enabled API provider with an active key can count even when it has no quota endpoint.
Its own billing and rate limits still apply. A provider with a reported exhausted quota does not count.
An already prepared certificate is trusted only if it still has the fingerprint shown when you
confirmed. If setup stops partway, choose **Refresh status**, resolve any reported prerequisite,
then choose **Set up everything** and confirm again; steps already done are skipped. When setup
succeeds, save drafts, close Codex and choose **Open Codex** in the panel.

If setup stops after it saved the startup preferences, for example because the routed activation
was refused or its reply was lost, the panel reports two separate results. The saved preferences
stay on and apply at the next OpenCodex start. The current service state is shown next to them and
may still be observation. Nothing is retried automatically.

If the panel says native routing no longer matches, review the integration, save drafts and close
Codex. Choose **Stop service**, then **Set up everything** to verify the current routing before using
**Open Codex** again. You can reuse the trusted certificate.

## At each OpenCodex start

Once both startup preferences are on, each OpenCodex start resumes observation and the routed
policy without any action or code. If startup observation cannot start (a missing prerequisite or
the startup sync failing as described in the Codex integration guide), the service stays off and
the proxy logs a warning.
If observation starts but the routed activation is refused, the service keeps observing and the
proxy warns that only the routed policy did not start. Interactive panel actions, including
**Open Codex** after a
normal Codex launch or update and changing these settings, still require valid Desktop
authorization; once it expires, obtain a new one-use code and authorize again. The
routed toggle saves `"desktopCompatibility": { "startOnProxyStart": true, "routedProviderUnlock": true }`
and also moves a running service into or out of the routed policy at once, ending a running
3-minute trial first. The correction stays account-wide: GPT turns still reach the exhausted
account and fail upstream.
