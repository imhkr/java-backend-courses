# Environments and Approvals

On Tuesday, a merge to `main` ships a new version of the Orders Java API. The GitHub Actions workflow builds the application, pushes a container image, and deploys it to production. By the time the on-call engineer reads the release notes, production is already running the new version.

The team replaces the automatic deployment trigger with a manual trigger. That prevents the next merge from deploying automatically, but it does not solve the problem: a developer who can start the release can still send it to production without a second person checking it. Starting a release and approving a production deployment are different decisions.

The team moves the decision to the production job. The workflow builds one image, deploys it to staging, and verifies it there. A production job then waits for a reviewer. The reviewer can inspect the staging result and the exact image before deciding whether to let the job proceed.

The pause happens before GitHub sends the production job to a runner, the machine that executes its steps. No runner sits idle while someone reads the release notes, and the waiting job cannot read credentials stored in the production environment.

**A GitHub Actions environment is a named deployment target whose protection rules govern when a job can run and whose secrets and variables provide configuration for jobs targeting it.**

## Put the Gate on the Deployment Job

An environment is a GitHub repository setting, not a server or a Kubernetes namespace. Naming an environment `production` does not connect GitHub to a cluster. It tells GitHub which rules and configuration to apply to the job. The job's deployment command still determines what actually changes.

Use a separate job for each deployment target. A job is the unit GitHub schedules on a runner, and `environment` applies to that entire unit. Put build and test steps in an earlier job so they can finish before anyone is asked to approve production. Use `needs` to express the dependency: production must wait for staging to succeed, not merely for staging to start.

```mermaid
flowchart LR
    Build["Build and publish"] --> Staging["Deploy to staging"]
    Staging --> Check["Verify staging"]
    Check --> Gate["Production review"]
    Gate --> Prod["Deploy to production"]
```
1. **Build and publish** tests the Orders API, packages it, and publishes one container image.
2. **Deploy to staging** uses that image to update the staging workload.
3. **Verify staging** checks that the rollout finishes and that the public health endpoint responds successfully. Both checks must pass for the staging job to succeed.
4. **Production review** is where GitHub waits for an authorized reviewer. A failed staging job keeps the workflow from reaching this point.
5. **Deploy to production** starts only after the production environment permits the job to run. It uses the same image reference that staging used.

### Configure the Environments Before the First Run

In the repository, open **Settings → Environments**. Create `staging` and `production` explicitly. For each one, set the deployment branch and tag policy to permit the branch used by the workflow. For this lesson, select the `main` branch and add no tag rule. A branch is a moving reference such as `main`; a tag is a named reference often used for a release such as `v2.4.1`. Decide which kind of reference can deploy rather than assuming a branch rule also covers a similarly named tag.

For `production`, add a release team or authorized people under **Required reviewers** and enable **Prevent self-review**. GitHub requires approval from only **one** listed reviewer, even if you list multiple people or teams. Preventing self-review stops the person who initiated the run from approving it; it does not check who authored the commit. If normal releases should never skip review, disable administrator bypass. Verify that the repository's visibility and GitHub plan support the protection rules you need before relying on them.

Give both environments a secret named `KUBE_CONFIG` and variables named `KUBE_CONTEXT`, `KUBE_NAMESPACE`, and `HEALTH_URL`. A kubeconfig is a file that tells `kubectl`, the Kubernetes command-line client, how to reach and authenticate to a cluster. A context selects a cluster and an identity from that file; a namespace scopes names such as `deployment/orders`. Use separate deployment identities for staging and production, each limited to its own target. The two environments use identical configuration names so the deployment steps can stay the same, not because they share credentials.

Create the environments before merging the workflow. Subject to permissions and repository settings, referencing an unknown name can create an environment without the protections you intended. A typo such as `prodution` is not a safe way to discover a missing configuration. Missing credentials might stop the job, but they are not a substitute for a configured gate.

**Key points**
- An environment governs a job; the deployment command determines the actual target.
- Configure environments and branch rules before referencing them in a workflow.
- Required reviewers provide one approval, and self-review prevention applies to the run initiator.

## Build Once, Deploy Twice

The Orders API is a Maven-built Spring Boot application. Assume it already exposes a public health endpoint and has an existing Kubernetes Deployment named `orders` with a container also named `orders` in each environment. A Deployment manages a set of application replicas. Changing the container image in an unpaused Deployment’s pod template triggers a rollout to replace the replicas with ones running the new image.

Use a digest to carry the build result between jobs. A digest identifies specific image content, whereas a tag such as `orders:latest` can be moved to another image. The workflow publishes a tag to make the image easy to find, but deploys by digest so the reviewer can tell which image was tested in staging.

```mermaid
flowchart LR
    Jar["Tested Java JAR"] --> Image["Published image"]
    Image --> Digest["Image reference with digest"]
    Digest --> Stage["Staging rollout"]
    Digest --> Prod["Production rollout"]
    Stage -->|Must succeed first| Prod
```
1. **Tested Java JAR** is the archive Maven packages during the build. The workflow proceeds to image publication only after `mvn verify` succeeds.
2. **Published image** contains that archive and the Java runtime. The workflow pushes the image to GitHub Container Registry.
3. **Image reference with digest** is a job output, a named value that later jobs can read. It identifies the published image without relying on its tag.
4. **Staging rollout** consumes the image reference and supplies a success signal only after rollout and health checks pass.
5. **Production rollout** needs that success signal and consumes the original image reference. It does not rebuild or look up a tag after approval.

Use this `Dockerfile` for a Spring Boot project whose Maven build sets `<finalName>orders</finalName>` and repackages the application as `target/orders.jar`. Maven runs in the build job; the Docker build copies the archive produced by that build.

```dockerfile
FROM eclipse-temurin:25-jre
WORKDIR /app
COPY target/orders.jar /app/orders.jar
USER 10001
ENTRYPOINT ["java", "-jar", "/app/orders.jar"]
```

Save the workflow as `.github/workflows/release-orders.yml`. It assumes the GitHub-hosted `ubuntu-latest` runner has `kubectl` and `curl`, the cluster API endpoints are reachable from that runner, and the clusters can pull the image from GitHub Container Registry. If the package is private, configure image-pull access in the clusters; the workflow's permission to push an image does not give Kubernetes permission to pull it. Set each `HEALTH_URL` to the full HTTPS URL of the corresponding health endpoint.

```yaml
name: Release Orders

on:
  workflow_dispatch:

permissions:
  contents: read

concurrency:
  group: orders-release
  cancel-in-progress: false

jobs:
  build:
    if: github.ref == 'refs/heads/main'
    runs-on: ubuntu-latest
    permissions:
      contents: read
      packages: write
    outputs:
      image: ${{ steps.release.outputs.image }}
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-java@v6
        with:
          distribution: temurin
          java-version: '25'
      - run: mvn --batch-mode verify

      - name: Name the image
        id: name
        shell: bash
        run: |
          repository="${GITHUB_REPOSITORY,,}"
          echo "repository=ghcr.io/${repository}" >> "$GITHUB_OUTPUT"

      - uses: docker/setup-buildx-action@v4
      - uses: docker/login-action@v4
        with:
          registry: ghcr.io
          username: ${{ github.actor }}
          password: ${{ secrets.GITHUB_TOKEN }}

      - name: Publish the application image
        id: publish
        uses: docker/build-push-action@v7
        with:
          context: .
          push: true
          tags: ${{ steps.name.outputs.repository }}:${{ github.sha }}

      - name: Record the image to deploy
        id: release
        shell: bash
        env:
          IMAGE_REPOSITORY: ${{ steps.name.outputs.repository }}
          IMAGE_DIGEST: ${{ steps.publish.outputs.digest }}
        run: |
          test -n "$IMAGE_DIGEST"
          image="${IMAGE_REPOSITORY}@${IMAGE_DIGEST}"
          echo "image=$image" >> "$GITHUB_OUTPUT"
          printf 'Image: `%s`\n' "$image" >> "$GITHUB_STEP_SUMMARY"

  staging:
    needs: build
    runs-on: ubuntu-latest
    timeout-minutes: 10
    environment:
      name: staging
      url: ${{ vars.HEALTH_URL }}
    steps:
      - name: Roll out and verify Orders
        shell: bash
        env:
          IMAGE: ${{ needs.build.outputs.image }}
          KUBE_CONFIG: ${{ secrets.KUBE_CONFIG }}
          KUBE_CONTEXT: ${{ vars.KUBE_CONTEXT }}
          KUBE_NAMESPACE: ${{ vars.KUBE_NAMESPACE }}
          HEALTH_URL: ${{ vars.HEALTH_URL }}
        run: |
          test -n "$KUBE_CONFIG"
          test -n "$KUBE_CONTEXT"
          test -n "$KUBE_NAMESPACE"
          test -n "$HEALTH_URL"
          config="$(mktemp)"
          trap 'rm -f "$config"' EXIT
          printf '%s\n' "$KUBE_CONFIG" > "$config"
          kube=(kubectl --kubeconfig "$config" --context "$KUBE_CONTEXT" --namespace "$KUBE_NAMESPACE")
          "${kube[@]}" set image deployment/orders "orders=$IMAGE"
          "${kube[@]}" rollout status deployment/orders --timeout=5m
          status="$(curl --fail --silent --show-error --max-time 15 \
            --output /dev/null --write-out '%{http_code}' "$HEALTH_URL")"
          [[ "$status" == 2[0-9][0-9] ]]
          printf 'Staging rollout and health checks passed. Requested image: `%s`\n' "$IMAGE" >> "$GITHUB_STEP_SUMMARY"

  production:
    needs: [build, staging]
    runs-on: ubuntu-latest
    timeout-minutes: 10
    environment:
      name: production
      url: ${{ vars.HEALTH_URL }}
    steps:
      - name: Roll out and verify Orders
        shell: bash
        env:
          IMAGE: ${{ needs.build.outputs.image }}
          KUBE_CONFIG: ${{ secrets.KUBE_CONFIG }}
          KUBE_CONTEXT: ${{ vars.KUBE_CONTEXT }}
          KUBE_NAMESPACE: ${{ vars.KUBE_NAMESPACE }}
          HEALTH_URL: ${{ vars.HEALTH_URL }}
        run: |
          test -n "$KUBE_CONFIG"
          test -n "$KUBE_CONTEXT"
          test -n "$KUBE_NAMESPACE"
          test -n "$HEALTH_URL"
          config="$(mktemp)"
          trap 'rm -f "$config"' EXIT
          printf '%s\n' "$KUBE_CONFIG" > "$config"
          kube=(kubectl --kubeconfig "$config" --context "$KUBE_CONTEXT" --namespace "$KUBE_NAMESPACE")
          "${kube[@]}" set image deployment/orders "orders=$IMAGE"
          "${kube[@]}" rollout status deployment/orders --timeout=5m
          status="$(curl --fail --silent --show-error --max-time 15 \
            --output /dev/null --write-out '%{http_code}' "$HEALTH_URL")"
          [[ "$status" == 2[0-9][0-9] ]]
          printf 'Production rollout and health checks passed. Requested image: `%s`\n' "$IMAGE" >> "$GITHUB_STEP_SUMMARY"
```

`workflow_dispatch` lets an authorized operator start the workflow manually once the workflow file is on the default branch. It is not the approval. The build's `if` skips the build and its dependent deployment jobs unless the selected ref is `refs/heads/main`. A dispatch from another ref can still create a run and enter the workflow-level concurrency group. The environment's branch policy is a separate repository setting that also applies to other jobs targeting that environment.

The production job lists both `build` and `staging` in `needs`. It needs the staging success result, and it reads the image from the build job's output. The `needs` context contains direct dependencies, so `needs: staging` alone would not make `needs.build.outputs.image` available. The image is safe to pass as an output: it names what to deploy and does not grant access to it.

`kubectl set image` changes the target Deployment, `kubectl rollout status` waits for Kubernetes to report rollout completion, and `curl` checks one application endpoint. These checks answer different questions. A completed rollout does not prove that the public route works. A passing health request does not prove that every request path works, or even identify the version that answered if the URL points to the wrong place. For a service that exposes its build revision, comparing that value with the expected revision gives the reviewer stronger evidence.

The deployment scripts are intentionally visible in both jobs. You can extract the common mechanics when more targets need them. Keep the job dependency and target easy to inspect: those lines are the release policy, not boilerplate.

**Key points**
- Publish once and pass the digest to both deployment jobs.
- List the build as a direct dependency when production reads its output.
- A rollout check and a public health check catch different failures.

## Under the Hood

The important line is `environment:`, not a shell command that prompts for confirmation. GitHub's hosted Actions service controls whether a job can be dispatched. The runner executes steps only after dispatch. The approval therefore sits outside the process that will eventually receive the production credential.

```mermaid
sequenceDiagram
    participant GH as GitHub Actions
    participant SR as Staging runner
    participant RV as Reviewer
    participant PR as Production runner
    participant K8 as Production API
    GH->>SR: Dispatch staging job
    SR-->>GH: Report staging success
    GH->>GH: Check production protection
    GH-->>RV: Request deployment review
    RV->>GH: Approve production
    GH->>PR: Dispatch approved job
    PR->>K8: Update the Orders image
    PR->>K8: Watch rollout status
    K8-->>PR: Return Deployment status updates
    participant HE as Public health endpoint
    PR->>HE: GET the health URL after rollout succeeds
    HE-->>PR: Return HTTP response
    PR-->>GH: Report final job result
```
1. **GitHub Actions** dispatches the staging job to the **Staging runner** after the build succeeds and staging is allowed to deploy.
2. The **Staging runner** reports success to **GitHub Actions** after its rollout and health checks pass. That result satisfies the production job's staging dependency.
3. **GitHub Actions** checks production protection. It uses the job's environment name to identify the repository environment and determines whether the run is eligible and which protection rules must be satisfied.
4. **GitHub Actions** makes the deployment review available to the **Reviewer** in the run. The production runner has not received a job at this point.
5. The **Reviewer** approves production. **GitHub Actions** applies the reviewer policy; a person barred by self-review prevention cannot satisfy the rule.
6. Once the applicable rules pass, **GitHub Actions** dispatches the job to the **Production runner**, where the job's steps can access the production environment secret.
7. The **Production runner** invokes `kubectl`, which asks the **Production API** to update the Orders Deployment to the approved image reference.
8. The **Production runner** uses `kubectl rollout status` to watch Deployment updates from the **Production API**. Without `--revision`, the command watches the latest rollout and can follow a newer revision if another writer starts one.
9. `kubectl` interprets the Deployment status and exits on completion, failure, or timeout. The runner checks the public health URL only if the rollout command succeeds.
10. The **Production runner** returns the final job result to **GitHub Actions**. An approval does not override a failed rollout or health check.

### What Exists Before a Run

The workflow file describes jobs, their dependencies, and the environment names they reference. Repository settings hold the environment's allowed branches or tags, reviewer policy, variables, and secrets. You set those rules independently of the workflow file; editing `environment: production` in a pull request does not edit the settings for `production`.

At run time, GitHub tracks job results and outputs for that run. It can see that `production` depends on `staging` without running a shell to ask. The published image reference comes from the completed build, not from a registry lookup by the production runner. The diagram shows the successful path, not a promise about the internal order in which GitHub evaluates multiple protection rules.

For jobs like these that reference environments, GitHub creates deployment records and updates their status as jobs progress. A deployment record associates a target environment with a release attempt; a deployment status records progress or an outcome for that attempt. That is useful audit information, but it is not a live reading of the cluster. A deployment that was successful yesterday may already have been replaced.

### What Happens While Production Waits

The pending review is service-side state. There is no Java thread sleeping, no `kubectl` process blocked on input, and no production runner time consumed by the wait. If a reviewer rejects the deployment, the job fails without its deployment steps running. If the team never reviews it, the release has not become authorized merely because time passed.

Once the job starts, `${{ secrets.KUBE_CONFIG }}` supplies the production environment secret to the deployment step's process environment. The shell writes it to a temporary file because `kubectl` expects a kubeconfig path. The `EXIT` trap removes the file on normal shell exit, including common command failures. It is not a guarantee against forced termination or a compromised runner. Keep the secret out of logs and do not run untrusted code in that step or elsewhere in the same privileged job.

The final systems boundary is Kubernetes. GitHub decides whether the job can start; the cluster decides whether the identity in the kubeconfig can modify `deployment/orders`. An approved job can still fail because the credential expired, the API is unreachable, or the cluster refuses the update.

### See It Yourself

Use a disposable target or a training repository with equivalent environment rules. Start the workflow from `main` with one account and review it with another eligible account. In the Actions run, wait until staging succeeds, then open the production job. You should see a request to review the deployment, with no production step logs yet. Choose **Review deployments**, select the environment, and approve it. The production step logs should appear only after the job is dispatched.

With an authenticated GitHub CLI and access to the repository, query the pending deployments before approval. Substitute the numeric run ID from the Actions run URL:

```bash
repository='acme/orders'
run_id='123456789'
gh api "repos/${repository}/actions/runs/${run_id}/pending_deployments"
```

Run the query again after approval. The approved production environment should no longer appear as pending review. If you also want to inspect the live workload, use a trusted, read-only Kubernetes context and ask the Deployment which image it currently requests:

```bash
kubectl --context orders-prod-observer --namespace orders \
  get deployment orders \
  -o 'jsonpath={.spec.template.spec.containers[?(@.name=="orders")].image}'
```

Compare that value with the digest in the build summary. The query reads the desired image from the Deployment, not proof that every running replica has switched to it. Check rollout status separately when you need that distinction.

**Key points**
- GitHub evaluates deployment protection before dispatching the protected job.
- Waiting for review is service-side state, not a running process.
- GitHub approval and Kubernetes authorization are separate decisions.

## Design for Release Traffic and Failure

A slow review creates a release traffic problem. At 14:00, release A passes staging and waits for production. At 14:05, someone starts B. At 14:10, someone starts C. Without a concurrency policy, those runs may overlap. Staging may no longer be running A when someone opens A's review, and two production jobs can try to update the same Deployment. An approval is not a lock.

The workflow uses a fixed workflow-level concurrency group, `orders-release`. A concurrency group identifies runs that should not execute together. At this scope, the active release holds the slot while it waits for production review. This protects staging from a newer run of the same workflow, at the cost of delaying later builds. It does not stop an operator or a different workflow outside that group from updating the cluster. If other release paths can write to the same Deployment, coordinate those paths or restrict the writers.

```mermaid
flowchart TD
    A["Run A awaits review"] --> B["Run B waits in group"]
    B --> C["Run C arrives"]
    C --> Replace["Run C replaces pending B"]
    Replace --> Finish["Run A finishes"]
    Finish --> Start["Run C can start"]
```
1. **Run A awaits review** and still holds the active slot for `orders-release`.
2. **Run B waits in group** because a second run in the same group cannot be active.
3. **Run C arrives** while A is active and B is pending.
4. **Run C replaces pending B** under the default pending behavior. GitHub cancels B while keeping A active.
5. **Run A finishes** after its release succeeds or the run ends another way. The slot becomes available.
6. **Run C can start** as the remaining pending run. This is not a promise that every requested release runs in arrival order.

### Choose What Can Be Replaced

This branch-specific group is the wrong key if runs on different refs can all change the same production target. It lets each ref get its own slot:

```yaml
concurrency:
  group: orders-release-${{ github.ref }} # Wrong for one shared target.
  cancel-in-progress: false
```

Use a key that names the shared target when protecting the entire staging-to-production path:

```yaml
concurrency:
  group: orders-release # All Orders releases share one slot.
  cancel-in-progress: false
```

`cancel-in-progress: false` keeps a newer run from canceling the active one through this concurrency rule. It does not preserve every pending run. Do not use the default behavior as a release ledger when every version must be deployed, such as when a series of data migrations must execute in order. In that case, use a release process that explicitly records and advances each required version.

Avoid canceling an active run just to clear the queue. If the runner has already submitted `kubectl set image`, canceling the workflow stops the client; it does not reverse the update accepted by Kubernetes. Check the live Deployment before retrying or starting a recovery rollout.

### Make Review and Recovery Operational

Give the reviewer enough evidence to make a decision. Show the digest, staging result, and the note that explains any change to the database or to service behavior. Before approving a run that has waited for hours, confirm that it is still the intended release and that staging evidence still applies. Another deploy path, a configuration change, or an external dependency can invalidate an earlier green result without changing the digest.

A required review has a human cost. Decide who covers the gate during incidents and outside normal hours. Where the repository supports it, a wait timer can delay a job, but it does not produce a judgment about the release. Adding more reviewers improves coverage; it does not create a two-person requirement. If your policy needs two independent approvals, enforce that with a control that explicitly counts and checks them.

Use short-lived deployment credentials where practical. OpenID Connect, or OIDC, lets an approved job present a signed identity token to a trusted system in exchange for temporary credentials. The example uses a kubeconfig secret to keep the scheduling and approval mechanics visible. In production, prefer a credential design that limits both the lifetime of the credential and the actions it can perform. Do not make production credentials available as repository-wide secrets or through an unrestricted runner identity; an unprotected job could then have its own route to production.

Finally, distinguish a failed job from an unchanged cluster. If `kubectl set image` succeeds and the health check fails, the workload may already be serving the new image. Record the previously verified digest and decide how to restore it if needed. Reapplying an earlier image does not reverse a database migration. When a release changes both code and persistent data, decide before approval which older versions can still run against the changed data.

**Key points**
- Concurrency controls overlap; approval controls who may let a job proceed.
- With the default pending behavior, a newer run can replace a pending run.
- Canceling or failing an Actions job does not undo an accepted cluster update.
- Keep review evidence, credential scope, and recovery steps explicit.

## What Environments and Approvals Is NOT

It helps to separate three decisions: whether code may merge, whether a job may deploy it, and whether the target accepts the change. They happen at different boundaries and protect against different failures.

```mermaid
flowchart LR
    Change["Proposed change"] --> Merge["Merge control"]
    Merge --> Job["Deployment job"]
    Job --> Review["Environment gate"]
    Review --> Target["Target authorization"]
```
1. **Proposed change** is the code and workflow change someone wants to put on the release branch.
2. **Merge control** determines whether that change can enter the branch. It can require pull request review or checks, but does not authorize a specific deployment attempt.
3. **Deployment job** names the environment and proposes a concrete action, such as updating Orders to a particular digest.
4. **Environment gate** controls whether GitHub dispatches that job. It does not grant cluster access.
5. **Target authorization** determines whether the credential used by the job can perform the actual change. The target still has the final decision.

### Not Pull Request Approval

A pull request review asks whether a change belongs on a branch. A production approval asks whether the tested artifact should go to production now. The release may need to wait for an incident to end even though the code is ready to merge. Keep both controls if you need both decisions, and protect changes to workflow files so someone cannot casually move the deployment outside the gate.

### Not a Manual Job Trigger

A manual trigger asks GitHub to create a workflow run. It does not require a separate person to authorize a particular job. This minimal workflow looks manual but has no production environment gate:

```yaml
name: Ungated release example

on:
  workflow_dispatch:

jobs:
  release:
    runs-on: ubuntu-latest
    # No environment here, so no production approval is requested.
    steps:
      - run: echo "A real deployment command here would start without review."
```

The correction is the split in `release-orders.yml`: let the operator start the release, then let the protected `production` job request review after staging passes. Do not replace the gate with a prompt inside a shell step. That step would already be running on a runner, which is exactly what the gate is meant to prevent.

### Not a Cluster Permission or a Rollback

A GitHub environment cannot stop someone who already has direct write access to the production cluster. The cluster must enforce which identities may deploy, and the team must control other paths that use those identities. Approval also does not certify a deployment or reverse a bad rollout. Verify the target afterward and treat a restore as a deliberate change with its own authorization.

**Key points**
- Pull request review and production approval answer different questions.
- A manual trigger starts the run; an environment rule gates a job.
- The target enforces write permissions, and recovery requires an explicit action.

## Putting It All Together

For Orders, the release unit is the image digest, the decision point is the `production` environment, and the completion signal is a verified rollout. That separation lets the team change how it starts releases without changing who can approve production or which bytes production receives.

```mermaid
flowchart TD
    Stage["Staging verified"] --> Review{"All production protection rules satisfied?"}
    Review -->|Waiting or denied| Stop["No production dispatch"]
    Review -->|Yes| Deploy["Apply the tested digest"]
    Deploy --> Check{"Production checks pass"}
    Check -->|Yes| Done["Record release success"]
    Check -->|No| Recover["Inspect live state and recover"]
```
1. **Staging verified** means the staging job finished successfully after requesting the recorded image digest and running its rollout and health checks.
2. **All production protection rules satisfied?** includes approval by an eligible reviewer and any other applicable rules.
3. **No production dispatch** means GitHub does not send the job to a runner while a rule is pending or if deployment is denied. A reviewer rejection fails the job without running its steps.
4. **Apply the tested digest** is the **Yes** branch. GitHub dispatches the job, which requests the same image reference as staging.
5. **Production checks pass** asks whether Kubernetes reports rollout completion and the public health check succeeds.
6. **Record release success** is the **Yes** result of the production checks. The run summary ties the verified rollout to its image reference.
7. **Inspect live state and recover** is the **No** result. Find out what the cluster accepted and what it is serving before deciding whether to retry, fix forward, or restore an earlier image.

Exercise both approval outcomes before making this the team's normal release path. In a disposable repository or cluster, start two separate runs from `main`. Reject one and confirm that no production steps ran. Approve the other from an eligible account and confirm that the Deployment requests the digest shown in the build summary. Then test a failed staging health check: there should be no production review to perform.

Do not add a human gate to every target by default. A disposable test environment usually gains more from a fast automated check than from waiting for someone to click a button. Use a production review where someone has information the job does not, such as an active incident or a customer migration window. If reviewers cannot name what would make them say no, fix the evidence or reconsider the gate.

**Key points**
- Bind the review to a digest, a staging result, and the intended target.
- Test approval, rejection, and failed prerequisites before relying on the policy.
- Use human review for decisions that automated checks cannot make.
