# Caching Dependencies

On Monday, a pull request changes one line in the checkout service. Its GitHub Actions job spends the first part of the build downloading Spring Boot dependencies, Maven plugins, and test libraries. On Tuesday, another pull request changes a validation message. The job downloads most of the same files again.

Nothing is wrong with Maven. It keeps downloaded files on disk in a directory called the *local repository*. The problem is that each of these jobs runs on a fresh GitHub-hosted *runner*, the machine that executes its commands. Monday’s local repository is gone when Tuesday’s job starts.

The team enables Maven caching in `actions/setup-java`. The next build still downloads what it needs, but the workflow saves the resulting local repository. A later job with the same cache key can restore those files before Maven starts.

Now a developer adds a library to `pom.xml`. The build still works without a cache hit: Maven resolves the new dependency and downloads anything it cannot use locally. The cache changes how much work the job repeats, not what the build is supposed to verify.

**Dependency caching saves downloaded build inputs from one CI job so a later job can restore them without downloading every file again.**

## What to Cache

The checkout service’s build has two kinds of files worth distinguishing. Its *dependencies* are inputs: library JARs, plugin JARs, and the metadata Maven uses to resolve them. Its *build outputs* are results: compiled classes, test reports, and the application JAR. A useful dependency cache contains the first kind. The job should produce the second kind from the checked-out code.

For Maven, the default local repository is `~/.m2/repository`. You will also see workflows cache `~/.m2`, which contains the repository but can also contain `settings.xml`, Maven’s configuration file. That file can reference private repositories and may contain credentials. It is not a dependency. When you manage the cache yourself, use the narrower repository path.

GitHub Actions looks up an archive using a *cache key*, a string that names the kind of files you expect to restore. For a Java service, a useful key distinguishes the operating system, the build tool, and the relevant build configuration. A *fingerprint* is a hash of those configuration files. If a POM changes, the fingerprint changes even when most of the dependencies do not.

```mermaid
flowchart LR
    P["Build configuration"] --> K["Cache key"]
    K --> L["Cache lookup"]
    L -->|Match| R["Restore local repository"]
    L -->|No match| E["No restored files"]
    R --> M["Maven build"]
    E --> M
    M --> O["Fresh build outputs"]
```
1. **Build configuration** describes inputs such as dependency versions, parent POMs, and build plugins. The workflow fingerprints the relevant files and uses that value in the **Cache key**.
2. **Cache key** supplies the name for **Cache lookup**, which checks for a usable archive in the scopes available to the run.
3. If **Cache lookup** finds a match, **Restore local repository** puts the saved files on the runner before Maven executes.
4. If **Cache lookup** finds no match, **No restored files** means the build proceeds without a restored repository. It is not a build error.
5. Both paths lead to **Maven build**. Maven resolves dependencies with the available local files and downloads what it still needs.
6. **Maven build** creates **Fresh build outputs** from the checked-out source. It does not recover the application JAR or reuse test reports from the cache.

Cache the repository with the expectation that it can be deleted at any time. The build must still know which versions to resolve and where to fetch them. Pinning a dependency version belongs in the build configuration; putting a JAR in a cache does not declare a dependency. Likewise, a successful cached build does not prove an empty runner can reach your package repository. That difference matters during outages and when credentials change.

Caching has a cost even on a hit: the runner downloads and extracts an archive. On a miss that is later saved, it also compresses and uploads files. For a tiny service with a fast nearby package mirror, that work can cost more than direct downloads. Measure the whole job before making the cache broader.

**Key points**
- Cache downloaded inputs, not compiled classes or test results.
- A key describes which archived files are likely to be useful together.
- A cache miss must be safe: the job still resolves dependencies and builds.

## Add Caching to a Java Build

For a conventional Maven project, start with the build-tool cache built into `actions/setup-java`. Use it as the sole owner of dependency caching in the job. The example assumes a root `pom.xml` and a checked-in Maven Wrapper, the `mvnw` script and its supporting `.mvn` files. The wrapper selects the Maven distribution; `setup-java` selects the JDK.

Save this as `.github/workflows/java-ci.yml`:

```yaml
name: Java CI

on:
  pull_request:
  push:
    branches:
      - main

permissions:
  contents: read

jobs:
  verify:
    runs-on: ubuntu-latest

    steps:
      - name: Check out source
        uses: actions/checkout@v7

      - name: Set up Java and restore Maven cache
        uses: actions/setup-java@v6
        with:
          distribution: temurin
          java-version: '25'
          cache: maven # Enable setup-java's Maven cache.

      - name: Build and verify
        run: ./mvnw --batch-mode clean verify
```

Use the equivalent command locally to check the build independently of GitHub Actions:

```bash
java -version
./mvnw --version
./mvnw --batch-mode clean verify
```

These commands answer three different questions: which Java executable your shell sees, which Maven and Java the wrapper runs with, and whether the project passes its verification lifecycle. `clean` clears the project’s previous build outputs; it does not delete `~/.m2/repository`. `verify` runs the preceding lifecycle phases and the checks bound to them, so the existence of a cache never replaces the build command.

```mermaid
flowchart TD
    C["Checkout"] --> J["Set up Java"]
    J --> R["Restore Maven cache"]
    R --> V["Run clean verify"]
    V -->|Job succeeds| S["Save if needed"]
    V -->|Job fails| N["No cache save"]
```
1. **Checkout** places the source and `pom.xml` on disk. **Set up Java** can now point the job at JDK 25 and find the build files it needs for the cache fingerprint.
2. **Set up Java** proceeds to **Restore Maven cache** before the shell starts Maven. If the lookup misses, the workflow still proceeds.
3. **Restore Maven cache** gives **Run clean verify** a local repository to use when one was found. Maven resolves the build and runs the configured checks whether or not any files were restored.
4. If the job succeeds, **Save if needed** runs as post-job work. A populated cache can be saved after a miss; an existing exact match is not overwritten.
5. If the job fails, **No cache save** means a newly populated cache is not published by this workflow’s success-only post step. Diagnosis starts with the failing build step, not with the missing save.

The built-in Maven cache fingerprints the build files selected for Maven, including POMs by default. For a repository with separate applications, you can narrow the input with `cache-dependency-path`. Narrow by build boundary, not by whichever POM was last edited. If `services/checkout/pom.xml` inherits from a root POM, include the root POM. If it imports a bill of materials from another POM in the repository, include that file too. A bill of materials is a POM that supplies a coordinated list of dependency versions; changing it can change the resolved dependencies without editing a service module.

A Gradle build can use the same action with the build-tool value `gradle`. Use that instead of the Maven setup for a Gradle project, not in addition to it. Here is the replacement for the last two steps in the example workflow, for a repository with a checked-in Gradle wrapper configured to use Gradle 9.1 or later in the Gradle 9 series:

```yaml
- name: Set up Java and restore Gradle cache
  uses: actions/setup-java@v6
  with:
    distribution: temurin
    java-version: '25'
    cache: gradle # Select Gradle's cache paths and dependency inputs.

- name: Build and check
  run: ./gradlew --no-daemon clean build
```

`actions/setup-java` is a good default when the build uses conventional paths and you do not need custom fallback keys. Choose an explicit `actions/cache` step when you need control over the archive paths, key boundaries, or fallback policy. Do not enable two independent cache mechanisms for the same directory. A second restore can merge files into the first, and two saves can publish overlapping archives. Either way, the logs get harder to interpret.

**Key points**
- Check out the code before an action fingerprints its build files.
- Give one mechanism ownership of each cached directory.
- Run the same verification command on hits and misses.
- Include shared build files when narrowing a multi-module cache fingerprint.

## Under the Hood

Consider a workflow step with `uses: actions/cache@v6`, a `path` of `~/.m2/repository`, and a `key` containing `${{ hashFiles('**/pom.xml') }}`. The cache is not connected to Maven’s resolver. GitHub Actions and Maven share one thing: the directory on the runner. Actions restores and saves that directory; Maven decides which of its files it can use.

There are two different moments to keep straight. During step preparation, the runner evaluates the workflow expression and makes the resulting key available to the action. During execution, the action asks the remote cache service for an archive. The key is not the result of reading Maven’s resolved dependency tree. It is based on file contents, so a POM edit that changes no resolved versions can still cause a miss.

```mermaid
sequenceDiagram
    participant R as Runner
    participant C as Cache action
    participant S as Cache service
    participant M as Maven
    participant P as Package repo
    R->>C: Run restore with evaluated key
    C->>S: Look up key and scope
    alt Match
        S-->>C: Return archive location
        C->>S: Download archive
        C-->>R: Extract repository files
    else No match
        S-->>C: Report no usable entry
        C-->>R: Continue without restore
    end
    R->>M: Run clean verify
    opt Remote files needed
        M->>P: Request artifacts or metadata
        P-->>M: Return requested files
    end
    M-->>R: Return build result
    opt Job is successful when the post hook is reached
        R->>C: Run post-job save handler
        alt Exact primary-key hit
            C-->>R: Skip saving
        else No exact primary-key hit
            C->>S: Attempt to save archive under primary key
        end
    end
```
1. **Runner** evaluates the key after checkout and starts **Cache action** with that string and the configured paths. It waits for the restore step to finish before starting the build.
2. **Cache action** asks **Cache service** for a usable entry. The lookup considers the key, cache version, and permitted branch scopes, so matching key text alone does not guarantee a hit.
3. On **Match**, **Cache service** returns the location of the archive. **Cache action** downloads it and extracts repository files on **Runner**. The download may use storage behind the cache service; the diagram groups that storage with the service.
4. On **No match**, **Cache service** reports that no usable entry exists. **Cache action** finishes without restoring files, allowing **Runner** to proceed.
5. **Runner** launches **Maven** to run `clean verify`. Maven builds its project model from the POMs, determines the dependencies and plugins needed for the build, and checks its local repository as it resolves them.
6. If **Remote files needed** applies, **Maven** requests artifacts or metadata from **Package repo**, which returns the requested files. Maven stores downloaded files in its local repository for reuse.
7. **Maven** returns the build result to **Runner**. The job can still fail on compilation, tests, or another build check even if the cache restored successfully.
8. If the job is successful when the post hook is reached, **Runner** invokes the **Cache action** save handler. The handler skips saving after an exact primary-key hit. Otherwise, it can archive the configured paths as they exist after the build and attempt to publish them under the primary key. A competing save cannot overwrite an entry with the same key, cache version, and scope.

The *cache version* is service metadata tied to the selected paths and compression tooling. It is distinct from the version of the action and from any `v1` prefix you write in a key. Changing the cached paths can make an older archive unusable even if the visible key is unchanged. The service uses this distinction to avoid handing a runner an incompatible archive.

Within a searched scope and cache version, the cache action tries the primary key before falling back to `restore-keys`. A *restore key* is an alternate lookup string used when the primary key does not match. The lookup checks restore keys in order, so list more specific fallbacks first. For each restore key, an exact match takes precedence; if only partial prefix matches exist, the most recently created eligible match wins. If there is no usable entry in the current branch scope, lookup can also search eligible default-branch caches. This is not a global search across all branches.

An exact match and a fallback serve different purposes. An exact match means the archive was saved under the requested primary key. A fallback provides some useful files but may omit the library you just added. With a fallback restore, a successful build can save a new archive under the primary key. With an exact match, the original archive stays unchanged, even if Maven downloads additional files. For example, if two jobs run different Maven profiles with different dependency sets, the second job can fill holes locally on every run while the shared exact-match archive remains unchanged.

At runtime, the runner executes the restore action and the Maven shell command as separate steps. The build does not call a GitHub cache API when it opens a JAR. The restore has already completed, and Maven reads its local repository on the runner’s filesystem. Separate hosted jobs have separate filesystems. They can read the same saved archive, but neither job sees files the other job is currently downloading. The cache save happens after normal steps, so jobs that start together can all miss before any of them publishes an entry.

### See It Yourself

After putting the explicit workflow from the final section on the default branch, trigger it twice without changing any POM. If you want a clean demonstration, change the key namespace once before the first run, then keep it fixed. In the first run, inspect the restore step and the post-job save. In the second, inspect the restore result and compare the Maven download messages. Then change a POM and watch the difference between the newly requested primary key and the older key actually restored.

The explicit workflow reports the cache step’s output without using it to decide whether to run tests. `true` means an exact primary-key hit. A fallback gives `false`; a total miss can leave the output empty. Use the restore log to distinguish a fallback from a miss rather than treating every non-`true` value as “nothing was restored.”

To see what Maven does independently of Actions, point it at a fresh local repository:

```bash
cold_repo=$(mktemp -d)
printf 'Using empty Maven repository: %s\n' "$cold_repo"

./mvnw --batch-mode "-Dmaven.repo.local=$cold_repo" clean verify
./mvnw --batch-mode "-Dmaven.repo.local=$cold_repo" clean verify
```

The first invocation starts without the project’s cached Maven artifacts. The second uses the files the first left in that directory. Maven may still contact remote repositories for metadata or updates under its repository policies. This experiment isolates the value of the local repository; it does not measure the cost of downloading a GitHub Actions archive.

**Key points**
- Restoration happens before Maven starts; saving happens after the build.
- A usable cache entry depends on its key, cache version, and accessible scope.
- A fallback seeds the local repository without claiming an exact match.
- An exact-match archive is not updated in place.

## Design for Production Load

A key that is too specific causes churn. A key that is too broad can preserve an incomplete repository indefinitely. The goal is not to make every run report a hit. It is to make the archive reusable often enough to save time without shifting the cost to extraction, upload, or storage.

This key looks unique for the right reason until you inspect what it fingerprints:

```yaml
key: maven-${{ runner.os }}-${{ github.sha }} # Wrong: names a commit, not dependency inputs.
```

`github.sha` is a commit identifier supplied by the workflow event. A new commit generally changes it even when the commit only edits a Java method. With no fallback, that creates a cold cache. With a broad fallback, the job can still restore older files, but it can also upload another archive for each distinct commit key. Both patterns create work that a stable dependency key avoids.

Use a namespace and a fingerprint of the relevant build files instead. The prefix includes a separator before the hash, so the fallback stays inside the intended cache family:

```yaml
key: maven-v1-${{ runner.os }}-${{ runner.arch }}-${{ hashFiles('**/pom.xml') }}
restore-keys: |
  maven-v1-${{ runner.os }}-${{ runner.arch }}-
```

Here `maven-v1` names the archive layout and policy. Bump it deliberately when you need to stop restoring an older family. `runner.os` and `runner.arch` separate operating systems and processor architectures. Much of a Maven repository consists of portable Java files, but dependencies can also have platform-specific variants. In a single-platform workflow the dimensions stay constant. In a multi-platform workflow they keep the fallback from crossing a boundary you chose to preserve.

The hash is only as good as its input. The sample assumes POMs contain the configuration changes you want to invalidate on. If `.mvn/maven.config` selects different profiles or another checked-in file controls resolution, include that file where relevant. A *profile* is a named set of Maven configuration that can change the active dependencies or plugins. When two job types consistently activate different profiles, put that stable distinction in the key, or accept that each may repeatedly download files the other job’s archive lacks. Do not add the JDK version just because the job uses Java. Add it when different JDKs activate different build inputs or when there is another concrete reason to separate the archives.

```mermaid
flowchart TD
    A["Observe cache behavior"] --> B["Repeated downloads"]
    A --> C["Slow archive handling"]
    A --> D["Private files in paths"]
    B --> E["Check key and restore scope"]
    C --> F["Narrow paths or disable cache"]
    D --> G["Exclude sensitive content"]
    E --> H["Compare full job time"]
    F --> H
    G --> H
```
1. Start with **Observe cache behavior**. Compare restore, build, and save durations and read which key was requested and which one was restored.
2. If you see **Repeated downloads**, **Check key and restore scope**. Look for per-commit keys, branch visibility limits, missing build inputs, and exact hits on archives populated by a different kind of job.
3. If you see **Slow archive handling**, **Narrow paths or disable cache**. Remove paths that do not affect dependency resolution, or compare against direct downloads if the archive itself is more expensive to transfer.
4. If there are **Private files in paths**, **Exclude sensitive content**. Check both configuration files and downloaded artifacts; a repository of private binaries can be sensitive even after credential files are removed.
5. After changing the key policy, path list, or trust boundary, **Compare full job time**. A faster Maven step is not an improvement if restore and upload add even more time to the job.

At higher job volume, a cold cache can produce a burst of equivalent package requests. Suppose many pull requests start after a dependency upgrade. Several runners can miss the new key, restore the same older archive, and each ask the package repository for the same new library. The first save does not undo the downloads already in flight. If these bursts overload the package repository, consider an approved shared package mirror or reduce avoidable workflow concurrency. A GitHub Actions cache helps later jobs; it does not coordinate simultaneous Maven processes.

Storage limits and eviction make overly broad caching self-defeating. A long-lived fallback can collect artifacts from dependency versions and profiles that the current service never uses. If that archive becomes expensive, a new cache namespace can start the family clean without changing the build. Compare the cold, fallback, and exact-hit cases before concluding that the reset helped.

Treat readable caches as a disclosure boundary. Runs triggered by `pull_request` can restore eligible base-branch caches, but caches they create are scoped to the pull request's merge ref and do not warm `main`. That merge-ref restriction does not apply to `pull_request_target`. Do not put tokens, credential-bearing settings, or private artifacts in an archive accessible to a run that should not read them. If the path cannot be made safe, disable caching for that workflow rather than relying on a key prefix as access control.

**Key points**
- Fingerprint dependency inputs, not commits or timestamps.
- Tailor keys to real differences in build inputs and cache compatibility.
- Cold jobs can all miss together and put load on the package repository.
- Measure restore, build, and save together; keep sensitive files out of readable caches.

## What Dependency Caching Is NOT

The easiest way to misuse caching is to give it responsibility for something it cannot guarantee. A dependency archive is disposable, may not exist when asked for, and is not proof that the current source has passed verification.

```mermaid
flowchart TD
    Q["What do you need?"] --> D["Reuse downloaded files"]
    Q --> J["Hand off a built JAR"]
    Q --> T["Prove current code passes"]
    Q --> R["Resolve without the network"]
    D --> C["Dependency cache"]
    J --> A["Workflow artifact"]
    T --> V["Run verification"]
    R --> P["Provision external inputs locally"]
```
1. **What do you need?** separates four goals that can look similar because all of them involve files from a build.
2. For **Reuse downloaded files**, choose **Dependency cache**. A later run can restore those files if an eligible archive exists.
3. For **Hand off a built JAR**, choose **Workflow artifact**. An artifact is an output uploaded from a particular run so it can be inspected or consumed later.
4. For **Prove current code passes**, **Run verification** on the checked-out code. A dependency cache says nothing about whether that source compiles or its tests pass.
5. For **Resolve without the network**, **Provision external inputs locally**. Maven needs local access to the external dependencies, plugins, and metadata it must resolve. It can still build artifacts from reactor modules in the same invocation. A normal cache hit does not establish that the external inputs are complete.

### Not an Artifact Store

Do not cache `target/checkout-service.jar` so a later job can deploy “the latest” copy. Cache lookup is designed to find reusable inputs, including older inputs on a fallback. A deployment needs the specific file produced and verified by the intended run. Use an artifact handoff for that. Do not add `target/` to a dependency cache to make it double as a handoff mechanism.

### Not Permission to Skip the Build

This is the wrong place to use a cache-hit output:

```yaml
- name: Verify only on a cache miss
  if: ${{ steps.maven_cache.outputs.cache-hit != 'true' }} # Wrong: a hit skips verification.
  run: ./mvnw --batch-mode clean verify
```

A change to `src/main/java` usually leaves the POM fingerprint unchanged. With that condition, precisely the kind of code-only change CI needs to check can pass the job without running the build. Make verification unconditional with respect to the cache result:

```yaml
- name: Build and verify
  run: ./mvnw --batch-mode clean verify # Run on exact hits, fallbacks, and misses.
```

### Not Offline Mode

Maven’s `--offline` flag tells Maven not to use remote repositories. It is useful for checking whether the local repository is sufficient for a particular build. It is not a sensible default for hosted CI populated by a best-effort cache. A key can match after another job fills only part of the repository your job needs, and a miss produces no archive at all.

If you want to check Maven’s local inputs, run its offline mode after a successful online build with the same configuration and local repository:

```bash
./mvnw --batch-mode clean verify
./mvnw --batch-mode --offline clean verify
```

This checks dependency resolution for that build, not total network isolation. The wrapper may need its own Maven distribution before Maven starts, and application tests or plugin code may make network calls of their own. Keep normal CI online unless you provision and enforce the offline environment separately.

**Key points**
- Use artifacts to hand off outputs from a specific run.
- Never skip verification because a dependency key matched.
- A cache hit is not proof that the build can run offline.

## Putting It All Together

Start with `cache: maven` for the checkout service. Replace it with an explicit cache when you need to control the archived paths, define a custom key, or configure fallbacks. The built-in key already separates caches by operating system and architecture. The following is a complete replacement workflow, not a second cache step to add to the first one. It assumes Maven’s default local repository and a build whose relevant version declarations are in POMs.

```yaml
name: Java CI

on:
  pull_request:
  push:
    branches:
      - main

permissions:
  contents: read

jobs:
  verify:
    runs-on: ubuntu-latest

    steps:
      - name: Check out source
        uses: actions/checkout@v7

      - name: Set up Java
        uses: actions/setup-java@v6
        with:
          distribution: temurin
          java-version: '25'

      - name: Restore Maven dependencies
        id: maven_cache
        uses: actions/cache@v6
        with:
          path: ~/.m2/repository # Exclude settings and other Maven configuration.
          key: maven-v1-${{ runner.os }}-${{ runner.arch }}-${{ hashFiles('**/pom.xml') }}
          restore-keys: |
            maven-v1-${{ runner.os }}-${{ runner.arch }}-

      - name: Report the cache lookup
        env:
          MAVEN_CACHE_HIT: ${{ steps.maven_cache.outputs.cache-hit }}
        run: |
          printf 'Maven exact cache hit: %s\n' "${MAVEN_CACHE_HIT:-unset}"

      - name: Build and verify
        run: ./mvnw --batch-mode clean verify
```

On the first successful run for a key, Maven downloads the files it needs and the cache action can save them. On a Java-only edit, the POM fingerprint stays the same, so an accessible exact cache can restore those files. On an updated POM, a compatible older archive can seed the build, and a successful job can save the resulting repository under the new key. On every path, the checked-out code runs through the same build.

```mermaid
flowchart LR
    A["Check out service"] --> K["Fingerprint POMs"]
    K --> R["Restore exact or fallback"]
    R --> V["Verify current source"]
    V -->|Success| S["Keep or save cache"]
    V -->|Failure| F["Report build failure"]
```
1. **Check out service** places the checkout service’s current source and build files on the runner. **Fingerprint POMs** uses those files to construct the primary cache key.
2. **Fingerprint POMs** supplies the key for **Restore exact or fallback**. The job tries an exact match, accepts an eligible fallback when available, and proceeds even if neither exists.
3. **Restore exact or fallback** leaves whatever dependency files it could recover for **Verify current source**. Maven downloads any additional files it needs and performs the configured build checks.
4. On success, **Keep or save cache** means an exact hit is kept as-is. A successful run without an exact hit can publish an archive under its new primary key.
5. On failure, **Report build failure** preserves the job’s failed result. A restored cache neither overrides that result nor triggers a save of the failed run’s local repository.

If the build passes only on warm runners, use an empty Maven repository to reproduce the cold path. Check whether a needed dependency or plugin is declared and available from the configured repositories. Do not fix a failure to resolve an input by making the cached copy harder to evict. Make the build reproducible without the archive, then use caching to make that build cheaper.

**Key points**
- Prefer the built-in cache until you need explicit paths or fallback keys.
- Make cache results visible in logs without turning them into build gates.
- Validate both the warm and cold paths before calling the workflow reliable.
