import type { FragmentArtifact, FragmentRefFor, OperationArtifact } from "../artifact.js"
import { stableStringify, type Variables } from "../store/arguments.js"
import { FRAGMENT_REF, type FragmentRefData } from "../store/read.js"
import { ROOT_ID, type Selector, type Store } from "../store/store.js"

export function selectorOf(artifact: OperationArtifact<any, any>, variables: Variables, id: string = ROOT_ID): Selector {
  return { id, selections: artifact.selections, variables, fragments: artifact.fragments }
}

export function queryKey(artifact: OperationArtifact<any, any>, variables: Variables): string {
  return `${artifact.hash}:${stableStringify(variables)}`
}

/** The masked-reference data behind a fragment reference, or null. */
export function refData(ref: unknown): FragmentRefData | null {
  if (typeof ref !== "object" || ref === null) return null
  return ((ref as Record<symbol, unknown>)[FRAGMENT_REF] as FragmentRefData | undefined) ?? null
}

/**
 * Whether `ref` carries a spread of `fragment`. A spread under `@skip` or `@include` is typed as possibly absent, and is absent
 * when its condition leaves it out; check with this before `readFragment` or `useFragment`.
 *
 * @example
 * ```ts
 * if (hasFragment(WidgetDetail, data.Widget)) return <Detail widget={data.Widget} />
 * ```
 */
export function hasFragment<N extends string, R>(fragment: FragmentArtifact<any, N>, ref: R): ref is R & FragmentRefFor<N> {
  return refData(ref)?.fragments.has(fragment.name) === true
}

/** The selector a fragment reads through a reference produced by a spread of that fragment. */
export function fragmentSelector(fragment: FragmentArtifact<any, any>, ref: unknown): { store: Store; selector: Selector } {
  const data = refData(ref)
  if (!data) throw new Error(`readFragment(${fragment.name}) needs a reference from a spread of ${fragment.name}`)
  if (!data.fragments.has(fragment.name))
    throw new Error(`This reference was not produced by a spread of ${fragment.name}`)
  return {
    store: data.store,
    selector: { id: data.id, selections: fragment.selections, variables: data.variables, fragments: {} },
  }
}

/**
 * Read a fragment's own fields through a reference. A plain function, so adapters and mappers
 * can call it; components that should re-render use `useFragment` instead. `{ deleted: "null" }` types a
 * deleted or missing record as null; a live record's data is unchanged.
 */
export function readFragment<D = Record<string, unknown>, N extends string = string>(
  fragment: FragmentArtifact<D, N>, ref: FragmentRefFor<N> | null | undefined,
  options: { deleted: "null" }
): D | null
export function readFragment<D = Record<string, unknown>, N extends string = string>(
  fragment: FragmentArtifact<D, N>,
  ref: FragmentRefFor<N>
): D
export function readFragment<D = Record<string, unknown>, N extends string = string>(
  fragment: FragmentArtifact<D, N>,
  ref: FragmentRefFor<N> | null | undefined
): D | null
export function readFragment(fragment: FragmentArtifact<any, any>, ref: unknown, options?: { deleted: "null" }): unknown {
  if (ref === null || ref === undefined) return null
  const { store, selector } = fragmentSelector(fragment, ref)
  const data = store.lookup(selector).data
  return options?.deleted === "null" ? data ?? null : data
}
