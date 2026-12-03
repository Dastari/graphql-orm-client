import { existsSync, readdirSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { expect, it } from "vitest"
import { PERSISTENCE_PACKAGE_VERSION } from "../src/persistence/index.js"

const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { version: string; files: string[] }
const changelog = readFileSync("CHANGELOG.md", "utf8")
const skills = readdirSync("skills").map((name) => ({ name, text: readFileSync(join("skills", name, "SKILL.md"), "utf8") }))

it("the version in package.json is in the changelog, with how to install it", () => {
  const heading = changelog.indexOf(`## ${pkg.version} `)
  expect(heading, `CHANGELOG.md needs a section for ${pkg.version}`).toBeGreaterThan(-1)
  const section = changelog.slice(heading, changelog.indexOf("\n## ", heading + 1))
  expect(section).toContain(`/v${pkg.version}/graphql-orm-client-${pkg.version}.tgz`)
})

it("anything unreleased sits above the released versions", () => {
  const headings = [...changelog.matchAll(/^## (.+)$/gm)].map((match) => match[1]!)
  expect(headings.indexOf("Unreleased")).toBeLessThanOrEqual(0)
})

it("a persistence envelope carries the package's version", () => {
  expect(PERSISTENCE_PACKAGE_VERSION).toBe(pkg.version)
})

it("each shipped skill has a name matching its folder, and a description an agent can choose by", () => {
  for (const { name, text } of skills) {
    expect(text.match(/^name: (.+)$/m)?.[1]).toBe(name)
    const description = text.match(/^description: (.+)$/m)?.[1] ?? ""
    expect(description.length, `${name}'s description`).toBeGreaterThan(40)
    expect(description.length, `${name}'s description is a list, not a choice`).toBeLessThanOrEqual(400)
  }
})

it("shipped skills speak to the consumer, not to this project's planning", () => {
  for (const { name, text } of skills) {
    expect(text, `${name} mentions a requirement number`).not.toMatch(/\bR\d{1,2}\b/)
    expect(text, `${name} mentions the project's owner`).not.toMatch(/\bthe owner (must decide|decided|approved|accepted)/i)
  }
})

/** Recursively list `.md` files under a directory. */
function markdownFilesUnder(dir: string): string[] {
  const found: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) found.push(...markdownFilesUnder(full))
    else if (entry.name.endsWith(".md")) found.push(full)
  }
  return found.sort()
}

/** Return lines outside fenced code blocks (` ``` ` or ` ~~~ `). */
function linesOutsideFences(text: string): string[] {
  const lines: string[] = []
  let fenceChar: string | null = null
  let fenceLen = 0
  for (const line of text.split(/\r?\n/)) {
    const open = line.match(/^\s{0,3}(`{3,}|~{3,})/)
    if (fenceChar === null) {
      if (open) {
        fenceChar = open[1]![0]!
        fenceLen = open[1]!.length
        continue
      }
      lines.push(line)
    } else if (new RegExp(`^\\s{0,3}${fenceChar}{${fenceLen},}\\s*$`).test(line)) {
      fenceChar = null
      fenceLen = 0
    }
  }
  return lines
}

/** GitHub-compatible heading anchor slugger (per file, with `-1`, `-2` duplicate suffixes). */
function headingAnchors(text: string): Set<string> {
  const anchors = new Set<string>()
  const counts = new Map<string, number>()
  for (const line of linesOutsideFences(text)) {
    const heading = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/)
    if (!heading) continue
    const plain = heading[1]!
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/<\/?[A-Za-z][^>]*>/g, "")
      .replace(/(\*\*|__|\*|~~)/g, "")
    const base = plain
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .replace(/ /g, "-")
    let count = counts.get(base) ?? 0
    let candidate = count === 0 ? base : `${base}-${count}`
    while (anchors.has(candidate)) {
      count += 1
      candidate = `${base}-${count}`
    }
    counts.set(base, count + 1)
    anchors.add(candidate)
  }
  return anchors
}

/** Strip inline code spans so examples like `` `[text](broken.md)` `` are ignored. */
function stripInlineCode(line: string): string {
  return line.replace(/(`+)([\s\S]*?)\1/g, "")
}

it("all relative markdown file links and heading anchors resolve", () => {
  const docs = [
    "README.md",
    "CHANGELOG.md",
    "AGENTS.md",
    "SECURITY.md",
    "llms.txt",
    "conformance/README.md",
    "budgets/README.md",
    ...markdownFilesUnder("docs"),
    ...readdirSync("skills").map((name) => join("skills", name, "SKILL.md")),
  ]
  const anchorCache = new Map<string, Set<string>>()
  const anchorsFor = (filePath: string): Set<string> => {
    let cached = anchorCache.get(filePath)
    if (!cached) {
      cached = headingAnchors(readFileSync(filePath, "utf8"))
      anchorCache.set(filePath, cached)
    }
    return cached
  }

  const broken: string[] = []
  for (const file of docs) {
    const absFile = resolve(file)
    const text = readFileSync(absFile, "utf8")
    for (const rawLine of linesOutsideFences(text)) {
      const line = stripInlineCode(rawLine)
      for (const match of line.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
        let target = match[1]!.trim()
        if (target.startsWith("<") && target.endsWith(">")) target = target.slice(1, -1).trim()
        else target = target.replace(/\s+(?:"[^"]*"|'[^']*')\s*$/, "").trim()
        if (!target || /^(?:https?:|mailto:|tel:|[a-z][a-z0-9+.-]*:)/i.test(target)) continue
        const hashIndex = target.indexOf("#")
        const relPath = hashIndex >= 0 ? target.slice(0, hashIndex) : target
        const rawAnchor = hashIndex >= 0 ? target.slice(hashIndex + 1) : null
        const resolvedTarget = relPath ? resolve(dirname(absFile), decodeURIComponent(relPath)) : absFile
        if (!existsSync(resolvedTarget)) {
          broken.push(`${file}: broken file link (${target})`)
          continue
        }
        if (rawAnchor !== null) {
          const anchor = decodeURIComponent(rawAnchor).toLowerCase()
          if (!anchorsFor(resolvedTarget).has(anchor)) {
            broken.push(`${file}: broken anchor (${target})`)
          }
        }
      }
    }
  }
  expect(broken, broken.join("\n")).toEqual([])
})
