# Testing AppSec-Owned Code

For the plugin test environment (`PLUGINS`, `SPEC`, `SERVICES`, exporter variables), follow the `Testing` section in
`AGENTS.md`. Match `PLUGINS` to the job in `.github/workflows/appsec.yml` or `aiguard.yml`.

| Area | Command |
|---|---|
| AppSec, API Security, IAST unit | `npm run test:appsec` |
| AppSec plugin specs | `PLUGINS="express\|router" npm run test:appsec:plugins` (`:ci` on first run) |
| AppSec integration | `./node_modules/.bin/mocha --timeout 60000 integration-tests/appsec/<file>.spec.js` |
| AI Guard unit | `npm run test:aiguard` |
| AI Guard integration | `./node_modules/.bin/mocha --timeout 60000 integration-tests/aiguard/<file>.spec.js` |

## Assert outcomes

Assert the WAF event, the blocking response, the abort error, the reported attributes, and the metrics. A tag alone
doesn't count.

Turn each reviewer scenario into a regression test. Cover its siblings too: concurrent requests, reverse order,
error handlers, and remote-config activation after startup.

## Shared state

When a plugin spec fails only in the full `PLUGINS` run, look for a leak from an earlier spec before changing the
failing one.
