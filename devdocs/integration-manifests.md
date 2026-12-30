# Integration manifests

An integration manifest is a YAML file that describes what a Datadog integration instruments: its name, the npm
packages that activate it, the kinds of operations it covers, and the systems it is bound to. It lets tooling inspect
integrations without parsing tracer code. The tracer never loads manifests, and they are not published to npm.

Each manifest sits next to its plugin, at `packages/datadog-plugin-<name>/<name>.manifest.yaml`. For example,
`packages/datadog-plugin-redis/redis.manifest.yaml`:

```yaml
_v: 1
name: redis
display_name: Redis
description: Instruments Redis client commands, recording command details, connection metadata, and errors.
packages:
- name: '@node-redis/client'
- name: '@redis/client'
- name: redis
category:
- db.client
systems:
- redis
creation_date: '2018-05-10'
```

Each public plugin should have one manifest, however many packages or services it covers. Public plugins are the keys of
the `Plugins` interface in `index.d.ts`, except the abstract `web` plugin. Internal, helper, and test-only plugin
directories do not need a manifest.

## Schema

The public [Integration Manifest v1 JSON Schema][schema] is the source of truth for the format and for the allowed
`category` and `systems` values. It is shared by all Datadog tracing libraries and gains new values over time, so
humans and coding agents must fetch the current version instead of relying on memory or on values copied from another
manifest:

```bash
curl -fsSL https://raw.githubusercontent.com/DataDog/schema/main/integration-manifest/v1/manifest.schema.json
```

The [schema README][schema-readme] covers versioning.

## Fields

All eight fields are required, and unknown fields are rejected. Keep them in this order:

| Field | How to fill it in |
| --- | --- |
| `_v` | Always `1`. |
| `name` | The plugin's key in the `Plugins` interface, copied exactly. It is also the `<name>` in the directory and file names. |
| `display_name` | The official spelling of the library or product name, not a title-cased `name`. |
| `description` | One concise sentence, normally starting with "Instruments", that covers each distinct kind of behavior Datadog instruments. Leave out method lists and library features that Datadog does not instrument. |
| `packages` | The public npm packages that activate the integration, sorted by name. Use `[]` for Node.js built-in modules and globals. Version ranges do not belong here. |
| `category` | Every kind of customer-facing operation the integration instruments, sorted. Use `other` only on its own, after checking that no other category applies. |
| `systems` | The specific systems, providers, services, or platforms the integration is bound to, sorted. Use `[]` when none qualifies. |
| `creation_date` | The quoted `'YYYY-MM-DD'` author date of the commit that first added working instrumentation. |

The enums alone are not enough to choose `category` and `systems` values. Read the rules and definitions in these schema
annotations, which validators ignore:

- `properties.category`: `x-category-applicability` and `x-category-definitions`
- `properties.systems`: `x-system-applicability` and `x-system-definitions`

Choose values from what the integration does. A package name, a span tag, or an underlying transport is not enough on
its own. A category whose `signal_scope` is `trace` needs spans for that operation, created by the integration or by an
instrumented library it calls. Adding tags to another operation's span is not enough.

Never invent a value. If the integration needs one that the schema lacks, follow [Proposing a value][propose-value] in
the schema repository.

## Add a manifest

1. Fetch the [schema](#schema) and read its `category` and `systems` rules.
2. Read both the instrumentation and the plugin source, including shared base classes. Tests and docs can confirm what
    you find, but the source decides.
3. For `packages`, start from the npm packages that `packages/dd-trace/src/plugins/index.js` maps to the plugin, and
    keep those that the instrumentation hooks. Also include packages that users install directly but that are
    instrumented through a shared dependency, such as the AWS SDK clients for services with dedicated handling. Leave
    out file paths, `node:` names, and loader aliases.
4. For `creation_date`, start from the commit that added the plugin, then follow moves, renames, and refactors back to
    the first working instrumentation:

    ```bash
    git log --follow --diff-filter=A --date=short --format='%h %ad %s' -- packages/datadog-plugin-<name>/src/index.js
    ```

    Read each commit before using its date, because `--follow` can jump to a different plugin that this one was copied
    from.
5. [Validate the manifest](#validate-a-manifest).

## Validate a manifest

Validate every manifest you add or change against the public schema before opening a pull request. CI does not do this
for you. Any JSON Schema draft-07 validator that reads YAML works, for example [check-jsonschema][check-jsonschema]:

```bash
check-jsonschema \
  --schemafile https://raw.githubusercontent.com/DataDog/schema/main/integration-manifest/v1/manifest.schema.json \
  packages/datadog-plugin-<name>/<name>.manifest.yaml
```

If you run the validator through a tool that downloads it, such as `uvx` or `pipx run`, pin an exact version.

A passing result covers structure and allowed values only. Check by hand that the values match the source, that lists
are sorted, and that `creation_date` is not in the future.

## Keep a manifest up to date

Bug fixes, refactors, new tags, new options, and supported-version changes rarely need a manifest change. Update the
manifest in the same pull request when:

- The npm packages that activate the integration change (`packages`).
- The integration starts or stops instrumenting a kind of operation (`category`).
- It gains or loses support for a specific system (`systems`).
- The `description` is no longer accurate.
- The plugin is renamed (`name`, the file name, and possibly `display_name`).

Change `creation_date` only to correct a mistake. When a plugin is removed, delete its manifest too.

[schema]: https://github.com/DataDog/schema/blob/main/integration-manifest/v1/manifest.schema.json
[schema-readme]: https://github.com/DataDog/schema/blob/main/integration-manifest/README.md
[propose-value]: https://github.com/DataDog/schema/blob/main/integration-manifest/README.md#proposing-a-value
[check-jsonschema]: https://github.com/python-jsonschema/check-jsonschema
