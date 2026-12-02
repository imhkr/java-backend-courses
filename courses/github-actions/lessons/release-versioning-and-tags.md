# Release Versioning and Tags

On Tuesday, the Orders team deployed `ghcr.io/acme/orders:latest` to staging. A container tag such as `latest` is a name the registry resolves when asked. On Wednesday, another build moved that name. Production asked for `latest` and got a different image from the one staging had tested.

The team tried to recover by rebuilding from the original Git commit, a saved point in the repository’s history. They found the right Java code, but the Dockerfile’s base image had changed. Rebuilding the same source did not recover the same image.

For `1.8.0`, the team changed the handoff. A Git tag named `v1.8.0` identified the source commit, and a GitHub Release, a published record attached to that tag, recorded the resulting image’s digest. A digest identifies content by its hash rather than by a name someone can point elsewhere.

Staging and production then used the same repository-and-digest reference. When production needed to roll back, the team looked up the previous release and restored its recorded image. They did not move a tag or run Maven again.

**Release versioning is the practice of assigning a version to a selected source commit and recording the exact artifact that is published for it.**

## One Version, Three Identities

The first question is not “What should we call the image?” It is “Can we tell exactly what we shipped?” For Orders, the version communicates the change to consumers, the Git tag identifies the source, and the image digest identifies the output. The GitHub Release joins those pieces in a record people can find.

```mermaid
flowchart LR
    V["Version 1.8.0"] --> T["Git tag ref refs/tags/v1.8.0"]
    T --> O["Annotated tag object"]
    O --> C["Source commit"]
    C -->|Build and push| D["Image digest"]
    V --> R["GitHub Release v1.8.0"]
    R --> D
```

1. **Version 1.8.0** gives the change a public name. **Git tag ref refs/tags/v1.8.0** uses that name with a `v` prefix, a repository convention rather than part of the version number.
2. The **Git tag ref** points to the **Annotated tag object**, which names the **Source commit**. That commit selects the repository tree and therefore the Java source, Maven configuration, and Dockerfile.
3. The build uses the **Source commit** to produce a container image. Its **Image digest** identifies the resulting content, not the Git object that supplied the source.
4. **Version 1.8.0** also names **GitHub Release v1.8.0**, the record consumers and operators look up.
5. **GitHub Release v1.8.0** records the **Image digest** so a deployment can pull the published image without rebuilding it.

### Choose the version from the contract

Semantic Versioning uses `MAJOR.MINOR.PATCH` to communicate changes to a defined public contract. For Orders, that contract includes the documented HTTP requests and responses. Requiring an input that callers could previously omit is a breaking change and calls for a major version. Adding an endpoint without breaking callers can be a minor change. Fixing an incorrect response to conform to the existing contract can be a patch.

The release workflow below accepts only final versions such as `v1.8.0`. Semantic Versioning also defines prereleases such as `1.8.0-rc.1` and build metadata such as `1.8.0+build.42`. This workflow rejects both on purpose: publishing a final release should not be the accidental result of pushing a candidate. If consumers need prereleases, define their naming and publication rules explicitly; do not strip the suffix and publish the candidate as a final version.

### Tag the commit you mean

A lightweight Git tag is a ref, or named pointer, directly to an object. An **annotated tag** points to a separate tag object that records the target, tagger, and message. Orders requires annotated tags so the repository records who prepared the release and why. Annotation alone does not authenticate the tagger.

Run these commands from the Orders repository as an authorized release maintainer. Use `origin/main` only after confirming it points to the reviewed commit you intend to ship. To release a different reviewed commit, name that commit explicitly rather than tagging whichever branch is checked out.

```bash
git fetch origin
git log -1 --oneline refs/remotes/origin/main
git tag -a -m 'Release Orders 1.8.0' v1.8.0 refs/remotes/origin/main

# Push only the release tag you intend to publish.
git push origin refs/tags/v1.8.0:refs/tags/v1.8.0
```

Avoid `git push origin --tags` for a release. It attempts to push all local tags, including other release tags you did not mean to publish. GitHub also does not generate tag-push events when more than three tags are pushed at once. A successful Git push is not proof that every tag started a workflow.

**Key points**
- Choose the version from the change to the public contract, not from the build number.
- The Git tag identifies source; the digest identifies image content; the Release records their relationship.
- Push one annotated release tag for one intended commit.

## Build From a Release Tag

Orders is a single-module Spring Boot application with a checked-in Maven Wrapper, `./mvnw`, configured to use Maven 3.9 or later. It already has a Boot entry point and a test suite. The Maven build takes its version from the Git tag, verifies the project, and produces `target/orders.jar`. The container build copies that file instead of running Maven a second time.

```mermaid
flowchart LR
    S["Validated checkout"] --> J["Maven verify"]
    J --> F["orders.jar"]
    F --> I["Registry image"]
    I --> R["Release record"]
```

1. **Validated checkout** is the detached checkout of the tagged source. A detached checkout selects a commit without attaching the working directory to a local branch. Only after validation does **Maven verify** run.
2. **Maven verify** builds the project and runs the checks configured through Maven’s `verify` phase. If it succeeds, the workflow takes **orders.jar** from that build.
3. **orders.jar** is copied into the **Registry image**, which is pushed to GitHub Container Registry, or GHCR.
4. The push returns the **Registry image** digest. A separate job writes that digest, the version, and the commit to the **Release record**.

### Pass the tag version to Maven

Maven supports `${revision}` in the project version. Keep a snapshot value for local development and override it on the release run. The fixed `finalName` gives the Docker build a predictable file to copy; it does not change the Maven project version.

```xml
<!-- pom.xml -->
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <parent>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-parent</artifactId>
    <version>4.2.0</version>
    <relativePath/>
  </parent>
  <groupId>com.example</groupId>
  <artifactId>orders</artifactId>
  <version>${revision}</version>
  <properties>
    <java.version>25</java.version>
    <revision>0.0.0-SNAPSHOT</revision>
  </properties>
  <dependencies>
    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-starter-webmvc</artifactId>
    </dependency>
    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-starter-webmvc-test</artifactId>
      <scope>test</scope>
    </dependency>
  </dependencies>
  <build>
    <finalName>orders</finalName>
    <plugins>
      <plugin>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-maven-plugin</artifactId>
      </plugin>
    </plugins>
  </build>
</project>
```

The `Dockerfile` expects `orders.jar` at the root of its build context, the directory whose contents the builder can use for instructions such as `COPY`. The workflow creates that directory after Maven succeeds. The base image tag keeps the example readable; a repository that needs repeatable rebuilds should pin the reviewed base digest and update it deliberately.

```dockerfile
FROM eclipse-temurin:25-jre
WORKDIR /app
COPY orders.jar /app/orders.jar
USER 10001:10001
ENTRYPOINT ["java", "-jar", "/app/orders.jar"]
```

### Publish an image, then publish the record

Put this workflow in `.github/workflows/release.yml` before tagging the release commit. The example assumes GitHub-hosted Linux runners, an executable Maven Wrapper, and permission for the repository to publish `ghcr.io/<owner>/<repo>`. If an existing GHCR package with that name does not grant this repository write access, fix the package access rather than substituting a broad personal token.

The image gets a unique tag for each workflow attempt, such as `build-123456789-1`. That tag gives the upload a locator without letting a rerun replace the bytes associated with an earlier attempt’s name. Operators look up `v1.8.0` in GitHub Releases and deploy the digest recorded there. This design does not need a second, potentially mutable version tag in GHCR.

```yaml
name: Release Orders

'on':
  push:
    tags:
      - 'v*'

permissions: {}

concurrency:
  group: release-${{ github.ref }}
  cancel-in-progress: false

defaults:
  run:
    shell: bash

jobs:
  build:
    if: ${{ github.event.created && !github.event.deleted }}
    runs-on: ubuntu-latest
    permissions:
      contents: read
      packages: write
    outputs:
      tag: ${{ steps.source.outputs.tag }}
      version: ${{ steps.source.outputs.version }}
      commit: ${{ steps.source.outputs.commit }}
      image_ref: ${{ steps.identity.outputs.image_ref }}
    steps:
      - uses: actions/checkout@v7
        with:
          ref: ${{ github.sha }}
          fetch-depth: 0
          persist-credentials: false

      - name: Validate the release source
        id: source
        run: |
          export LC_ALL=C
          tag="${GITHUB_REF#refs/tags/}"
          number='(0|[1-9][0-9]*)'
          pattern="^v${number}\.${number}\.${number}$"

          if [[ "$GITHUB_REF" != refs/tags/* || ! "$tag" =~ $pattern ]]; then
            echo 'Expected a final version tag such as v1.8.0.' >&2
            exit 1
          fi
          if [[ "$(git cat-file -t "$GITHUB_REF")" != tag ]]; then
            echo 'The release tag must be annotated.' >&2
            exit 1
          fi

          commit="$(git rev-parse --verify HEAD)"
          event_commit="$(git rev-parse --verify "${GITHUB_SHA}^{commit}")"
          tagged_commit="$(git rev-parse --verify "${GITHUB_REF}^{commit}")"
          if [[ "$commit" != "$event_commit" || "$commit" != "$tagged_commit" ]]; then
            echo 'The checked-out commit and tag target disagree.' >&2
            exit 1
          fi
          if ! git merge-base --is-ancestor "$commit" refs/remotes/origin/main; then
            echo 'The release commit must be on the history of main.' >&2
            exit 1
          fi

          printf 'tag=%s\nversion=%s\ncommit=%s\nimage=%s\n' \
            "$tag" "${tag#v}" "$commit" "ghcr.io/${GITHUB_REPOSITORY,,}" \
            >> "$GITHUB_OUTPUT"

      - uses: actions/setup-java@v6
        with:
          distribution: temurin
          java-version: '25'

      - name: Verify and stage the Java build
        env:
          VERSION: ${{ steps.source.outputs.version }}
        run: |
          ./mvnw -B -Drevision="$VERSION" clean verify
          mkdir -p .release-image
          install -m 0644 target/orders.jar .release-image/orders.jar
          cp Dockerfile .release-image/Dockerfile

      - uses: docker/setup-buildx-action@v4

      - uses: docker/login-action@v4
        with:
          registry: ghcr.io
          username: ${{ github.actor }}
          password: ${{ secrets.GITHUB_TOKEN }}

      - name: Push the attempt image
        id: image
        uses: docker/build-push-action@v7
        with:
          context: .release-image # Use files produced on this runner.
          push: true
          platforms: linux/amd64
          tags: ${{ steps.source.outputs.image }}:build-${{ github.run_id }}-${{ github.run_attempt }}
          labels: |
            org.opencontainers.image.version=${{ steps.source.outputs.version }}
            org.opencontainers.image.revision=${{ steps.source.outputs.commit }}
            org.opencontainers.image.source=${{ github.server_url }}/${{ github.repository }}

      - name: Capture the published image reference
        id: identity
        env:
          IMAGE: ${{ steps.source.outputs.image }}
          DIGEST: ${{ steps.image.outputs.digest }}
        run: |
          [[ "$DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]]
          printf 'image_ref=%s@%s\n' "$IMAGE" "$DIGEST" >> "$GITHUB_OUTPUT"

  record:
    needs: build
    runs-on: ubuntu-latest
    permissions:
      contents: write
    steps:
      - name: Create the GitHub Release
        env:
          GH_TOKEN: ${{ github.token }}
          TAG: ${{ needs.build.outputs.tag }}
          VERSION: ${{ needs.build.outputs.version }}
          COMMIT: ${{ needs.build.outputs.commit }}
          IMAGE_REF: ${{ needs.build.outputs.image_ref }}
        run: |
          printf 'Version: %s\n\nSource commit: %s\n\nImage: %s\n' \
            "$VERSION" "$COMMIT" "$IMAGE_REF" > release-notes.md

          # Require an existing remote tag instead of letting gh create one.
          gh release create "$TAG" --repo "$GITHUB_REPOSITORY" \
            --verify-tag --title "$TAG" --notes-file release-notes.md
```

`verify` runs the tests and checks configured in the Maven build. It does not start the final container by itself. Keep that distinction when deciding what your staging checks need to cover.

**Key points**
- Treat the trigger pattern as a filter and the shell check as the version policy.
- Give Maven the version from the tag and copy its output into the container build.
- Separate package publication from Release creation and pass the pushed digest between them.

## Under the Hood

The Git push, the registry upload, and the Release creation are three separate writes. They go to different interfaces and can fail independently. Following what each one stores explains why the workflow checks the source first and publishes the Release last.

```mermaid
sequenceDiagram
    participant G as GitHub repo
    participant A as Actions
    participant B as Build runner
    participant P as GHCR
    participant R as Record runner
    G->>A: Emit tag push event
    A->>B: Start build job
    B->>G: Fetch source and refs
    G-->>B: Return objects and refs
    B->>B: Validate source and run Maven
    B->>P: Push blobs and manifest
    P-->>B: Accept manifest
    B-->>A: Export image reference
    A->>R: Start record job
    R->>G: Check tag and create release
    G-->>R: Return release result
```

1. **GitHub repo** accepts the new tag ref and emits a tag push event to **Actions**. The event gives Actions the ref and source revision for this run.
2. **Actions** matches the tag filter and evaluates the job condition. For a new matching tag, it starts the build job on **Build runner**.
3. **Build runner** uses checkout to fetch the requested revision and the refs the source checks need from **GitHub repo**.
4. **GitHub repo** returns Git objects and refs. **Build runner** can now check out the event revision and inspect the tag and `main` locally.
5. **Build runner** validates that checkout, launches Maven with the normalized version, and stages the resulting JAR for Docker.
6. The builder on **Build runner** pushes image blobs and a manifest to **GHCR**. If the output uses an image index, it also publishes that top-level object.
7. **GHCR** accepts the published manifest or index. The build action reports the digest of the pushed result on **Build runner**.
8. **Build runner** exports the repository-and-digest reference to **Actions** as a job output, along with the source information.
9. **Actions** starts **Record runner** after the build job succeeds. That runner gets the output values, not the first runner’s workspace.
10. **Record runner** invokes `gh` to check that the tag exists in **GitHub repo** and to create the Release with the reference in its notes.
11. **GitHub repo** returns the result to **Record runner**. A failed response does not reverse the earlier registry write.

### Git stores the tag and the target separately

`git tag -a` writes an annotated tag object and updates a local ref under `refs/tags/`. The tag object contains the target object ID, target type, tag name, tagger, and message. The target commit is a separate object with its own ID. The push sends the objects the remote needs and requests a ref update. It does not send your current working directory, so uncommitted edits are not part of the release.

The workflow checks out `github.sha` rather than asking checkout to resolve the tag name again as its only source selector. `git cat-file -t` tests whether the fetched ref identifies a tag object. The `^{commit}` suffix tells Git to follow a tag to its target and require a commit. The script compares the peeled event revision and the peeled tag target with `HEAD`. This checks commit agreement; it does not prove that the original annotation or signer remained unchanged.

`git merge-base --is-ancestor` uses parent links between commits to check whether the selected commit is reachable from the fetched `origin/main`. Checking reachability instead of tip equality allows a release to proceed if `main` advances before the runner starts. The full fetch makes the relevant history available, at the cost of transferring more data in a large repository. The check does not mean the commit passed review, is current, or belongs to a supported maintenance line. If you release from maintenance branches, define which version line may come from which branch.

### The runner and builder hand off identifiers, not files

A workflow is selected when Actions processes the push. The checkout, compilation, registry upload, and Release request happen later, when the jobs run. A tag on a commit that predates the release workflow will not pick up the new workflow file from the current `main` tip.

The runner gives each step a `GITHUB_OUTPUT` file. The validation step appends named values, and the runner makes them available to later steps through `steps.source.outputs`. At the end of `build`, Actions makes the declared job outputs available to `record` through `needs.build.outputs`. This is why the second runner can publish the Release without checking out the repository or downloading the JAR.

On the build runner, Maven runs in a Java process. Docker Buildx, the build client, submits a separate build to BuildKit, the builder that executes the Dockerfile. BuildKit reads the staged context and packages the JAR into an image layer. The image configuration records settings such as the entry point and labels. A manifest names the configuration and layers by digest. An image index can name several manifests, for example to describe different platforms or include attestations. The workflow records the digest returned for the pushed result, not the local image ID or a hash of `orders.jar`.

An image reference has both a repository and a digest. The repository tells the client where to request the manifest; the digest tells it which content to request and verify. A valid digest does not grant pull access, and it cannot recover content the registry no longer retains.

### See It Yourself

After the push, run these commands from the repository. After fetching, `git cat-file` displays the annotated tag object and `git rev-parse` prints the peeled commit ID. The ancestry check succeeds with exit status zero and prints nothing on success. Once the record job has published the Release, the final command shows its notes; compare the recorded source commit with the peeled value.

```bash
git fetch origin --tags
git cat-file -p refs/tags/v1.8.0
git rev-parse --verify 'refs/tags/v1.8.0^{commit}'
git merge-base --is-ancestor 'refs/tags/v1.8.0^{commit}' refs/remotes/origin/main

gh release view v1.8.0 --repo acme/orders \
  --json tagName,isDraft,isPrerelease,body
```

**Key points**
- An annotated tag object and its target commit have distinct identities.
- Actions passes explicit outputs across jobs; it does not share their workspaces.
- The registry digest identifies the pushed manifest or index, not the Git commit or the JAR.

## Keep Releases Correct Under Load

Release failures often happen after some state has already been written. Maven might pass, the registry might accept the image, and the Release request might time out. A rerun is another execution, not a rollback of the first one. Before rerunning, find out what the first attempt committed.

```mermaid
flowchart TD
    A["Interrupted run"] --> B{"Published Release exists?"}
    B -->|Yes| C["Verify recorded image"]
    B -->|No| D["Inspect attempt image"]
    B -->|Unknown| E["Resolve lookup failure"]
    D --> F["Retry or recover"]
```

1. An **Interrupted run** says where execution stopped from the runner’s perspective, not necessarily which remote writes took effect. Start with **Published Release exists?**
2. If the answer is **Yes**, **Verify recorded image** by checking the Release’s source commit and whether its exact image reference can still be pulled. Do not replace the record with a new build.
3. If the answer is **No**, **Inspect attempt image** using the run ID and attempt number. The registry write may have completed even though no Release was published.
4. If the answer is **Unknown**, **Resolve lookup failure** first. A timeout or authorization error is not evidence that no Release exists.
5. After **Inspect attempt image**, **Retry or recover** deliberately. Rerun if a new build is acceptable and nothing has been published. If staging already verified the earlier digest, recover that exact digest through your release procedure rather than swapping it for a new build.

### Protect the names the workflow depends on

Enforce tag policy on the server. Limit who can create release tags and prevent routine updates and deletions. Make sure the maintainer who can create a release tag does not also routinely bypass those protections. The workflow compares refs as seen during checkout, and `gh release create --verify-tag` only checks that the remote tag exists; neither operation locks the tag through publication. Similarly, the ancestry check inside the workflow is not a substitute for controlling who may push a tag that selects the workflow code itself.

The concurrency group in the example groups runs for the same ref and does not cancel a running one for a new arrival. It is not an exactly-once guarantee or an ordering rule across versions. A slow `v1.8.0` build can finish after `v1.8.1`. If both target the same environment, decide which version to promote explicitly; job completion order is not a version policy.

Do not assume that a tag pushed by a workflow using `GITHUB_TOKEN` will start another push-triggered workflow. GitHub suppresses that recursion. In this example, an authorized maintainer pushes the tag, and the `record` job follows `build` inside the same workflow. If no run was created, there is nothing to rerun. Use an approved recovery procedure that targets the existing tag instead of deleting and repushing it.

### Watch the two publication boundaries

The workflow calls `gh release create`, not `gh release edit`. If the Release already exists, a rerun must not replace its image reference. It can still leave an extra attempt image in GHCR before the create step fails. Restrict who can edit published records as well; calling only `create` in one workflow does not prevent somebody else from editing the Release.

Retention needs to distinguish published images from unused attempt images. Keep the registry content referenced by every supported Release, even if its locator looks like an ordinary `build-` tag. Clean up unused attempts only after checking which digests the Releases reference and allowing time for interrupted runs to be investigated. If a published digest has disappeared, restore the exact content from another retained copy or publish a new version. Rebuilding and editing the old record changes what that version means.

### Use the context that contains the JAR

A failure that looks like a release problem can start with a misplaced build context. This step uses the build action’s default Git context, which comes from the selected ref rather than from edits and files created earlier on the runner. The Maven-produced JAR is not in that Git context.

```yaml
- name: Wrong for a runner-built JAR
  uses: docker/build-push-action@v7
  with:
    push: true # Without a context input, the action uses the Git context.
```

Set `context: .release-image` as in the full workflow. That path contains only the Dockerfile and the exact JAR selected for release. You do not need to send the full workspace or change the Dockerfile to compile the application again.

**Key points**
- Protect release refs against updates and deletions on the server.
- Investigate remote state before rerunning a job that may have published something.
- Retain published digests independently of cleanup for unused build attempts.
- Use an explicit path context for files generated earlier in the job.

## What Release Versioning Is NOT

The release machinery answers three different questions. It is easier to spot a missing control when you know which question each identifier can answer.

```mermaid
flowchart LR
    T["Git tag"] --> S["Source identity"]
    D["Image digest"] --> C["Content identity"]
    R["GitHub Release"] --> P["Publication record"]
```

1. **Git tag** supplies **Source identity**: it names the selected Git target, subject to the repository’s ref protections.
2. **Image digest** supplies **Content identity**: it identifies an image manifest or index and, through its referenced digests, the image content.
3. **GitHub Release** supplies a **Publication record**: it tells readers which content was published for the source version.

### Not a Branch

A branch is a ref expected to advance as commits are added. A release tag should stay at the source you shipped. Moving `v1.8.0` after a fix leaves different users with different answers about the same version, especially if some already fetched the old tag. Make the fix, review it, and publish `v1.8.1` if it is a compatible patch.

### Not a Signature

A digest tells you whether content matches a hash. It does not tell you who built the image or whether the claimed source revision is true. The image labels are assertions written by the build, not independent evidence. If you require authorship or provenance, add signature or attestation verification against an explicit trust policy. Even a verified Git tag signature covers the tag, not the image the workflow later pushed.

### Not a Deployment

Publishing says an artifact is available. Deploying says an environment should run it. Staging can reject a published artifact, and production can still run an earlier release. A registry alias such as `latest` cannot express that decision reliably.

```bash
# Wrong: the alias may now resolve to a different build.
docker pull ghcr.io/acme/orders:latest

# Right: image_ref holds the exact reference recorded for the chosen release.
docker pull "$image_ref"
```

**Key points**
- Fix a published release with a new version, not by moving its tag.
- Content integrity and trusted provenance are separate checks.
- Publication makes an artifact available; promotion selects it for an environment.

## Putting It All Together

A delivery handoff for Orders should specify `v1.8.0`, the published image reference, and the environment that has tested it. The next operator should be able to reproduce the deployment choice without knowing which runner built the image or what `latest` means at that moment.

```mermaid
flowchart LR
    R["GitHub Release v1.8.0"] --> D["Recorded image reference"]
    D --> S["Staging"]
    S --> P["Production"]
```

1. **GitHub Release v1.8.0** provides the **Recorded image reference** together with its version and source commit.
2. **Recorded image reference** is the input to **Staging**. The environment pulls by digest and tests the artifact intended for production.
3. After **Staging** passes the required checks, **Production** receives the same reference. This arrow represents an approval and a deployment decision, not another build.

For a manual staging verification, the following commands read the example’s `Image:` line and reject values outside the expected repository or digest format. The format check does not prove authorship; it prevents an unexpected value from becoming the deployment input. The commands assume authenticated access to the repository and any private registry image, plus a Kubernetes context pointing at the intended cluster.

```bash
set -euo pipefail
repo=acme/orders
tag=v1.8.0

image_ref="$(
  gh release view "$tag" --repo "$repo" --json body --jq '.body' |
    sed -n 's/^Image: //p'
)"
[[ "$image_ref" =~ ^ghcr\.io/acme/orders@sha256:[0-9a-f]{64}$ ]]

docker buildx imagetools inspect "$image_ref"
kubectl -n staging set image deployment/orders "orders=$image_ref"
kubectl -n staging rollout status deployment/orders --timeout=120s
```

A completed Kubernetes rollout does not establish that checkout or order submission works. Run the staging checks that matter for Orders. For production, carry the verified reference into the deployment change you approve. If delivery is automated, prefer a structured, protected release record over parsing notes that people also edit.

Rollback uses the same lookup in the opposite direction: select the previous known-good Release, confirm its digest is still available, and deploy that reference. Before rolling back, check whether the newer release changed shared state in a way the old code cannot handle. A digest restores image content, not database state.

**Key points**
- Select a release by exact version and deploy its recorded repository-and-digest reference.
- Promote the same image that passed staging; do not rebuild it for production.
- Keep rollback images available and check state compatibility before restoring them.
