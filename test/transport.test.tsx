// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react"
import type { Client as GraphQLWsClient } from "graphql-ws"
import { describe, expect, it } from "vitest"
import { createClient, type OperationRequest } from "../src/client.js"
import { encodeNodeId } from "../src/node-id.js"
import { ClientProvider, useFragment, useMutation } from "../src/react/index.js"
import { HttpError, createHttpNetwork, graphqlWsSubscribe, graphqlWsTransport, type GraphQLWsClientLike } from "../src/transport.js"
import { widget, frags, mockNetwork, ops } from "./fixtures.js"

const request: OperationRequest = { kind: "query", name: "WidgetPage", text: "query WidgetPage { x }", hash: "h", variables: { Id: "d1" } }

function fakeFetch(status: number, body: string, headers: Record<string, string> = {}) {
  const calls: { url: string; init: RequestInit }[] = []
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init! })
    return new Response(body, { status, headers: { "content-type": "application/graphql-response+json", ...headers } })
  }
  return { fetch: fetch as typeof globalThis.fetch, calls }
}

describe("createHttpNetwork", () => {
  it("posts the operation with the caller's headers", async () => {
    const { fetch, calls } = fakeFetch(200, JSON.stringify({ data: { x: 1 } }))
    const network = createHttpNetwork({ url: "/graphql", fetch, headers: async () => ({ authorization: "Bearer t" }) })
    const controller = new AbortController()
    expect(await network.execute(request, { signal: controller.signal })).toEqual({ data: { x: 1 } })
    const [call] = calls
    expect(call!.url).toBe("/graphql")
    expect(call!.init.method).toBe("POST")
    // The caller's signal, combined with the default read deadline.
    expect(call!.init.signal!.aborted).toBe(false)
    controller.abort()
    expect(call!.init.signal!.aborted).toBe(true)
    const headers = new Headers(call!.init.headers)
    expect(headers.get("authorization")).toBe("Bearer t")
    expect(headers.get("content-type")).toBe("application/json")
    expect(JSON.parse(String(call!.init.body))).toEqual({
      operationName: "WidgetPage",
      query: "query WidgetPage { x }",
      variables: { Id: "d1" },
    })
  })

  it("returns GraphQL errors whatever the status, and throws HttpError without them", async () => {
    const denied = { errors: [{ message: "denied", extensions: { code: "UNAUTHENTICATED" } }] }
    expect(await createHttpNetwork({ url: "/g", fetch: fakeFetch(401, JSON.stringify(denied)).fetch }).execute(request, {})).toEqual(denied)
    await expect(createHttpNetwork({ url: "/g", fetch: fakeFetch(502, "<html>bad gateway</html>").fetch }).execute(request, {})).rejects.toEqual(
      new HttpError(502)
    )
    await expect(createHttpNetwork({ url: "/g", fetch: fakeFetch(403, "{}").fetch }).execute(request, {})).rejects.toBeInstanceOf(HttpError)
  })

  it("sends persisted documentId or APQ payloads without query text", async () => {
    const doc = fakeFetch(200, JSON.stringify({ data: { x: 1 } }))
    await createHttpNetwork({ url: "/graphql", fetch: doc.fetch, persisted: "documentId" }).execute(request, {})
    expect(JSON.parse(String(doc.calls[0]!.init.body))).toEqual({
      operationName: "WidgetPage",
      documentId: "h",
      variables: { Id: "d1" },
    })
    expect("query" in JSON.parse(String(doc.calls[0]!.init.body))).toBe(false)

    const apq = fakeFetch(200, JSON.stringify({ data: { x: 1 } }))
    await createHttpNetwork({ url: "/graphql", fetch: apq.fetch, persisted: "apq" }).execute(request, {})
    expect(JSON.parse(String(apq.calls[0]!.init.body))).toEqual({
      operationName: "WidgetPage",
      variables: { Id: "d1" },
      extensions: { persistedQuery: { version: 1, sha256Hash: "h" } },
    })
    expect("query" in JSON.parse(String(apq.calls[0]!.init.body))).toBe(false)
  })

  it("reports non-empty graphql-orm-interpretation response headers", async () => {
    const seen: string[] = []
    await createHttpNetwork({
      url: "/graphql",
      fetch: fakeFetch(200, JSON.stringify({ data: { x: 1 } }), { "graphql-orm-interpretation": "fp-1" }).fetch,
      onInterpretation: (fp) => seen.push(fp),
    }).execute(request, {})
    await createHttpNetwork({
      url: "/graphql",
      fetch: fakeFetch(200, JSON.stringify({ data: { x: 1 } }), { "graphql-orm-interpretation": "" }).fetch,
      onInterpretation: (fp) => seen.push(fp),
    }).execute(request, {})
    await createHttpNetwork({
      url: "/graphql",
      fetch: fakeFetch(200, JSON.stringify({ data: { x: 1 } })).fetch,
      onInterpretation: (fp) => seen.push(fp),
    }).execute(request, {})
    expect(seen).toEqual(["fp-1"])
  })
})

describe("graphqlWsSubscribe", () => {
  it("accepts a graphql-ws client and forwards its events", () => {
    // Type check: a real graphql-ws Client satisfies GraphQLWsClientLike.
    const adapt = (ws: GraphQLWsClient) => graphqlWsSubscribe(ws)
    const adaptTransport = (ws: GraphQLWsClient) => graphqlWsTransport(ws, { persisted: "documentId", onInterpretation: () => {} })
    expect(adapt).toBeTypeOf("function")
    expect(adaptTransport).toBeTypeOf("function")
    let disposed = false
    const received: unknown[] = []
    let sent: unknown
    const ws: GraphQLWsClientLike = {
      subscribe(payload, sink) {
        sent = payload
        sink.next({ data: { WidgetChanged: null } })
        sink.complete()
        return () => {
          disposed = true
        }
      },
    }
    const dispose = graphqlWsSubscribe(ws)({ ...request, kind: "subscription" }, {
      next: (value) => received.push(value),
      error: () => received.push("error"),
      complete: () => received.push("complete"),
    })
    expect(sent).toEqual({ operationName: "WidgetPage", query: "query WidgetPage { x }", variables: { Id: "d1" } })
    expect(received).toEqual([{ data: { WidgetChanged: null } }, "complete"])
    dispose()
    expect(disposed).toBe(true)
  })

  it("sends persisted documentId and APQ payloads over WebSocket and reports connection_ack interpretation", () => {
    const payloads: unknown[] = []
    const handlers = new Map<string, ((...args: any[]) => void)[]>()
    const ws: GraphQLWsClientLike = {
      subscribe(payload) {
        payloads.push(payload)
        return () => {}
      },
      on(event, listener) {
        handlers.set(event, [...(handlers.get(event) ?? []), listener])
        return () => {}
      },
    }
    const emit = (event: string, ...args: unknown[]) => handlers.get(event)?.forEach((h) => h(...args))
    const sink = { next() {}, error() {}, complete() {} }

    const docSub = graphqlWsSubscribe(ws, { persisted: "documentId" })
    docSub({ ...request, kind: "subscription" }, sink)
    expect(payloads[0]).toEqual({ operationName: "WidgetPage", documentId: "h", variables: { Id: "d1" } })
    expect("query" in (payloads[0] as object)).toBe(false)

    const seen: string[] = []
    const transport = graphqlWsTransport(ws, { persisted: "apq", onInterpretation: (fp) => seen.push(fp) })
    transport.subscribe({ ...request, kind: "subscription" }, sink)
    expect(payloads[1]).toEqual({
      operationName: "WidgetPage",
      variables: { Id: "d1" },
      extensions: { persistedQuery: { version: 1, sha256Hash: "h" } },
    })
    expect("query" in (payloads[1] as object)).toBe(false)

    emit("connected", {}, { graphqlOrmInterpretation: "ws-fp-1" }, false)
    emit("connected", {}, { graphqlOrmInterpretation: "" }, true)
    emit("connected", {}, { graphqlOrmInterpretation: 123 }, true)
    emit("connected", {}, null, true)
    emit("connected", {}, undefined, true)
    emit("connected", {}, "not-an-object", true)
    emit("connected", {}, { graphqlOrmInterpretation: "ws-fp-2" }, true)
    expect(seen).toEqual(["ws-fp-1", "ws-fp-2"])
  })
})

describe("useMutation", () => {
  it("commits, updates the store and reports failures", async () => {
    let fail = false
    const { network } = mockNetwork(({ name, variables }) => {
      if (name === "WidgetPage") return { data: { Widget: widget("d1") } }
      if (fail) throw new Error("offline")
      return { data: { UpdateWidget: { __typename: "WidgetResult", Success: true, Entity: widget("d1", { Name: variables.Name }) } } }
    })
    const client = createClient({ network, missingFields: "off" })
    const { snapshot } = await client.execute<{ Widget: object }>(ops.WidgetPage, { Id: "d1" })
    const ref = snapshot.data.Widget
    function Rename() {
      const { Name } = useFragment<{ Name: string }>(frags.WidgetRow, ref)
      const { commit, inFlight, error } = useMutation(ops.RenameWidget)
      return (
        <button onClick={() => void commit({ Id: "d1", Name: "renamed" }).catch(() => {})}>
          {`${Name} ${inFlight ? "saving" : "idle"} ${error?.message ?? "ok"}`}
        </button>
      )
    }
    render(
      <ClientProvider client={client}>
        <Rename />
      </ClientProvider>
    )
    expect(screen.getByRole("button").textContent).toBe("widget-d1 idle ok")
    await act(async () => {
      fireEvent.click(screen.getByRole("button"))
    })
    expect(await screen.findByText("renamed idle ok")).toBeTruthy()
    expect(client.store.get(encodeNodeId("Widget", ["d1"]))?.fields.get("Name")).toBe("renamed")
    fail = true
    await act(async () => {
      fireEvent.click(screen.getByRole("button"))
    })
    expect(await screen.findByText("renamed idle offline")).toBeTruthy()
  })
})
