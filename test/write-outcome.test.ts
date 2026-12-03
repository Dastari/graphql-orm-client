import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { createClient, OperationError } from "../src/client.js"
import { markNotSent } from "../src/outcome.js"
import { createHttpNetwork } from "../src/transport.js"
import { ops, mockNetwork } from "./fixtures.js"

beforeEach(() => { vi.spyOn(console, "warn").mockImplementation(() => {}) })
afterEach(() => { vi.restoreAllMocks() })

it.each([
  [{ data: { UpdateWidget: { Success: true } } }, "confirmed"],
  [{ data: { updateWidget: { success: true } } }, "confirmed"],
  [{ data: { updateWidget: { success: false, error: "not found" } } }, "unconfirmed"],
  [{ data: null, errors: [{ message: "denied", extensions: { outcome: "refused" } }] }, "refused"],
  [{ data: null, errors: [{ message: "failed", extensions: { outcome: "failed" } }] }, "failed"],
  [{ data: null, errors: [{ message: "payload denied", extensions: { outcome: "committed", retryable: false } }] }, "confirmed"],
  [{ data: { UpdateWidget: { Success: true } }, errors: [{ message: "field denied", path: ["UpdateWidget", "Widget"], extensions: { outcome: "committed" } }] }, "confirmed"],
  [{ data: null, errors: [{ message: "a", extensions: { outcome: "committed" } }, { message: "b", extensions: { outcome: "committed" } }] }, "confirmed"],
  [{ data: null, errors: [{ message: "a", extensions: { outcome: "committed" } }, { message: "b", extensions: { outcome: "unknown" } }] }, "unconfirmed"],
  [{ data: null, errors: [{ message: "a", extensions: { outcome: "committed" } }, { message: "b" }] }, "unconfirmed"],
  [{ data: null, errors: [{ message: "denied", extensions: { code: "FORBIDDEN" } }] }, "unconfirmed"],
  [{ data: { UpdateWidget: { Success: false, Error: "Entity not found after update" } } }, "unconfirmed"],
  [{ data: { UpdateWidget: { Success: true } }, errors: [{ message: "field denied", path: ["UpdateWidget", "Widget"] }] }, "unconfirmed"],
] as const)("classifies only evidence, without changing legacy throws (%s)", async (response, status) => {
  const { network, requests } = mockNetwork(() => response)
  const client = createClient({ network })
  let rereads = 0
  const result = await client.mutateOutcome(ops.RenameWidget!, { Id: "w1", Input: {} }, {
    reconcile: async () => { rereads++; await client.query(ops.WidgetPage!, { Id: "w1" }, { policy: "network-only" }) },
  })
  expect(result.outcome.status).toBe(status)
  expect(rereads).toBe(status === "unconfirmed" ? 1 : 0)
  expect(requests.filter(r => r.kind === "mutation")).toHaveLength(1)
  if (response.data === null) expect(result.error).toBeInstanceOf(OperationError)
})

it("lost responses re-read known records, unknown targets say unavailable, never replay writes", async () => {
  const { network, requests } = mockNetwork(request => {
    if (request.kind === "mutation") throw new TypeError("connection lost")
    return { data: { Widget: { __typename: "Widget", Id: "w1", Name: "committed", RecordVersion: 2 } } }
  })
  const client = createClient({ network })
  const result = await client.mutateOutcome(ops.RenameWidget!, { Id: "w1", Input: {} }, {
    reconcile: () => client.query(ops.WidgetPage!, { Id: "w1" }, { policy: "network-only" }),
  })
  expect(result.outcome).toEqual({ status: "unconfirmed", reconciliation: "reread" })
  expect(requests.map(r => r.kind)).toEqual(["mutation", "query"])
  const unknown = await client.mutateOutcome(ops.RenameWidget!, {})
  expect(unknown.outcome.reconciliation).toBe("unavailable")
  await expect(client.mutate(ops.RenameWidget!, {})).rejects.toThrow("connection lost")
})

it("pre-send failure is failed, cancellation after send is unconfirmed", async () => {
  for (const error of [markNotSent(new Error("headers")), new DOMException("abort", "AbortError")]) {
    const client = createClient({ network: mockNetwork(() => { throw error }).network })
    expect((await client.mutateOutcome(ops.RenameWidget!, {})).outcome.status)
      .toBe((error as Error).message === "headers" ? "failed" : "unconfirmed")
  }
})

const coded = (code: string, extra: object = {}) => ({ message: "Internal server error", extensions: { code, ...extra } })

it.each([
  [[coded("GRAPHQL_PARSE_FAILED")], "refused"],
  [[coded("FieldsOnCorrectType"), coded("KnownArgumentNames")], "refused"],
  [[coded("BAD_USER_INPUT")], "refused"],
  [[coded("UNAUTHENTICATED")], "refused"],
  [[coded("FORBIDDEN")], "refused"],
  [[coded("PERSISTED_DOCUMENT_NOT_FOUND")], "refused"],
  [[coded("OPERATION_LIMIT_EXCEEDED")], "refused"],
  [[coded("INTROSPECTION_DISABLED")], "refused"],
  [[coded("SUBSCRIPTIONS_NOT_SUPPORTED")], "refused"],
  [[coded("MUTATION_NOT_ALLOWED_OVER_HTTP_GET")], "refused"],
  [[coded("REQUEST_TOO_LARGE")], "refused"],
  [[coded("SUBSCRIPTION_ADMISSION_REQUIRED")], "refused"],
  [[coded("INPUT_VALIDATION_REQUIRED")], "refused"],
  [[coded("PLAN_EXECUTION_FAILED")], "unconfirmed"],
  [[coded("SUBGRAPH_EXECUTION_FAILURE")], "unconfirmed"],
  [[coded("GATEWAY_TIMEOUT")], "unconfirmed"],
  [[coded("GRAPHQL_VALIDATION_FAILED"), coded("PLAN_EXECUTION_FAILED")], "unconfirmed"],
  [[{ message: "not valid" }], "unconfirmed"],
  [[coded("FORBIDDEN", { outcome: "committed" })], "confirmed"],
  [[coded("FORBIDDEN", { outcome: "refused" })], "refused"],
  [[], "unconfirmed"],
] as const)("a response with no data key is refused only for pre-execution codes (%j)", async (errors, status) => {
  const { network, requests } = mockNetwork(() => ({ errors }) as never)
  const client = createClient({ network })
  let rereads = 0
  const result = await client.mutateOutcome(ops.RenameWidget!, { Id: "w1", Name: "n" }, { reconcile: async () => { rereads++ } })
  expect(result.outcome.status).toBe(status)
  expect(rereads).toBe(status === "unconfirmed" ? 1 : 0)
  expect(requests).toHaveLength(1)
  // What mutate throws is unchanged.
  await expect(client.mutate(ops.RenameWidget!, { Id: "w1", Name: "n" })).rejects.toBeInstanceOf(OperationError)
})

it("writeWithoutData: refused restores the earlier classification", async () => {
  const network = mockNetwork(() => ({ errors: [coded("PLAN_EXECUTION_FAILED")] }) as never).network
  expect((await createClient({ network }).mutateOutcome(ops.RenameWidget!, {})).outcome.status).toBe("unconfirmed")
  expect((await createClient({ network, writeWithoutData: "refused" }).mutateOutcome(ops.RenameWidget!, {})).outcome.status).toBe("refused")
  const empty = mockNetwork(() => ({}) as never).network
  expect((await createClient({ network: empty, writeWithoutData: "refused" }).mutateOutcome(ops.RenameWidget!, {})).outcome.status).toBe("refused")
})

it("Success false stays unconfirmed", async () => {
  const response = { data: { UpdateWidget: { __typename: "WidgetResult", Success: false, Error: "no" } } }
  const client = createClient({ network: mockNetwork(() => response as never).network })
  expect((await client.mutateOutcome(ops.RenameWidget!, {})).outcome.status).toBe("unconfirmed")
})

it("confirm decides for a result with no Success field, and never sees a response with errors", async () => {
  let reply: object = { data: { UpdateWidget: { __typename: "WidgetResult", Entity: { __typename: "Widget", Id: "w1", Name: "n", RowVersion: 2 } } } }
  const { network } = mockNetwork(() => reply as never)
  const client = createClient({ network })
  const seen: unknown[] = []
  const confirm = (data: any) => { seen.push(data); return data.UpdateWidget?.Entity?.Id != null }
  let rereads = 0
  const reconcile = async () => { rereads++ }
  expect((await client.mutateOutcome(ops.RenameWidget!, { Id: "w1", Name: "n" })).outcome.status).toBe("unconfirmed")
  const confirmed = await client.mutateOutcome(ops.RenameWidget!, { Id: "w1", Name: "n" }, { confirm, reconcile })
  expect(confirmed.outcome).toEqual({ status: "confirmed", reconciliation: "not-needed" })
  expect(rereads).toBe(0)
  // The data as the server sent it, fields of spread fragments included.
  expect(seen).toEqual([{ UpdateWidget: { __typename: "WidgetResult", Entity: { __typename: "Widget", Id: "w1", Name: "n", RowVersion: 2 } } }])

  // It replaces the Success rule.
  reply = { data: { UpdateWidget: { __typename: "WidgetResult", Success: true, Entity: null } } }
  expect((await client.mutateOutcome(ops.RenameWidget!, {}, { confirm })).outcome.status).toBe("unconfirmed")

  // Partial errors stay unconfirmed, and confirm isn't asked.
  seen.length = 0
  reply = { data: { UpdateWidget: { __typename: "WidgetResult", Entity: { __typename: "Widget", Id: "w1" } } }, errors: [{ message: "denied", path: ["UpdateWidget", "Entity", "Name"] }] }
  expect((await client.mutateOutcome(ops.RenameWidget!, {}, { confirm, reconcile })).outcome.status).toBe("unconfirmed")
  expect(seen).toEqual([])
  expect(rereads).toBe(1)
})

it("a confirm that throws leaves the write unconfirmed and doesn't change what mutate returns", async () => {
  const response = { data: { UpdateWidget: { __typename: "WidgetResult", Entity: null } } }
  const client = createClient({ network: mockNetwork(() => response as never).network })
  const confirm = () => { throw new Error("bad rule") }
  let outcome: unknown
  const result = await client.mutate(ops.RenameWidget!, {}, { confirm, onOutcome: value => { outcome = value } })
  expect(result.errors).toEqual([])
  expect(outcome).toEqual({ status: "unconfirmed", reconciliation: "unavailable" })
  expect((await client.mutateOutcome(ops.RenameWidget!, {}, { confirm })).error).toBeUndefined()
})

const at = (code: string, path: string[], extra: object = {}) => ({ ...coded(code, extra), path })

it.each([
  [{ data: null, errors: [at("NOT_FOUND", ["UpdateWidget"])] }, "refused"],
  [{ data: { UpdateWidget: null }, errors: [at("CONFLICT", ["UpdateWidget"])] }, "refused"],
  [{ errors: [coded("APP_REJECTED")] }, "refused"],
  // A pathless error doesn't say which root it belongs to.
  [{ data: null, errors: [coded("NOT_FOUND")] }, "unconfirmed"],
  [{ data: null, errors: [at("NOT_FOUND", ["UpdateWidget"]), at("INTERNAL_ERROR", ["UpdateWidget"])] }, "unconfirmed"],
  [{ data: null, errors: [at("NOT_FOUND", ["UpdateWidget"]), { message: "no code", path: ["UpdateWidget"] }] }, "unconfirmed"],
  [{ data: null, errors: [at("NOT_FOUND", ["UpdateWidget"], { outcome: "committed" })] }, "confirmed"],
  [{ data: null, errors: [at("NOT_FOUND", ["UpdateWidget"], { outcome: "unknown" })] }, "unconfirmed"],
  [{ data: { UpdateWidget: { __typename: "WidgetResult", Success: true } }, errors: [at("NOT_FOUND", ["UpdateWidget", "Entity"])] }, "unconfirmed"],
  // Null propagation can erase a root that committed before a nested field failed.
  [{ data: { UpdateWidget: null }, errors: [at("FORBIDDEN", ["UpdateWidget", "Entity"])] }, "unconfirmed"],
  [{ data: null, errors: [at("NOT_FOUND", ["UpdateWidget", "Entity", "Owner"])] }, "unconfirmed"],
] as const)("refusedCodes refuse only when the server says nothing else and every root was refused (%j)", async (response, status) => {
  const { network } = mockNetwork(() => response as never)
  const client = createClient({ network })
  let rereads = 0
  const result = await client.mutateOutcome(ops.RenameWidget!, {}, {
    refusedCodes: ["NOT_FOUND", "CONFLICT", "FORBIDDEN", "APP_REJECTED"],
    reconcile: async () => { rereads++ },
  })
  expect(result.outcome.status).toBe(status)
  expect(rereads).toBe(status === "unconfirmed" ? 1 : 0)
  // Without them, a code is no evidence; explicit outcome: "committed" still confirms.
  expect((await client.mutateOutcome(ops.RenameWidget!, {})).outcome.status).toBe(status === "confirmed" ? "confirmed" : "unconfirmed")
})

it.each([
  // Roots run in order: a, with no error of its own, may have committed before b was refused.
  [{ data: null, errors: [at("NOT_FOUND", ["b"])] }, "unconfirmed"],
  [{ data: { a: null, b: null }, errors: [at("NOT_FOUND", ["b"])] }, "unconfirmed"],
  [{ data: { a: { __typename: "WidgetResult", Success: true }, b: null }, errors: [at("NOT_FOUND", ["b"])] }, "unconfirmed"],
  [{ data: { a: null, b: null }, errors: [at("NOT_FOUND", ["a"]), at("NOT_FOUND", ["b"])] }, "refused"],
  [{ data: null, errors: [at("NOT_FOUND", ["a"]), at("NOT_FOUND", ["b"])] }, "refused"],
] as const)("with several roots, every selected root needs its own refusal (%j)", async (response, status) => {
  // The roots come from the operation's selections, not from the response.
  const root = (responseKey: string) => ({ ...ops.RenameWidget!.normalization[0]!, responseKey })
  const twoRoots = { ...ops.RenameWidget!, normalization: [root("a"), root("b")] } as typeof ops.RenameWidget & object
  const client = createClient({ network: mockNetwork(() => response as never).network })
  expect((await client.mutateOutcome(twoRoots, {}, { refusedCodes: ["NOT_FOUND"] })).outcome.status).toBe(status)
})

it("a failed headers function reaches the caller as it was thrown, and counts as not sent", async () => {
  const thrown = new Error("no token")
  const network = createHttpNetwork({ url: "http://example.test", headers: () => { throw thrown }, fetch: (async () => { throw new Error("sent") }) as typeof globalThis.fetch })
  const client = createClient({ network })
  await expect(client.mutate(ops.RenameWidget!, {})).rejects.toBe(thrown)
  expect((await client.mutateOutcome(ops.RenameWidget!, {})).outcome.status).toBe("failed")
})

it("write response bounds are separate from reads", async () => {
  const fetch = async () => new Response(JSON.stringify({ data: { Ping: true } }))
  const network = createHttpNetwork({ url: "http://example.test", fetch: fetch as typeof globalThis.fetch, writes: { maxResponseBytes: 2 } })
  const request = { name: "Ping", text: "mutation Ping { Ping }", hash: "", variables: {} }
  await expect(network.execute({ ...request, kind: "mutation" }, {})).rejects.toThrow(/byte limit/)
  await expect(network.execute({ ...request, kind: "query" }, {})).resolves.toHaveProperty("data.Ping", true)
})

it("a write deadline aborts once and does not impose a read deadline", async () => {
  let sends = 0
  const network = createHttpNetwork({ url: "http://example.test", writes: { deadlineMs: 5 }, fetch: (async (_url, init) => {
    sends++
    if (JSON.parse(String(init?.body)).operationName === "Read") return new Response('{"data":{"ok":true}}')
    return await new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true })
    })
  }) as typeof globalThis.fetch })
  const client = createClient({ network })
  expect((await client.mutateOutcome(ops.RenameWidget!, {})).outcome.status).toBe("unconfirmed")
  expect(sends).toBe(1)
  await expect(network.execute({ kind: "query", name: "Read", text: "", hash: "", variables: {} }, {})).resolves.toHaveProperty("data.ok", true)
})
