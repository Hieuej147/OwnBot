# Model gateway rules

- Keep owner credentials on the host. Accept inference only from the protected Unix socket with a current run capability.
- Use fixed provider routes and allowlisted headers. Never log request or response bodies, credential files, URLs with queries, or headers.
- Serialize refresh per owner account. Persist an OAuth refresh before releasing its lease.
- Use fake credentials and injectable upstreams in tests.
