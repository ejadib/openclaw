# PR 145117: settled error probe

One-off evidence for [the review comment](https://github.com/openclaw/openclaw/pull/145117#issuecomment-6993612913). The GitHub Actions push job runs both exact revisions in its matrix. The probe calls the real `agent.wait` handler after a synthetic settled error and after a late generic RPC completion for the same run. Main is a negative control: it must exhibit the known loss of detail. The PR lane must preserve the complete response and show no second assistant or terminal lifecycle event.

Dependency installation skips scripts in a disposable container with network access but no credentials. The handler and any repository generators execute in a separate network-disabled container; no Gateway, tools, providers, or live state are involved. No workflow secrets or write-capable Actions token are provided. This is not a persistence or restart test.
