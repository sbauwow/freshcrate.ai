import { getDb } from "./db";
import type Database from "better-sqlite3";
import { authorCleanSql, cleanAuthor } from "./author-slug";
import { classifyLicense } from "./license";
import { buildCanonicalKey } from "./provenance";
import { attachRankBreakdown, isRankingV2Enabled, rankProjectsV2, type RankBreakdown } from "./ranking";

function maybeApplyRankingV2(
  projects: ProjectWithRelease[],
  options: { sort?: ReleaseSort; query?: string } = {}
): ProjectWithRelease[] {
  if (!isRankingV2Enabled()) return projects;
  if (options.sort && options.sort !== "rank") return projects;
  return rankProjectsV2(projects, options.query);
}

export interface Project {
  id: number;
  name: string;
  short_desc: string;
  description: string;
  homepage_url: string;
  repo_url: string;
  license: string;
  category: string;
  author: string;
  created_at: string;
  updated_at: string;
  stars: number;
  forks: number;
  language: string;
  language_source: string;
  verified: number;
  verification_json: string;
  verified_at: string;
  source_type: string;
  source_package_id: string;
  source_url: string;
  canonical_key: string;
  provenance_json: string;
  imported_at: string;
}

export interface Release {
  id: number;
  project_id: number;
  version: string;
  changes: string;
  urgency: string;
  created_at: string;
}

export interface ProjectWithRelease extends Project {
  latest_version: string;
  latest_changes: string;
  latest_urgency: string;
  release_date: string;
  release_count: number;
  tags: string[];
  rank_breakdown?: RankBreakdown;
}

export type ReleaseSort = "rank" | "newest" | "oldest" | "stars" | "name";

export interface LatestReleaseOptions {
  category?: string;
  language?: string;
  sort?: ReleaseSort;
  verifiedOnly?: boolean;
}

export interface AuthorSummary {
  author: string;
  package_count: number;
  total_stars: number;
}

export interface TagSummary {
  tag: string;
  project_count: number;
}

/**
 * @description Fetches latest project releases with optional category/language filters and sort mode.
 * @param limit - Maximum number of results to return (default: 20)
 * @param offset - Number of results to skip for pagination (default: 0)
 * @param options - Optional filters + sort behavior
 * @returns Array of projects with their latest release info and tags
 */
export function getLatestReleases(
  limit = 20,
  offset = 0,
  options: LatestReleaseOptions = {}
): ProjectWithRelease[] {
  const db = getDb();

  const where: string[] = [
    "r.id = (SELECT r2.id FROM releases r2 WHERE r2.project_id = p.id ORDER BY r2.created_at DESC LIMIT 1)",
  ];
  const params: (string | number)[] = [];

  if (options.category) {
    where.push("p.category = ?");
    params.push(options.category);
  }

  if (options.language) {
    if (options.language === "__unknown__") {
      where.push("(p.language IS NULL OR p.language = '')");
    } else {
      where.push("p.language = ?");
      params.push(options.language);
    }
  }

  if (options.verifiedOnly) {
    where.push("COALESCE(p.verified, 0) = 1");
  }

  const orderBy: Record<ReleaseSort, string> = {
    rank: "r.created_at DESC",
    newest: "r.created_at DESC",
    oldest: "r.created_at ASC",
    stars: "COALESCE(p.stars, 0) DESC, r.created_at DESC",
    name: "LOWER(p.name) ASC",
  };

  const sort: ReleaseSort = options.sort ?? "newest";
  const sortSql = orderBy[sort] ?? orderBy.newest;

  const sql = `
    SELECT p.*, r.version as latest_version, r.changes as latest_changes,
           r.urgency as latest_urgency, r.created_at as release_date,
           (SELECT COUNT(*) FROM releases r3 WHERE r3.project_id = p.id) as release_count
    FROM projects p
    JOIN releases r ON r.project_id = p.id
    WHERE ${where.join(" AND ")}
    ORDER BY ${sortSql}
    LIMIT ? OFFSET ?
  `;

  const rows = db.prepare(sql).all(...params, limit, offset) as ProjectWithRelease[];

  const projects = rows.map((row) => ({
    ...row,
    tags: getProjectTags(row.id),
  }));

  return maybeApplyRankingV2(projects, { sort });
}

/**
 * @description Fetches latest verified project releases.
 * @param limit - Maximum number of results to return
 * @param offset - Number of rows to skip for pagination
 */
export function getLatestVerifiedReleases(limit = 20, offset = 0): ProjectWithRelease[] {
  return getLatestReleases(limit, offset, { verifiedOnly: true, sort: "newest" });
}

/**
 * @description Retrieves all tags associated with a given project.
 * @param projectId - The ID of the project
 * @returns Array of tag strings for the project
 */
export function getProjectTags(projectId: number): string[] {
  const db = getDb();
  return (db.prepare("SELECT tag FROM tags WHERE project_id = ?").all(projectId) as { tag: string }[])
    .map((r) => r.tag);
}

/**
 * @description Finds a project by its exact name, including latest release info.
 * @param name - The project name to look up
 * @returns The project with release info and tags, or null if not found
 */
export function getProjectByName(name: string): ProjectWithRelease | null {
  const db = getDb();
  const row = db.prepare(`
    SELECT p.*, r.version as latest_version, r.changes as latest_changes,
           r.urgency as latest_urgency, r.created_at as release_date,
           (SELECT COUNT(*) FROM releases r3 WHERE r3.project_id = p.id) as release_count
    FROM projects p
    JOIN releases r ON r.project_id = p.id
    WHERE p.name = ? AND r.id = (SELECT r2.id FROM releases r2 WHERE r2.project_id = p.id ORDER BY r2.created_at DESC LIMIT 1)
  `).get(name) as ProjectWithRelease | undefined;

  if (!row) return null;
  const project = { ...row, tags: getProjectTags(row.id) };
  return isRankingV2Enabled() ? attachRankBreakdown(project) : project;
}

/**
 * @description Retrieves all releases for a project, ordered by most recent first.
 * @param projectId - The ID of the project
 * @returns Array of releases for the project
 */
export function getProjectReleases(projectId: number): Release[] {
  const db = getDb();
  return db.prepare("SELECT * FROM releases WHERE project_id = ? ORDER BY created_at DESC").all(projectId) as Release[];
}

/**
 * @description Gets all unique categories with their project counts.
 * @returns Array of objects with category name and project count, sorted by count descending
 */
export function getCategories(): { category: string; count: number }[] {
  const db = getDb();
  return db.prepare("SELECT category, COUNT(*) as count FROM projects GROUP BY category ORDER BY count DESC").all() as { category: string; count: number }[];
}

/**
 * @description Gets all languages with project counts for filter UIs.
 * @returns Array of language/count pairs sorted by popularity
 */
export function getLanguages(): { language: string; count: number }[] {
  const db = getDb();
  return db.prepare(`
    SELECT language, COUNT(*) as count
    FROM projects
    WHERE language IS NOT NULL AND language != ''
    GROUP BY language
    ORDER BY count DESC, language ASC
  `).all() as { language: string; count: number }[];
}

/**
 * @description Fetches all projects in a given category with their latest release info.
 * @param category - The category name to filter by
 * @returns Array of projects in the category with release info and tags
 */
export function getProjectsByCategory(category: string): ProjectWithRelease[] {
  const db = getDb();
  const rows = db.prepare(`
    SELECT p.*, r.version as latest_version, r.changes as latest_changes,
           r.urgency as latest_urgency, r.created_at as release_date
    FROM projects p
    JOIN releases r ON r.project_id = p.id
    WHERE p.category = ? AND r.id = (SELECT r2.id FROM releases r2 WHERE r2.project_id = p.id ORDER BY r2.created_at DESC LIMIT 1)
    ORDER BY p.name
  `).all(category) as ProjectWithRelease[];

  const projects = rows.map((row) => ({ ...row, tags: getProjectTags(row.id) }));
  return isRankingV2Enabled() ? rankProjectsV2(projects) : projects;
}

/**
 * @description Fetches all projects for an author with latest release info.
 * @param author - Exact author name to match
 * @returns Projects by that author ordered by stars then release recency
 */
export function getProjectsByAuthor(author: string): ProjectWithRelease[] {
  const db = getDb();
  const rows = db.prepare(`
    SELECT p.*, r.version as latest_version, r.changes as latest_changes,
           r.urgency as latest_urgency, r.created_at as release_date,
           (SELECT COUNT(*) FROM releases r3 WHERE r3.project_id = p.id) as release_count
    FROM projects p
    JOIN releases r ON r.project_id = p.id
    WHERE (p.author = ? OR ${authorCleanSql("p.author")} = ?)
      AND r.id = (SELECT r2.id FROM releases r2 WHERE r2.project_id = p.id ORDER BY r2.created_at DESC LIMIT 1)
    ORDER BY COALESCE(p.stars, 0) DESC, r.created_at DESC
  `).all(author, author) as ProjectWithRelease[];

  return rows.map((row) => ({ ...row, tags: getProjectTags(row.id) }));
}

/**
 * @description Gets all distinct authors with package counts and total stars.
 * @returns Author summaries ordered by package count then stars
 */
export function getAuthors(limit = 1000): AuthorSummary[] {
  const db = getDb();
  return db.prepare(`
    SELECT author,
           COUNT(*) as package_count,
           COALESCE(SUM(stars), 0) as total_stars
    FROM projects
    WHERE author IS NOT NULL AND TRIM(author) != ''
    GROUP BY author
    ORDER BY package_count DESC, total_stars DESC, author ASC
    LIMIT ?
  `).all(limit) as AuthorSummary[];
}

/**
 * @description Gets all distinct tags with project counts.
 * @returns Tag summaries ordered by project_count then alphabetically
 */
export function getTags(limit = 1000): TagSummary[] {
  const db = getDb();
  return db.prepare(`
    SELECT tag,
           COUNT(DISTINCT project_id) as project_count
    FROM tags
    WHERE tag IS NOT NULL AND TRIM(tag) != ''
    GROUP BY tag
    ORDER BY project_count DESC, tag ASC
    LIMIT ?
  `).all(limit) as TagSummary[];
}

/**
 * @description Fetches all projects for a tag with latest release info.
 * @param tag - Exact tag value to match (stored lowercase)
 * @returns Projects with this tag ordered by stars then release recency
 */
export function getProjectsByTag(tag: string): ProjectWithRelease[] {
  const db = getDb();
  const rows = db.prepare(`
    SELECT DISTINCT p.*, r.version as latest_version, r.changes as latest_changes,
           r.urgency as latest_urgency, r.created_at as release_date,
           (SELECT COUNT(*) FROM releases r3 WHERE r3.project_id = p.id) as release_count
    FROM projects p
    JOIN tags t ON t.project_id = p.id
    JOIN releases r ON r.project_id = p.id
    WHERE t.tag = ?
      AND r.id = (SELECT r2.id FROM releases r2 WHERE r2.project_id = p.id ORDER BY r2.created_at DESC LIMIT 1)
    ORDER BY COALESCE(p.stars, 0) DESC, r.created_at DESC
  `).all(tag) as ProjectWithRelease[];

  return rows.map((row) => ({ ...row, tags: getProjectTags(row.id) }));
}

/**
 * @description Searches projects using FTS5 full-text search with BM25 ranking, falling back to LIKE queries. Tags are searched separately via LIKE since they are not in the FTS index.
 * @param query - The search query string
 * @returns Array of matching projects with release info and tags, ranked by relevance
 */
/**
 * Sanitize a raw user query into an FTS5-safe MATCH expression.
 *
 * Prod incident 2026-11-22: raw user input went straight into MATCH, so any
 * query containing a double quote (or other FTS5 syntax) threw and every such
 * /search fell into the LIKE fallback, which scanned the full readme corpus
 * for ~8s of synchronous event-loop time per request until the site wedged.
 *
 * - pure bareword tokens pass through unchanged (case included);
 * - tokens containing punctuation are split into their word runs and wrapped
 *   in ONE quoted phrase, so "bulk-agent" stays a compound match and quotes,
 *   parens and operators can never alter FTS5 syntax;
 * - exact-uppercase OR/AND/NOT are preserved as FTS5 operators (valid syntax,
 *   cannot throw); garbage-only input returns "" so callers skip FTS.
 */
export function ftsSafeQuery(raw: string): string {
  return raw
    .split(/\s+/)
    .flatMap((token) => {
      if (/^(OR|AND|NOT)$/.test(token)) return [token];
      const words = token.match(/[\p{L}\p{N}_]+/gu);
      if (!words) return [];
      if (words.length === 1 && words[0] === token) return [words[0]];
      return [`"${words.join(" ")}"`];
    })
    .filter(Boolean)
    .join(" ")
    .trim();
}

/** Hard cap on rows returned by any search SQL path. */
export const SEARCH_RESULT_LIMIT = 400;

/**
 * True when a sanitized MATCH expression is structurally valid FTS5: at least
 * one searchable token, no leading/trailing operator, and no two adjacent
 * operators. Structurally-invalid queries (hostile or accidental) are answered
 * with zero rows instead of paying an FTS error plus the LIKE fallback
 * (~8s of event-loop time per unique query in prod on 2026-11-22).
 */
export function ftsStructurallyValid(ftsQuery: string): boolean {
  const tokens = ftsQuery.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;
  const isOp = (token: string) => /^(OR|AND|NOT)$/.test(token);
  if (isOp(tokens[0]) || isOp(tokens[tokens.length - 1])) return false;
  for (let i = 1; i < tokens.length; i++) {
    if (!isOp(tokens[i])) continue;
    const prev = tokens[i - 1];
    if (!isOp(prev)) continue; // operator after a term is fine
    // Only the compound operators "OR NOT" / "AND NOT" may have adjacent ops.
    if (tokens[i] === "NOT" && (prev === "OR" || prev === "AND")) continue;
    return false;
  }
  return true;
}

export const SEARCH_CACHE_TTL_MS = 60_000;
export const SEARCH_CACHE_MAX = 300;
// Result sets larger than this bypass the cache entirely: a 400-row entry
// held across 300 LRU slots is the shape that filled the prod heap (each bot
// query is unique, so entries expired but were never re-accessed, and the
// stale ones lingered until LRU overflow — ~GBs of retained rows).
export const SEARCH_CACHE_CACHEABLE_ROWS = 100;

interface SearchCacheEntry {
  db: Database.Database;
  at: number;
  rows: ProjectWithRelease[];
}

const searchCache = new Map<string, SearchCacheEntry>();

function searchCacheKey(query: string): string {
  return query.trim().toLowerCase();
}

function searchCacheGet(db: Database.Database, query: string): ProjectWithRelease[] | null {
  const key = searchCacheKey(query);
  const entry = searchCache.get(key);
  if (!entry) return null;
  if (entry.db !== db || Date.now() - entry.at > SEARCH_CACHE_TTL_MS) {
    searchCache.delete(key);
    return null;
  }
  // refresh LRU position
  searchCache.delete(key);
  searchCache.set(key, entry);
  return entry.rows;
}

function searchCachePut(db: Database.Database, query: string, rows: ProjectWithRelease[]): void {
  const key = searchCacheKey(query);
  // Sweep expired entries on every put. Bots query each term once, so stale
  // entries would otherwise sit in the Map until LRU overflow while holding
  // their full result rows (prod OOM 2026-11-26).
  const now = Date.now();
  for (const [k, entry] of searchCache) {
    if (entry.db !== db || now - entry.at > SEARCH_CACHE_TTL_MS) searchCache.delete(k);
  }
  searchCache.delete(key);
  while (searchCache.size >= SEARCH_CACHE_MAX) {
    const oldest = searchCache.keys().next().value;
    if (oldest === undefined) break;
    searchCache.delete(oldest);
  }
  searchCache.set(key, { db, at: now, rows });
}

/** Cache entry count (tests + memory monitoring). */
export function __searchCacheSize(): number {
  return searchCache.size;
}

/** Clear the search result cache (tests, DB swaps). */
export function __clearSearchCache(): void {
  searchCache.clear();
}

export function searchProjects(query: string): ProjectWithRelease[] {
  const db = getDb();
  const cached = searchCacheGet(db, query);
  if (cached) return cached;
  const rows = searchProjectsUncached(db, query);
  // Big result sets are exactly the entries that made the cache dangerous
  // (see SEARCH_CACHE_CACHEABLE_ROWS). Re-run them uncached per hit instead
  // of retaining hundreds of rows per LRU slot.
  if (rows.length > SEARCH_CACHE_CACHEABLE_ROWS) return rows;
  searchCachePut(db, query, rows);
  return rows;
}

/** Attach tags for many project ids in one query (search used to do N+1). */
function attachTagsBatch(db: Database.Database, rows: ProjectWithRelease[]): ProjectWithRelease[] {
  if (rows.length === 0) return rows;
  const ids = rows.map((row) => row.id);
  const placeholders = ids.map(() => "?").join(",");
  const tagRows = db
    .prepare(`SELECT project_id, tag FROM tags WHERE project_id IN (${placeholders})`)
    .all(...ids) as { project_id: number; tag: string }[];
  const tagsByProject = new Map<number, string[]>();
  for (const tagRow of tagRows) {
    const list = tagsByProject.get(tagRow.project_id);
    if (list) list.push(tagRow.tag);
    else tagsByProject.set(tagRow.project_id, [tagRow.tag]);
  }
  return rows.map((row) => ({ ...row, tags: tagsByProject.get(row.id) ?? [] }));
}

function searchProjectsUncached(db: Database.Database, query: string): ProjectWithRelease[] {
  const ftsQuery = ftsSafeQuery(query);
  if (!ftsStructurallyValid(ftsQuery)) {
    // Operator-dangling/garbage queries have no search semantics. Answer with
    // zero rows instead of paying an FTS error plus the LIKE fallback. The
    // empty result is still cached, so repeat hits are free.
    return [];
  }
  try {
    // Try FTS5 search on name, short_desc, description, readme_text with BM25 ranking,
    // unioned with a LIKE search on tags (not in the FTS index)
    const rows = db.prepare(`
      SELECT DISTINCT p.*, r.version as latest_version, r.changes as latest_changes,
             r.urgency as latest_urgency, r.created_at as release_date,
             (SELECT COUNT(*) FROM releases r3 WHERE r3.project_id = p.id) as release_count
      FROM projects p
      JOIN releases r ON r.project_id = p.id
      WHERE r.id = (SELECT r2.id FROM releases r2 WHERE r2.project_id = p.id ORDER BY r2.created_at DESC LIMIT 1)
        AND (
          p.id IN (
            SELECT rowid FROM projects_fts WHERE projects_fts MATCH ?
          )
          OR p.id IN (
            SELECT t.project_id FROM tags t WHERE t.tag LIKE ?
          )
          OR p.author LIKE ?
        )
      ORDER BY (
        CASE WHEN p.id IN (SELECT rowid FROM projects_fts WHERE projects_fts MATCH ?)
        THEN (SELECT bm25(projects_fts) FROM projects_fts WHERE projects_fts MATCH ? AND rowid = p.id)
        ELSE 0 END
      )
      LIMIT ${SEARCH_RESULT_LIMIT}
    `).all(ftsQuery, `%${query}%`, `%${query}%`, ftsQuery, ftsQuery) as ProjectWithRelease[];

    const projects = attachTagsBatch(db, rows);
    return isRankingV2Enabled() ? rankProjectsV2(projects, query) : projects;
  } catch {
    // Fallback to LIKE-based search if FTS5 fails. Deliberately does NOT scan
    // readme_text and is hard-capped: this path is what hostile syntax used to
    // hit and it must stay O(tags + names), never O(readme corpus).
    const like = `%${query}%`;
    const rows = db.prepare(`
      SELECT DISTINCT p.*, r.version as latest_version, r.changes as latest_changes,
             r.urgency as latest_urgency, r.created_at as release_date,
             (SELECT COUNT(*) FROM releases r3 WHERE r3.project_id = p.id) as release_count
      FROM projects p
      JOIN releases r ON r.project_id = p.id
      LEFT JOIN tags t ON t.project_id = p.id
      WHERE r.id = (SELECT r2.id FROM releases r2 WHERE r2.project_id = p.id ORDER BY r2.created_at DESC LIMIT 1)
        AND (p.name LIKE ? OR p.short_desc LIKE ? OR p.description LIKE ? OR t.tag LIKE ? OR p.author LIKE ?)
      ORDER BY r.created_at DESC
      LIMIT ${SEARCH_RESULT_LIMIT}
    `).all(like, like, like, like, like) as ProjectWithRelease[];

    const projects = attachTagsBatch(db, rows);
    return isRankingV2Enabled() ? rankProjectsV2(projects, query) : projects;
  }
}

/**
 * @description Returns aggregate statistics about the database.
 * @returns Object with total counts of projects, releases, and unique categories
 */
export function getStats(): { projects: number; releases: number; categories: number } {
  const db = getDb();
  const projects = (db.prepare("SELECT COUNT(*) as c FROM projects").get() as { c: number }).c;
  const releases = (db.prepare("SELECT COUNT(*) as c FROM releases").get() as { c: number }).c;
  const categories = (db.prepare("SELECT COUNT(DISTINCT category) as c FROM projects").get() as { c: number }).c;
  return { projects, releases, categories };
}

/**
 * @description Submits a new project with its initial release and tags.
 * @param data - Object containing project details, initial version/changes, and tags
 * @returns The ID of the newly created project
 */
export function submitProject(data: {
  name: string;
  short_desc: string;
  description: string;
  homepage_url: string;
  repo_url: string;
  license: string;
  category: string;
  author: string;
  version: string;
  changes: string;
  tags: string[];
  source_type?: string;
  source_package_id?: string;
  source_url?: string;
  canonical_key?: string;
  provenance_json?: string;
}): number {
  const db = getDb();

  const sourceType = data.source_type || "manual";
  const sourcePackageId = data.source_package_id || data.name;
  const sourceUrl = data.source_url || data.repo_url || data.homepage_url || "";
  const canonicalKey = data.canonical_key || buildCanonicalKey({
    sourceType,
    name: data.name,
    repoUrl: data.repo_url,
    homepageUrl: data.homepage_url,
  });
  const provenanceJson = data.provenance_json || JSON.stringify({
    source_type: sourceType,
    source_package_id: sourcePackageId,
    source_url: sourceUrl,
    canonical_key: canonicalKey,
    confidence: 1,
    matched_by: "manual_submission",
    imported_at: new Date().toISOString(),
  });

  const result = db.prepare(
    "INSERT INTO projects (name, short_desc, description, homepage_url, repo_url, license, category, author, source_type, source_package_id, source_url, canonical_key, provenance_json, imported_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run(
    data.name,
    data.short_desc,
    data.description,
    data.homepage_url,
    data.repo_url,
    data.license,
    data.category,
    cleanAuthor(data.author),
    sourceType,
    sourcePackageId,
    sourceUrl,
    canonicalKey,
    provenanceJson,
    new Date().toISOString()
  );

  const projectId = result.lastInsertRowid as number;

  db.prepare("INSERT INTO releases (project_id, version, changes) VALUES (?, ?, ?)").run(projectId, data.version, data.changes);

  const insertTag = db.prepare("INSERT INTO tags (project_id, tag) VALUES (?, ?)");
  for (const tag of data.tags) {
    insertTag.run(projectId, tag.trim().toLowerCase());
  }

  return projectId;
}

/**
 * @description Rebuilds the FTS5 search index for the projects_fts table.
 * @returns void
 */
export function rebuildSearchIndex(): void {
  const db = getDb();
  db.prepare("INSERT INTO projects_fts(projects_fts) VALUES('rebuild')").run();
}

export interface ProjectWithReadme extends ProjectWithRelease {
  stars: number;
  forks: number;
  language: string;
  language_source: string;
  readme_html: string;
}

/**
 * @description Fetches a project by name including enrichment data (stars, forks, language, readme_html).
 * @param name - The project name to look up
 * @returns The project with release info, tags, and GitHub enrichment data, or null if not found
 */
export function getProjectWithReadme(name: string): ProjectWithReadme | null {
  const db = getDb();
  const row = db.prepare(`
    SELECT p.*, p.stars, p.forks, p.language, p.language_source, p.readme_html,
           r.version as latest_version, r.changes as latest_changes,
           r.urgency as latest_urgency, r.created_at as release_date
    FROM projects p
    JOIN releases r ON r.project_id = p.id
    WHERE p.name = ? AND r.id = (SELECT r2.id FROM releases r2 WHERE r2.project_id = p.id ORDER BY r2.created_at DESC LIMIT 1)
  `).get(name) as ProjectWithReadme | undefined;

  if (!row) return null;
  return { ...row, tags: getProjectTags(row.id) };
}

/**
 * @description Finds projects similar to the given one by matching category or overlapping tags.
 * @param projectId - The ID of the project to find similar projects for
 * @param category - The category to match against
 * @param tags - Array of tags to find overlap with
 * @param limit - Maximum number of similar projects to return (default: 5)
 * @returns Array of similar projects with release info and tags
 */
export function getSimilarProjects(
  projectId: number,
  category: string,
  tags: string[],
  limit = 5
): ProjectWithRelease[] {
  const db = getDb();

  if (tags.length === 0) {
    // Only match by category
    const rows = db.prepare(`
      SELECT p.*, r.version as latest_version, r.changes as latest_changes,
             r.urgency as latest_urgency, r.created_at as release_date
      FROM projects p
      JOIN releases r ON r.project_id = p.id
      WHERE p.id != ? AND p.category = ?
        AND r.id = (SELECT r2.id FROM releases r2 WHERE r2.project_id = p.id ORDER BY r2.created_at DESC LIMIT 1)
      ORDER BY r.created_at DESC
      LIMIT ?
    `).all(projectId, category, limit) as ProjectWithRelease[];

    return rows.map((row) => ({ ...row, tags: getProjectTags(row.id) }));
  }

  const placeholders = tags.map(() => "?").join(", ");
  const rows = db.prepare(`
    SELECT DISTINCT p.*, r.version as latest_version, r.changes as latest_changes,
           r.urgency as latest_urgency, r.created_at as release_date,
           (CASE WHEN p.category = ? THEN 1 ELSE 0 END) +
           (SELECT COUNT(*) FROM tags t WHERE t.project_id = p.id AND t.tag IN (${placeholders})) as relevance
    FROM projects p
    JOIN releases r ON r.project_id = p.id
    WHERE p.id != ?
      AND r.id = (SELECT r2.id FROM releases r2 WHERE r2.project_id = p.id ORDER BY r2.created_at DESC LIMIT 1)
      AND (p.category = ? OR p.id IN (SELECT t.project_id FROM tags t WHERE t.tag IN (${placeholders})))
    ORDER BY relevance DESC, r.created_at DESC
    LIMIT ?
  `).all(category, ...tags, projectId, category, ...tags, limit) as (ProjectWithRelease & { relevance: number })[];

  return rows.map(({ relevance: _relevance, ...row }) => ({ ...row, tags: getProjectTags(row.id) }));
}

/**
 * @description Updates GitHub enrichment data for a project (stars, forks, language, readme_html).
 * Also sets last_github_sync and readme_fetched_at to the current timestamp.
 * @param projectId - The ID of the project to update
 * @param data - Object containing stars, forks, language, and readme_html
 */
export interface FullStats {
  totals: {
    packages: number;
    releases: number;
    tags: number;
    categories: number;
    verified: number;
    totalStars: number;
    totalForks: number;
    languages: number;
    avgStars: number;
    readmeCoverage: number;
  };
  topByStars: {
    name: string;
    stars: number;
    category: string;
    version: string;
    author: string;
  }[];
  topByVitality: {
    name: string;
    version: string;
    urgency: string;
    release_date: string;
    category: string;
  }[];
  topVerified: {
    name: string;
    score: number;
    checks: Record<string, boolean>;
    category: string;
  }[];
  licenseBreakdown: { license: string; count: number; pct: number }[];
  languageBreakdown: { language: string; count: number; pct: number }[];
  hallOfFame: {
    longestReadme: { name: string; length: number } | null;
    speedDemon: { name: string; count: number } | null;
    tagHoarder: { name: string; count: number } | null;
    soloWarrior: { name: string; stars: number; forks: number; ratio: number } | null;
    licenseRebel: { name: string; stars: number } | null;
    dinosaur: { name: string; created_at: string } | null;
    freshest: { name: string; created_at: string } | null;
  };
  funFacts: {
    totalStarsDollars: number;
    avgNameLength: number;
    verifiedPct: number;
    mcpServerCount: number;
    novelCount: number;
    uniqueTags: number;
    tagsPerPackage: number;
  };
}

/**
 * @description Returns comprehensive statistics for the stats page.
 * Executes multiple queries and aggregates all stats in one call.
 * @returns FullStats object with all sections
 */
export function getFullStats(): FullStats {
  const db = getDb();

  // --- TOTALS ---
  const packages = (db.prepare("SELECT COUNT(*) as c FROM projects").get() as { c: number }).c;
  const releases = (db.prepare("SELECT COUNT(*) as c FROM releases").get() as { c: number }).c;
  const tags = (db.prepare("SELECT COUNT(*) as c FROM tags").get() as { c: number }).c;
  const categories = (db.prepare("SELECT COUNT(DISTINCT category) as c FROM projects").get() as { c: number }).c;
  const verified = (db.prepare("SELECT COUNT(*) as c FROM projects WHERE verified = 1").get() as { c: number }).c;
  const starForkSums = db.prepare("SELECT COALESCE(SUM(stars),0) as totalStars, COALESCE(SUM(forks),0) as totalForks FROM projects").get() as { totalStars: number; totalForks: number };
  const languages = (db.prepare("SELECT COUNT(DISTINCT language) as c FROM projects WHERE language IS NOT NULL AND language != ''").get() as { c: number }).c;
  const avgStars = packages > 0 ? Math.round(starForkSums.totalStars / packages) : 0;
  const readmeCount = (db.prepare("SELECT COUNT(*) as c FROM projects WHERE readme_html IS NOT NULL AND readme_html != ''").get() as { c: number }).c;
  const readmeCoverage = packages > 0 ? Math.round((readmeCount / packages) * 100) : 0;

  // --- TOP 20 BY STARS ---
  const topByStars = db.prepare(`
    SELECT p.name, p.stars, p.category, p.author,
           (SELECT r.version FROM releases r WHERE r.project_id = p.id ORDER BY r.created_at DESC LIMIT 1) as version
    FROM projects p
    ORDER BY p.stars DESC
    LIMIT 20
  `).all() as { name: string; stars: number; category: string; version: string; author: string }[];

  // --- TOP 20 BY VITALITY (most recent releases in last 30 days) ---
  const topByVitality = db.prepare(`
    SELECT p.name, r.version, r.urgency, r.created_at as release_date, p.category
    FROM projects p
    JOIN releases r ON r.project_id = p.id
    WHERE r.id = (SELECT r2.id FROM releases r2 WHERE r2.project_id = p.id ORDER BY r2.created_at DESC LIMIT 1)
      AND r.created_at >= datetime('now', '-30 days')
      AND r.created_at <= datetime('now')
    ORDER BY r.created_at DESC
    LIMIT 20
  `).all() as { name: string; version: string; urgency: string; release_date: string; category: string }[];

  // --- TOP 20 BEST VERIFIED ---
  const verifiedRows = db.prepare(`
    SELECT p.name, p.verification_json, p.category
    FROM projects p
    WHERE p.verified = 1 AND p.verification_json IS NOT NULL
    ORDER BY p.verified_at DESC
    LIMIT 20
  `).all() as { name: string; verification_json: string; category: string }[];

  const topVerified = verifiedRows.map((row) => {
    let checks: Record<string, boolean> = {};
    let score = 0;
    try {
      checks = JSON.parse(row.verification_json);
      const total = Object.keys(checks).length;
      const passed = Object.values(checks).filter(Boolean).length;
      score = total > 0 ? Math.round((passed / total) * 100) : 0;
    } catch {
      // ignore parse errors
    }
    return { name: row.name, score, checks, category: row.category };
  }).sort((a, b) => b.score - a.score);

  // --- LICENSE BREAKDOWN ---
  // Collapse anything classifyLicense() flags as non-standard into a single
  // bucket so pasted-full-text licenses don't blow out the table.
  const licenseRowsRaw = db.prepare(`
    SELECT COALESCE(NULLIF(license, ''), 'Unknown') as license, COUNT(*) as count
    FROM projects GROUP BY 1
  `).all() as { license: string; count: number }[];
  const bucketed = new Map<string, number>();
  for (const r of licenseRowsRaw) {
    const info = classifyLicense(r.license);
    const key = info.isNonStandard ? "non-standard" : info.display;
    bucketed.set(key, (bucketed.get(key) ?? 0) + r.count);
  }
  const licenseBreakdown = Array.from(bucketed.entries())
    .map(([license, count]) => ({
      license,
      count,
      pct: packages > 0 ? Math.round((count / packages) * 100) : 0,
    }))
    .sort((a, b) => b.count - a.count);

  // --- LANGUAGE BREAKDOWN ---
  const langRows = db.prepare(`
    SELECT language, COUNT(*) as count
    FROM projects WHERE language IS NOT NULL AND language != ''
    GROUP BY language ORDER BY count DESC
  `).all() as { language: string; count: number }[];
  const langTotal = langRows.reduce((s, r) => s + r.count, 0);
  const languageBreakdown = langRows.map((r) => ({
    ...r,
    pct: langTotal > 0 ? Math.round((r.count / langTotal) * 100) : 0,
  }));

  // --- HALL OF FAME ---
  const longestReadme = db.prepare(`
    SELECT name, LENGTH(readme_html) as length FROM projects
    WHERE readme_html IS NOT NULL AND readme_html != ''
    ORDER BY LENGTH(readme_html) DESC LIMIT 1
  `).get() as { name: string; length: number } | undefined;

  const speedDemon = db.prepare(`
    SELECT p.name, COUNT(r.id) as count FROM projects p
    JOIN releases r ON r.project_id = p.id
    GROUP BY p.id ORDER BY count DESC LIMIT 1
  `).get() as { name: string; count: number } | undefined;

  const tagHoarder = db.prepare(`
    SELECT p.name, COUNT(t.id) as count FROM projects p
    JOIN tags t ON t.project_id = p.id
    GROUP BY p.id ORDER BY count DESC LIMIT 1
  `).get() as { name: string; count: number } | undefined;

  const soloWarrior = db.prepare(`
    SELECT name, stars, forks,
           CASE WHEN forks > 0 THEN CAST(stars AS REAL) / forks ELSE stars END as ratio
    FROM projects WHERE stars > 0
    ORDER BY ratio DESC LIMIT 1
  `).get() as { name: string; stars: number; forks: number; ratio: number } | undefined;

  const licenseRebel = db.prepare(`
    SELECT name, stars FROM projects
    WHERE license IS NULL OR license = '' OR LOWER(license) = 'unknown'
    ORDER BY stars DESC LIMIT 1
  `).get() as { name: string; stars: number } | undefined;

  const dinosaur = db.prepare(`
    SELECT name, created_at FROM projects ORDER BY created_at ASC LIMIT 1
  `).get() as { name: string; created_at: string } | undefined;

  const freshest = db.prepare(`
    SELECT name, created_at FROM projects ORDER BY created_at DESC LIMIT 1
  `).get() as { name: string; created_at: string } | undefined;

  // --- FUN FACTS ---
  const avgNameLen = db.prepare("SELECT AVG(LENGTH(name)) as avg FROM projects").get() as { avg: number };
  const uniqueTags = (db.prepare("SELECT COUNT(DISTINCT tag) as c FROM tags").get() as { c: number }).c;
  const mcpCount = (db.prepare("SELECT COUNT(*) as c FROM projects WHERE LOWER(category) LIKE '%mcp%'").get() as { c: number }).c;

  // Estimate word count from readme_html (rough: chars / 5)
  const totalReadmeChars = (db.prepare("SELECT COALESCE(SUM(LENGTH(readme_html)),0) as c FROM projects").get() as { c: number }).c;
  const estimatedWords = totalReadmeChars / 5;
  const novelCount = Math.round((estimatedWords / 80000) * 10) / 10;

  return {
    totals: {
      packages,
      releases,
      tags,
      categories,
      verified,
      totalStars: starForkSums.totalStars,
      totalForks: starForkSums.totalForks,
      languages,
      avgStars,
      readmeCoverage,
    },
    topByStars,
    topByVitality,
    topVerified,
    licenseBreakdown,
    languageBreakdown,
    hallOfFame: {
      longestReadme: longestReadme || null,
      speedDemon: speedDemon || null,
      tagHoarder: tagHoarder || null,
      soloWarrior: soloWarrior || null,
      licenseRebel: licenseRebel || null,
      dinosaur: dinosaur || null,
      freshest: freshest || null,
    },
    funFacts: {
      totalStarsDollars: starForkSums.totalStars,
      avgNameLength: Math.round(avgNameLen.avg || 0),
      verifiedPct: packages > 0 ? Math.round((verified / packages) * 100) : 0,
      mcpServerCount: mcpCount,
      novelCount,
      uniqueTags,
      tagsPerPackage: packages > 0 ? Math.round((uniqueTags / packages) * 10) / 10 : 0,
    },
  };
}

export function updateProjectGithubData(
  projectId: number,
  data: { stars: number; forks: number; language: string; readme_html: string }
): void {
  const db = getDb();
  const now = new Date().toISOString();
  db.prepare(`
    UPDATE projects
    SET stars = ?, forks = ?, language = ?, readme_html = ?,
        last_github_sync = ?, readme_fetched_at = ?
    WHERE id = ?
  `).run(data.stars, data.forks, data.language, data.readme_html, now, now, projectId);
}

// --- Hugging Face models ---

export interface ModelRow {
  id: number;
  repo_id: string;
  author: string;
  model_name: string;
  short_desc: string;
  pipeline_tag: string;
  license: string;
  downloads: number;
  likes: number;
  trending_score: number;
  gated: number;
  size_mb: number | null;
  hf_url: string;
  last_modified: string;
}

export type ModelSort = "downloads" | "trending" | "likes" | "updated";

export interface ListModelsOptions {
  sort?: ModelSort;
  license?: string;
  pipeline?: string;
  limit?: number;
  offset?: number;
}

export interface ModelTorrentRow {
  id: number;
  info_hash: string;
  display_name: string;
  total_bytes: number;
  file_count: number;
  magnet: string;
  created_at: string;
}

const MODEL_COLUMNS = `
  id, repo_id, author, model_name, short_desc, pipeline_tag, license,
  downloads, likes, trending_score, gated, size_mb, hf_url, last_modified
`;

/**
 * @description Fetches HF models with optional license/pipeline filters, sort mode, and pagination.
 * @param options - Optional sort (default: downloads desc), license/pipeline filters, limit (default 25), offset (default 0)
 * @returns Object with the page of models and the total count matching the same filters
 */
export function listModels(options: ListModelsOptions = {}): { models: ModelRow[]; total: number } {
  const db = getDb();

  const where: string[] = [];
  const params: (string | number)[] = [];

  if (options.license) {
    where.push("license = ?");
    params.push(options.license);
  }

  if (options.pipeline) {
    where.push("pipeline_tag = ?");
    params.push(options.pipeline);
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

  const orderBy: Record<ModelSort, string> = {
    downloads: "downloads DESC, repo_id ASC",
    trending: "trending_score DESC, downloads DESC, repo_id ASC",
    likes: "likes DESC, downloads DESC, repo_id ASC",
    updated: "last_modified DESC, repo_id ASC",
  };

  const sort: ModelSort = options.sort ?? "downloads";
  const sortSql = orderBy[sort] ?? orderBy.downloads;

  const limit = options.limit ?? 25;
  const offset = options.offset ?? 0;

  const models = db.prepare(`
    SELECT ${MODEL_COLUMNS}
    FROM models
    ${whereSql}
    ORDER BY ${sortSql}
    LIMIT ? OFFSET ?
  `).all(...params, limit, offset) as ModelRow[];

  const total = (db.prepare(`
    SELECT COUNT(*) as c FROM models ${whereSql}
  `).get(...params) as { c: number }).c;

  return { models, total };
}

/**
 * @description Finds a model by its canonical repo id ('author/name', case-sensitive as stored).
 * @param repoId - The canonical Hugging Face repo id
 * @returns The model row, or null if not found
 */
export function getModel(repoId: string): ModelRow | null {
  const db = getDb();
  const row = db.prepare(`
    SELECT ${MODEL_COLUMNS}
    FROM models
    WHERE repo_id = ?
  `).get(repoId) as ModelRow | undefined;
  return row ?? null;
}

/**
 * @description Gets torrent manifest info for a model, if one has been built.
 * @param modelId - The model ID
 * @returns The torrent row, or null when no torrent exists yet
 */
export function getModelTorrent(modelId: number): ModelTorrentRow | null {
  const db = getDb();
  const row = db.prepare(`
    SELECT id, info_hash, display_name, total_bytes, file_count, magnet, created_at
    FROM model_torrents
    WHERE model_id = ?
  `).get(modelId) as ModelTorrentRow | undefined;
  return row ?? null;
}

/**
 * @description Fetches the raw .torrent metainfo bytes for a model (the download
 * endpoint needs the BLOB; getModelTorrent deliberately omits it).
 * @param modelId - The model ID
 * @returns { display_name, metainfo } or null when no torrent exists
 */
export function getModelTorrentMetainfo(
  modelId: number
): { display_name: string; metainfo: Buffer } | null {
  const db = getDb();
  const row = db.prepare(`
    SELECT display_name, metainfo
    FROM model_torrents
    WHERE model_id = ?
  `).get(modelId) as { display_name: string; metainfo: Buffer } | undefined;
  return row ?? null;
}

/**
 * @description Gets distinct licenses and pipeline tags with model counts for filter UIs.
 * @returns License and pipeline facets, each sorted by count descending
 */
export function getModelFilterOptions(): {
  licenses: { license: string; count: number }[];
  pipelines: { pipeline_tag: string; count: number }[];
} {
  const db = getDb();
  const licenses = db.prepare(`
    SELECT license, COUNT(*) as count
    FROM models
    WHERE license IS NOT NULL AND license != ''
    GROUP BY license
    ORDER BY count DESC, license ASC
  `).all() as { license: string; count: number }[];
  const pipelines = db.prepare(`
    SELECT pipeline_tag, COUNT(*) as count
    FROM models
    WHERE pipeline_tag IS NOT NULL AND pipeline_tag != ''
    GROUP BY pipeline_tag
    ORDER BY count DESC, pipeline_tag ASC
  `).all() as { pipeline_tag: string; count: number }[];
  return { licenses, pipelines };
}
