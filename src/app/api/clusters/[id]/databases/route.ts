import { logger } from "@/lib/utils/logger";
import { NextResponse } from 'next/server';
import { executeClickHouseQuery } from '@/lib/clickhouse/index';
import { withClusterAccess } from '@/lib/auth/middleware';

const ACCESS_DENIED_CODE = '497';

function isAccessDeniedError(error: unknown): boolean {
  return (error as { code?: unknown } | undefined)?.code === ACCESS_DENIED_CODE;
}

// Always query all nodes via clusterAllReplicas
// Includes tables created on only some nodes without omission.
function buildTableStatsQuery(clusterExpr: string): string {
  return `
          SELECT
            database,
            countDistinct(name)   AS tables,
            sum(total_bytes)      AS total_bytes
          FROM clusterAllReplicas(${clusterExpr}, system.tables)
          GROUP BY database`;
}

// Databases come from system.databases so those without tables are listed too.
function buildDatabasesQuery(clusterExpr: string): string {
  return `
        SELECT
          d.name                            AS name,
          d.engine                          AS engine,
          coalesce(t.tables, 0)             AS tables,
          formatReadableSize(t.total_bytes) AS total_size,
          t.total_bytes                     AS total_bytes
        FROM (
          SELECT
            name,
            any(engine) AS engine
          FROM clusterAllReplicas(${clusterExpr}, system.databases)
          GROUP BY name
        ) AS d
        LEFT JOIN (${buildTableStatsQuery(clusterExpr)}
        ) AS t ON t.database = d.name
        ORDER BY total_bytes DESC
      `;
}

// For accounts that may read system.tables but not system.databases. Databases without
// tables are missing, and the database engine is unknown.
function buildDatabasesWithTablesQuery(clusterExpr: string): string {
  return `
        SELECT
          database                        AS name,
          ''                              AS engine,
          tables,
          formatReadableSize(total_bytes) AS total_size,
          total_bytes
        FROM (${buildTableStatsQuery(clusterExpr)}
        )
        ORDER BY total_bytes DESC
      `;
}

/**
 * GET /api/clusters/[id]/databases?cluster=<clusterName>
 * Retrieve the list of databases for a cluster
 * Use the specified logical cluster if provided, otherwise auto-detect the local cluster
 * Always query all nodes via clusterAllReplicas
 */
export const GET = withClusterAccess(
  async (request, { params }, user) => {
    try {
      const { id } = await params;
      const userId = user?.id;
      const { searchParams } = new URL(request.url);
      const clusterName = searchParams.get('cluster');

      // Target cluster for clusterAllReplicas: use if parameter is provided, otherwise auto-detect
      const clusterExpr = clusterName
        ? '{cluster:String}'
        : `(SELECT cluster FROM system.clusters WHERE is_local = 1 LIMIT 1)`;

      const queryParams = clusterName ? { cluster: clusterName } : undefined;
      let queryError: unknown;
      let databases = await executeClickHouseQuery(id, buildDatabasesQuery(clusterExpr), queryParams, userId, {
        onError: (error) => { queryError = error; },
      });
      if (isAccessDeniedError(queryError)) {
        databases = await executeClickHouseQuery(id, buildDatabasesWithTablesQuery(clusterExpr), queryParams, userId);
      }

      // Cache for 5 minutes since the database list rarely changes
      const response = NextResponse.json({
        databases: databases || [],
      });
      response.headers.set('Cache-Control', 'public, max-age=300, stale-while-revalidate=600');
      return response;
    } catch (error) {
      logger.error('Error fetching databases:', error);
      return NextResponse.json(
        { error: 'Failed to fetch databases' },
        { status: 500 }
      );
    }
  }
);
