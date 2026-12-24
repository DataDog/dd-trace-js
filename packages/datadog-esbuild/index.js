'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { fileURLToPath } = require('node:url')

const instrumentations = require('../datadog-instrumentations/src/helpers/instrumentations')
const {
  DIAGNOSTICS_CHANNEL_PATTERN,
  MODULE_URL,
  REPLACED_MODULE_PATTERN,
  UNSUPPORTED_DEPENDENCY_PATTERN,
  isWorkersBuild,
  replaceModule,
} = require('../datadog-instrumentations/src/helpers/bundler-cloudflare-workers')
const { createEsmResolver, createEsmWrapper } = require('../datadog-instrumentations/src/helpers/bundler-esm-exports')
const { getGitMetadataBanner, isESMFile } = require('../datadog-instrumentations/src/helpers/bundler-utils')
const extractPackageAndModulePath = require('../datadog-instrumentations/src/helpers/extract-package-and-module-path')
const hooks = require('../datadog-instrumentations/src/helpers/hooks')
const { createBundlerRewriter } = require('../datadog-instrumentations/src/helpers/rewriter')
const { getRewriteTarget, isRewriteTargetName } = require('../datadog-instrumentations/src/helpers/rewriter/targets')
const { getValueFromEnvSources } = require('../dd-trace/src/config/helper')
const log = require('./src/log')

const ESM_INTERCEPTED_SUFFIX = '._dd_esbuild_intercepted'
// esbuild requires an absolute path in the file namespace, and on Windows that needs a drive letter.
const INTERNAL_ESM_INTERCEPTED_PREFIX = path.resolve('/_dd_esm_internal_') + path.sep
// User bundles may not have dc-polyfill next to the target package.
const DC_MODULE = require.resolve('dc-polyfill').replaceAll('\\', '/')
const DC_MODULE_LITERAL = JSON.stringify(DC_MODULE)
// Keep the marker split so source-map scanners do not treat this literal as this file's map.
// eslint-disable-next-line unicorn/no-useless-concat
const SOURCE_MAP_PREFIX = '//# sourceMapping' + 'URL=data:application/json;base64,'

let rewriter
let bundlerRewrite

for (const hook of Object.values(hooks)) {
  if (hook !== null && typeof hook === 'object') {
    hook.fn()
  } else {
    hook()
  }
}

function moduleOfInterestKey (name, file) {
  return file ? `${name}/${file}` : name
}

const builtinModules = new Set(require('module').builtinModules)

function addModuleOfInterest (name, file) {
  if (!name) return

  modulesOfInterest.add(moduleOfInterestKey(name, file))

  if (builtinModules.has(name)) {
    modulesOfInterest.add(moduleOfInterestKey(`node:${name}`, file))
  }
}

const modulesOfInterest = new Set()
// Packages with a hooked file. All their entry points must resolve like that file (see the onResolve handler).
const packagesWithHookedFile = new Set()

for (const [name, instrumentation] of Object.entries(instrumentations)) {
  for (const entry of instrumentation) {
    addModuleOfInterest(name, entry.file)
    if (entry.file) packagesWithHookedFile.add(name)
  }
}

const CHANNEL = 'dd-trace:bundler:load'

const builtins = new Set()

for (const builtin of builtinModules) {
  builtins.add(builtin)
  builtins.add(`node:${builtin}`)
}

const BUILTIN_PATTERN = new RegExp(`^(?:node:.+|${[...builtinModules].join('|')})$`)

// eslint-disable-next-line eslint-rules/eslint-process-env
const DD_IAST_ENABLED = process.env.DD_IAST_ENABLED?.toLowerCase() === 'true' || process.env.DD_IAST_ENABLED === '1'
const DD_BUNDLER_INJECT_GIT_METADATA = getValueFromEnvSources('DD_BUNDLER_INJECT_GIT_METADATA') !== false

module.exports.name = 'datadog-esbuild'

function isESMBuild (build) {
  // check toLowerCase? to be safe if unexpected object is there instead of a string
  const format = build.initialOptions.format?.toLowerCase?.()
  const outputFile = build.initialOptions.outfile?.toLowerCase?.()
  const outExtension = build.initialOptions.outExtension?.['.js']
  return format === 'esm' || outputFile?.endsWith('.mjs') || outExtension === '.mjs'
}

module.exports.setup = function (build) {
  const workersBuild = isWorkersBuild(build.initialOptions.conditions)
  // As Wrangler does. Integrations tell some objects apart by the name of their class, and esbuild renames classes with
  // the same name as another, even without minifying.
  if (workersBuild) build.initialOptions.keepNames ??= true

  if (build.initialOptions.minify && !build.initialOptions.keepNames) {
    throw new Error(
      'Using --minify without --keep-names will break some dd-trace behavior. Refusing to bundle.'
    )
  }

  if (DD_IAST_ENABLED) {
    const iastRewriter = require('../dd-trace/src/appsec/iast/taint-tracking/rewriter')
    rewriter = iastRewriter.getRewriter()
  }

  const isSourceMapEnabled = !!build.initialOptions.sourcemap ||
    ['internal', 'both'].includes(build.initialOptions.sourcemap)
  const externalModules = new Set(build.initialOptions.external || [])
  const externalPaths = getExternalPaths(externalModules, build.initialOptions.absWorkingDir)
  const allPackagesExternal = build.initialOptions.packages === 'external'
  const aliases = Object.keys(build.initialOptions.alias || {})
  // A plugin result bypasses the aliases.
  const isAliased = (/** @type {string} */ specifier) =>
    aliases.some(alias => specifier === alias || specifier.startsWith(`${alias}/`))
  build.initialOptions.banner ??= {}
  build.initialOptions.banner.js ??= ''
  if (DD_IAST_ENABLED) {
    build.initialOptions.banner.js =
      `globalThis.__DD_ESBUILD_IAST_${isSourceMapEnabled ? 'WITH_SM' : 'WITH_NO_SM'} = true;
      ${isSourceMapEnabled ? `globalThis.__DD_ESBUILD_BASEPATH = '${require('../dd-trace/src/util').ddBasePath}';` : ''}
${build.initialOptions.banner.js}`
  }

  if (workersBuild) configureWorkersBuild(build)

  const esmBuild = isESMBuild(build)
  const moduleUrl = workersBuild ? MODULE_URL : 'import.meta.url'
  if (
    esmBuild &&
    !build.initialOptions.banner.js.includes('import { createRequire as $dd_createRequire } from \'module\'')
  ) {
    build.initialOptions.banner.js = `import { createRequire as $dd_createRequire } from 'module';
import { fileURLToPath as $dd_fileURLToPath } from 'url';
import { dirname as $dd_dirname } from 'path';
globalThis.require ??= $dd_createRequire(${moduleUrl});
globalThis.__filename ??= $dd_fileURLToPath(${moduleUrl});
globalThis.__dirname ??= $dd_dirname(globalThis.__filename);
${build.initialOptions.banner.js}`
  }

  // Bake DD_GIT_* into the banner unless DD_BUNDLER_INJECT_GIT_METADATA=false (stable artifact hashes).
  if (DD_BUNDLER_INJECT_GIT_METADATA) {
    const banner = getGitMetadataBanner(log)
    if (banner) {
      build.initialOptions.banner ??= {}
      build.initialOptions.banner.js = `${banner}${build.initialOptions.banner.js ?? ''}`
    }
  } else {
    log.debug('Skipping git metadata injection (DD_BUNDLER_INJECT_GIT_METADATA=false)')
  }

  let resolver

  build.onEnd(async () => {
    const activeResolver = resolver
    resolver = undefined
    await activeResolver?.close()
  })

  build.onResolve({ filter: /.*/ }, args => {
    if (externalModules.has(args.path)) {
      // Internal Node.js packages will still be instrumented via require()
      log.debug('EXTERNAL: %s', args.path)
      return
    }

    // TODO: Should this also check for namespace === 'file'?
    if (!modulesOfInterest.has(args.path) &&
        args.path.startsWith('@') &&
        !isRewriteTargetName(args.path.split('/', 2).join('/')) &&
        !args.importer.includes('node_modules/')) {
      // This is the Next.js convention for loading local files
      log.debug('@LOCAL: %s', args.path)
      return
    }

    const useImportConditions = args.kind === 'import-statement' || args.kind === 'dynamic-import'
    let fullPathToModule
    try {
      fullPathToModule = dotFriendlyResolve(args.path, args.resolveDir, useImportConditions)
    } catch {
      log.warn('Unable to find "%s". Unless it\'s dead code this could cause a problem at runtime.', args.path)
      return
    }

    if (args.path.startsWith('.') && !args.importer.includes('node_modules/')) {
      // It is local application code, not an instrumented package
      log.debug('APP: %s', args.path)

      return {
        path: fullPathToModule,
        pluginData: {
          path: args.path,
          full: fullPathToModule,
          applicationFile: true,
        },
      }
    }

    const extracted = extractPackageAndModulePath(fullPathToModule)

    const internal = builtins.has(args.path)
    const target = getRewriteTarget(fullPathToModule.replaceAll('\\', '/'))
    const isModuleOfInterest = modulesOfInterest.has(args.path) ||
      modulesOfInterest.has(`${extracted.pkg}/${extracted.path}`)

    // Only the generated wrapper module, and the real module importing itself, must reach the real module unwrapped.
    // Every other importer must get the wrapper regardless of whether it has already been loaded: onLoad runs
    // concurrently with onResolve, so tracking loaded modules makes which importer sees the wrapper depend on timing,
    // leaving some bindings uninstrumented. Routing a self-import to the wrapper would create a wrapper -> original ->
    // wrapper cycle that can hit the wrapper's exports in their temporal dead zone.
    const isInterceptedImporter = args.importer.endsWith(ESM_INTERCEPTED_SUFFIX) || args.importer === fullPathToModule

    // Hooked files are resolved with Node.js semantics, but esbuild also enables the `module` export condition. A
    // package that publishes both a `module` and a `node`/`require` variant (e.g. `@smithy/core` with `dist-es` and
    // `dist-cjs`) would be bundled twice: the hooked file from one variant and every other entry point from the other,
    // with both copies importing each other. Resolve the whole package the way the hooked file is resolved.
    if (
      args.namespace === 'file' &&
      !isModuleOfInterest &&
      target === undefined &&
      !internal &&
      packagesWithHookedFile.has(extracted?.pkg) &&
      !args.path.startsWith('.') &&
      !path.isAbsolute(args.path) &&
      !allPackagesExternal &&
      !isExternalSpecifier(args.path, externalModules) &&
      !isExternalPath(fullPathToModule, externalPaths) &&
      !isAliased(args.path)
    ) {
      // A plugin result bypasses esbuild's own resolution, so keep the metadata that lets it drop unused imports.
      return hasNoSideEffects(extracted.pkgJson)
        ? { path: fullPathToModule, sideEffects: false }
        : { path: fullPathToModule }
    }

    if (args.namespace === 'file' && (isModuleOfInterest || target !== undefined)) {
      // Internal module like http/fs is imported and the build output is ESM
      if (internal && args.kind === 'import-statement' && esmBuild && !isInterceptedImporter) {
        fullPathToModule = `${INTERNAL_ESM_INTERCEPTED_PREFIX}${fullPathToModule}${ESM_INTERCEPTED_SUFFIX}`

        return {
          path: fullPathToModule,
          pluginData: {
            pkg: extracted?.pkg,
            path: extracted?.path,
            full: fullPathToModule,
            raw: args.path,
            pkgOfInterest: true,
            kind: args.kind,
            internal,
            isESM: true,
          },
        }
      }
      // The file namespace is used when requiring files from disk in userland
      if (extracted.pkg === null) return

      let pathToPackageJson
      try {
        // we can't use require.resolve('pkg/package.json') as ESM modules don't make the file available
        pathToPackageJson = require.resolve(extracted.pkg, { paths: [args.resolveDir] })
        pathToPackageJson = extractPackageAndModulePath(pathToPackageJson).pkgJson
      } catch (err) {
        if (err.code === 'MODULE_NOT_FOUND') {
          if (!internal) {
            log.warn(
              'Unable to find "%s/package.json". Unless it\'s dead code this could cause a problem at runtime.',
              extracted.pkg
            )
          }
          return
        }
        throw err
      }

      try {
        const packageJson = JSON.parse(fs.readFileSync(/** @type {string} */(pathToPackageJson)).toString())

        const isESM = isESMFile(fullPathToModule, pathToPackageJson, packageJson)
        // ESM targets with export hooks still need the IITM wrapper to run those hooks; the wrapper's import of the
        // real module then resolves without the suffix and is rewritten.
        const needsExportHook = !target || (isModuleOfInterest && !target.activate)
        if (isESM && needsExportHook && !isInterceptedImporter) {
          fullPathToModule += ESM_INTERCEPTED_SUFFIX
        }

        log.debug('RESOLVE: %s@%s', args.path, packageJson.version)

        // https://esbuild.github.io/plugins/#on-resolve-arguments
        return {
          path: fullPathToModule,
          pluginData: {
            version: packageJson.version,
            pkg: extracted.pkg,
            path: extracted.path,
            full: fullPathToModule,
            raw: args.path,
            pkgOfInterest: true,
            rewriteOnly: !isModuleOfInterest,
            kind: args.kind,
            internal,
            isESM,
          },
        }
      } catch (e) {
        // Skip vendored dependencies which never have a `package.json`. This
        // will use the default resolve logic of ESBuild which is what we want
        // since those files should be treated as regular files and not modules
        // even though they are in a `node_modules` folder.
        if (e.code === 'ENOENT') {
          log.debug(
            // eslint-disable-next-line @stylistic/max-len
            'Skipping `package.json` lookup. This usually means the package was vendored but could indicate an issue otherwise.'
          )
        } else {
          throw e
        }
      }
    }
  })

  if (workersBuild) {
    // The ones left by the handler above, which wraps those the tracer instruments. The `external` option would also
    // match npm packages imported with a trailing slash, like `punycode/`.
    build.onResolve({ filter: BUILTIN_PATTERN }, ({ path }) => {
      if (!isAliased(path)) return { path, external: true, sideEffects: false }
    })
  }

  build.onLoad({ filter: /.*/ }, async args => {
    if (args.pluginData?.pkgOfInterest) {
      const data = args.pluginData

      log.debug('LOAD: %s@%s, pkg "%s"', data.pkg, data.version, data.path)

      const pkgPath = data.raw === data.pkg
        ? data.pkg
        : `${data.pkg}/${data.path}`

      // Read the content of the module file of interest
      let contents
      let sourceMap
      const target = getRewriteTarget(args.path.replaceAll('\\', '/'))

      if (target) {
        const source = fs.readFileSync(args.path, 'utf8')
        bundlerRewrite ??= createBundlerRewriter(DC_MODULE)
        const result = bundlerRewrite(source, args.path, data.isESM ? 'module' : 'commonjs', target)
        contents = /** @type {string} */(result.code)
        if (result.map) {
          const map = typeof result.map === 'string' ? JSON.parse(result.map) : result.map
          // Inline maps resolve sources relative to the loaded file, not the package root.
          sourceMap = {
            ...map,
            sources: [path.basename(args.path)],
            sourcesContent: [source],
          }
        }

        if (contents !== source && target.activate) {
          const payload = JSON.stringify({
            activate: true,
            package: target.moduleName,
            version: data.version,
            path: `${target.moduleName}/${target.filePath}`,
          })
          let channel = `;{\n  const __dd_ch = require(${DC_MODULE_LITERAL}).channel('${CHANNEL}');\n`
          if (data.isESM) {
            let binding = '__dd_dc'
            let suffix = 0
            while (contents.includes(binding)) binding = `__dd_dc${++suffix}`
            channel = `import ${binding} from ${DC_MODULE_LITERAL};\n;{\n` +
              `  const __dd_ch = ${binding}.channel('${CHANNEL}');\n`
          }
          contents += `\n${channel}` +
            `  if (__dd_ch.hasSubscribers) __dd_ch.publish(${payload});\n` +
            '}\n'
        }
      } else if (data.isESM) {
        if (args.path.endsWith(ESM_INTERCEPTED_SUFFIX)) {
          args.path = args.path.slice(0, -ESM_INTERCEPTED_SUFFIX.length)

          if (data.internal) {
            args.path = args.path.slice(INTERNAL_ESM_INTERCEPTED_PREFIX.length)
          }

          resolver ??= createEsmResolver()
          contents = await createEsmWrapper({
            path: args.path,
            internal: data.internal,
            specifier: data.raw,
            resolver,
            transform: build.esbuild.transformSync,
          })
        } else {
          contents = fs.readFileSync(args.path, 'utf8')
        }
      } else {
        contents = fs.readFileSync(args.path, 'utf8')
      }

      // Rewrite-only targets have no export hook. ESM export hooks run through the IITM wrapper instead.
      if (!data.isESM && !data.rewriteOnly && !target?.activate) {
        const fileCode = contents
        // Don't spread `...arguments`: esbuild's minifier can rewrite the surrounding
        // `__commonJS` factory into an arrow function whose `arguments` resolves to the
        // ESM top-level scope (see issue #8681). Pass `(module.exports, module)`
        // explicitly; the IIFE declares no parameters so esbuild's static `require()`
        // resolution inside `fileCode` is preserved through the factory's closure.
        contents = `
        (function() {
${fileCode}
        })(module.exports, module);
        {
          const dc = require('dc-polyfill');
          const ch = dc.channel('${CHANNEL}');
          const mod = module.exports
          const payload = {
            module: mod,
            version: '${data.version}',
            package: '${data.pkg}',
            path: '${pkgPath}'
          };
          ch.publish(payload);
          module.exports = payload.module;
      }
      `
        if (sourceMap) {
          sourceMap.mappings = `;;${sourceMap.mappings}`
        }
      }

      if (sourceMap) {
        contents += `\n${SOURCE_MAP_PREFIX}${Buffer.from(JSON.stringify(sourceMap)).toString('base64')}`
      }

      // https://esbuild.github.io/plugins/#on-load-results
      return {
        contents,
        loader: 'js',
        resolveDir: data.internal
          ? build.initialOptions.absWorkingDir ?? process.cwd()
          : path.dirname(args.path),
      }
    }
    if (DD_IAST_ENABLED && args.pluginData?.applicationFile) {
      const ext = path.extname(args.path).toLowerCase()
      const isJs = /^\.(js|mjs|cjs)$/.test(ext)
      if (!isJs) return

      log.debug('REWRITE: %s', args.path)
      const fileCode = fs.readFileSync(args.path, 'utf8')
      const rewritten = rewriter.rewrite(fileCode, args.path, ['iast'])
      return {
        contents: rewritten.content,
        loader: 'js',
        resolveDir: path.dirname(args.path),
      }
    }
  })
}

/**
 * @param {import('esbuild').PluginBuild} build
 */
function configureWorkersBuild (build) {
  // Modules of the runtime.
  build.onResolve({ filter: /^cloudflare:/ }, ({ path }) => ({ path, external: true }))
  build.onResolve({ filter: UNSUPPORTED_DEPENDENCY_PATTERN }, ({ path }) => ({ path, external: true }))
  build.onResolve({ filter: DIAGNOSTICS_CHANNEL_PATTERN }, ({ importer }) => {
    const { pkg } = extractPackageAndModulePath(importer)
    if (Object.hasOwn(instrumentations, pkg) || isRewriteTargetName(pkg)) return { path: DC_MODULE }
  })
  build.onLoad({ filter: REPLACED_MODULE_PATTERN }, ({ path }) => ({
    contents: replaceModule(path, fs.readFileSync(path, 'utf8')),
  }))
}

function hasNoSideEffects (pkgJsonPath) {
  try {
    return JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')).sideEffects === false
  } catch {
    return false
  }
}

// Mirrors esbuild's `external` matching: an entry also excludes the subpaths of a package, and `*` is a wildcard.
function isExternalSpecifier (specifier, externals) {
  for (const external of externals) {
    if (external.includes('*')) {
      const pattern = external.replaceAll(/[$()+.?[\\\]^{|}]/g, String.raw`\$&`).replaceAll('*', '.*')
      if (new RegExp(`^${pattern}$`).test(specifier)) return true
    } else if (specifier === external || specifier.startsWith(`${external}/`)) {
      return true
    }
  }
  return false
}

/**
 * esbuild matches `external` entries that are paths, rather than package names, against the resolved absolute path,
 * with relative entries taken from the working directory. A path entry may hold one `*` wildcard.
 *
 * @param {Iterable<string>} externals
 * @param {string} [workingDir]
 * @returns {Array<{ prefix: string, suffix?: string }>}
 */
function getExternalPaths (externals, workingDir = process.cwd()) {
  const externalPaths = []
  for (const external of externals) {
    if (!path.isAbsolute(external) && !/^\.\.?(?:[/\\]|$)/.test(external)) continue
    const absolute = path.resolve(workingDir, external)
    const index = absolute.indexOf('*')
    externalPaths.push(index === -1
      ? { prefix: absolute }
      : { prefix: absolute.slice(0, index), suffix: absolute.slice(index + 1) })
  }
  return externalPaths
}

/**
 * @param {string} fullPath
 * @param {Array<{ prefix: string, suffix?: string }>} externalPaths
 */
function isExternalPath (fullPath, externalPaths) {
  for (const { prefix, suffix } of externalPaths) {
    if (suffix === undefined
      ? fullPath === prefix
      : fullPath.length >= prefix.length + suffix.length && fullPath.startsWith(prefix) && fullPath.endsWith(suffix)) {
      return true
    }
  }
  return false
}

// @see https://github.com/nodejs/node/issues/47000
function dotFriendlyResolve (path, directory, useImportConditions) {
  if (path === '.') {
    path = './'
  } else if (path === '..') {
    path = '../'
  }
  let conditions
  if (useImportConditions) {
    conditions = new Set(['import', 'node'])
  }

  if (path.startsWith('file://')) {
    path = fileURLToPath(path)
  }
  return require.resolve(path, {
    paths: [directory],
    // @ts-expect-error - Node.js 22+ unofficially supports a conditions option
    conditions,
  })
}
