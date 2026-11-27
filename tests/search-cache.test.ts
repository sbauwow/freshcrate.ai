import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import { createTestDb, insertTestProject, _resetDb } from "./setup";
import {
  searchProjects,
  __clearSearchCache,
  __searchCacheSize,
  SEARCH_CACHE_TTL_MS,
} from "@/lib/queries";

let db: Database.Database;

beforeEach(() => {
  _resetDb();
  __clearSearchCache();
  db = createTestDb();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("search cache memory bounds", () => {
  it("sweeps stale entries when a new result is cached", () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    insertTestProject(db, { name: "alpha", tags: ["alpha"] });
    insertTestProject(db, { name: "beta", tags: ["beta"] });

    searchProjects("alpha");
    searchProjects("beta");
    expect(__searchCacheSize()).toBe(2);

    // Move past the TTL, then issue a brand-new query. Stale entries must be
    // pruned by the put itself — never retained until LRU overflow. This is
    // the prod OOM shape: bots query each term once, so entries never get
    // re-accessed and used to accumulate until the heap died.
    vi.setSystemTime(SEARCH_CACHE_TTL_MS * 2 + 1);
    insertTestProject(db, { name: "gamma", tags: ["gamma"] });
    searchProjects("gamma");
    expect(__searchCacheSize()).toBe(1);
  });

  it("does not cache oversized result sets (memory bound)", () => {
    for (let i = 0; i < 150; i++) {
      insertTestProject(db, {
        name: `fat-${String(i).padStart(3, "0")}`,
        tags: ["fat"],
      });
    }
    const first = searchProjects("fat");
    expect(first.length).toBe(150); // under SEARCH_RESULT_LIMIT — fully materialized
    const second = searchProjects("fat");
    expect(second.length).toBe(150); // correctness must not change across calls

    // Oversized result sets are the expensive ones (400-row entries × 300 LRU
    // slots is how the heap filled). They must bypass the cache entirely and
    // pay the query cost on every hit instead of retaining the memory.
    expect(__searchCacheSize()).toBe(0);
  });

  it("still caches small result sets", () => {
    insertTestProject(db, {
      name: "tiny-unique-package",
      tags: ["tiny-unique-tag"],
    });
    searchProjects("tiny-unique-tag");
    expect(__searchCacheSize()).toBe(1);
  });
});
