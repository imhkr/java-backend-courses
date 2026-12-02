# Profiles, Properties and Reproducible Builds

On Monday, you build the `parcel-api` release on your laptop. An operations engineer builds the same Git commit in continuous integration (CI), the service that runs the team’s automated builds. Both Java archives, or JARs, start correctly. Their SHA-256 checksums, the digital fingerprints of their bytes, disagree.

You compare the build logs. Your laptop activates a setting that skips tests. CI runs them. Neither build records when it ran in application code, but the JAR packager writes file modification times into the archive. Even after you align the test settings, the two builds can still produce different bytes.

The team separates three concerns. The project’s `pom.xml`, called the Project Object Model or POM, declares how Maven builds the application. An optional build mode adds expensive checks without changing the application. A runtime setting gives each deployment its own warehouse URL without requiring another JAR.

Now CI builds and checks the release, a second build compares its bytes, and deployment promotes the original JAR from staging to production. If the comparison fails, you investigate the difference instead of calling two files equivalent because they came from the same commit.

**A reproducible build is one that produces byte-for-byte identical specified artifacts when run independently with the same source and declared build inputs.**

## Decide What Can Change

A Maven **property** is a named value, such as `maven.compiler.release`; a POM can read it using `${name}`. A Maven **profile** is a named set of build-model changes. When active, it can contribute properties, plugins, dependencies, and other supported elements to the project model. A property supplies a value; a profile changes which declarations participate in the build.

Before adding either, ask what must change. If CI needs an extra check, change the Maven build. If staging needs a different warehouse URL, change the application’s runtime configuration. If every release needs the same Java target, put that value in the ordinary POM rather than hiding it in a profile.

```mermaid
flowchart TD
    A["What needs to change?"] --> B["Java target"]
    A --> C["Checks before release"]
    A --> D["Warehouse URL"]
    B --> E["POM property"]
    C --> F["Explicit Maven profile"]
    D --> G["Runtime environment variable"]
```
1. Start at **What needs to change?** and decide whether the change belongs to building, checking, or running the application.
2. For **Java target**, use a **POM property** so the normal build and release build target the same Java version.
3. For **Checks before release**, use an **Explicit Maven profile** if the check is too expensive for every local build. CI selects it by name.
4. For **Warehouse URL**, use a **Runtime environment variable** so deployments can point the same JAR at different services.

A Maven **user property** is a value supplied to Maven with an option such as `-Dproject.build.outputTimestamp=...`. It belongs to that invocation; it does not rewrite the POM. A runtime environment variable belongs to the process you launch. Maven can also read environment variables, but doing so to choose what goes into a release JAR turns the environment into a build input.

The application below reads its destination only when it runs. It prints the URL rather than opening a network connection, so you can verify that one JAR behaves differently in two environments without involving a remote service.

`src/main/java/com/example/parcel/ParcelApplication.java`:

```java
package com.example.parcel;

import java.net.URI;

public final class ParcelApplication {

    private ParcelApplication() {
    }

    public static void main(String[] args) {
        String warehouseUrl = System.getenv("WAREHOUSE_URL");

        if (warehouseUrl == null || warehouseUrl.isBlank()) {
            throw new IllegalStateException("WAREHOUSE_URL is required");
        }

        URI warehouse = URI.create(warehouseUrl);
        if (!"https".equals(warehouse.getScheme()) || warehouse.getHost() == null) {
            throw new IllegalArgumentException("WAREHOUSE_URL must be an HTTPS URL");
        }

        System.out.println("Warehouse host: " + warehouse.getHost());
    }
}
```

This example uses plain Java so the packaging behavior is easy to see. The same boundary applies to a Spring Boot service: an application setting in `application.yml` can refer to a runtime environment variable. That is different from asking Maven to replace a value in the file before packaging it.

**Key points**
- Use a property for a build value and a profile for a named change to the build.
- Give staging and production different runtime settings, not different release JARs.
- Treat any value read during packaging as a build input, even if it comes from the environment.

## Build One JAR With Two Verification Modes

Put the default build in `pom.xml`. The example pins the plugins it uses to compile, test, package, clean, and enforce prerequisites. A Maven **plugin** supplies build tasks called **goals**. A **phase** is an ordered point in the build, such as `validate`, `package`, or `verify`. When you request `verify`, Maven runs the earlier phases of that lifecycle too.

The `release-checks` profile adds a check at `validate`: Maven must satisfy `[3.9.11,3.10)`, and the Java runtime running Maven must satisfy `[25,26)`. Among final Maven releases, the Maven range admits 3.9.11 and later 3.9 patches; the range alone does not exclude prereleases that sort within it. The range `[25,26)` includes 25 and excludes 26. These ranges enforce a compatibility policy; they do not install or pin an exact Maven or JDK build.

```mermaid
flowchart LR
    A["Base POM"] --> B["Compile and test"]
    C["Release-checks profile"] --> D["Validate build tools"]
    D --> B
    B --> E["Package JAR"]
    E --> F["Verify"]
```
1. The **Base POM** supplies the configuration for **Compile and test** in both build modes.
2. Selecting the **Release-checks profile** adds **Validate build tools**. That check runs before compilation and stops the release build if its prerequisites are not met.
3. **Compile and test** runs before **Package JAR**, so a failure in a configured test prevents packaging in that invocation.
4. **Package JAR** produces the archive. **Verify** is a later phase where additional checks can inspect the result if you bind goals there.

`pom.xml`:

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd">
    <modelVersion>4.0.0</modelVersion>

    <groupId>com.example</groupId>
    <artifactId>parcel-api</artifactId>
    <version>1.0.0</version>

    <properties>
        <maven.compiler.release>25</maven.compiler.release>
        <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
        <!-- A fixed archive entry timestamp, not the current build time. -->
        <project.build.outputTimestamp>2026-11-30T00:00:00Z</project.build.outputTimestamp>
    </properties>

    <build>
        <plugins>
            <plugin>
                <groupId>org.apache.maven.plugins</groupId>
                <artifactId>maven-clean-plugin</artifactId>
                <version>3.5.0</version>
            </plugin>
            <plugin>
                <groupId>org.apache.maven.plugins</groupId>
                <artifactId>maven-resources-plugin</artifactId>
                <version>3.3.1</version>
            </plugin>
            <plugin>
                <groupId>org.apache.maven.plugins</groupId>
                <artifactId>maven-compiler-plugin</artifactId>
                <version>3.14.1</version>
            </plugin>
            <plugin>
                <groupId>org.apache.maven.plugins</groupId>
                <artifactId>maven-surefire-plugin</artifactId>
                <version>3.5.4</version>
            </plugin>
            <plugin>
                <groupId>org.apache.maven.plugins</groupId>
                <artifactId>maven-jar-plugin</artifactId>
                <version>3.4.2</version>
                <configuration>
                    <archive>
                        <manifest>
                            <mainClass>com.example.parcel.ParcelApplication</mainClass>
                        </manifest>
                    </archive>
                </configuration>
            </plugin>
        </plugins>
    </build>

    <profiles>
        <profile>
            <id>release-checks</id>
            <build>
                <plugins>
                    <plugin>
                        <groupId>org.apache.maven.plugins</groupId>
                        <artifactId>maven-enforcer-plugin</artifactId>
                        <version>3.6.2</version>
                        <executions>
                            <execution>
                                <id>check-release-tools</id>
                                <phase>validate</phase>
                                <goals>
                                    <goal>enforce</goal>
                                </goals>
                                <configuration>
                                    <rules>
                                        <requireMavenVersion>
                                            <version>[3.9.11,3.10)</version>
                                        </requireMavenVersion>
                                        <requireJavaVersion>
                                            <version>[25,26)</version>
                                        </requireJavaVersion>
                                    </rules>
                                </configuration>
                            </execution>
                        </executions>
                    </plugin>
                </plugins>
            </build>
        </profile>
    </profiles>
</project>
```

Run the following from the project root with Maven 3.9.11 and Java 25. The Maven log shows the versions with `mvn --version`; record the exact JDK distribution and patch version in the release environment rather than relying on the Java major version alone.

```bash
mvn --version
mvn -B clean verify
mvn -B -Prelease-checks clean verify
```

The archive is `target/parcel-api-1.0.0.jar` in both cases. The verification profile adds a failure condition, not an application dependency or an extra resource. This example has no test sources; a successful `verify` here does not prove any application tests ran. In a real service, keep fast tests in the default build and add only the checks that justify a separate mode.

```bash
WAREHOUSE_URL=https://staging-warehouse.example.com \
  java -jar target/parcel-api-1.0.0.jar
WAREHOUSE_URL=https://warehouse.example.com \
  java -jar target/parcel-api-1.0.0.jar
```

The first run prints `Warehouse host: staging-warehouse.example.com`; the second prints `Warehouse host: warehouse.example.com`. Neither modifies the JAR. The JAR’s manifest, a metadata file inside the archive, names the main class so `java -jar` knows where to start.

**Key points**
- Make the base POM sufficient to compile, test, and package the normal artifact.
- Select additional release checks explicitly with `-Prelease-checks`.
- A tool version range rejects unsupported versions; a pinned build environment selects the exact versions.

## Under the Hood

When you run `mvn -B -Prelease-checks clean verify`, Maven first constructs a project model, then uses that model to plan and execute build tasks. The **effective POM** is the resulting project model after Maven has applied active profiles, inheritance, interpolation, and other model-building rules. A goal that runs later cannot go back and activate a profile for the already-built model.

```mermaid
sequenceDiagram
    participant CLI as CLI
    participant Model as Model
    participant Plan as Plan
    participant Jar as Jar
    participant Disk as Disk
    CLI->>Model: Read POM and profile selection
    Model->>Model: Merge and interpolate
    Model-->>CLI: Return effective model
    CLI->>Plan: Request clean and verify
    Plan->>Plan: Run earlier phases
    Plan->>Jar: Execute jar goal
    Jar->>Disk: Write compiled files as JAR
    Disk-->>Jar: Complete archive write
    Jar-->>Plan: Finish package goal
    Plan-->>CLI: Finish verify
```
1. **CLI** passes the POM and the explicit `release-checks` selection to **Model**, along with build inputs such as user properties and applicable settings.
2. **Model** selects and merges the profile contributions, assembles inheritance, and replaces property expressions where interpolation applies. It returns the **effective model** to **CLI**.
3. **CLI** asks **Plan** for `clean` and `verify`. These belong to different lifecycles: the clean lifecycle removes prior outputs, and the default lifecycle builds the project through `verify`.
4. **Plan** runs the relevant earlier phases. In this project, it checks the build tools at `validate`, processes resources, compiles Java, and reaches the test phase before packaging.
5. **Plan** executes the `jar` goal at `package`. **Jar** takes compiled classes, processed resources, and archive metadata and writes the JAR to **Disk**.
6. **Disk** completes the archive write, and **Jar** returns to **Plan**. **Plan** finishes the phases through `verify` and returns control to **CLI**. This POM has no goal bound specifically to `verify`.

In Maven 3.9, `org.apache.maven.cli.MavenCli` turns command-line options into an execution request. The explicit profile ID and user properties are separate inputs: `-Prelease-checks` selects a profile; `-Dname=value` supplies a property, which may also satisfy a profile’s property activation rule. Maven also reads applicable settings, which can add profile inputs and influence repository access. That is why identical shell commands on two machines need not imply identical inputs.

`org.apache.maven.model.building.DefaultModelBuilder` builds the model. The in-memory POM model, `org.apache.maven.model.Model`, holds structures including a list of profiles and a set of project properties represented by `java.util.Properties`. Maven selects active profiles while it builds each model and injects their contributions. It then assembles inheritance from parent models and interpolates expressions in the resulting project model. Profiles themselves are not inherited as selectable definitions from a parent POM; the effects of profiles active in the parent model are inherited where the affected elements are inheritable.

The order matters for activation. A `<properties>` entry in the same POM is not a substitute for `-D` in a profile’s property activation rule. Maven decides which profiles are active before normal POM property interpolation. For example, `<activation><property><name>releaseChecks</name><value>true</value></property></activation>` can test a user property supplied as `-DreleaseChecks=true`. Putting `<releaseChecks>true</releaseChecks>` in the same POM does not produce the same result. This lesson uses an explicit profile ID so the build command states its intent directly.

For an ordinary `${name}` expression in the Maven 3.9 project model, a command-line user property can override the project property of the same name. That does not mean `-D` overrides every plugin setting. A plugin goal has its own parameter declarations, and an explicitly configured literal is not the same as a parameter value wired to a property expression. If a team intends a value to be overridable, make that connection clear in the POM and check the value the goal actually receives.

Maven represents a scheduled plugin goal as a `MojoExecution`; a **Mojo** is Maven’s term for the implementation of a plugin goal. The execution plan ties each goal to its plugin version and configuration. The plan schedules Enforcer before the compiler in this example: packaging work has no value once the release environment fails its prerequisites. Running `mvn jar:jar` directly is different. It requests just a goal, not the preceding lifecycle phases, so it is not a substitute for the release command.

At packaging time, the JAR Plugin packages the contents of `target/classes` and adds archive metadata. A JAR uses the ZIP format, which stores metadata such as a timestamp for each entry. The plugin accepts the `project.build.outputTimestamp` property for reproducible archive timestamps. That setting stabilizes archive metadata handled by the plugin; it does not rewrite the bytes of a generated resource that already contains the current time. The same applies to a different class file produced by a different compiler.

The example does not request Maven’s parallel module build with `-T`. The project’s goal executions proceed in lifecycle order on the build thread. That statement does not extend to every operation a plugin performs: a plugin can start its own workers or fork another JVM. In production, a generator that emits data in worker-completion order can vary its output even if Maven invokes the generator at the same phase every time. The correction belongs in the generator: collect the results and write them in a stable order.

### See It Yourself

Run the Help Plugin’s `active-profiles` goal to see what Maven selected. Then use `effective-pom` to inspect the model with the profile enabled. Write the model outside `target` if you plan to run `clean` before inspecting it. On shared CI systems, review debug logs and effective-model output before publishing them because build configuration can expose sensitive values.

```bash
mvn -B help:active-profiles
mvn -B -Prelease-checks help:active-profiles
mvn -B -Prelease-checks help:effective-pom -Doutput=effective-release.xml
mvn -B -X -Prelease-checks clean verify
jar --list --verbose --file target/parcel-api-1.0.0.jar
```

Compare the active-profile lists. In `effective-release.xml`, look for the Enforcer execution in the effective build’s plugin list and the value of `project.build.outputTimestamp`. In the debug run, inspect the configured `jar` goal to confirm it receives that timestamp. The `jar` listing shows archive entry names and times; use a byte comparison, not the displayed times, to decide whether two archives actually match.

**Key points**
- Maven activates profiles while building the model, before it executes any lifecycle goal.
- Use `help:active-profiles` for selection and `help:effective-pom` for the resulting model.
- The timestamp property controls archive metadata supported by the packager, not arbitrary generated content.

## Keep Release Inputs Stable

The hardest inputs to pin are the ones no one remembers choosing. A developer can get a dependency from a warm local repository while a fresh CI runner resolves it from a remote repository. The **local repository** stores artifacts that Maven downloaded or installed locally. A **snapshot** version can change without changing its declared version string, so two builds can use different bytes while both logs refer to the same snapshot.

```mermaid
flowchart TD
    A["Release build"] --> B["Moving inputs"]
    A --> C["Declared stable inputs"]
    B --> D["Same source, different bytes"]
    C --> E["Independent rebuild"]
    E --> F["Matching bytes"]
    E --> G["Mismatch to investigate"]
```
1. A **Release build** can consume either **Moving inputs** or **Declared stable inputs**. The difference is whether you can recover the exact inputs later.
2. **Moving inputs**, such as a changing snapshot or an unrecorded generator version, can produce **Same source, different bytes**.
3. **Declared stable inputs** make an **Independent rebuild** meaningful. A second runner can obtain the intended inputs rather than reusing the first runner’s output.
4. **Matching bytes** show that the specified artifacts agree in this comparison. A **Mismatch to investigate** means an input still differs or an output step is not deterministic.

For a release, avoid snapshots and dependency version ranges. Pin the versions of parent POMs and any imported dependency-management POMs. A dependency-management POM, often called a BOM, provides version choices for a group of dependencies. Pinning one reduces drift, but it does not make a repository trustworthy. Use a repository policy that prevents redeploying different bytes under an existing release version, including for internal libraries and plugins.

Maven settings can define a **mirror**, a repository endpoint that Maven uses in place of matching repository declarations. If two CI runners use different mirror policies, they can resolve different content or fail in different ways. Keep the intended repository policy under review and provide credentials separately. A shared Maven cache can save downloads, but it should not be the only place that contains inputs needed to rebuild a release.

The archive timestamp is another easy mistake. This command makes the build clock part of the JAR even though the POM declares a fixed value:

```bash
# Wrong: this override changes the archive timestamp as the clock advances.
mvn -B -Prelease-checks clean verify \
  "-Dproject.build.outputTimestamp=$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
```

Use the fixed POM timestamp, or derive one from a stable source such as the exact Git commit being built. Pick one policy and use it consistently. This variant uses the commit’s stored committer timestamp in seconds since the Unix epoch, a form the JAR Plugin accepts:

```bash
# Right when the release policy uses the source commit's timestamp.
mvn -B -Prelease-checks clean verify \
  "-Dproject.build.outputTimestamp=$(git show -s --format=%ct HEAD)"
```

A commit-derived time is repeatable for the same commit, not for two different commits with identical file content. If you rebuild a release after rebasing or recreating a commit, do not assume that its timestamp stayed the same. If you choose the fixed POM timestamp instead, omit the override everywhere, including on the independent runner.

Also inspect generators and resource processing. Build-time **resource filtering** replaces placeholders as Maven copies files into the build output. Filtering a runtime configuration file with a machine-specific URL makes that URL part of the artifact. Likewise, a generator that writes an absolute checkout path, reads an implicit locale, or emits unordered data can make a fixed archive timestamp irrelevant. Remove the variable data from the artifact when possible; when the data is required, declare it as an input and give it a stable representation.

Under load, clean rebuilds can expose repository bottlenecks that cached builds hide. Many fresh runners fetching the same plugins and dependencies can contend for bandwidth or hit repository limits. Use an approved internal repository cache or mirror and keep cold-cache checks deliberate. A timeout fetching an input and a JAR mismatch are different failures: investigate availability for the first and byte variation for the second. Do not disable the comparison to make repository incidents look like successful releases.

**Key points**
- Pin release dependencies, parent POMs, and plugins, and resolve them through a consistent repository policy.
- Use a fixed or commit-derived archive timestamp, never the build clock.
- Stabilize generated file contents as well as archive metadata.
- Treat the cache as an optimization, not as the definition of what the release contains.

## What Maven Profiles Are NOT

Three shortcuts tend to look reasonable when a pipeline has only one runner. Each hides a different input that becomes visible when someone rebuilds the release on another machine.

```mermaid
flowchart LR
    A["Profile request"] --> B["Change deployment destination"]
    A --> C["Select build tools"]
    A --> D["Prove artifact equality"]
    B --> E["Runtime configuration"]
    C --> F["Pinned build environment"]
    D --> G["Independent byte comparison"]
```
1. Start with the **Profile request**, then ask what outcome the caller actually needs.
2. To **Change deployment destination**, use **Runtime configuration**. The same JAR must be able to start with either URL.
3. To **Select build tools**, use a **Pinned build environment**. A Maven profile can check the tools that are present, but it does not select the Maven executable that already started.
4. To **Prove artifact equality**, use an **Independent byte comparison**. A profile name tells you what build changes were requested, not what bytes came out.

### Not a Deployment Environment

Do not build one release with `-Pstaging` and another with `-Pproduction` just to change a URL. If a profile filters a different URL into the archive, the production JAR is no longer the one tested in staging. Set `WAREHOUSE_URL` in each deployment and promote the original JAR. Never put a deployment credential in a POM property or a filtered resource.

### Not a Tool Installer

JDK-based activation checks the JDK running Maven. The compiler release setting specifies the target Java release; it does not download Java 25 or guarantee that every runner uses the same Java 25 patch. Pin Maven and the JDK in the build environment. Keep the Enforcer rule as a check that fails early if someone invokes the release build with the wrong prerequisites.

### Not Evidence That Tests Ran

A profile named `release-checks` cannot protect the pipeline from an invocation that explicitly skips tests. A successful `verify` means the requested lifecycle completed with the given configuration. It is not a statement about checks that were disabled or tests that did not exist.

```bash
# Wrong for a release gate: this skips test execution.
mvn -B -Prelease-checks -DskipTests=true clean verify

# Right: run the checks configured by the POM.
mvn -B -Prelease-checks clean verify
```

For a service with tests, make CI run the reviewed release command and check that the expected tests executed. A test report answers whether tests ran and passed. A byte comparison answers whether the artifact was reproduced. Neither replaces the other.

**Key points**
- A Maven profile is not a staging or production configuration mechanism.
- Version validation is not version installation or exact tool selection.
- A green build and a matching rebuild answer different release questions.

## Putting It All Together

Define the comparison before automating it. Here the specified artifact is `parcel-api-1.0.0.jar`. A production release may also distribute a POM, source JAR, or other files. Decide which files must reproduce and compare each one. A match for the main JAR is not a claim about every file in `target`.

```mermaid
flowchart LR
    A["Recorded release inputs"] --> B["Release build"]
    A --> C["Independent rebuild"]
    B --> D["Compare JARs"]
    C --> D
    D -->|match| E["Promote original JAR"]
    D -->|mismatch| F["Stop and inspect"]
```
1. **Recorded release inputs** identify the commit, exact build tools, repository policy, and Maven invocation for both builds.
2. **Release build** runs verification and produces the candidate JAR. **Independent rebuild** starts from a separate clean workspace and produces another copy without using the candidate as a build input.
3. **Compare JARs** reads both files byte for byte. It does not infer equality from matching names or successful tests.
4. On a match, **Promote original JAR** preserves the tested release candidate. On a mismatch, **Stop and inspect** preserves both copies for diagnosis and prevents promotion.

You can start on one machine. This script builds the committed source in two detached Git worktrees, which are separate working directories at the same commit. It gives each build a separate Maven local repository. Commit the project files before running it: uncommitted edits are intentionally not in either worktree. Run it with the selected Maven and JDK already on your path.

```bash
#!/usr/bin/env bash
set -euo pipefail

release_commit="$(git rev-parse HEAD)"
scratch_dir="$(mktemp -d)"
release_tree="$scratch_dir/release"
rebuild_tree="$scratch_dir/rebuild"

git worktree add --detach "$release_tree" "$release_commit"
git worktree add --detach "$rebuild_tree" "$release_commit"

(
  cd "$release_tree"
  mvn -B -Prelease-checks "-Dmaven.repo.local=$scratch_dir/release-repo" clean verify
)
(
  cd "$rebuild_tree"
  mvn -B -Prelease-checks "-Dmaven.repo.local=$scratch_dir/rebuild-repo" clean verify
)

# Leave both worktrees in place on failure so the archives can be inspected.
printf 'Build worktrees: %s\n' "$scratch_dir"
cmp "$release_tree/target/parcel-api-1.0.0.jar" \
    "$rebuild_tree/target/parcel-api-1.0.0.jar"

# The build output in target/ is untracked, so these scratch worktrees need --force.
git worktree remove --force "$release_tree"
git worktree remove --force "$rebuild_tree"
rm -rf -- "$scratch_dir"
```

`cmp` exits successfully if the files are identical. The script stops on a mismatch and leaves the working directories in place. This is a useful first check for checkout-path leaks and differences caused by local repository state. It does not test differences between machines: both invocations still share the host, installed tools, and user-level Maven settings. For the release gate, run the second build on a separate CI runner with the same declared toolchain and repository policy.

When files differ, compare the archive entry lists first. Missing entries point toward a profile, resource, or generation difference. If the entry lists match, compare the extracted files. If they match too, inspect the archive metadata and compression inputs. Record what differed and fix the build step that introduced it; changing the checksum you expect only hides the symptom.

Once the comparison passes, preserve the original JAR and its checksum. Deploy that file to staging and then production. Change `WAREHOUSE_URL` at launch, not at packaging time. The result is a release you can verify and promote without guessing whether production received the same bytes you tested.

**Key points**
- Define which artifacts must match and record the inputs needed to rebuild them.
- Rebuild in a separate workspace, then verify on a separate runner for the release gate.
- Compare bytes before promotion, and deploy the original tested JAR unchanged.
