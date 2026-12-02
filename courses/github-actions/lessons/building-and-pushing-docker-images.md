# Building and Pushing Docker Images

Your `inventory-api` service passes its Maven tests on a GitHub-hosted runner. The workflow then builds a Docker image, a packaged filesystem and configuration for running the service, and publishes it as `inventory-api:latest`. Ten minutes later, a teammate needs to know which image to roll back to. The workflow tells them what it built, but `latest` now points to a different build.

The next morning, the team adds Arm servers. The workflow still passes, but the published image only supports the runner’s CPU architecture. A platform identifies the operating system and CPU architecture an image targets. An image for `linux/amd64` is not an image for `linux/arm64`, even if both would contain the same Java application.

The team changes the handoff. Each push to `main` publishes an image for both platforms to GitHub Container Registry, a service that stores and serves images. A tag, a movable name such as `sha-<commit>`, helps people find a build. The workflow also records a digest, a hash-based identifier for the exact content it published.

The first build still downloads Maven dependencies and resolves base images. Later builds can reuse a build cache, which stores results from earlier build steps. The team treats the cache as a way to save time, not as a record of what shipped. When a release goes wrong, they look up the recorded digest rather than guessing which run last wrote a tag.

**A multi-platform image publishing pipeline builds and uploads an image for each supported platform, then records the digest of the image index that groups those variants into one release.**

## Separate the Build from the Release Reference

An image contains filesystem layers and a configuration that describes how to run them. A layer records filesystem changes, such as adding the application JAR. A manifest is a document that identifies an image’s configuration and layers by digest. An image index is a document that lists manifests; for a multi-platform image, it lets the client select a manifest for its operating system and CPU architecture.

With that model, the release reference makes sense: `ghcr.io/acme/inventory-api@sha256:<digest>` names an exact index in a specific repository. The same reference works on an x86-64 Linux node and an Arm Linux node. They select different manifests from the same index. Hand off the index digest, not the digest printed for an individual platform entry.

```mermaid
flowchart TD
    Tag["Commit tag"] --> Index["Image index"]
    Digest["Index digest"] --> Index
    Index --> Amd["linux/amd64 manifest"]
    Index --> Arm["linux/arm64 manifest"]
```
1. The **Commit tag** points to the **Image index**. It gives people a searchable label tied to the source revision, but a later push can move it.
2. The **Index digest** identifies the exact **Image index** by its content. Changing the index produces a different digest.
3. The **Image index** lists the **linux/amd64 manifest**, which a Linux x86-64 client uses to retrieve its configuration and layers.
4. The **Image index** also lists the **linux/arm64 manifest**, which a Linux Arm client uses instead. Both clients can start from the same digest reference.

Why keep the commit tag if the digest is what matters? A developer investigating a source change can search for its tag without consulting deployment records. But the same commit can produce a different digest on a rebuild: a base-image tag can move, or the build can include different metadata. The commit answers “which source revision?” The digest answers “which published bytes?”

Keep one copy of the reference per successful publishing run. In this lesson, that copy is a text file uploaded as a workflow artifact. A workflow artifact is a file attached to a run for later retrieval; it is not the container image itself. The registry stores the image. The run stores the exact reference to it.

Choose your platform list from the machines that will run the application. If every consumer is `linux/amd64`, one platform is enough. Adding a platform creates another image to inspect, test, and retain. Java makes it possible to share the application JAR across platforms; it does not make platform support free.

**Key points**
- A tag helps people find an image; a digest identifies exact content.
- For a multi-platform release, record the index digest, not a child manifest digest.
- Publish only the platforms you intend to run and test.

## Build the JAR Once and Publish Two Images

Use a Maven project rooted at the repository checkout, with `pom.xml`, `mvnw`, and `.mvn/` committed. The examples use Spring Boot’s `spring-boot-starter-webmvc` and configure `spring-boot-maven-plugin` to produce the executable file `target/inventory-api.jar`. Those are project prerequisites: changing the name of a plain JAR doesn’t make it executable.

The example service has a simple endpoint for a container smoke test, a quick check that the packaged service actually starts and answers an HTTP request.

```java
package com.example.inventory;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@SpringBootApplication
@RestController
public class InventoryApplication {

    public static void main(String[] args) {
        SpringApplication.run(InventoryApplication.class, args);
    }

    @GetMapping("/inventory/status")
    public String status() {
        return "ready";
    }
}
```

The Dockerfile has two stages. A stage begins at `FROM` and has its own filesystem. The first stage runs Maven using Java 25. The second starts with a Java 25 runtime and copies only the executable JAR. A build context is the set of files available to `COPY`; here, it is the checked-out repository filtered by `.dockerignore`.

```dockerfile
# syntax=docker/dockerfile:1
FROM --platform=$BUILDPLATFORM eclipse-temurin:25-jdk AS build
WORKDIR /src

COPY .mvn/ .mvn/
COPY mvnw pom.xml ./
RUN --mount=type=cache,target=/root/.m2 ./mvnw -B dependency:go-offline

COPY src/ src/
RUN --mount=type=cache,target=/root/.m2 ./mvnw -B verify

FROM eclipse-temurin:25-jre AS runtime
WORKDIR /app
COPY --from=build /src/target/inventory-api.jar /app/inventory-api.jar
USER 10001:10001
EXPOSE 8080
ENTRYPOINT ["java", "-jar", "/app/inventory-api.jar"]
```

`BUILDPLATFORM` is the platform where BuildKit, the build engine, executes the build. Setting it on the Maven stage lets Maven run natively, even when the requested final image is for Arm. The second `FROM` leaves platform selection to BuildKit, which resolves the runtime base for each target. There is no `RUN` in that stage, so assembling the Arm image on an x86-64 builder does not require running an Arm executable. This design assumes the JAR can run unchanged on both platforms. Revisit it if your build selects native libraries based on the machine running Maven.

The dependency step goes before `COPY src/` so a Java source edit need not invalidate it. `dependency:go-offline` is a prefetch, not a guarantee that `verify` can run with no network. `verify` remains the build gate, and both commands can use the same Maven cache mount on the same builder. A cache mount is a writable directory kept outside the committed image layers. The final stage has neither Maven nor its dependency cache.

```text
.git
target
.env
.env.*
*.pem
*.key
```

Save this as `.dockerignore` at the root. It keeps the local `target/` out of the build context, so an old JAR cannot accidentally substitute for the one generated in the build stage. The listed secret-file patterns are examples, not a complete credential policy. Keep credentials out of the checkout and prefer explicit `COPY` instructions over `COPY . .`.

```mermaid
flowchart TD
    Files["Filtered checkout"] --> Build["Java 25 build stage"]
    Build --> Jar["Verified JAR"]
    Jar --> Amd["amd64 runtime image"]
    Jar --> Arm["arm64 runtime image"]
    Amd --> Publish["GHCR publication"]
    Arm --> Publish
```
1. The **Filtered checkout** supplies the Maven wrapper, project descriptor, and source to the **Java 25 build stage**. Local build output and the excluded files are not build inputs.
2. The **Java 25 build stage** runs Maven’s `verify` phase and produces the **Verified JAR**. A failure prevents publication.
3. The **Verified JAR** is copied into the **amd64 runtime image**, which supplies the Java runtime for Linux x86-64.
4. The same **Verified JAR** is copied into the **arm64 runtime image**, which supplies the Java runtime for Linux Arm.
5. **GHCR publication** uploads the manifests and content for both runtime images, then publishes the index that lists them.

The following workflow belongs in `.github/workflows/publish-image.yml`. It handles trusted pushes to `main`. The example assumes the repository owner is `acme`, the package is `inventory-api`, and the repository’s workflow token is allowed to publish it. Replace the example image name with the lowercase namespace and package you own. The token has package write access because this job publishes; a job that only builds does not need that permission.

```yaml
name: Publish inventory image

on:
  push:
    branches: [main]

permissions:
  contents: read
  packages: write

env:
  IMAGE: ghcr.io/acme/inventory-api

jobs:
  publish:
    runs-on: ubuntu-latest
    steps:
      - name: Check out source
        uses: actions/checkout@v7

      - name: Set up Buildx
        uses: docker/setup-buildx-action@v4
        with:
          driver: docker-container

      - name: Sign in to GitHub Container Registry
        uses: docker/login-action@v4
        with:
          registry: ghcr.io
          username: ${{ github.actor }}
          password: ${{ secrets.GITHUB_TOKEN }}

      - name: Build and push
        id: image
        uses: docker/build-push-action@v7
        with:
          context: .
          platforms: linux/amd64,linux/arm64
          push: true
          tags: ${{ env.IMAGE }}:sha-${{ github.sha }}
          cache-from: type=gha,scope=inventory-api
          cache-to: type=gha,mode=max,scope=inventory-api

      - name: Record published image reference
        env:
          DIGEST: ${{ steps.image.outputs.digest }}
        run: |
          set -eu
          : "${DIGEST:?Build did not return a digest}"
          printf '%s@%s\n' "$IMAGE" "$DIGEST" > image-ref.txt
          cat image-ref.txt

      - name: Upload image reference
        uses: actions/upload-artifact@v7
        with:
          name: inventory-image-reference
          path: image-ref.txt
          if-no-files-found: error
```

`context: .` selects the workspace checkout as the build input. If another step intentionally creates a file that the Dockerfile copies, that file can be part of the build, subject to `.dockerignore`. This workflow needs no Java setup step on the runner: Maven and Java run in the build stage. It also needs no separate `docker push` step; `push: true` makes registry publication part of the build action’s work.

**Key points**
- Run Maven on the builder’s native platform when the JAR is portable.
- Assemble each final image with a runtime base for its target platform.
- Use the build action’s digest output to create the release reference.
- Give package write access to the job that publishes, not to build-only jobs.

## Under the Hood

The workflow declaration starts two related but distinct systems. At job startup, the GitHub Actions runner starts the steps on one machine. `docker/setup-buildx-action` configures a named Buildx builder using the `docker-container` driver. Buildx is the Docker CLI component that submits and manages builds; with this driver, Docker runs the BuildKit daemon in a separate container. The runner and the daemon do different work: the runner executes workflow steps, while BuildKit schedules the build and runs commands such as Maven inside build containers.

The sign-in step configures registry credentials for the Docker client. It does not put the token in the Dockerfile or expose it as a Maven build argument. When BuildKit needs registry access, its build session can obtain authentication through the client. This is why registry login belongs in the workflow and should not be reproduced with a `RUN` instruction.

```mermaid
sequenceDiagram
    participant Job as Runner
    participant CLI as Buildx
    participant BK as BuildKit
    participant MV as Maven
    participant Reg as Registry
    Job->>CLI: Submit build and push
    CLI->>BK: Send context and options
    BK->>Reg: Resolve runtime bases
    Reg-->>BK: Return platform manifests
    BK->>MV: Run native build on cache miss
    MV-->>BK: Write verified JAR
    BK->>Reg: Push layers and manifests
    BK->>Reg: Publish index and tag
    BK-->>CLI: Return index digest
    CLI-->>Job: Supply build result
```
1. The **Runner** invokes **Buildx** through the build action. The request includes both platforms, the commit tag, the cache settings, and the instruction to push.
2. **Buildx** opens a build session with **BuildKit**, supplying the build options and making the local context available. BuildKit can ask for files it needs rather than treating the checkout as an image layer.
3. **BuildKit** asks a **Registry** to resolve the runtime base. Here, **Registry** represents the upstream registry for base resolution and GHCR for publication.
4. The upstream **Registry** supplies platform manifest information. **BuildKit** selects the runtime base appropriate to each requested platform; it also resolves the build-stage base for the builder’s own platform.
5. On a cache miss for the Maven work, **BuildKit** launches the needed **Maven** commands in the native build stage. A cache hit can satisfy an operation without starting another Maven process.
6. **Maven** writes the **Verified JAR** into the build-stage filesystem. A failed verification exits nonzero, so BuildKit cannot use that operation as a successful input to the runtime stage.
7. **BuildKit** sends the final image content and manifests to the destination **Registry**. Content already available there need not be uploaded again.
8. **BuildKit** publishes the **Image index** and the commit tag to the **Registry**. The index references platform manifests whose required content is already available there.
9. **BuildKit** returns build result metadata, including the index digest, to **Buildx**.
10. **Buildx** supplies the result to the build action on the **Runner**. The action exposes `digest` as a step output, which the next step places in `image-ref.txt`.

The diagram gives the dependency order, not a promise that every operation takes place serially. At build time, the Dockerfile frontend translates instructions into Low-Level Build, or LLB, a graph of operations and their inputs. For example, the runtime copy depends on the result of the Maven stage, while resolving a runtime base doesn’t require Maven’s output. BuildKit can perform independent work concurrently and share identical work across the two target builds. Configuring the builder at job startup does not construct this application-specific graph; submitting the build does.

For a `COPY` or `RUN`, the solver needs to know whether it can reuse an earlier result. It can match an operation and its input state against available cache records. This explains why changing `src/main/java/...` invalidates the application copy and the dependent verification step, but does not by itself invalidate the earlier dependency step. It also explains why a command that consults the network is not automatically rerun just because the remote server has something newer. A cache hit reuses a previous result; it is not a freshness check.

The Maven cache mount and the `type=gha` cache export solve different problems. The mount lets Maven reuse downloaded files while its commands actually run on a builder that still has the mount. The GitHub Actions cache backend saves BuildKit results for later jobs; `mode=max` also exports intermediate build results. That cache export does not preserve the contents of the Maven cache mount. On a fresh runner, `verify` can therefore rerun with an empty `/root/.m2` even when the dependency-prefetch operation was a cache hit. Expect Maven to download what it needs in that case.

At the end, a registry exporter turns the two runtime results into image content and publishes them directly. Docker’s local image store on the runner is not the destination for this workflow. That is why a later `docker run` needs to pull a published reference rather than assuming the build step loaded an image locally.

### See It Yourself

For a local single-platform build, expose the build graph’s progress in plain text. Run the second command without changing any inputs and look for cached operations.

```bash
docker buildx build --progress=plain --load -t inventory-api:local .
docker buildx build --progress=plain --load -t inventory-api:local .
```

Edit the endpoint response, then run the command again. The `src/` copy and its dependent `verify` operation must account for the new source. If the builder’s base and other inputs are unchanged and its cache is still available, the earlier prefetch operation can be reused. Here `--load` is deliberate: this is a single-platform build for the local Docker image store, not the workflow’s multi-platform registry push.

**Key points**
- The runner executes workflow steps; BuildKit executes a graph of build operations.
- The native build stage can be shared across the two runtime targets.
- Exported build results and the contents of a Maven cache mount are not the same cache.
- The push returns a registry digest without loading the release image into the runner’s local store.

## Design for Failure and Load

### Don’t Let a Slow Build Replace the Newer Release

Suppose commit A starts building at 09:00 and commit B starts at 09:02. B finishes at 09:06, while A is still downloading dependencies. If A finishes at 09:10 and both runs write `latest`, the older commit owns `latest`. It is the last successful writer, not necessarily the newest source revision. Neither successful tests nor a branch filter prevent this race.

```yaml
with:
  push: true
  tags: ghcr.io/acme/inventory-api:latest # Both runs write the same pointer.
```

Give each commit its own discovery tag, then pass the matching run’s digest to deployment. A rerun of the same commit can still move its tag, so using a commit tag alone is not the fix.

```yaml
with:
  push: true
  tags: ghcr.io/acme/inventory-api:sha-${{ github.sha }} # Find it by commit.
```

```bash
image_ref="$(cat image-ref.txt)"
docker pull "$image_ref" # Retrieve the exact image index recorded by this run.
```

```mermaid
flowchart TD
    Run["Publishing run"] --> Commit["Commit tag for lookup"]
    Run --> Ref["Digest reference for handoff"]
    Ref --> Exists["Digest retained in registry"]
    Exists -->|yes| Pull["Pull exact release"]
    Exists -->|no| Missing["Pull fails"]
```
1. The **Publishing run** writes a **Commit tag for lookup**, so a developer can find a package version by source revision.
2. The **Publishing run** records a separate **Digest reference for handoff**, so a consumer does not need to resolve that tag again.
3. A consumer using the **Digest reference for handoff** depends on the **Digest retained in registry** condition. A digest identifies content but does not keep it stored.
4. If the digest is retained and the consumer is authorized, **Pull exact release** retrieves that index and selects the matching platform.
5. If the digest is removed, **Pull fails**. A surviving text artifact cannot reconstruct a deleted image.

Keep the published package versions that production or rollback automation still references. Choose that retention period separately from workflow artifact retention. If the release has to remain auditable longer than the run artifact, copy the digest reference into the durable release record before the artifact expires.

### Treat Caching as a Tradeoff

`mode=max` makes intermediate results available to later builds. That is useful for the Maven stage, but it also sends more data to the cache service. On a busy repository, cache downloads and uploads can compete with base-image pulls and registry pushes for network capacity. A cache that makes the Maven step faster can still make the job slower. Compare end-to-end times for a cold run and several warm runs, including the export phase.

Use separate cache scopes for separately built images. A single shared scope for `inventory-api` and `billing-api` makes them compete to update the same cache entry. The `inventory-api` scope in the example is for one image built for two platforms together. If cache export is creating more cost than it saves, try a smaller export or remove it and measure again. A cold build should still succeed.

Use build logs to distinguish failures by stage. A failure resolving the runtime base for `linux/arm64` points you toward base-image platform support. A failure pushing a manifest after Maven succeeds points you toward registry connectivity or authorization. If an upload fails, some content may already be in the registry, but that does not mean the index was published or that a release reference was recorded. Retry the publishing job rather than constructing an expected digest yourself.

### Verify What Runs, Not Just What Builds

A portable JAR does not prove the runtime image works on both architectures. Native libraries, startup scripts, certificate files, and permissions can fail only at runtime. `USER 10001:10001` avoids running the application as root, but the application must still have permission to write wherever it needs to. If it needs a writable data directory, provide one explicitly rather than removing `USER` to silence the error.

For this Dockerfile, the unversioned Java 25 base tags demonstrate platform selection, not reproducibility. For a controlled release, use reviewed base-image digests and update them intentionally. Pin the runtime base to a multi-platform index if both targets must resolve from the same reference. Pinning a child manifest for one platform does not give you a base for the other. Maven dependencies and build inputs need their own version control; base-image pinning does not freeze them.

**Key points**
- The last writer of a shared tag can be an older build.
- Keep published content for as long as deployments or rollbacks reference it.
- Measure cache cost across the whole job, including import and export.
- A successful cross-platform assembly is not a runtime test on both platforms.

## What Image Publishing Is NOT

```mermaid
flowchart LR
    Ref["Published digest"] --> Deploy["Deploy separately"]
    Ref --> Test["Test target runtime"]
    Ref --> Rebuild["Rebuild with controlled inputs"]
```
1. A **Published digest** is an input to **Deploy separately**. The deployment system must select the reference and update the running service.
2. A **Published digest** is also an input to **Test target runtime**. Pull that reference on the target architecture and exercise the service you intend to run.
3. A **Published digest** gives **Rebuild with controlled inputs** an output to compare against. It does not provide the inputs or make the rebuild match.

### Not a Deployment

Pushing an index makes it available to consumers. It does not cause running containers to restart or tell a cluster to adopt it. Keep publishing and deployment distinct: publishing produces a candidate reference, and deployment selects a reference to run. A build can be worth keeping even if an environment is not ready to use it.

### Not a Platform Test

An index can list `linux/arm64` even though this pipeline never executed an Arm process. The Maven verification step runs on the builder’s platform. To establish that the Arm variant starts and serves traffic, run the recorded reference on a Linux Arm host and test the endpoint there. Do the equivalent on Linux x86-64 for the other variant.

### Not a Reproducible Build

A reproducible build yields the same output from the same declared inputs. A digest lets you compare results, but it does not constrain those inputs. A rebuilt commit can resolve a different base image, dependency, or plugin, or emit different image metadata. If you need to deploy the exact build you already tested, retrieve its digest. Don’t rebuild the commit and assume the digest will match.

**Key points**
- Publishing makes content available; deployment chooses what runs.
- A platform entry in an index does not prove the image starts on that platform.
- A digest identifies an output; reproducibility requires control of the inputs and build process.

## Putting It All Together

After a trusted run succeeds, download the `inventory-image-reference` artifact and extract `image-ref.txt`. Use a shell authorized to pull the package if it is private. First inspect the reference in the registry, then run it on a host for each platform you support. Those checks answer different questions: the first checks what was published, and the second checks what starts.

```mermaid
flowchart TD
    Run["Successful workflow run"] --> File["image-ref.txt"]
    File --> Inspect["Inspect registry index"]
    Inspect --> Smoke["Smoke-test target platforms"]
    Smoke -->|pass| Handoff["Hand off exact digest"]
    Smoke -->|fail| Diagnose["Diagnose failing platform"]
```
1. The **Successful workflow run** provides **image-ref.txt**, so validation starts with the digest from that run rather than a fresh lookup of a tag.
2. Read **image-ref.txt** to **Inspect registry index**. Confirm that it contains the Linux x86-64 and Linux Arm runtime manifests you expect.
3. After **Inspect registry index**, **Smoke-test target platforms** by running the same reference on each supported architecture. The host’s client selects its matching manifest.
4. If the checks pass, **Hand off exact digest** to deployment. The reference is identical to the one tested.
5. If a check fails, **Diagnose failing platform** with that variant’s container logs and startup behavior. A working variant does not excuse a broken one.

Inspect the index using Buildx. Look for both expected runtime platforms, rather than asserting that the index contains exactly two entries. The index can also contain attestations, which are metadata records about the build rather than runnable platform variants.

```bash
image_ref="$(cat image-ref.txt)"
docker buildx imagetools inspect "$image_ref"
```

On each test host, run the exact reference. Binding the test port to `127.0.0.1` keeps it off the host’s external interfaces. Use a free local port and a container name that is not already in use.

```bash
image_ref="$(cat image-ref.txt)"
docker run --rm -d --name inventory-smoke \
  -p 127.0.0.1:18080:8080 "$image_ref"

curl --fail --silent --show-error \
  --retry 15 --retry-all-errors --retry-delay 1 \
  http://127.0.0.1:18080/inventory/status

docker logs inventory-smoke
docker stop inventory-smoke
```

The endpoint should return `ready`. The `curl` retries give the service time to bind its port; they do not make a crashed container healthy. If the container exits during startup and `--rm` removes it before you can inspect the logs, rerun without `--rm` and remove the stopped container after diagnosis.

The final handoff is the full `repository@digest` line from `image-ref.txt`. Keep the previous deployed references too. If you need to roll back, select the previous retained digest rather than rebuilding an old commit or moving a tag and hoping every consumer resolves it at the right time.

**Key points**
- Inspect the published index and smoke-test each platform you promise to support.
- Use the same digest for inspection, testing, deployment, and rollback records.
- Treat tags as lookup aids, caches as accelerators, and digests as release identities.
