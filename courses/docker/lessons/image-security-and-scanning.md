# Image Security and Scanning

The shipping team builds a Java 25 Spring Boot service on Monday. Its image passes the pipeline and runs all week. On Friday, a security advisory names a library in that image. The application code hasn’t changed, but the team now has a question its green build can’t answer: which running release contains the affected library?

The build log says `shipping-api:stable`. That’s a tag, a name the registry can move from one image to another. Scanning whatever `stable` points to on Friday might tell the team nothing about Monday’s release. And even if the team finds the right image, reinstalling a package in a running container won’t change the image used when that container is replaced.

The team changes what it records. Each deployment gets an image reference containing a digest, a hash that identifies exact content. The pipeline saves an inventory of the components it found and a report of published vulnerabilities that match those components. When an advisory changes, the team can reassess a deployed image without pretending that its original report was wrong at the time.

Now Friday’s work has a clear starting point: identify the running image, check what the scanner found and how it matched the advisory, then build and deploy a replacement if needed. The team preserves the old digest for incident investigation and tracks the new one through rollout.

**Image security is the practice of controlling what enters a container image, checking the exact artifact for known risks, and carrying enough evidence into deployment to respond when those risks change.**

## Start With the Deployed Image

A container image is the packaged filesystem and configuration from which a container starts. A registry stores that image and serves it to build and deployment systems. A tag such as `shipping-api:stable` is useful for discovery, but it is not evidence of which content was deployed. Use a registry reference of the form `repository@sha256:...` for that. The digest fixes the content; the repository tells tools where to retrieve it.

A release can contain images for several platforms. A platform combines an operating system and processor architecture, such as `linux/amd64`. A single-platform image manifest describes that image’s configuration and layers, which are the filesystem changes that make up the image. An image index can group several manifests, including platform-specific ones. An index digest fixes the group, but scanning one member doesn’t assess the others. For this lesson, the shipping team builds and deploys only `linux/amd64`.

```mermaid
flowchart TD
    A["Release tag"] --> B["Registry reference with digest"]
    B --> C["Linux amd64 image"]
    C --> D["Component inventory"]
    D --> E["Vulnerability report"]
    E --> F["Release decision"]
```
1. **Release tag** gives humans and automation a convenient name for the candidate. It is not the identity used to approve deployment.
2. **Registry reference with digest** fixes the candidate content. The pipeline saves this reference and passes it to both the scanner and the deployment step.
3. **Linux amd64 image** selects the filesystem that the team actually runs. An ARM image may contain different native packages even when both images came from the same Dockerfile.
4. **Component inventory** records what the scanner recognizes, including package names, versions, and other identifying details where available.
5. **Vulnerability report** compares that inventory with the advisory data available to the scanner at the time. A new advisory can change the report without changing the image.
6. **Release decision** applies the team’s policy to the report and the intended deployment. It does not change the image or remove a vulnerable component.

A software bill of materials, or SBOM, is a machine-readable component inventory. A vulnerability report is different: it records matches between identified components and advisories about known flaws. A release policy is different again: it decides which findings block deployment. This separation lets you update the policy without rebuilding the image and reassess a stored image as advisory data changes.

There are two kinds of change to manage. An image can change when you rebuild it, even if its tag stays the same. An assessment can change when the advisory database or scanner changes, even if the image digest stays the same. Record the image digest, platform, scan time, scanner version, and advisory database metadata together. Otherwise, two engineers can report different results for the same release without knowing why.

**Key points**
- A tag names a candidate; a digest identifies its exact content.
- Scan every platform you deploy, not just the one your workstation runs.
- An SBOM says what was found; a vulnerability report says what matched.

## Build and Scan One Candidate

Start by reducing the components you ship. The shipping service needs a Java runtime and the Spring Boot executable JAR, not Maven or a Java compiler in the final image. A smaller inventory is easier to investigate, but it is not automatically safe: the Java runtime, operating system libraries, and application dependencies still need updates.

Here is the wrong starting point. It uses a JDK image in production, follows a mutable base tag at build time, and doesn’t choose an unprivileged runtime user explicitly.

```dockerfile
FROM eclipse-temurin:25-jdk
WORKDIR /app
COPY target/shipping-api.jar /app/app.jar
ENTRYPOINT ["java", "-jar", "/app/app.jar"]
```

Use a runtime base selected by digest, and make the runtime identity explicit. This Dockerfile assumes the Maven project produces an executable JAR at `target/shipping-api.jar`. The release environment supplies `JAVA_RUNTIME` as a reviewed Java 25 runtime reference, including its repository and digest.

```dockerfile
ARG JAVA_RUNTIME
FROM ${JAVA_RUNTIME}
WORKDIR /app
COPY --chown=0:0 --chmod=0444 target/shipping-api.jar /app/app.jar
USER 10001:10001
ENTRYPOINT ["java", "-jar", "/app/app.jar"]
```

The JAR is readable but not writable by the application’s numeric user. `USER` sets the image’s default runtime identity; it does not make the whole filesystem read-only or prevent a deployment from overriding that identity. Check that the application starts as that user and can write to the directories it actually needs. If it needs temporary scratch space, give it a writable location rather than making the application directory writable.

Keep build credentials out of the image entirely. An image layer records filesystem changes. If you copy a Maven settings file containing a registry password in one layer and delete it in a later layer, the earlier layer can still contain its bytes. In this example, Maven runs before Docker builds the image, and the Dockerfile copies only the JAR. If Maven needs private repository credentials, provide them to Maven in the build environment and keep them out of both the build context and the packaged artifact.

```text
# .dockerignore
**
!Dockerfile
!target/shipping-api.jar
```

The build context is the set of files Docker makes available to the build. The allowlist keeps files such as `.git`, local environment files, and Maven settings out of that set. It does not inspect the contents of the JAR. If your packaging process embeds secrets, a narrow build context still ships them.

The following Bash script builds to an authenticated candidate repository that the release job can read and write. Candidate access is restricted; publishing there does not deploy anything. Install Docker with Buildx, Maven, Java 25, `jq`, and Trivy in the release job. Trivy is the scanner used here. Configure the job with the reviewed `JAVA_RUNTIME` reference and the full `CANDIDATE_REPOSITORY` path, without a tag.

```bash
#!/usr/bin/env bash
set -euo pipefail

: "${JAVA_RUNTIME:?Set the reviewed Java 25 runtime reference}"
: "${CANDIDATE_REPOSITORY:?Set the candidate repository path}"

if [[ ! "$JAVA_RUNTIME" =~ @sha256:[0-9a-f]{64}$ ]]; then
  printf '%s\n' 'JAVA_RUNTIME must include a SHA-256 digest' >&2
  exit 2
fi

mvn -B verify

mkdir -p release-evidence
docker buildx build \
  --platform linux/amd64 \
  --build-arg "JAVA_RUNTIME=$JAVA_RUNTIME" \
  --tag "$CANDIDATE_REPOSITORY:$(git rev-parse HEAD)" \
  --metadata-file release-evidence/build.json \
  --push .

digest="$(jq -er '."containerimage.digest"' release-evidence/build.json)"
image_ref="$CANDIDATE_REPOSITORY@$digest"
printf '%s\n' "$image_ref" > release-evidence/image-ref.txt
printf '%s\n' 'linux/amd64' > release-evidence/platform.txt
date -u +%Y-%m-%dT%H:%M:%SZ > release-evidence/scan-started-at.txt

scan_args=(--image-src remote --platform linux/amd64)

trivy image "${scan_args[@]}" \
  --format cyclonedx \
  --output release-evidence/sbom.cdx.json \
  "$image_ref"

trivy image "${scan_args[@]}" \
  --scanners vuln,secret \
  --exit-code 0 \
  --format json \
  --output release-evidence/findings.json \
  "$image_ref"

trivy --version > release-evidence/scanner-version.txt

jq -e '
  type == "object" and
  (
    [.Results[]? | .Vulnerabilities[]? |
      select(.Severity == "HIGH" or .Severity == "CRITICAL")]
    | length == 0
  ) and
  ([.Results[]? | .Secrets[]?] | length == 0)
' release-evidence/findings.json > /dev/null
```

Buildx records the pushed digest in its metadata file. Using that value avoids a race in which one build moves a tag between another build’s push and scan. Trivy’s CycloneDX output is the SBOM; the JSON findings file holds the vulnerability and secret results used by the gate. The `jq` predicate is a deliberately strict example: any reported high or critical vulnerability or suspected secret blocks promotion. It does not treat “no fix available” as a pass.

The script stops on a scan failure or a false policy result. Configure the CI job to retain whatever evidence was written even on failure, with restricted access to reports that may contain sensitive paths or secret snippets. Such a gate only works if the tool ran the checks you intended: pin the scanner version in CI, verify report shape and expected package coverage when upgrading it, and test the gate with known positive and negative fixtures. An empty valid report is not, by itself, proof that the scanner covered your application.

```mermaid
flowchart LR
    A["Verified Boot JAR"] --> B["Buildx"]
    C["Pinned runtime base"] --> B
    B --> D["Candidate digest"]
    D --> E["Trivy evidence"]
    E --> F{"Policy passes?"}
    F -- "Yes" --> G["Eligible for deployment"]
    F -- "No" --> H["Hold candidate"]
```
1. **Verified Boot JAR** is the output of `mvn -B verify`. **Buildx** copies it into the final image rather than copying the Java build environment.
2. **Pinned runtime base** supplies the runtime filesystem to **Buildx**. The reviewed digest prevents an unplanned base change during this build.
3. **Buildx** pushes the result and records the **Candidate digest**. The script combines it with the repository path so other tools can pull the same content.
4. **Candidate digest** is the input to **Trivy evidence**. The scanner produces the inventory and findings for the requested platform.
5. **Policy passes?** evaluates the completed findings file. A passing candidate becomes **Eligible for deployment**; a failing candidate goes to **Hold candidate** for investigation. If there is no completed scan, the script stops before this decision.

**Key points**
- Ship the Java runtime and application, not the build environment.
- Keep secrets out before the first layer is built; deletion in a later layer is not removal from the image.
- Scan by the digest returned by the push, and keep evidence even when the policy fails.

## Under the Hood

Follow the `trivy image` call from the release runner to the report. The command is a process on the runner, not a request sent to the shipping application. It reads the container image as data. It doesn’t start the JVM, open the service port, or need access to the production database.

```mermaid
sequenceDiagram
    participant CI as Release job
    participant T as Trivy
    participant R as Registry
    participant DB as Advisory DB
    CI->>T: Scan digest and platform
    T->>R: Fetch manifest by digest
    R-->>T: Return manifest or index
    opt Response is an image index
        T->>T: Select child manifest descriptor for the requested platform
        T->>R: Fetch selected child manifest by digest
        R-->>T: Return selected image manifest
    end
    T->>R: Fetch required config and layer blobs
    R-->>T: Return image content
    T->>T: Inventory recognized components
    T->>DB: Look up package advisories
    DB-->>T: Return advisory records
    T->>T: Match affected versions
    T-->>CI: Write findings report
```
1. **Release job** starts **Trivy** with a digest, a platform, and the registry as the image source. The candidate was already built and pushed; the scanner works on that candidate rather than rebuilding it.
2. **Trivy** asks **Registry** for the manifest identified by the digest. Authentication, when required, authorizes access to the repository; the digest identifies the requested content.
3. **Registry** returns an image manifest or an index. If it returns an index, **Trivy** uses the requested platform to select the applicable image manifest before reading its layer list.
4. **Trivy** obtains the selected image configuration and required layer content from **Registry**. **Registry** serves the requested content; it does not tell the scanner which installed packages are vulnerable. Previously cached analysis can reduce the amount of work.
5. **Trivy** inventories components it recognizes. It reads operating system package metadata and inspects application artifacts such as Java archives. This produces records the matcher can use, not a list of code paths the application executes.
6. **Trivy** looks up those components in **Advisory DB**, the scanner’s advisory data. **Advisory DB** supplies records describing affected packages and versions. The database can already be on the runner; the arrow does not mean there is an internet request for every package.
7. **Trivy** matches package identities and versions against the records, then writes the findings report for **Release job**. The job reads the report and makes the gate decision separately.

At build time, Buildx creates the image’s content and records references to it. The manifest contains descriptors: records that identify content by digest and describe its type and size. Layers are ordered. A later layer can replace a path or mark a lower-layer path as deleted from the final filesystem view. The lower-layer bytes can still be present in the registry blob. That’s why a package inventory for the final filesystem and an investigation of what was ever written into the image answer different questions.

At scan time, the operating system package database and Java archive metadata serve different purposes. The operating system metadata can identify packages according to the distribution that built them. A Spring Boot executable JAR can contain dependencies under `BOOT-INF/lib/`, so the scanner needs to inspect more than the name `app.jar`. Recognition is not guaranteed: an archive that has been repackaged or stripped of useful metadata can be harder to identify. Compare the image SBOM with the build’s resolved dependencies when something expected is missing. The build knows what it resolved; the image report describes what the scanner identified in the shipped artifact.

Version matching is not just sorting text. A distribution can backport a fix, applying the patch without adopting the upstream project’s newer version number. Its package revision and advisory may show that a package is fixed even when the upstream version alone looks old. Conversely, an application dependency bundled inside `app.jar` is not repaired by an operating system package update. Before assigning remediation, identify which copy was reported and which advisory source applies to it.

The release runner pays for the scan in network traffic, disk reads and writes, archive decompression, metadata analysis, and advisory lookups. These costs belong to build infrastructure, not to the application’s request threads. When many jobs start together on empty runners, each can try to download the same base blobs or advisory data. The symptom may be a slow or failing pipeline, not a CPU problem in the shipping service. Bound concurrent scans, cache reusable data, and set a freshness requirement for advisory data. A cache hit means something was reused; it does not mean the reused data is fresh enough.

### See It Yourself

Run the scanner with debug logging against the saved reference. Then inspect the findings for package name, installed version, advisory ID, and fixed version. The commands print actual data from your release rather than relying on a sample vulnerability that may disappear from a later base image.

```bash
image_ref="$(cat release-evidence/image-ref.txt)"

trivy --debug image \
  --image-src remote \
  --platform linux/amd64 \
  --scanners vuln \
  "$image_ref"

jq -r '
  .Results[]? as $result
  | $result.Vulnerabilities[]?
  | [$result.Target, .PkgName, .InstalledVersion,
     .VulnerabilityID, (.FixedVersion // "not reported")]
  | @tsv
' release-evidence/findings.json
```

Compare the Java components with `jar --list --file target/shipping-api.jar`, looking for `BOOT-INF/lib/` entries. If a library appears in the archive but not the SBOM, investigate recognition before declaring the library absent. If there are no vulnerability rows, confirm that you scanned the expected reference, that the inventory contains the expected packages, and that the advisory data satisfies your freshness requirement.

**Key points**
- The scanner reads image content and advisory data; it never needs to start your service.
- Package matching depends on identifiable metadata and the relevant advisory source.
- A deleted path can disappear from the final filesystem without disappearing from image layers.

## Operate the Gate Under Load

Treat a scan error, a clean scan, and a policy rejection as three different outcomes. A registry authentication failure is not a vulnerability finding, but it’s not a clean scan either. Keep established production instances running while an unavailable scanner holds a new candidate. If you need an emergency release path, require explicit approval, record the digest and reason, and require a follow-up scan. Don’t create an emergency path accidentally by ignoring process exit codes.

```mermaid
flowchart TD
    A["Candidate scan"] --> B{"Evidence usable?"}
    B -- "No" --> C["Hold for scan recovery"]
    B -- "Yes" --> D{"Blocking finding?"}
    D -- "No" --> E["Promote digest"]
    D -- "Yes" --> F["Triage finding"]
    F --> G{"Approved exception?"}
    G -- "Yes" --> E
    G -- "No" --> H["Rebuild or hold"]
```
1. **Candidate scan** attempts to produce evidence for the exact platform and digest under consideration.
2. **Evidence usable?** checks whether the scan completed and whether its coverage and advisory freshness meet policy. If not, **Hold for scan recovery** keeps the candidate out of deployment until you can obtain usable evidence.
3. **Blocking finding?** applies policy to usable evidence. If there is no blocking finding, **Promote digest** releases that exact content, not whatever the tag points to now.
4. If there is a blocking finding, **Triage finding** identifies the affected component, its source, and the practical exposure. The team then checks **Approved exception?** for this specific finding and image.
5. A valid exception permits **Promote digest** without erasing the finding. Without one, **Rebuild or hold** means applying a fix and scanning a replacement, or holding the release if there is no acceptable fix.

The wrong way to handle scanner downtime is to make every error look like success:

```bash
# Wrong: scanner failure and policy failure both become success.
trivy image --scanners vuln --severity HIGH,CRITICAL \
  --exit-code 1 "$image_ref" || true
```

The release script instead writes the scan evidence first and evaluates the report separately. Capture scanner failures as operational events; capture policy rejections as security decisions. Retrying a timed-out registry pull with a bound can help. Retrying a completed scan ten times against the same inputs will not fix a finding. Under load, limit the number of jobs that retry concurrently so a slow registry doesn’t receive a second wave of traffic from your own pipeline.

Triage begins with ownership. If the affected package comes from the runtime base, review an updated base digest and rebuild. If it comes from a nested Java dependency, change the Maven dependency or the dependency management that selects it, then rebuild the JAR and image. When no fix is available, assess whether the deployment exposes the affected code, what limits that exposure, and what happens if those limits fail. “The application doesn’t call it” is a claim to verify, not a reason to erase the finding.

Give each exception an owner, an expiry, an image digest, a package and advisory ID, and the evidence for accepting the risk. Don’t exempt an advisory across the entire organization because one service doesn’t use the affected feature. Another service may call it directly. An expired exception should return the finding to normal enforcement rather than quietly renewing itself.

A pinned base is a reproducible input, not an update strategy. Schedule base digest reviews and rescan the digests you still run, including rollback images you might restore. If a new advisory affects a deployed release, a rebuild alone is not closure: the replacement digest needs to reach production, and the vulnerable instances need to be gone. If the finding is a real credential, revoke or rotate it and investigate its use. Rebuilding removes it from the replacement, not from copies already pulled or cached.

**Key points**
- A failed scan and a rejected candidate both stop normal promotion, for different reasons.
- Scope exceptions to a finding and an image, assign an owner, and expire them.
- Rescan deployed and rollback images; a clean build report ages.

## What Image Scanning Is NOT

```mermaid
flowchart TD
    A["Release review"] --> B["Known component flaws"]
    A --> C["Builder identity"]
    A --> D["Runtime behavior"]
    B --> E["Scan report"]
    C --> F["Verified provenance"]
    D --> G["Runtime controls and tests"]
```
1. **Release review** asks more than one security question. **Known component flaws** are the question addressed by the **Scan report**: what recognized components match available advisories?
2. **Builder identity** asks which builder made the image and under what build conditions. **Verified provenance** is evidence about that build, checked against a policy that trusts a specific issuer and expected claims.
3. **Runtime behavior** asks what the application can do when it runs and how it responds to requests. **Runtime controls and tests** limit or exercise that behavior. They answer questions that an image inventory cannot.

### Not Proof There Are No Vulnerabilities

A scanner can report only what its analysis found and its advisory data can describe. A zero-finding result cannot rule out unpublished flaws, application logic errors, or components that could not be identified. A code review or authorization test can catch a customer reading another customer’s shipment; a package scanner does not know what a shipment is or who should be allowed to read it.

### Not Proof of Origin

A digest identifies content. It does not establish who produced or approved that content. A signature binds a signer to a claim, and provenance describes where and how an artifact was built. Verification matters only if the deployment side checks the issuer, the expected build identity, and the digest the evidence applies to. An image can come from your approved pipeline and still contain a vulnerable package. An image from an unknown builder can have no scanner findings and still be unacceptable.

### Not Runtime Confinement

A scan cannot keep an application from writing to a mounted directory, and a non-root default in a Dockerfile does not remove every runtime permission. Runtime policy controls the privileges and writable paths a process actually gets. For example, a smoke test can check whether the shipping service starts with a read-only root filesystem and explicit temporary storage:

```bash
docker run --rm \
  --read-only \
  --tmpfs /tmp:rw,nosuid,nodev \
  --cap-drop=ALL \
  "$(cat release-evidence/image-ref.txt)"
```

Run that test in a suitable environment with the service’s required configuration and dependencies. If it fails when writing outside `/tmp`, find out what it was trying to write. Provide a dedicated writable path only if the write is part of the application’s job. This test exercises a runtime configuration; it neither replaces the scan nor proves other deployment environments apply the same settings.

**Key points**
- A clean report is limited by what the scanner recognized and what the advisory database knew.
- A digest fixes content; verified provenance addresses where that content came from.
- Runtime settings constrain behavior independently of image scan results.

## Putting It All Together

On Friday, the shipping team starts with the deployment record, not the source branch and not `stable`. It reads the deployed image reference and checks it against the scan evidence. If Friday’s advisory wasn’t in Monday’s database, the team scans Monday’s digest again using fresh data. The result describes the old artifact under the new assessment.

```mermaid
flowchart LR
    A["Deployed digest"] --> B["Fresh assessment"]
    B --> C["Confirmed affected package"]
    C --> D["Rebuilt candidate"]
    D --> E["Scan replacement"]
    E --> F["Roll out new digest"]
    F --> G["Verify old instances gone"]
```
1. **Deployed digest** identifies the content to investigate. Use the release record and the running workload’s image information, not the current value of a mutable tag.
2. **Fresh assessment** rescans the matching platform with current advisory data. The comparison is meaningful because the artifact did not change between scans.
3. **Confirmed affected package** identifies the reported copy and its installed version. That tells the team whether to update the base or a Java dependency.
4. **Rebuilt candidate** contains the chosen fix. It needs its own digest and evidence; approval for the old image does not transfer.
5. **Scan replacement** checks the new artifact and confirms the original finding is resolved or accounted for before applying the rest of the gate.
6. **Roll out new digest** updates the workload using the approved reference rather than retagging the old deployment.
7. **Verify old instances gone** closes the gap between release and remediation. Until the previous instances stop serving traffic, production can still contain the affected version.

For a Java dependency finding, inspect the resolved build before choosing what to update. For example, if a report identifies `jackson-databind`, ask Maven which direct or transitive dependency brings it in. A transitive dependency is one brought in by another dependency rather than declared directly by your application.

```bash
mvn -B dependency:tree \
  -Dincludes=tools.jackson.core:jackson-databind

jar --list --file target/shipping-api.jar
```

The Maven command shows the resolved dependency path and selected version. To explain why Maven selected that version, also check dependency management and any competing versions. The archive listing checks what the build actually packaged. Neither substitutes for the scan of the rebuilt image. If the finding was instead in the operating system packages, start from the runtime base from `JAVA_RUNTIME` and its distribution advisory, not the Maven dependency tree.

For a Docker host, the release job can pass the saved digest directly to Compose. Put the following in `compose.release.yml`. The required variable syntax prevents Compose from silently substituting an empty image reference.

```yaml
services:
  shipping-api:
    image: "${SHIPPING_IMAGE:?Set the approved shipping image reference}"
```

```bash
export SHIPPING_IMAGE="$(cat release-evidence/image-ref.txt)"

docker compose -f compose.release.yml pull shipping-api
docker compose -f compose.release.yml up -d shipping-api

container_id="$(docker compose -f compose.release.yml ps -q shipping-api)"
docker inspect --format '{{.Config.Image}}' "$container_id"
```

`docker inspect` shows the reference the running container was configured with. Compare it with `SHIPPING_IMAGE`, confirm the service is ready, and check every host or replica that serves it. A correct reference on one instance is not proof that the rollout finished. Keep the new evidence with the release record and review the old digest before leaving it available as a rollback option.

**Key points**
- Start incident response with the deployed digest and fresh advisory data.
- Fix the component at its source, then rebuild and scan the replacement.
- Close remediation only after the approved digest is serving and the old instances are gone.
