# Salesforce CLI, VS Code Extensions and Rust

## Overview

This discussion examined Salesforce CLI and VS Code extensions, the causes of slow metadata retrieval, and whether Rust could accelerate the workflow. The main recommendation is to measure the time spent in Salesforce and on the local machine before investing in a Rust metadata engine.

## Official repositories

| Repository | Role |
| --- | --- |
| [Salesforce CLI](https://github.com/salesforcecli/cli) | Node.js and oclif based `sf` distribution and plugin integration |
| [VS Code Extensions](https://github.com/forcedotcom/salesforcedx-vscode) | Salesforce extensions and extension packs |
| [Deploy and Retrieve Plugin](https://github.com/salesforcecli/plugin-deploy-retrieve) | CLI commands for metadata deployment and retrieval |
| [Source Deploy Retrieve](https://github.com/forcedotcom/source-deploy-retrieve) | Metadata resolution, conversion and ZIP handling |
| [Salesforce Core](https://github.com/forcedotcom/sfdx-core) | Org connections, authentication and project utilities |
| [Plugin Source](https://github.com/salesforcecli/plugin-source) | Source tracking functionality |
| [Code Analyzer](https://github.com/forcedotcom/code-analyzer) | Static analysis and code quality tooling |

## Local environment

The local inventory found an npm installation of `sf` and `sfdx`. Salesforce's standard and expanded VS Code extension packs and most core extensions were at version `68.20.0`. Code Analyzer was at `1.23.0`, CodeScan at `2.2.0`, and Apex PMD at `0.11.1`.

The CLI version and plugin checks failed because the sandbox could not write to the Salesforce log directory. The installed CLI version and plugin inventory remain unverified. The VS Code extension list was obtained despite a log directory permission error.

## Why retrieval can be slow

The CLI prepares a metadata request, submits it to the Salesforce Metadata API, polls for completion, downloads the ZIP, converts metadata into source format and writes files. Source tracking can add queries and reconciliation work where enabled.

| Possible bottleneck | What to investigate |
| --- | --- |
| Salesforce processing | Long wait while the retrieve is in progress |
| Broad manifest | Wildcards and large collections of metadata |
| Local conversion | XML parsing and decomposition into many source files |
| Filesystem | Many small writes, antivirus, indexing or sync activity |
| Network | Request latency and ZIP transfer time |
| Source tracking | Additional queries and local tracking work |
| VS Code | Differences in the command or scope used by the editor |

The workspace observed in this session is under OneDrive. The location of any Salesforce project and the effect of sync on retrieval were not established.

## Potential impact of Rust

Rust could reduce startup time, memory use and CPU time for XML parsing, metadata conversion and filesystem traversal. Salesforce server processing remains under Salesforce's control. Network and disk limits also constrain improvements.

The earlier examples used hypothetical timings. A 120 second retrieve reduced to 100.3 seconds would save about 16% of elapsed time. A conversion heavy 100 second retrieve reduced to 52 seconds would save 48%. These figures are illustrations, and no performance benchmark was run.

## Existing projects

| Project | Scope |
| --- | --- |
| [Cirrus Metadata](https://docs.rs/crate/cirrus-metadata/latest) | Rust client for the SOAP Metadata API, including retrieve, deploy and polling. Production maturity and compatibility were not independently verified. |
| [Blaze](https://github.com/igness-ai/blaze-cli) | Rust Salesforce terminal application that integrates with the existing CLI. Its use as a replacement retrieve engine was not established. |
| [SF Decomposer](https://github.com/marketplace/actions/sf-decomposer) | Describes metadata decomposition and recomposition using Node.js and Rust through N-API-RS. |
| [Cirrus CLI](https://github.com/cesarParra/cirrus) | Separate Salesforce automation CLI written in Dart. |

The research found no evidence of an official complete Rust rewrite of Salesforce CLI. The official repository uses Node.js and oclif.

## Architecture options

1. **Native module** — Keep the existing CLI and use a Rust module for expensive conversion operations. This preserves much of the existing integration but requires native binary distribution and compatibility work.
2. **Standalone retrieve tool** — Implement a focused Metadata API client and source conversion for selected types. Authentication, output fidelity and source tracking need careful consideration.
3. **Full CLI replacement** — Reimplement the broader command surface, including org management, packaging, testing, plugins and VS Code integration. This requires substantially more maintenance.

The recommended starting point is a focused conversion experiment that can retain the existing Salesforce CLI integration.

## Measuring retrieval

From a Salesforce project, compare a targeted retrieve with a manifest retrieve. These commands write source files to the project, so check local changes first.

```powershell
sf project retrieve start --metadata "ApexClass:MyClass" --target-org MyOrg
sf project retrieve start --manifest manifest/package.xml --target-org MyOrg
```

To retrieve Metadata API format into a ZIP, use the following command. This operation differs in source tracking behavior, and server timings can vary between runs.

```powershell
sf project retrieve start `
    --manifest manifest/package.xml `
    --target-org MyOrg `
    --target-metadata-dir .\retrieve-diagnostic
```

For a local conversion benchmark, use the same downloaded ZIP with each converter. Compare elapsed time, peak memory, output file counts and file contents. Include Apex classes, triggers, Lightning Web Components, custom objects and fields in an initial compatibility evaluation.

## Status and limitations

- Official repositories and local extension inventory were identified.
- Retrieve architecture was reviewed at an overview level.
- Rust projects were identified through public documentation. Their implementations were not audited or benchmarked.
- No retrieve timings, Rust prototype or VS Code integration were produced.
- No Salesforce org, installation or configuration was changed during the investigation.
