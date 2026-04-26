# CI Pipeline with LLM-Assisted Build Recovery & Intelligent Test Prioritization

This project demonstrates how to integrate a company-hosted LLM (OpenAI-compatible API) into a Jenkins CI pipeline to:

1. **Automatically fix failing builds and retry** (Agent 1).
2. **Intelligently prioritize tests affected by recent changes** (Agent 2).

The goal is to:
- Reduce manual effort in fixing common build issues.
- Fail fast by running high-risk tests first.
- Use compute resources more efficiently while keeping the pipeline safe and observable.

---

## High-Level Architecture

### 1. Jenkins Pipeline (`Jenkinsfile`)

The pipeline:

- **Checks out** the repository.
- **Detects project type** (framework vs. regular web app).
- **Builds and packages** using standard commands.
- **Deploys** framework artifacts to Artifactory (example).
- **Runs tests** with an LLM-assisted prioritization step.

Two agents are integrated:

- **Agent 1 (Build Fix Agent)**
  - Activated when a stage (build/package/deploy) fails.
  - Reads the build log.
  - Sends context + logs to the LLM.
  - Receives a **unified diff patch** from the LLM and applies it to the workspace.
  - Jenkins then **retries the stage**, up to a configurable max (e.g., 3 attempts).
  - If failures persist on the last attempt, the build is aborted with a clear message.

- **Agent 2 (Intelligent Test Suite Agent)**
  - Executes before running the full test suite.
  - Reads changed files since the last successful build.
  - Uses heuristics + LLM to determine which tests are most likely impacted.
  - Outputs a priority list of tests.
  - Jenkins runs these **priority tests first**, then runs the full test suite.

---

## Repository Structure

Example layout:

```text
.
├─ Jenkinsfile                # Main Jenkins pipeline (Groovy, no extension)
├─ package.json               # Sample Node-based frontend project
├─ src/                       # Application source code
├─ tests/                     # Test specs (e.g., *.spec.js)
│   └─ ...                    
├─ agents/                    # LLM integration helpers
│   ├─ package.json           # Node project for the agents
│   ├─ self-heal-agent.js              # Build-fix agent (LLM patcher)
│   └─ intelligent-test-suite-agent.js              # Intelligent test selection agent
└─ ...
