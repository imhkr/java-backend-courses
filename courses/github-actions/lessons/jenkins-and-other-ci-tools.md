# Jenkins and Other CI Tools

The `orders-api` team builds its Java 25 service in GitHub Actions. When a change merges into `main`, the workflow runs the tests, packages the application, and uploads the Java archive, or JAR. Delivery becomes awkward at the next step: the production network is private, and the team that operates it already runs Jenkins.

The first integration sends Jenkins a branch name. Jenkins checks out `main` and builds another JAR. It works until two changes merge close together. GitHub tests the first change, but Jenkins checks out the second. Both jobs go green, and neither status tells you whether the deployed bytes passed the tests.

The team changes the handoff. GitHub builds and tests once, then publishes a release record that identifies the exact JAR and its checksum, a fingerprint calculated from its bytes. Jenkins retrieves that JAR, validates it against the record, and delivers it without rebuilding.

A year later, another team wants to move its source repository to GitLab. The file that starts the build changes, but the Maven command, release record, and deployment rules do not. The team can discuss which system should run each job without reopening what a release means.

**A CI/CD tool coordinates when and where software is built, checked, and delivered; the release contract specifies what must stay true when that work crosses tools.**

## Choose the Boundary Before the Tool

Continuous integration, or CI, checks that a source change can join the shared codebase. Continuous delivery, or CD, makes a checked build ready to release and controls its path into an environment. A pipeline is the ordered work for either purpose. The same product can do both; the question is where each job needs to run and what it needs permission to do.

For `orders-api`, GitHub Actions owns the test result tied to the change. Jenkins owns delivery because its workers can reach the production network under a different identity. A worker is a machine or container that executes a job; GitHub calls it a runner, and Jenkins calls it an agent. The worker running a build does not need the same access as the worker delivering a release.

```mermaid
flowchart LR
    A["Source commit"] --> B["GitHub Actions"]
    B --> C["Release store"]
    C --> D["Jenkins"]
    D --> E["Production"]
```
1. **Source commit** identifies one revision of `orders-api` and gives **GitHub Actions** a specific tree to check out.
2. **GitHub Actions** tests and packages that revision, then publishes the JAR and its release record to **Release store**. Publication is separate from deployment.
3. **Release store** holds the artifact and the record used to identify it. **Jenkins** retrieves a selected release rather than asking a branch what to build.
4. **Jenkins** checks the artifact and applies production access and approval rules before handing it to **Production**.
5. **Production** runs that selected build. The deployment record should connect the environment back to the release ID and digest so an operator can identify what is running.

Start with one system if it can meet both jobs' access and approval requirements. Splitting CI from CD adds storage, credentials, monitoring, and a handoff that can fail independently. An existing Jenkins installation is not by itself a reason to add that boundary. Private connectivity, a separately operated deployment service, or a migration you cannot complete at once can be.

When comparing tools, keep the architecture fixed and compare the work each team would own:

| Tool | What you write | What to establish before adopting it |
| --- | --- | --- |
| GitHub Actions | Workflows in `.github/workflows/` | Which runners can reach each destination, and which repositories can request those runners |
| Jenkins | A `Jenkinsfile` that selects configured agents or defines job-specific agent settings | Who operates the controller, patches plugins, and maintains trusted agents |
| GitLab CI/CD | A `.gitlab-ci.yml` file for GitLab runners | Whether moving build status, repository access, and runner ownership together simplifies the system |

The useful comparison is not which YAML is shorter. Ask who responds when jobs stop starting, whether an unreviewed change can reach a privileged worker, and whether the release can still be retrieved after the build system is retired. Those answers matter more than the syntax in the repository.

**Key points**
- Split responsibilities at an access or ownership boundary, not at a product boundary.
- Let CI publish one tested artifact and let CD select it by identity.
- Prefer one tool when a second one adds no meaningful isolation or operating benefit.

## Write the Build Once

Put build behavior in a repository script so a developer and each CI system can run the same command. The example assumes `orders-api` already has a Maven build for Java 25, uses the Maven Wrapper, and produces the Spring Boot JAR at `target/orders-api.jar`. Set the final artifact name in the application's POM rather than selecting an arbitrary file with `target/*.jar`.

The Maven Wrapper is the checked-in launcher, `mvnw`, that selects the Maven distribution configured by the repository. It does not select the JDK. Each worker still needs Java 25, and each tool must start the script from the repository root.

```bash
#!/usr/bin/env bash
# ci/build.sh
set -euo pipefail

./mvnw --batch-mode --no-transfer-progress clean verify

test -s target/orders-api.jar
mkdir -p dist
cp target/orders-api.jar dist/orders-api.jar

(
  cd dist
  sha256sum orders-api.jar > orders-api.jar.sha256
)
```

`verify` runs the Maven lifecycle through the verification phase, including whatever tests and checks the POM binds to those phases. It does not create integration tests on its own. `clean` removes Maven's previous build output so a stale JAR cannot satisfy `test -s` after a misconfigured build. The script writes a checksum only after Maven and the file check succeed. This example uses GNU `sha256sum`, available on the Linux workers used here.

```mermaid
flowchart LR
    A["Checked-out commit"] --> B["Build script"]
    B --> C["Maven clean verify"]
    C -->|"Pass"| G["Check, copy, and checksum JAR"]
    C -->|"Fail"| E["Failed build step"]
    G -->|"Pass"| D["JAR and checksum"]
    G -->|"Fail"| E
    D --> F["Artifact upload"]
```
1. **Checked-out commit** is the input to **Build script**. The CI configuration chooses that commit; the script does not fetch another branch.
2. **Build script** runs **Maven clean verify** through the repository's Maven Wrapper.
3. After Maven succeeds, the script checks the expected output path, copies the JAR, and calculates the checksum of the copied bytes.
4. A Maven or staging failure stops the script. The upload step is skipped under the default success condition.
5. After the script succeeds, **Artifact upload** transfers the staged files out of the workspace. That upload is a build result, not production authorization.

GitHub Actions supplies the Java toolchain, starts the script, and keeps the files with the workflow run:

```yaml
# .github/workflows/ci.yml
name: orders-api CI

on:
  pull_request:
  push:
    branches: [main]

permissions:
  contents: read

jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false
      - uses: actions/setup-java@v6
        with:
          distribution: temurin
          java-version: '25'
      - name: Verify and package
        run: bash ci/build.sh
      - name: Keep build files
        uses: actions/upload-artifact@v7
        with:
          name: orders-api
          path: dist/
          if-no-files-found: error
```

The upload helps you inspect a build or pass files to another job in the same workflow. Do not point production at “the latest artifact named `orders-api`.” Names repeat across runs, and pull-request runs are not production release candidates. A separate, trusted publication job selects a successful build of a protected revision, copies the exact bytes to durable release storage, and publishes the release record only after the file is available. It does not rerun Maven. The workflow shown here stops at artifact upload; the publisher and its credentials are specific to your release store.

Here is the equivalent build job for a repository hosted on GitLab. Register a runner with the `linux-java25` tag and provision it with Java 25, Bash, and the same Linux command-line tools. This is an alternative to the GitHub workflow, not a second test pipeline to run for the same change.

```yaml
# .gitlab-ci.yml
stages:
  - build

build_orders:
  stage: build
  rules:
    - if: '$CI_PIPELINE_SOURCE == "merge_request_event"'
    - if: '$CI_PIPELINE_SOURCE == "push" && $CI_COMMIT_BRANCH == "main"'
  tags:
    - linux-java25
  script:
    - bash ci/build.sh
  artifacts:
    paths:
      - dist/orders-api.jar
      - dist/orders-api.jar.sha256
```

Changing tools can still change results if the JDK installation, environment variables, or default checkout behavior differ. Compare those inputs when validating a migration. Do not expect two separately built JARs to have identical bytes unless you have deliberately made the build reproducible. The delivery contract avoids needing that guarantee: it promotes the bytes produced by one selected build.

**Key points**
- Keep build logic in the repository and worker selection in the CI configuration.
- Use `verify` to run the checks your POM binds to the Maven lifecycle.
- Treat a workflow upload as a build result, not as approval to release it.

## Under the Hood

A Jenkins Pipeline job can obtain its `Jenkinsfile` from source control. The Jenkins controller is the process that coordinates jobs and keeps their execution state. An agent is a separate process that executes delegated work. An executor is a slot Jenkins can allocate for work on a node; a workspace is the directory allocated to the job for that work. A label such as `linux-release` selects eligible nodes. It does not, by itself, grant or restrict production permissions.

Consider `sh 'bash ci/fetch-release.sh'` in the `linux-release` stage shown later. That stage explicitly checks out the trusted deployment repository before invoking the script.

```mermaid
sequenceDiagram
    participant Req as Caller
    participant Ctrl as Controller
    participant Agent as Agent
    participant Shell as Wrapped shell command
    participant Store as Release store
    participant Task as Durable-task files on agent
    Req->>Ctrl: Request release run
    Ctrl->>Ctrl: Queue labeled node allocation
    Ctrl->>Ctrl: Assign matching executor
    Ctrl->>Ctrl: Lease workspace for assigned node
    Ctrl->>Agent: Check out deployment repository in workspace
    Ctrl->>Agent: Launch durable task through Launcher
    Agent->>Shell: Start wrapped command in workspace
    par Execute and record
        Shell->>Store: Fetch digest and JAR for release ID
        Store-->>Shell: Return digest and JAR
        Shell->>Task: Record output and final exit status
    and Monitor while task runs
        Ctrl->>Agent: Monitor durable task
        Agent->>Task: Read output and result as available
        Agent-->>Ctrl: Make output and result available
    end
    Req->>Ctrl: Check run status
    Ctrl-->>Req: Report run status
```
1. **Caller** requests a run with a release ID. Accepting the request does not mean the Pipeline has started or an agent is ready.
2. When the Pipeline reaches the stage, **Controller** queues the labeled node allocation and waits if no matching executor is available.
3. After an executor is assigned, Jenkins leases a workspace on that node. The workspace is not a second resource the queue must reserve before assigning the executor.
4. The stage checks out the deployment repository in that workspace. The controller-side `sh` step then uses the agent's launcher to start the wrapped command.
5. The agent-side command starts Bash for the fetch script. The script retrieves the digest and JAR for the selected release ID and checks that they match.
6. The durable-task wrapper records output as the command runs and records its exit status when it ends. Jenkins can monitor the output before the command finishes and uses the final status to complete or fail `sh`.
7. **Caller** can check the run status separately from triggering it. A successful fetch shows that verification passed, not that production changed.

### What Starts When

At Jenkins startup, the controller loads its configuration and plugins. The job definitions and node labels can exist before any release request. Jenkins does not pre-allocate a release workspace or start a shell for every configured job. On a run, Jenkins reads the Pipeline definition configured for that job. Configure the job to use a trusted deployment repository and branch; the revision of the deployment script need not be the revision that produced the application.

The Pipeline runtime represents this execution as a build, implemented by `WorkflowRun`. The Pipeline: Groovy plugin executes the orchestration using `CpsFlowExecution`. CPS, or continuation-passing style, lets Jenkins save resumable execution state at supported points instead of keeping a Java thread blocked for each waiting Pipeline. That state includes what the Pipeline needs to continue, subject to its durability settings. It is not a snapshot of the agent, the shell process, or your production system.

When a stage needs an agent, Jenkins' `Queue` tracks the pending allocation. An `Executor` represents a slot on a node. An eligible idle executor provides capacity for queued work. Jenkins matches the stage's label against nodes and waits for capacity if necessary. Once allocated, the step context includes a `FilePath` for the workspace and a `Launcher` for starting processes. For a remote agent, Jenkins uses its remoting connection to operate on that workspace and launch the task. The application code does not run on the controller merely because the Groovy orchestration does.

### From `sh` to a Linux Process

The Pipeline step for `sh` is `ShellStep`. It creates a `BourneShellScript` task from the Durable Task plugin. That task launches a wrapped shell command on the agent. The wrapper records output and the exit result in task files associated with the workspace. The Pipeline step monitors the task, forwards output to the build log, and uses the exit status to decide whether the step succeeded. By default, a nonzero status fails `sh` instead of being treated as normal output.

This design separates a long-running external process from a waiting Pipeline. If the controller restarts while the agent and its task files survive, Jenkins can resume monitoring supported steps. If an ephemeral agent and its workspace disappear, resuming the Pipeline does not bring the process back. If the process sent a deployment request just before disappearing, neither outcome tells you whether the destination accepted it. That distinction governs how you design retries.

GitHub Actions has a comparable separation between scheduling and execution, but not between the same classes or runtime states. A job's `runs-on` specifies its runner requirements, and GitHub Actions assigns the job to a matching runner. The runner executes the configured steps: `actions/checkout` populates the workspace, `run` starts the repository script, and a later `uses` step uploads the files. Jenkins' ability to resume a durable `sh` step is not a guarantee you should assume for a different CI product.

### See It Yourself

Run a disposable Jenkins job with the following Pipeline. Use a label that matches only the disposable test agent, not a production release worker. First observe a normal run. Then temporarily take that agent offline or occupy its last executor, and schedule a second run. Compare the waiting status with the build log after you restore capacity.

```groovy
pipeline {
    agent none
    stages {
        stage('Inspect agent') {
            agent { label 'linux-sandbox' }
            steps {
                sh '''
                    printf 'node=%s\\n' "$NODE_NAME"
                    printf 'workspace=%s\\n' "$WORKSPACE"
                    printf 'shell_pid=%s\\n' "$$"
                '''
            }
        }
    }
}
```

The queued run cannot print the workspace or shell process ID: Jenkins has not allocated the workspace or started the process yet. After allocation, the log identifies the node and directory used for execution. Replace the last `printf` with `exit 17` in the disposable job to see an agent-side exit status become a failed Pipeline step.

**Key points**
- The controller coordinates the run; the agent executes the shell command.
- A label selects eligible capacity; an executor and a workspace are allocated at run time.
- Resumable orchestration is not proof that an external operation ran once or finished successfully.

## Deliver Under Load

The simplest incorrect handoff looks like this. It passes a moving reference into the production path and asks Jenkins to rebuild what GitHub already checked.

```bash
# Wrong: main may now point to an untested revision.
git fetch origin main
git checkout --detach FETCH_HEAD
./mvnw --batch-mode clean package
```

Checking out the exact source commit would fix the branch race, but it would not make this the tested artifact. Dependencies, build inputs, and environment differences can still change the output. The right handoff identifies one published file, and the delivery system verifies that file before making any production change.

For this example, the release ID combines the GitHub workflow run ID and the attempt that produced the selected JAR, such as `84219307-2`. Bind the exact upload's artifact ID to its producing attempt. If only the publisher reruns, reuse the original build's provenance rather than recording the JAR as the output of a new build attempt. The publisher writes to a new location for each release and must not overwrite a published record or JAR. The record connects the ID to the source revision, build attempt, and expected SHA-256 digest. The store prevents unauthorized writes; Jenkins gets read access on its delivery agent. A checksum generated by whoever supplied an untrusted JAR provides no release assurance if that same party can also replace the expected checksum.

Here is the fetch side of the contract. The example store serves `orders-api.jar` and a plain-text `sha256.txt` containing the digest for each approved release candidate. `sha256.txt` comes from the trusted publication step, not from the fetched JAR. The full release record is retained for audit. Replace the example hostname with your internal release gateway and arrange read access for the agent.

```bash
#!/usr/bin/env bash
# ci/fetch-release.sh
set -euo pipefail

release_id=${RELEASE_ID:?Select a published release}
if [[ ! $release_id =~ ^[0-9]+-[0-9]+$ ]]; then
  printf 'Invalid release ID: %s\n' "$release_id" >&2
  exit 2
fi

release_url="https://releases.example.com/orders-api/${release_id}"
work_dir=$(mktemp -d)
trap 'rm -rf "$work_dir"' EXIT

curl --fail --silent --show-error --max-time 30 \
  --output "$work_dir/sha256.txt" "$release_url/sha256.txt"
expected_digest=$(<"$work_dir/sha256.txt")
[[ $expected_digest =~ ^[a-f0-9]{64}$ ]]

curl --fail --silent --show-error --max-time 180 \
  --output "$work_dir/orders-api.jar" "$release_url/orders-api.jar"

(
  cd "$work_dir"
  # Right: verify against the digest from the published release.
  printf '%s  orders-api.jar\n' "$expected_digest" | sha256sum --check
)

mkdir -p release
mv "$work_dir/orders-api.jar" release/orders-api.jar
printf '%s\n' "$expected_digest" > release/sha256.txt
```

The release script deliberately does not follow redirects. If your store issues signed object URLs or redirects to another host, define and validate that exchange explicitly rather than silently broadening where a privileged worker can fetch. The time limits are example budgets, not universal tuning values. Set your own based on expected artifact size and network behavior. A missing record or digest mismatch should fail before deployment, not trigger a fallback to `main`.

```mermaid
flowchart LR
    A["Requested release"] --> B{"Artifact verified"}
    B -->|"No"| C["Stop before deploy"]
    B -->|"Yes"| D["Submit deployment with operation ID"]
    D --> E{"Final result confirmed?"}
    E -->|"Yes"| F["Record observed status"]
    E -->|"No"| G["Look up or monitor by operation ID"]
    G --> F
```
1. **Requested release** selects the published digest and JAR. **Artifact verified** checks that both were retrieved and the downloaded bytes match the expected digest.
2. On **No**, stop this attempt before it makes a production change and expose the failure for investigation.
3. On **Yes**, submit an authorized request identifying the release ID and digest, using a stable operation ID saved before submission.
4. Record a confirmed final result. An acknowledgement that an operation was accepted is not confirmation that the rollout succeeded.
5. If the operation is pending or the response was lost, look up the original operation ID and monitor it if it is in progress.
6. Record the status the destination can confirm, or record it as unknown. Do not start a new rollout just because the original operation cannot yet be confirmed.

A queue gives you time to wait for capacity; it does not protect production from overlapping deployments. Jenkins' `disableConcurrentBuilds()` serializes runs of one job. If another job, repository, or tool can also change production, put the serialization rule in the shared deployment system. Also decide what happens when a queued older release would run after a newer one. Reject stale promotions unless the operator is making an explicit rollback to a known release.

Treat automatic retries differently for reads and writes. Retrying a bounded download of a published immutable object can be safe. Retrying a production change after a timeout is safe only if the destination can recognize the same operation or you can first establish what it did. For example, a deployment service that accepts a stable operation ID can return the state of the original request rather than start a second rollout.

Finally, measure waiting separately from execution. A five-minute delivery stage with a 40-minute queue needs a different fix from a stage spending 40 minutes downloading artifacts. Track the age of the oldest queued release, time waiting for a labeled agent, download errors, and deployments with unknown outcomes. Keep enough release history to support your rollback window. A workflow log does not replace the bytes you need to redeploy.

**Key points**
- Publish immutable release IDs and verify bytes against a digest from a trusted record.
- Serialize production changes at the boundary shared by everyone who can make them.
- After an ambiguous deployment result, query the destination before retrying.
- Measure queue time, task time, and destination outcome separately.

## What a CI/CD Tool Is NOT

```mermaid
flowchart LR
    A["CI/CD tool"] --> B["Runs the build script"]
    A --> C["Publishes to release storage"]
    A --> D["Calls deployment system"]
```
1. **CI/CD tool** arranges jobs, workers, and status reporting. It delegates the work shown by each arrow.
2. **Runs the build script** means Maven and the application's POM define the checks. Changing tools does not have to change what the checks do.
3. **Publishes to release storage** means a configured job writes a file and record governed by the store's access and retention rules.
4. **Calls deployment system** means the destination owns the rollout state. The caller cannot infer that state solely from a successful process launch or a missing response.

### A Build System

Jenkins and GitHub Actions schedule the machine and report what its process returned. Maven resolves the build inputs, orders the lifecycle phases, and runs configured goals. Keep those responsibilities separate. If a developer needs to paste five commands out of a job definition to reproduce a failed build, put the sequence in the repository script and invoke it from the job.

### A Release Store

An artifact attached to a run is useful evidence and a convenient transfer mechanism. It is not automatically a durable release record with immutable identity, access controls, and agreed retention. If production might need last month's JAR, verify that the release store retains that JAR independently of the run that created it. Practice retrieving it before an incident makes the question urgent.

### A Deployment Authority

A green job is not a grant of permission, and Jenkins agent labels do not enforce release policy. The production system must know which identity may change which environment, under what conditions. In a split system, give the GitHub build worker no production write access. Then ensure the Jenkins release worker can deploy only through the intended path, and never schedule unreviewed application code on that worker.

**Key points**
- Keep build behavior with Maven and the application.
- Keep released bytes and audit records in storage with explicit retention and access rules.
- Keep production authorization and actual rollout state at the deployment boundary.

## Putting It All Together

Use a Pipeline job configured from source control to read a `Jenkinsfile` and fetch script from a trusted deployment repository. The production gate should receive a release ID, not credentials from the build job and not an arbitrary shell command. The following pipeline verifies the candidate on a privileged release agent and archives the verified digest with the run. It stops before deployment because the destination interface is specific to your environment.

```groovy
// Jenkinsfile
pipeline {
    agent none

    options {
        disableConcurrentBuilds()
        skipDefaultCheckout()
    }

    parameters {
        string(name: 'RELEASE_ID', defaultValue: '')
    }

    stages {
        stage('Verify release') {
            agent { label 'linux-release' }

            steps {
                deleteDir()
                checkout scm
                withEnv(["RELEASE_ID=${params.RELEASE_ID}"]) {
                    sh 'bash ci/fetch-release.sh'
                }
                archiveArtifacts artifacts: 'release/sha256.txt'
            }
        }
    }
}
```

`checkout scm` checks out the deployment code configured for the job. It supplies the fetch script, not the application sources at `main`. `withEnv` passes the release ID as data rather than constructing a shell program from it. The script validates and quotes that value. `deleteDir()` clears the workspace before checkout so files from a previous release cannot look like the result of this one.

When you add the deploy call, either use the verified bytes in that same stage or retrieve and verify the same release again on the worker that can deploy. A stage with another agent need not see this workspace. Keeping approval outside the occupied agent block avoids holding a scarce executor while someone decides; if verification and deployment straddle that approval, carry the release ID and expected digest across it, not a path to a local file.

```mermaid
flowchart LR
    A["Protected build"] --> B["Published release"]
    B --> C["Delivery verification"]
    C -->|"Verified"| D["Production authorization"]
    D -->|"Authorized"| G["Submit deployment request"]
    G --> E["Observe destination status"]
    E --> F["Release audit record"]
```
1. **Protected build** checks out a protected source revision, runs the repository build script, and produces the application bytes. It has no production write access.
2. **Published release** binds those bytes to a release ID, a source revision, a build attempt, and a digest. Delivery can retrieve it without a rebuild.
3. **Delivery verification** uses the release ID to fetch and check the artifact. A failure stops progression to production.
4. **Production authorization** controls who may deploy the release to the environment. Submit the deployment request with the exact release ID and digest.
5. **Observe destination status** means checking what the deployment system can confirm. After a timeout, look up the original operation before deciding whether replay is safe.
6. **Release audit record** connects the source and build to the deployment attempt, its destination, and the observed status, including an unknown outcome. A rollback chooses an earlier retained release, not a fresh build of old source.

For a migration, start by running the replacement build without giving it publishing or deployment rights. Compare the checked-out revision, toolchain, tests, and output paths for the same changes. Once those agree, move ownership of publication so exactly one tool writes authoritative release records. Test the delivery path in a nonproduction environment before moving the production trigger. Keep the previous approved release retrievable during the cutover.

The success test is simple: take any production deployment and trace it back to one tested build, then retrieve those exact bytes without building again. If that works after you change CI tools, the handoff no longer depends on either tool's notion of “latest.”

**Key points**
- Migrate execution first, publication second, and production authority last.
- Keep one authoritative publisher and one production coordination rule during cutover.
- Be able to trace and retrieve every deployed release without rebuilding it.
