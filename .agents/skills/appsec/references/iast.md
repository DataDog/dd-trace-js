# IAST

Code: `src/appsec/iast/`. The rewriters (`taint-tracking/rewriter.js`, `taint-tracking/rewriter-esm.mjs`) rewrite
user code to call `taint-tracking/csi-methods.js`, and taint state lives in `@datadog/native-iast-taint-tracking`.

## Rules

- A CSI method runs inside rewritten customer code, so it must never throw.
- Compile a module body once per rewriter hook.
- Keep redaction regexes linear. Values over the evidence limit count as sensitive without running the pattern.
  Measure every pattern change, and bump the registry entry's implementation letter when the pattern changes.
- When tainting DB rows, skip binary values and inherited keys, and respect `DD_IAST_DB_ROWS_TO_TAINT`.
- Test redaction by asserting sensitive values are absent from reported evidence.

## Native taint tracking

- Mirror the ECMA-262 operation the JS method uses (for example `ToIntegerOrInfinity`).
- User `valueOf` can remove the transaction while arguments are converted. Convert arguments before the lookup, and
  test it with a `valueOf` that calls `removeTransaction`.
- Run the `dd-native-iast-taint-tracking-js` repository's ASAN test before you trust a memory fix.

## Tests

Assert the vulnerability type, location, and redacted evidence. Rewriter changes cover CJS, ESM, and the esbuild
integration tests.
