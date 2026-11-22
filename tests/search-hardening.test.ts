import { describe, it, expect, beforeEach, vi } from "vitest";
import Database from "better-sqlite3";
import * as fs from "fs";
import * as path from "path";
import { createTestDb, insertTestProject, _resetDb } from "./setup";
import { searchProjects, ftsSafeQuery, ftsStructurallyValid, __clearSearchCache, SEARCH_RESULT_LIMIT } from "@/lib/queries";

let db: Database.Database;

beforeEach(() => {
  _resetDb();
  __clearSearchCache();
  db = createTestDb();
});

describe("ftsSafeQuery", () => {
  it("wraps punctuation-containing tokens as inert quoted phrases", () => {
    expect(ftsSafeQuery('agent" OR 1=1 --')).toBe('"agent" OR "1 1"');
    const out = ftsSafeQuery('agent" OR 1=1 --');
    expect(out).toMatch(/^[\p{L}\p{N}_\s"]+$/u);
    expect(out).toContain("agent");
  });

  it("keeps compound names matchable as phrases", () => {
    expect(ftsSafeQuery("bulk-agent")).toBe('"bulk agent"');
  });

  it("preserves exact-uppercase FTS5 operators", () => {
    expect(ftsSafeQuery("OR NOT AND")).toBe("OR NOT AND");
    expect(ftsSafeQuery("or")).toBe("or");
  });

  it("returns empty string for garbage-only queries", () => {
    expect(ftsSafeQuery('"""')).toBe("");
    expect(ftsSafeQuery("-- ** ( )")).toBe("");
  });

  it("keeps clean queries intact", () => {
    expect(ftsSafeQuery("ai agents")).toBe("ai agents");
  });
});

describe("searchProjects hardening", () => {
  it("finds word matches inside queries that contain syntax characters", () => {
    // Pre-fix: the raw query threw in FTS5 and the LIKE fallback required the
    // exact literal (quote included), so the readme match was invisible.
    // Post-fix: sanitized tokens match the readme words via FTS.
    insertTestProject(db, {
      name: "clean-name",
      short_desc: "clean desc",
      description: "clean body",
      tags: ["misc"],
    });
    db.prepare("UPDATE projects SET readme_text = ? WHERE name = ?").run(
      "the readme mentions readme and payload usage",
      "clean-name"
    );

    const results = searchProjects('readme OR payload"');
    expect(results.some((p) => p.name === "clean-name")).toBe(true);
  });

  it("does not surface readme-only matches for syntax-breaking gibberish", () => {
    insertTestProject(db, { name: "clean-name", short_desc: "clean desc", tags: ["misc"] });
    db.prepare("UPDATE projects SET readme_text = ? WHERE name = ?").run(
      "zzqqhidden readme payload",
      "clean-name"
    );

    const results = searchProjects('zzqq" OR 1=1 --');
    expect(results).toEqual([]);
  });

  it("still finds real matches when the query contains a trailing quote", () => {
    insertTestProject(db, {
      name: "syntax-survivor",
      short_desc: "agent orchestration platform",
      tags: ["agent"],
    });
    const results = searchProjects('syntax-survivor"');
    expect(results.some((p) => p.name === "syntax-survivor")).toBe(true);
  });

  it("routes garbage-only queries through the bounded fallback without erroring", () => {
    insertTestProject(db, { name: "something", tags: [] });
    expect(searchProjects('"""')).toEqual([]);
  });

  it("caps result rows at the hard limit", () => {
    for (let i = 0; i < SEARCH_RESULT_LIMIT + 50; i++) {
      insertTestProject(db, { name: `bulk-agent-${i}`, short_desc: "agent bulk", tags: [] });
    }
    const results = searchProjects("bulk-agent");
    expect(results.length).toBe(SEARCH_RESULT_LIMIT);
  });

  it("returns empty for operator-dangling queries without touching SQL", () => {
    insertTestProject(db, { name: "something", tags: [] });
    expect(searchProjects('" OR 1=1 --')).toEqual([]);
    expect(searchProjects("OR OR OR")).toEqual([]);
    expect(searchProjects("agent OR")).toEqual([]);
  });
});

describe("ftsStructurallyValid", () => {
  it("rejects operator-only, dangling-operator and adjacent-operator expressions", () => {
    expect(ftsStructurallyValid("")).toBe(false);
    expect(ftsStructurallyValid('OR "1 1"')).toBe(false);
    expect(ftsStructurallyValid("agent OR")).toBe(false);
    expect(ftsStructurallyValid("OR OR OR")).toBe(false);
    expect(ftsStructurallyValid('agent OR AND "x"')).toBe(false);
    expect(ftsStructurallyValid('agent NOT NOT "x"')).toBe(false);
    expect(ftsStructurallyValid('agent NOT OR "x"')).toBe(false);
  });

  it("accepts ordinary and operator-containing valid expressions", () => {
    expect(ftsStructurallyValid('"agent" OR "1 1"')).toBe(true);
    expect(ftsStructurallyValid("agent")).toBe(true);
    expect(ftsStructurallyValid('agent OR NOT "x"')).toBe(true);
    expect(ftsStructurallyValid('agent AND NOT "x"')).toBe(true);
  });
});

describe("search result cache", () => {
  it("serves repeated queries from cache within the TTL", () => {
    insertTestProject(db, { name: "cache-me", short_desc: "cache probe agent", tags: ["agent"] });
    const r1 = searchProjects("cache probe");

    // Mutate the DB underneath: within the TTL the cached result keeps serving.
    db.prepare("UPDATE projects SET name = 'cache-me-renamed' WHERE name = 'cache-me'").run();
    const r2 = searchProjects("cache probe");
    expect(r2).toEqual(r1);
    expect(r2.some((p) => p.name === "cache-me")).toBe(true);
  });

  it("invalidates when the DB instance changes", () => {
    insertTestProject(db, { name: "cache-db-swap", short_desc: "swap probe agent", tags: ["agent"] });
    expect(searchProjects("swap probe").length).toBeGreaterThan(0);

    _resetDb();
    db = createTestDb();
    insertTestProject(db, { name: "other-project", short_desc: "unrelated", tags: [] });
    expect(searchProjects("swap probe")).toEqual([]);
  });

  it("expires entries after the TTL", () => {
    vi.useFakeTimers();
    try {
      insertTestProject(db, { name: "ttl-me", short_desc: "ttl probe agent", tags: ["agent"] });
      expect(searchProjects("ttl probe").length).toBeGreaterThan(0);

      db.prepare("UPDATE projects SET name = 'ttl-me-renamed', short_desc = 'renamed away' WHERE name = 'ttl-me'").run();
      vi.advanceTimersByTime(61_000);
      expect(searchProjects("ttl probe")).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("search hardening source guards", () => {
  const queriesSource = fs.readFileSync(path.join(process.cwd(), "lib", "queries.ts"), "utf8");

  it("bounds both search SQL paths with the hard limit", () => {
    const limitClauses = queriesSource.match(/LIMIT \$\{SEARCH_RESULT_LIMIT\}/g) ?? [];
    expect(limitClauses.length).toBeGreaterThanOrEqual(2);
  });

  it("never scans the readme corpus in the LIKE fallback", () => {
    // The fallback (catch path) is what hostile queries used to hit; scanning
    // readme_text there cost ~8s of event-loop time per request in prod.
    const catchIndex = queriesSource.indexOf("} catch {", queriesSource.indexOf("searchProjectsUncached"));
    const fallback = queriesSource.slice(catchIndex, catchIndex + 1600);
    expect(fallback).not.toContain("readme_text LIKE");
    expect(fallback).toContain("LIMIT ${SEARCH_RESULT_LIMIT}");
  });

  it("sets WAL/lock hygiene pragmas in lib/db.ts", () => {
    const dbSource = fs.readFileSync(path.join(process.cwd(), "lib", "db.ts"), "utf8");
    expect(dbSource).toContain("busy_timeout");
    expect(dbSource).toContain("journal_size_limit");
  });
});
