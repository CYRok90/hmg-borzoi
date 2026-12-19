import { logger } from "@/lib/utils/logger";
import { NextResponse } from 'next/server';
import { executeClickHouseQuery } from '@/lib/clickhouse/index';
import { withClusterAccess } from '@/lib/auth/middleware';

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

      // Always query databases from all nodes via clusterAllReplicas
      // Includes tables created on only some nodes without omission.
      // Databases come from system.databases so those without tables are listed too.
      const query = `
        SELECT
          d.name                            AS name,
          d.engine                          AS engine,
          t.tables                          AS tables,
          formatReadableSize(t.total_bytes) AS total_size,
          t.total_bytes                     AS total_bytes
        FROM (
          SELECT
            name,
            any(engine) AS engine
          FROM clusterAllReplicas(${clusterExpr}, system.databases)
          GROUP BY name
        ) AS d
        LEFT JOIN (
          SELECT
            database,
            countDistinct(name)   AS tables,
            sum(total_bytes)      AS total_bytes
          FROM clusterAllReplicas(${clusterExpr}, system.tables)
          GROUP BY database
        ) AS t ON t.database = d.name
        ORDER BY total_bytes DESC
      `;

      const databases = await executeClickHouseQuery(id, query, clusterName ? { cluster: clusterName } : undefined, userId);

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
