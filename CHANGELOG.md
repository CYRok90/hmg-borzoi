# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Cluster health scores and Healthy, Warning, or Critical ratings on dashboard cards and cluster detail, with the reasons for each assessment
- Resizable Table Explorer in Query Editor and Databases, with keyboard controls and separately remembered widths
- Helm chart (`deploy/helm/hmg-borzoi`) for Kubernetes deployment, with optional Ingress and in-cluster PostgreSQL

### Changed

- Reduce the ClickHouse load of cluster detail charts: charts that read `system.metric_log` or `system.query_log` share queries instead of running one each, the first load of a tab uses the timeseries cache, and a manual refresh updates it. Charts that read `system.asynchronous_metric_log` (memory, disk, replication) share one query as well, chart queries stop on the server after a time limit and use at most 4 threads (retried without these settings if the account may not change them), at most 3 chart queries per cluster and user run at once and extra ones wait in a bounded queue, and finished time ranges are cached for up to 10 minutes.

### Fixed

- Restore cluster health scoring when the registered name identifies the ClickHouse cluster or an idle CPU sample exceeds 100%.
- Sort size and duration columns (Active Merges, Distribution Queue, Replication Queue, DDL Queue, Failed Queries) by their actual value instead of the leading number, so `1000.00 MiB` no longer ranks above `4.00 GiB`.
- Keep every 15-second sample in node and network charts for Last 15 mins. Only the last sample of each minute was drawn, which hid short peaks.
- Report the number of connection errors instead of the number of `system.error_log` rows. One row can stand for many errors, so bursts were shown as a single error.

## [1.0.0] - 2026-10-28

### Added

- Cluster health dashboard — real-time monitoring of physical ClickHouse clusters
- Cluster management and diagnostics — queries, storage, replication, networking, and Keeper
- Database explorer — schema browsing and table lineage visualization
- SQL query editor — query execution, EXPLAIN plans, and query profiling
- ClickHouse user management — users, roles, profiles, and grants
- Rule-based alerting with execution history
- Platform audit logs
- Multi-layer access control and encrypted storage of ClickHouse credentials
- Docker Compose and Kubernetes deployment guides in English and Korean
