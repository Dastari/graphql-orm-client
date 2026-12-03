import type { OperationArtifact, PagedSpec } from "../artifact.js"
import { stableStringify, type Variables } from "../store/arguments.js"
import type { Client } from "./client.js"
import type { PagedQuery, PagedState, QueryState, WatchOptions, WatchedQuery } from "./types.js"

/** graphql-orm's default page size, used when neither the caller nor the variables give one. */
export const DEFAULT_PAGE_SIZE = 50

function pagedSpecOf(artifact: OperationArtifact<any, any>): PagedSpec {
  if (!artifact.paged) throw new Error(`${artifact.name} has no @paged field to page through`)
  return artifact.paged
}

/** The page size a `@paged` query's variables ask for, or the default. */
export function pageSizeOf(artifact: OperationArtifact<any, any>, variables: Variables | null | undefined): number {
  const spec = pagedSpecOf(artifact)
  const limit = (variables?.[spec.variable] as Record<string, unknown> | null | undefined)?.[spec.limit]
  return typeof limit === "number" && Number.isInteger(limit) && limit > 0 ? limit : DEFAULT_PAGE_SIZE
}

/**
 * A `@paged` query's variables for one page: the page variable's limit is the page size and its
 * offset `pageIndex * pageSize`. Its other fields are kept.
 */
export function pageVariables<V extends Variables>(
  artifact: OperationArtifact<any, V>,
  variables: V,
  pageIndex: number,
  pageSize: number
): V {
  const spec = pagedSpecOf(artifact)
  if (!Number.isInteger(pageIndex) || pageIndex < 0) throw new RangeError(`pageIndex must be a whole number from 0, not ${pageIndex}`)
  if (!Number.isInteger(pageSize) || pageSize < 1) throw new RangeError(`pageSize must be a whole number from 1, not ${pageSize}`)
  const page = (variables[spec.variable] as Record<string, unknown> | null | undefined) ?? {}
  return { ...variables, [spec.variable]: { ...page, [spec.limit]: pageSize, [spec.offset]: pageIndex * pageSize } }
}

/** A query state with a `@paged` query's page position and totals. */
export function pagedState<T>(
  artifact: OperationArtifact<T, any>,
  state: QueryState<T>,
  pageIndex: number,
  pageSize: number,
  placeholder = false
): PagedState<T> {
  const spec = pagedSpecOf(artifact)
  let connection: unknown = state.data
  for (const key of spec.path) connection = (connection as Record<string, unknown> | null | undefined)?.[key]
  const pageInfo = (connection as Record<string, unknown> | null | undefined)?.[spec.pageInfo] as Record<string, unknown> | null | undefined
  const total = pageInfo?.[spec.totalCount]
  const totalCount = typeof total === "number" ? total : null
  const nextPage = pageInfo?.[spec.hasNextPage]
  const previousPage = spec.hasPreviousPage ? pageInfo?.[spec.hasPreviousPage] : undefined
  return {
    ...state,
    ...(placeholder ? { status: "refreshing" as const, error: null } : {}),
    pageIndex,
    pageSize,
    totalCount,
    pageCount: totalCount === null ? null : Math.ceil(totalCount / pageSize),
    hasNextPage: placeholder
      ? totalCount !== null && (pageIndex + 1) * pageSize < totalCount
      : nextPage === true,
    hasPreviousPage: !placeholder && typeof previousPage === "boolean" ? previousPage : pageIndex > 0,
    placeholder,
  }
}

type Watched<T> = WatchedQuery<T> & { open(): void; close(): void }

export class PagedQueryResource<T, V extends Variables> implements PagedQuery<T, V> {
  private readonly listeners = new Set<() => void>()
  private current: { watched: Watched<T>; key: string; unsubscribe: () => void }
  /** The page shown while `current` loads. */
  private previous: { watched: Watched<T>; unsubscribe: () => void } | null = null
  private opened = false
  private state: PagedState<T>

  constructor(
    private readonly client: Client,
    private readonly artifact: OperationArtifact<T, V>,
    private variables: V,
    private pageIndex: number,
    private pageSize: number,
    private readonly options: WatchOptions
  ) {
    this.current = this.watch()
    this.state = this.compute()
  }

  getState = (): PagedState<T> => this.state

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  open(): void {
    if (this.opened) return
    this.opened = true
    this.current.watched.open()
    this.update()
  }

  close(): void {
    if (!this.opened) return
    this.opened = false
    this.dropPrevious()
    this.current.watched.close()
  }

  refetch = (): Promise<void> => this.current.watched.refetch()

  setPage(pageIndex: number): void {
    this.navigate(this.variables, pageIndex, this.pageSize, true)
  }

  setPageSize(pageSize: number): void {
    this.navigate(this.variables, Math.floor((this.pageIndex * this.pageSize) / pageSize), pageSize, true)
  }

  setVariables(variables: V, options: { hold?: boolean; pageIndex?: number } = {}): void {
    this.navigate(variables, options.pageIndex ?? 0, this.pageSize, options.hold ?? false)
  }

  private watch(): { watched: Watched<T>; key: string; unsubscribe: () => void } {
    const variables = pageVariables(this.artifact, this.variables, this.pageIndex, this.pageSize)
    const watched = this.client.watchQuery<T, V>(this.artifact, variables, this.options)
    return { watched, key: stableStringify(variables), unsubscribe: watched.subscribe(this.update) }
  }

  private navigate(variables: V, pageIndex: number, pageSize: number, hold: boolean): void {
    const key = stableStringify(pageVariables(this.artifact, variables, pageIndex, pageSize))
    this.variables = variables
    this.pageIndex = pageIndex
    this.pageSize = pageSize
    if (key === this.current.key) return this.update()
    const outgoing = this.current
    const shown = outgoing.watched.getState().data !== undefined
    // Keep the page on screen: the outgoing page if it arrived, else the one shown while it loaded.
    if (!hold || shown) this.dropPrevious()
    if (hold && shown) {
      this.previous = outgoing
    } else {
      outgoing.unsubscribe()
      outgoing.watched.close()
    }
    this.current = this.watch()
    if (this.opened) this.current.watched.open()
    this.update()
  }

  private dropPrevious(): void {
    if (!this.previous) return
    this.previous.unsubscribe()
    this.previous.watched.close()
    this.previous = null
  }

  private compute(): PagedState<T> {
    const current = this.current.watched.getState()
    const waiting = current.data === undefined && current.status !== "error"
    if (waiting && this.previous) {
      return pagedState(this.artifact, this.previous.watched.getState(), this.pageIndex, this.pageSize, true)
    }
    return pagedState(this.artifact, current, this.pageIndex, this.pageSize)
  }

  private update = (): void => {
    const current = this.current.watched.getState()
    if (this.previous && (current.data !== undefined || current.status === "error")) this.dropPrevious()
    this.state = this.compute()
    for (const listener of [...this.listeners]) listener()
  }
}
