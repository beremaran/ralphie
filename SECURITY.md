# Security policy

## Supported versions

Security fixes land in the latest minor release only. Ralphie is a side
project maintained in spare time; there is no backport policy.

## Reporting a vulnerability

Please do not open a public issue for a suspected vulnerability. Email
berke@beremaran.com with:

- what you observed and the impact you believe it has;
- how to reproduce it — the command, the config, and the harness and role
  involved;
- the run's diagnostic report if you generated one. It is redacted, but
  review it before sharing.

## Scope notes

- Ralphie runs with your GitHub and git authority. Read the
  [safety model](docs/safety.md) before enabling mutations; misconfiguration
  is the most likely way Ralphie does something you did not intend.
- Ralphie never stores model credentials; each harness CLI keeps its own
  login. Reports about a harness's own credentials belong to that vendor.
- Diagnostic reports and run history can contain repository names, issue
  titles, and transcripts. Treat them as sensitive when sharing.

This is a best-effort, no-SLA commitment: expect a response within about a
week, faster if the report is sharp.
