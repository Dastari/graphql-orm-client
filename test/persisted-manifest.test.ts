import { createHash } from "node:crypto"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildSchema } from "graphql"
import { describe, expect, it } from "vitest"
import { buildPersistedManifest, compile, generate } from "../src/compiler/index.js"

const sdl = `
  interface Node { NodeId: ID! }
  type Query {
    node(NodeId: ID!): Node
    nodes(NodeIds: [ID!]!): [Node]!
    Tickets: [Ticket!]!
    Vendors(Where: VendorWhereInput, Page: PageInput): VendorConnection!
  }
  type Mutation { CloseTicket(Id: ID!): Ticket }
  type Subscription { TicketChanged(Keys: [ID!]): TicketChangedEvent! }
  type TicketChangedEvent { Action: String! Ticket: Ticket }
  type Ticket implements Node { NodeId: ID! Id: ID! Title: String! VendorId: ID Vendor: Vendor }
  type Vendor implements Node { NodeId: ID! Id: ID! Name: String! }
  type VendorConnection { Edges: [VendorEdge!]! }
  type VendorEdge { Node: Vendor! }
  input VendorWhereInput { Id: IDFilter }
  input IDFilter { InList: [ID!] }
  input PageInput { Limit: Int }
`

const sources = [
  `fragment VendorBadge on Vendor { Name }`,
  `fragment TicketRow on Ticket @live @refetchable { Title Vendor @batch(foreignKey: "VendorId", root: "Vendors", key: "Id") { ...VendorBadge } }`,
  `query TicketsPage { Tickets { ...TicketRow } }`,
  `mutation CloseOne($Id: ID!) { CloseTicket(Id: $Id) { Id } }`,
]

describe("#669 persisted documents manifest", () => {
  it("emits a deterministic sorted sha256->text manifest covering operations, live full+thin, refetch+refetchNodes, and batch", () => {
    const schema = buildSchema(sdl)
    const compiled = compile(schema, sources)
    const dir = mkdtempSync(join(tmpdir(), "graphql-orm-manifest-"))
    try {
      const manifestPath = join(dir, "out", "persisted.json")
      generate(schema, sources, { persistedManifest: manifestPath, importFrom: "x", onWarning: () => {} })
      const raw = readFileSync(manifestPath, "utf8")
      const manifest = JSON.parse(raw) as Record<string, string>

      // Sorted lexicographically by 64-hex sha256 keys, each matching sha256(text).
      const keys = Object.keys(manifest)
      expect(keys).toEqual([...keys].sort())
      for (const [hash, text] of Object.entries(manifest)) {
        expect(hash).toMatch(/^[a-f0-9]{64}$/)
        expect(createHash("sha256").update(text).digest("hex")).toBe(hash)
      }

      // Covers query, mutation, live full + thin, refetch + refetchNodes, and batch operation.
      const expectedOps = [
        compiled.operations.TicketsPage!,
        compiled.operations.CloseOne!,
        compiled.live.Ticket!.operation,
        compiled.live.Ticket!.thinOperation!,
        compiled.fragments.TicketRow!.refetch!,
        compiled.fragments.TicketRow!.refetchNodes!,
      ]
      for (const op of expectedOps) {
        expect(manifest[op.hash]).toBe(op.text)
      }
      // Also includes the batched Vendors lookup operation.
      expect(Object.values(manifest).some((text) => text.includes("Batch_Ticket_Vendor"))).toBe(true)
      expect(manifest).toEqual(buildPersistedManifest(compiled))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("CLI generate writes persistedManifest and generate --check detects manifest drift without modifying it", () => {
    const dir = mkdtempSync(join(tmpdir(), "graphql-orm-manifest-cli-"))
    try {
      mkdirSync(join(dir, "src"), { recursive: true })
      writeFileSync(join(dir, "schema.graphql"), sdl)
      writeFileSync(
        join(dir, "src", "ops.ts"),
        sources.map((s, i) => `export const D${i} = graphql(${JSON.stringify(s)})`).join("\n")
      )
      const configPath = join(dir, "graphql-orm-client.config.json")
      writeFileSync(
        configPath,
        JSON.stringify({
          schema: "schema.graphql",
          documents: ["src"],
          out: "src/generated.ts",
          persistedManifest: "manifests/persisted.json",
        })
      )

      const run = (extra: string[] = []) =>
        spawnSync(process.execPath, ["bin/graphql-orm-client.mjs", "generate", "--config", configPath, ...extra], { encoding: "utf8" })

      // Initial generate writes both module and manifest.
      const gen = run()
      expect(gen.status).toBe(0)
      const manifestPath = join(dir, "manifests", "persisted.json")
      const originalManifest = readFileSync(manifestPath, "utf8")
      const parsed = JSON.parse(originalManifest) as Record<string, string>
      expect(Object.keys(parsed).length).toBeGreaterThanOrEqual(7)

      // --check passes when both match.
      expect(run(["--check"]).status).toBe(0)

      // Tamper with manifest -> --check fails (exit 1) and does NOT overwrite the file.
      writeFileSync(manifestPath, "{}\n")
      const drifted = run(["--check"])
      expect(drifted.status).toBe(1)
      expect(drifted.stderr).toContain("manifests/persisted.json")
      expect(readFileSync(manifestPath, "utf8")).toBe("{}\n")

      // Remove manifest -> --check fails (exit 1) and does NOT recreate it.
      rmSync(manifestPath)
      const missing = run(["--check"])
      expect(missing.status).toBe(1)
      expect(missing.stderr).toContain("manifests/persisted.json")

      // Regenerate restores it and --check passes again.
      execFileSync(process.execPath, ["bin/graphql-orm-client.mjs", "generate", "--config", configPath], { encoding: "utf8" })
      expect(readFileSync(manifestPath, "utf8")).toBe(originalManifest)
      expect(run(["--check"]).status).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)
})
