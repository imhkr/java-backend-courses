# Secrets and Permissions

A contributor opens a pull request (PR), a proposed change, against `inventory-api`, a Java 25 Spring Boot service. You want Maven to run the tests. But the contributor can also change the Maven build, so running those tests means executing code you have not reviewed yet.

After a change lands on `main`, the same service needs to publish a container image, a packaged build that Docker can run. Then it sends the image reference to a staging inbox, an HTTP service that records builds available for staging. Publishing the image and notifying the inbox require different credentials: values that prove the caller’s identity or authority.

A GitHub Actions workflow is a YAML automation file. It contains jobs, and each job runs a series of steps on a machine called a runner. If you put testing, publishing, and notification in one job, skipping the publish step on PRs does not take away the job’s ability to publish. The branch check decides which step runs, not what the credential can do.

Split the work into three jobs. A PR can run the tests without publishing. A successful build from `main` can publish without receiving the staging credential. The notification job receives that credential but cannot write packages. If the inbox is unavailable, the image still exists, and you can see exactly which operation failed.

**Least privilege in GitHub Actions means giving each job only the credentials and permissions its own work requires, and only after the run meets the conditions for receiving them.**

## Draw the Trust Boundary

A trust boundary separates code you are willing to run with a credential from code you are not. For `inventory-api`, a PR can prove that its code passes tests. It cannot decide that its code is trusted to publish. A protected `main` branch, where GitHub enforces review and status checks before accepting changes, gives you a separate place to make that decision.

```mermaid
flowchart TD
    A["Proposed change"] --> B["PR verification"]
    A --> C["Review and merge"]
    C --> D["Push to main"]
    D --> E["Main verification"]
    E -->|Passes| F["Image publication"]
```
1. **Proposed change** goes to **PR verification**, which runs Maven to give the author feedback. It does not need registry write access.
2. **Proposed change** also goes through **Review and merge**. Passing tests is evidence for reviewers, not a grant of publication authority.
3. **Review and merge** produces a **Push to main**. That event supplies the commit the release workflow can consider for publication.
4. **Push to main** starts **Main verification** on the commit that actually landed. It may differ from what an earlier PR run tested.
5. If **Main verification** passes, **Image publication** can run with its own credential. A failure stops the handoff.

A *secret* is a sensitive value stored in GitHub and made available to eligible jobs, such as a token issued by the staging inbox. A *permission* is an allowed operation, such as writing packages. The workflow’s `permissions` key governs the built-in `GITHUB_TOKEN`, a credential GitHub issues for a job. That key cannot reduce the privileges of a token issued by the staging inbox. You have to scope that token at the inbox itself.

Here is a tempting shortcut for running PR checks. It solves neither the trust problem nor the testing problem:

```yaml
name: Verify inventory the wrong way
on: pull_request_target
permissions: write-all # Wrong: a Maven test job needs no write scopes.
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-java@v6
        with:
          distribution: temurin
          java-version: '25'
      - run: ./mvnw --batch-mode --no-transfer-progress verify
```

`pull_request_target` runs in the context of the PR’s base repository, the repository receiving the change. With the default checkout shown here, it checks out the base branch, not the proposed code. A green result can therefore tell you nothing about the change under review. This event is useful for operations on PR metadata that do not run proposed code. Do not turn it into a build of that code to work around the restrictions on `pull_request`.

Use `pull_request` to test proposed changes. Keep fork settings that send write tokens or ordinary Actions secrets disabled. Under the standard fork PR restrictions, ordinary Actions secrets are withheld and requested write scopes are reduced to read. Do not assume those restrictions apply to same-repository PRs. If someone can change a workflow, they can try to change its `permissions` too. Back up the YAML with repository rules and keep the staging secret out of repository-wide scope.

**Key points**
- A passing test is evidence about code, not permission to release it.
- Use `pull_request` to build proposed code and a protected `main` push to consider publication.
- Scope `GITHUB_TOKEN` in YAML and external credentials at the service that issues them.

## Build the Workflow

The repository has an executable Maven Wrapper, `mvnw`, and a root `Dockerfile` that builds the Java application from source. The workflow publishes to GitHub Container Registry (GHCR) and passes an image reference to a GitHub environment called `staging`. A GitHub environment is a named destination with its own secrets and rules for which jobs may start.

```mermaid
flowchart LR
    A["Verify"] -->|Successful main push| B["Publish"]
    A -->|PR or verification failure| C["Publish and Notify skipped"]
    B -->|Successful publish job| D["Notify"]
    B -->|Publish job fails| F["Notify skipped"]
    E["Staging environment"] -->|Rules pass| D
```
1. **Verify** runs the Java build on both PRs and pushes to `main`. A successful `main` run makes **Publish** eligible.
2. On a PR or after failed verification, GitHub skips both **Publish** and **Notify**.
3. **Publish** pushes the image. Successful completion of the job makes **Notify** eligible and supplies the image reference.
4. If **Publish** fails, GitHub skips **Notify**, even if the registry already accepted the image.
5. The **Staging environment** must allow **Notify** to start. Only that job references the environment and receives its secret.

Create `staging` in the repository’s environment settings before the first run. Restrict it to the `main` branch and add an approval rule if your release policy calls for one and your plan supports it. Configure the secret from a terminal with an authenticated GitHub CLI and access to manage that environment’s secrets:

```bash
gh secret set STAGING_NOTIFY_TOKEN --env staging
gh secret list --env staging
```

The first command prompts for the value when you run it interactively. The second lists secret names, not their contents. Issue a token that can submit release notices to the staging inbox and nothing else. Replace the example URL below with the inbox’s HTTPS endpoint. It must be reachable from the runner, accept a bearer token in the `Authorization` header, and accept a JSON object with an `image` field.

Put the following in `.github/workflows/inventory.yml`. The job conditions and permission declarations do different work: one decides whether a job is eligible to start; the other limits what its GitHub token can do.

```yaml
name: Inventory CI and release
on:
  pull_request: {}
  push:
    branches: [main]

permissions: {} # Default to no configurable token scopes.

jobs:
  verify:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false
      - uses: actions/setup-java@v6
        with:
          distribution: temurin
          java-version: '25'
      - run: ./mvnw --batch-mode --no-transfer-progress verify

  publish:
    needs: verify
    if: ${{ github.event_name == 'push' && github.ref == 'refs/heads/main' }}
    runs-on: ubuntu-latest
    permissions:
      contents: read
      packages: write # Only the publishing job can write packages.
    outputs:
      image_ref: ${{ format('{0}@{1}', steps.image.outputs.name, steps.push.outputs.digest) }}
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false
      - name: Set image name
        id: image
        shell: bash
        run: printf 'name=ghcr.io/%s\n' "${GITHUB_REPOSITORY,,}" >> "$GITHUB_OUTPUT"
      - uses: docker/setup-buildx-action@v4
      - uses: docker/login-action@v4
        with:
          registry: ghcr.io
          username: ${{ github.actor }}
          password: ${{ secrets.GITHUB_TOKEN }}
      - name: Build and push
        id: push
        uses: docker/build-push-action@v7
        with:
          context: .
          push: true
          tags: '${{ steps.image.outputs.name }}:${{ github.sha }}'

  notify:
    needs: publish
    runs-on: ubuntu-latest
    environment: staging
    steps:
      - name: Submit release notice
        shell: bash
        env:
          IMAGE_REF: ${{ needs.publish.outputs.image_ref }}
          STAGING_NOTIFY_TOKEN: ${{ secrets.STAGING_NOTIFY_TOKEN }} # Only this step gets the variable.
        run: |
          : "${STAGING_NOTIFY_TOKEN:?Set the staging environment secret}"
          : "${IMAGE_REF:?Publish did not produce an image reference}"
          payload="$(jq -cn --arg image "$IMAGE_REF" '{image: $image}')"
          status="$(
            printf 'Authorization: Bearer %s\n' "$STAGING_NOTIFY_TOKEN" |
              curl --silent --show-error --max-time 15 --output /dev/null \
                --write-out '%{http_code}' --header @- \
                --header 'Content-Type: application/json' \
                --data "$payload" 'https://notify.inventory.example/v1/releases'
          )"
          case "$status" in
            2[0-9][0-9]) ;;
            *) printf 'Staging inbox returned HTTP %s\n' "$status" >&2; exit 1 ;;
          esac
```

`needs` declares a dependency on another job. With the conditions above, GitHub skips dependent jobs when a required job fails or is skipped. The event check on `publish` matters even if a PR passes every test: a PR run is not a `push` to `refs/heads/main`. The `notify` job has no checkout and inherits `permissions: {}`. It needs an HTTP client and the staging secret, not access to repository contents.

The image is tagged with `github.sha`, the commit identifier. A tag is a movable name, even if it looks like a commit hash. The inbox receives a *digest* reference instead: the registry image name followed by `@` and a hash that identifies the published manifest. The digest tells the inbox exactly which image to record if the same commit is built and pushed again.

The notification script checks for an empty secret before making a network request. It passes the authorization header to `curl` through standard input, rather than putting the token in `curl`’s arguments. It reports the HTTP status without dumping the response body. This makes normal diagnostics useful without asking an operator to handle the credential.

**Key points**
- Start with `permissions: {}` and add scopes only to jobs that need them.
- Use the built-in token for GHCR and a separate, environment-scoped credential for the inbox.
- Pass the image digest between jobs, not a credential or a mutable tag.

## Under the Hood

GitHub evaluates the event and the job dependencies before dispatching work to a runner. The runner executes the steps, but it does not decide whether a PR is allowed to publish. Follow a successful push from that eligibility check to the moment the notification job receives its secret.

```mermaid
sequenceDiagram
    participant GH as GitHub
    participant PR as Publish runner
    participant DX as Docker
    participant GC as GHCR
    participant NR as Notify runner
    GH->>GH: Check event and verify result
    GH->>PR: Assign publish job and token
    PR->>DX: Log in with job token
    DX->>GC: Authenticate registry login
    GC-->>DX: Complete login
    PR->>DX: Build and push image
    DX->>GC: Push blobs and manifest
    GC-->>DX: Accept authorized push
    DX-->>PR: Report image digest
    PR-->>GH: Report image ref and success
    GH->>GH: Check staging rules
    GH->>NR: Assign notify job and secret
```
1. **GitHub** checks the event and the `verify` result. Only a successful verification on a push to `main` makes `publish` eligible.
2. **GitHub** assigns the job and its token to the **Publish runner**. The token has the GitHub access configured for this job, not the access of the person who pushed.
3. The login action on the **Publish runner** runs `docker login` against **GHCR** and makes registry credentials available for later use. Login alone does not prove the caller can write the target package.
4. The build action on the **Publish runner** invokes **Buildx**, which uses **BuildKit** to build and push. **GHCR** authorizes the push to the target package. The push can reuse blobs already present and publishes the manifest or image index.
5. The build action exposes the pushed manifest or index digest to the **Publish runner**. At job completion, the runner evaluates `image_ref` and reports the job result to **GitHub**. It sends the output if it is nonempty and is not flagged as containing a secret.
6. **GitHub** checks the `staging` rules because the now-eligible `notify` job references that environment. The success of `publish` does not bypass those rules.
7. When the rules pass, **GitHub** assigns the job to the **Notify runner** and makes the staging secret available to it. This runner does not receive the publisher’s token or Docker login.

### How GitHub Computes the Token

When a job starts, GitHub fetches a job-specific installation access token for the GitHub App installed on the repository. An installation access token acts on behalf of that app installation, not on behalf of a user. The job can reference it as `secrets.GITHUB_TOKEN` or `github.token`. A shell does not get an environment variable named `GITHUB_TOKEN` just because those contexts exist. An action can still access `github.token` without you passing an explicit token input.

GitHub starts with the configured default permissions, applies the workflow-level declaration and then the job-level declaration, and applies fork PR restrictions where applicable. When you list scopes in a `permissions` map, unlisted configurable scopes are set to `none`. Here, `verify` receives `contents: read`, `publish` also receives `packages: write`, and `notify` inherits the empty map. An empty map does not remove the token itself or mean the runner has no way to communicate with GitHub Actions.

The token expires when the job finishes or reaches its maximum lifetime. You do not need a personal token when the job token has `packages: write` and GHCR grants the workflow repository the required package access. GitHub issues and expires the job token, so the workflow does not have to store or rotate it. Conversely, `packages: write` is not a grant to every package. GHCR still checks access to the target package.

### What the Runner Actually Runs

On the runner, `Runner.Worker` handles the job, and `StepsRunner` works through the eligible steps in order. For a `run` step, `ScriptHandler` writes the prepared script to a temporary file and starts the configured shell with the step’s environment. Each shell step has a separate process, but steps in the same job share a filesystem. The Maven Wrapper starts a Java process, and Maven loads the project’s build configuration and runs its plugins. That is why reviewing `.github/workflows` without reviewing executable build inputs leaves a gap.

GitHub Actions expressions that are interpolated directly into `run` become part of the script text before Bash parses it. An `env` mapping instead gives Bash a value separate from the script. The notifier reads that value through a quoted variable expansion and uses `jq` to encode the image reference as JSON. These are two separate protections: quoting keeps the shell from splitting the value into words, and JSON encoding keeps it from changing the shape of the request.

`GITHUB_OUTPUT` points to a file dedicated to the current step. The `Set image name` step appends a `name=value` record. The runner’s `FileCommandManager` processes the file after the step through `SetOutputFileCommand`, making that record available as `steps.image.outputs.name`. The build action exposes its own `digest` output. At job completion, the runner evaluates `image_ref` from those two values. If the output is nonempty and is not flagged as containing a secret, the runner sends it to GitHub and the next job reads it through `needs.publish.outputs.image_ref`, not from a file on the previous runner.

### When GitHub Reads Secrets

Organization secrets can be shared with selected repositories, repository secrets belong to one repository, and environment secrets belong to a named environment in a repository. If the same name is available at multiple levels, the narrower scope wins: environment over repository over organization. Prefer to define `STAGING_NOTIFY_TOKEN` only at `staging`. A duplicate at repository scope could give a job outside that environment a value you did not intend it to have.

GitHub reads organization and repository secrets when the workflow run is queued, and environment secrets when the job referencing the environment starts. A notification job waiting for approval does not yet have the staging secret. When the job starts, the step’s `env` mapping puts the value in the notification process’s environment. A missing secret resolves to an empty string, which is why the script can fail with a useful message without printing the credential.

### See It Yourself

Open **Set up job** for each executed job and find **GITHUB_TOKEN Permissions**. Compare `verify` and `publish`: the latter should have package write access. GitHub may also list implicit permissions such as metadata read access. On a PR run, check that `publish` and `notify` were skipped. With an approval rule on `staging`, you can also see `publish` finish while `notify` waits without starting runner steps.

```bash
gh run list --workflow inventory.yml --limit 5
gh run view "$RUN_ID"
gh run view "$RUN_ID" --job "$JOB_ID" --log
```

Use the run and job IDs for a completed run when inspecting logs. You can check the token scopes and see whether the notification step ran without adding any diagnostic that prints secrets.

**Key points**
- GitHub decides job eligibility and issues the token; the runner executes the steps.
- Token scopes belong to the job, even when only one step explicitly uses the token.
- The output handoff carries a string, not a shared filesystem or inherited credentials.
- Environment rules must pass before the job can access that environment’s secret.

## Operate It Under Load

An image push and an inbox notification are two separate writes. If the push succeeds and the inbox times out, the registry does not roll back the image. First find the stage that failed. Adding permissions to the whole workflow to make a red run turn green can grant access without fixing the broken stage.

```mermaid
flowchart TD
    A["Release missing from staging"] --> B{"Publish result"}
    B -->|Skipped| C["Check event and verification"]
    B -->|Failed| D["Inspect failed publish step and check registry if push may have completed"]
    B -->|Succeeded| E{"Notify state"}
    E -->|Waiting for approval| F["Check reviewers and pending approval"]
    E -->|Blocked by branch policy| I["Check allowed deployment branches"]
    E -->|Failed after startup| G["Check secret and HTTP result"]
    E -->|Succeeded| H["Find notice by digest"]
```
1. For a **Release missing from staging**, start with **Publish result**. It tells you whether the job completed successfully, not whether a failed job made any registry writes.
2. If publishing was skipped, **Check event and verification**. A PR is supposed to skip publishing; a failed Maven build blocks it.
3. If publishing failed, **Inspect failed publish step**. A Docker build failure and a registry authorization failure need different fixes. If the push may have completed, check GHCR before rebuilding.
4. If publishing succeeded, read **Notify state**. Changing registry permissions cannot move a notification job forward.
5. If the job is waiting for approval, **Check reviewers and pending approval**. If deployment is blocked by branch policy, **Check allowed deployment branches**.
6. If notification failed after startup, **Check secret and HTTP result**. An empty-secret failure occurs before the network request. A timeout or unexpected status means the client did not confirm acceptance.
7. If notification succeeded, **Find notice by digest**. Look up the exact image the job sent rather than assuming the newest tag represents that run.

For a registry denial, check both `packages: write` in the job and the existing package’s Actions access settings. A package created independently of the repository may not grant this repository write access. Fix access on that package instead of substituting a maintainer’s personal token. The latter can make the push work while giving the job more access than the publication requires.

Multiple pushes can produce overlapping runs. An older Java build can finish after a newer one, and an environment approval can widen that gap. The inbox should handle duplicate notices safely. If a notice also updates a pointer such as “current staging candidate,” it needs a separate rule to prevent an older run from replacing a newer candidate. Deduplicating by image digest alone does not establish release order.

The script stops waiting after 15 seconds and does not automatically retry. A timeout can happen after the inbox records the notice but before the response reaches the runner. Make repeated submissions safe before adding retries. When the registry already has the image, rerun the failed job rather than deliberately rebuilding and pushing again just to resend a notice.

Rotate the staging token in both places: issue a replacement at the inbox, update the GitHub environment secret, verify an eligible run, and revoke the old token. If the old token may have leaked, revoke it first. Updating the GitHub value does not invalidate a token already issued by the inbox or replace a value already present in a running process.

There is a build cost to this design: `publish` builds the image from the same source commit that passed `verify`, rather than packaging the exact bytes Maven tested. If that difference matters, build once in a trusted job and transfer the build artifact, a file produced by that run, to the publishing job. Keep the transfer tied to the trusted run. Do not save time by publishing a binary supplied by a fork PR.

**Key points**
- Diagnose the failed job before changing any credential or scope.
- A client timeout does not prove that the server did nothing.
- Make notifications safe to repeat and enforce release order separately.
- Rotate or revoke external credentials at the service that issued them.

## What Workflow Credential Isolation Is NOT

```mermaid
flowchart LR
    A["Job token scopes"] --> B["GitHub authorization"]
    C["Step environment"] --> D["Step process and children"]
    D --> E["Staging authorization"]
    D --> F["Log redaction"]
```
1. **Job token scopes** constrain **GitHub authorization**. GitHub checks the built-in token when a step asks it to perform an operation.
2. **Step environment** supplies values to the **Step process and children**. Scope the mapping to the process that needs it, but assume its child processes can inherit it.
3. The **Step process and children** can call the inbox, where **Staging authorization** checks the external token under the inbox’s own rules.
4. Output from the **Step process and children** can reach **Log redaction**. Redaction acts on logs; it cannot limit a process’s access or undo a request.

### Log Masking Is Not Containment

GitHub attempts to redact known secret values in workflow logs. It cannot guarantee redaction of every transformed value, such as one split across lines or encoded by a program. It also cannot take a value back from a file, an uploaded artifact, or an HTTP destination. Keep shell tracing off for steps that handle credentials. Diagnose a missing credential with the presence check in `notify`, and diagnose a rejection with the status code.

### A Step Is Not a Job Boundary

This excerpt from a `staging` job maps the credential at job level. Even the command that only checks the shell version receives it:

```yaml
env:
  STAGING_NOTIFY_TOKEN: ${{ secrets.STAGING_NOTIFY_TOKEN }} # Wrong: every step inherits it.
steps:
  - name: Check the shell version
    run: bash --version
  - name: Check notifier configuration
    run: ': "${STAGING_NOTIFY_TOKEN:?Missing staging secret}"'
```

The workflow maps `STAGING_NOTIFY_TOKEN` only on **Submit release notice** instead. That avoids giving the value to unrelated programs by default. It does not make other actions in the same job safe to run: they share the filesystem and can affect what later steps execute. Likewise, `persist-credentials: false` tells checkout not to leave its Git authentication available for later Git commands. It does not take away the job token or reduce its scopes.

Standard GitHub-hosted jobs get separate runner instances. If you move to self-hosted runners, do not assume a job boundary gives you a clean machine. A reused runner can retain files, Docker state, or processes from earlier work. Keep untrusted builds off runners that also handle release credentials. Review actions that run in privileged jobs and pin them to reviewed commit SHAs in production; the example uses version tags to show the selected releases.

### GitHub Permissions Are Not an External Access Policy

`permissions: {}` does not stop `curl` from reaching the inbox with a valid staging token. GitHub controls its own token; the inbox controls what its credential can do. If you issue an administrative inbox token, the workflow has administrative inbox access no matter how restrictive its GitHub permissions are.

Do not add `id-token: write` to make GHCR or the notifier work. That scope lets a job request an identity token for an external trust exchange; it is not package write access. If the inbox later supports a short-lived credential based on the job’s identity, you can replace the stored staging token. Until then, use a token whose only operation is submitting a staging release notice.

**Key points**
- Never rely on masking to justify printing a credential.
- Step-level `env` reduces exposure but does not isolate code within a job.
- Secure the runner and scope each credential where its authority is actually enforced.

## Putting It All Together

Validate the design with two real events. A harmless PR should run Maven and stop. After review and merge, the `main` push should run Maven again, push the image, and send the same digest you can see in the publication result. A green workflow alone is not enough; check what each path was able to do.

```mermaid
flowchart TD
    A["Harmless PR"] --> B["Verify runs"]
    B --> C["Release jobs skipped"]
    D["Reviewed merge"] --> E["Main verify passes"]
    E --> F["Registry accepts image"]
    F --> G["Staging rules pass"]
    G --> H["Inbox records digest"]
```
1. **Harmless PR** triggers **Verify runs**. It demonstrates that proposed Java changes still get build and test feedback.
2. **Verify runs** leads to **Release jobs skipped** for the PR. Verify that neither publication nor notification started.
3. **Reviewed merge** puts a commit on `main`. **Main verify passes** confirms that this landed commit meets the build requirement.
4. With verification complete, the **Registry accepts image** from the job with package write access. Record the digest from that push.
5. After publication, **Staging rules pass** for the notification job. A successful push by itself does not give the job access to the environment.
6. The **Inbox records digest** that publication reported. Compare the full reference to confirm staging received the exact image, not a mutable tag.

Run one negative check on a test repository or test environment: leave the staging token unset and run the delivery path. The image should still publish, and notification should fail before making an HTTP request. Then restore the secret, confirm notification works, and check that no job gained an extra GitHub scope during troubleshooting.

Protect the sources of release behavior as well as the workflow file. Require review for changes to `Dockerfile`, `pom.xml`, the Maven Wrapper, and scripts called by the release jobs. A branch rule that protects only the YAML does not protect code the YAML tells the runner to execute.

The test for any future change is simple: can you name the job that needs the credential, the operation it is allowed to perform, and the condition that lets the job start? If the answers name different stages, keep those stages in different jobs.

**Key points**
- Verify the denied path as deliberately as the successful release path.
- Review every executable input used by a privileged job.
- Carry the digest across jobs; leave credentials with the job that needs them.
