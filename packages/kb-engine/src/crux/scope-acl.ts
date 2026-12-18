/**
 * Crux Team Collaboration Scope, ACL & Snapshot SQL Compiler.
 *
 * Compiles strict parameterized SQL predicates applied BEFORE lexical BM25
 * and vector cosine scoring, integrating Crux's visibility/ACL model with
 * upstream `tobi/qmd`'s `compileMetadataFilter()` SQL AST.
 */

import type { SQLiteValue } from "@kb-engine/upstream/db";
import { compileMetadataFilter, parseMetadataFilter, type MetadataFilter } from "@kb-engine/upstream/metadata-filter";
import type { KbAccessContext, KbSearchQuery } from "./types";

export interface CompiledScopeWhere {
  sql: string;
  params: SQLiteValue[];
}

export interface ScopeFilterInput {
  scope?: KbSearchQuery["scope"];
  spaceId?: string;
  teamId?: string;
  projectId?: string;
  collectionIds?: string[];
  formats?: string[];
  tags?: string[];
  status?: KbSearchQuery["status"];
  includeDisabled?: boolean;
  pinnedMaterialVersionId?: string;
  pinnedTaskId?: string;
  metadataFilter?: MetadataFilter;
}

function inClause(column: string, values: readonly string[], params: SQLiteValue[]): string {
  const placeholders = values.map(() => "?").join(", ");
  params.push(...values);
  return `${column} IN (${placeholders})`;
}

/**
 * Compile strict ACL visibility predicate for `documents` alias `d`.
 *
 * Visibility rules:
 * - `isAdmin`: bypasses ownership/membership checks
 * - `visibility = 'personal'`: requires `allowPersonal !== false` AND (`owner_id IS NULL` OR `owner_id = userId`)
 * - `visibility = 'project'`: requires matching `projectId` or `spaceId` (or owner)
 * - `visibility = 'team'`: requires matching `teamId` or `spaceId` (or owner)
 */
export function compileAccessPredicate(
  access: KbAccessContext | undefined,
  alias: string,
  params: SQLiteValue[]
): string | null {
  if (!access || access.isAdmin) return null;

  const branches: string[] = [];

  // Personal docs
  if (access.allowPersonal !== false) {
    if (access.userId) {
      params.push(access.userId);
      branches.push(`(${alias}.visibility = 'personal' AND (${alias}.owner_id IS NULL OR ${alias}.owner_id = ?))`);
    } else {
      branches.push(`(${alias}.visibility = 'personal' AND ${alias}.owner_id IS NULL)`);
    }
  }

  // Project-visible docs
  const projectChecks: string[] = [];
  if (access.projectIds && access.projectIds.length > 0) {
    projectChecks.push(inClause(`${alias}.project_id`, access.projectIds, params));
  }
  if (access.spaceIds && access.spaceIds.length > 0) {
    projectChecks.push(inClause(`${alias}.space_id`, access.spaceIds, params));
  }
  if (access.userId) {
    params.push(access.userId);
    projectChecks.push(`${alias}.owner_id = ?`);
  }
  if (projectChecks.length > 0) {
    branches.push(`(${alias}.visibility = 'project' AND (${projectChecks.join(" OR ")}))`);
  }

  // Team-visible docs
  const teamChecks: string[] = [];
  if (access.teamIds && access.teamIds.length > 0) {
    teamChecks.push(inClause(`${alias}.team_id`, access.teamIds, params));
  }
  if (access.spaceIds && access.spaceIds.length > 0) {
    teamChecks.push(inClause(`${alias}.space_id`, access.spaceIds, params));
  }
  if (access.userId) {
    params.push(access.userId);
    teamChecks.push(`${alias}.owner_id = ?`);
  }
  if (teamChecks.length > 0) {
    branches.push(`(${alias}.visibility = 'team' AND (${teamChecks.join(" OR ")}))`);
  }

  if (branches.length === 0) {
    return "1 = 0";
  }
  return `(${branches.join(" OR ")})`;
}

/**
 * Compile full search/filter WHERE clause over `documents d`.
 */
export function compileDocumentScopeWhere(
  filter: ScopeFilterInput,
  access: KbAccessContext | undefined,
  alias = "d"
): CompiledScopeWhere {
  const clauses: string[] = [];
  const params: SQLiteValue[] = [];

  if (!filter.includeDisabled) {
    clauses.push(`${alias}.enabled = 1`);
  }

  if (filter.status) {
    clauses.push(`${alias}.status = ?`);
    params.push(filter.status);
  } else {
    clauses.push(`${alias}.status = 'ready'`);
  }

  if (filter.scope && filter.scope !== "all") {
    clauses.push(`${alias}.scope = ?`);
    params.push(filter.scope);
  }

  if (filter.spaceId) {
    clauses.push(`${alias}.space_id = ?`);
    params.push(filter.spaceId);
  }

  if (filter.teamId) {
    clauses.push(`${alias}.team_id = ?`);
    params.push(filter.teamId);
  }

  if (filter.projectId) {
    clauses.push(`${alias}.project_id = ?`);
    params.push(filter.projectId);
  }

  if (filter.collectionIds && filter.collectionIds.length > 0) {
    clauses.push(inClause(`${alias}.collection_id`, filter.collectionIds, params));
  }

  if (filter.formats && filter.formats.length > 0) {
    clauses.push(inClause(`${alias}.format`, filter.formats, params));
  }

  if (filter.pinnedMaterialVersionId) {
    clauses.push(`${alias}.material_version_id = ?`);
    params.push(filter.pinnedMaterialVersionId);
  }

  if (filter.pinnedTaskId) {
    const taskFilter = compileMetadataFilter(
      { field: "linkedTaskIds", operator: "eq", value: filter.pinnedTaskId },
      alias,
      "candidates"
    );
    clauses.push(taskFilter.sql);
    params.push(...taskFilter.params);
  }

  if (filter.tags && filter.tags.length > 0) {
    const tagFilter = compileMetadataFilter(
      { field: "tags", operator: "in", value: filter.tags, caseInsensitive: true },
      alias,
      "candidates"
    );
    clauses.push(tagFilter.sql);
    params.push(...tagFilter.params);
  }

  if (filter.metadataFilter) {
    const validated = parseMetadataFilter(filter.metadataFilter);
    const compiled = compileMetadataFilter(validated, alias, "candidates");
    clauses.push(compiled.sql);
    params.push(...compiled.params);
  }

  const acl = compileAccessPredicate(access, alias, params);
  if (acl) {
    clauses.push(acl);
  }

  return {
    sql: clauses.length > 0 ? clauses.join(" AND ") : "1 = 1",
    params,
  };
}
