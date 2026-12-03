// All runtime output goes to an external scratch directory. No build runs in the worktree.
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, cp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
const scratch = process.env.CONFORMANCE_SCRATCH ?? await mkdtemp(`${tmpdir()}/graphql-orm-conformance-`)
await mkdir(scratch, { recursive: true })
const env = { ...process.env, CONFORMANCE_SCRATCH: scratch, CARGO_TARGET_DIR: `${scratch}/target`, CARGO_PROFILE_DEV_DEBUG: '0' }
const version = process.env.GRAPHQL_ORM_TAG ?? (await readFile('conformance/service/Cargo.toml','utf8')).match(/tag = "([^"]+)"/)[1]
// Generate variant manifests outside the repository; the committed lock pins the default.
const manifest = await readFile('conformance/service/Cargo.toml','utf8')
env.GRAPHQL_ORM_TAG = version
const pinned = manifest.match(/tag = "([^"]+)"/)[1]
const parseSemver = v => v.split(/[.+-]/).slice(0, 3).map(Number)
const semverAtLeast = (actual, target) => {
  for (let i = 0; i < 3; i++) if (actual[i] !== target[i]) return actual[i] > target[i]
  return true
}
// From 0.187.0 (#508) graphql-orm removed the *-case-pascal Cargo features in favour of
// GRAPHQL_ORM_{RESOLVER,ARGUMENT,FIELD}_CASE=PascalCase build-time env vars. workspace-*
// release tags post-date 0.187.0, so strip those features before cargo generate-lockfile.
const tagMatch = version.match(/v(\d+)\.(\d+)\.(\d+)/)
const stripCaseFeatures = version.startsWith('workspace-') || (tagMatch ? semverAtLeast(tagMatch.slice(1).map(Number), [0, 187, 0]) : false)
let variantManifest = manifest.replaceAll(`tag = "${pinned}"`, `tag = "${version}"`)
if (stripCaseFeatures) {
  variantManifest = variantManifest.replace(
    'features = ["sqlite", "router-protocol", "resolver-case-pascal", "argument-case-pascal", "field-case-pascal"]',
    'features = ["sqlite", "router-protocol"]'
  )
}
await cp('conformance/service', `${scratch}/service`, {recursive:true,filter:path=>!path.split('/').includes('target')})
await writeFile(`${scratch}/service/Cargo.toml`, variantManifest)

function run(cmd, args, extra = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: 'inherit', env: { ...env, ...extra } })
    child.on('error', reject)
    child.on('exit', code => code === 0 ? resolve() : reject(Error(`${cmd} exited ${code}`)))
  })
}
console.log(`Conformance ${version}; scratch ${scratch}`)
const start = Date.now()
if(version!==pinned) await run('cargo',['generate-lockfile','--manifest-path',`${scratch}/service/Cargo.toml`])
const lockfile = await readFile(`${scratch}/service/Cargo.lock`, 'utf8')
const ormVersion = lockfile.match(/name = "graphql-orm"\r?\nversion = "([^"]+)"/)?.[1]
if (!ormVersion) throw Error('graphql-orm version not found in Cargo.lock')
const ormSemver = parseSemver(ormVersion)
const ormAtLeast = (...target) => semverAtLeast(ormSemver, target)
const buildEnv = ormAtLeast(0, 187, 0)
  ? {
      GRAPHQL_ORM_RESOLVER_CASE: 'PascalCase',
      GRAPHQL_ORM_ARGUMENT_CASE: 'PascalCase',
      GRAPHQL_ORM_FIELD_CASE: 'PascalCase',
    }
  : {}
// From 0.143.0 `schema_roots!` needs a handwritten root's field names; the attribute doesn't exist before then.
// From 0.221.0 `modern-orm` enables opt-in Changed/aggregate/mutation features (changed_started, changed_replay,
// key_only_deletes, aggregate_source, mutation_error_codes, mutation_error_outcome, subscription_selection_unsupported_code).
const features = [
  ...(ormAtLeast(0, 143, 0) ? ['root-field-names'] : []),
  ...(ormAtLeast(0, 221, 0) ? ['modern-orm'] : []),
]
await run('cargo', ['build', '--locked', ...(features.length ? ['--features', features.join(',')] : []), '--manifest-path', `${scratch}/service/Cargo.toml`], buildEnv)
await run('cargo', ['install', '--git', 'https://github.com/Dastari/graphql-orm', '--tag', version, 'graphql-orm-router', '--locked', '--debug', '--root', `${scratch}/router`, '--force'])
// The tag sets the router version too. Read it from what was installed, so the suite can tell router behaviours apart.
const installed = JSON.parse(await readFile(`${scratch}/router/.crates2.json`, 'utf8')).installs
const routerVersion = Object.keys(installed).map(key => key.match(/^graphql-orm-router (\S+) /)?.[1]).find(Boolean)
if (!routerVersion) throw Error('graphql-orm-router version not found in .crates2.json')
console.log(`graphql-orm ${ormVersion}; graphql-orm-router ${routerVersion}`)
console.log(`Rust build/install: ${((Date.now() - start) / 1000).toFixed(1)}s`)
const runtime = await mkdtemp(`${scratch}/run-`)
await run(process.execPath, ['conformance/orm.mjs'], { CONFORMANCE_SCRATCH: runtime, SERVICE_BIN: `${scratch}/target/debug/client-conformance-service`, GRAPHQL_ORM_VERSION: ormVersion, ROUTER_VERSION: routerVersion, ROUTER_BIN: `${scratch}/router/bin/graphql-orm-router` })

console.log(`Conformance total: ${((Date.now() - start) / 1000).toFixed(1)}s`)
