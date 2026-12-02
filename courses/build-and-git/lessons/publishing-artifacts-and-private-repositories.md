# Publishing Artifacts and Private Repositories

Billing needs the same money conversion rules as Checkout. You extract the rules into `money-rules`, build a JAR—a Java archive containing the compiled classes—and send it to the Billing team. A week later, neither team can tell which copy Billing is running.

You give the library a version and run `mvn install`. Billing now builds on your laptop. It still fails in continuous integration, or CI, because `install` copied the library into a repository on your machine. The build worker cannot see that directory.

You publish `money-rules` version `1.4.0` to the company’s private Maven repository. Now a clean Billing worker can ask for that exact version, download it with a read-only account, and compile without checking out the library’s source code.

The workflow separates two questions: Who may create `1.4.0`, and who may use it? The release job can create it. Billing can use it. Neither needs permission to replace it after it ships.

**Publishing to a Maven repository makes versioned artifacts available for other builds to resolve by coordinates. A JAR library normally publishes its JAR and POM; a POM-only project publishes the POM as its main artifact.**

## What Gets Published

Maven identifies a library by three **coordinates**: `groupId`, `artifactId`, and `version`. Together they are often called **GAV**. For this lesson, the coordinates are `com.example.money:money-rules:1.4.0`. The group names the organization or project area, the artifact names the library, and the version names a particular release.

An **artifact** is a file Maven can store and retrieve by coordinates. A library publication normally includes the JAR and the POM, short for *Project Object Model*. The JAR contains the library code. The POM describes the project and declares any dependencies downstream builds need to resolve. Handing Billing the JAR alone drops that dependency information.

A **repository** is a store that follows Maven’s file layout and serves the files to builds. A **hosted repository** receives artifacts your organization publishes. A **proxy repository** fetches artifacts from another repository and caches them. A **repository group** gives readers one URL that searches several repositories. A group is useful because changing where artifacts live does not require changing every consumer’s POM.

```mermaid
flowchart LR
    Publisher["Money Rules Publisher"] -->|release| Releases["Release Store"]
    Publisher -->|snapshot| Snapshots["Snapshot Store"]
    Consumer["Billing Consumer"] -->|read| Group["Builds Group"]
    Group --> Releases
    Group --> Snapshots
    Group --> Central["Maven Central Proxy"]
```
1. **Money Rules Publisher** sends a release such as `1.4.0` to **Release Store**, where the server should refuse to overwrite an existing release.
2. **Money Rules Publisher** sends a version ending in `-SNAPSHOT` to **Snapshot Store**, where development builds may publish successive revisions.
3. **Billing Consumer** reads from **Builds Group** rather than learning which store accepts each kind of upload.
4. **Builds Group** searches **Release Store** for published releases.
5. **Builds Group** can also search **Snapshot Store** when a consumer requests a snapshot and its Maven configuration allows snapshot downloads.
6. **Builds Group** can use **Maven Central Proxy** for public artifacts. Maven Central is a public repository; the proxy caches what the group retrieves from it.

A **release** gives different builds the same versioned inputs, provided the server forbids replacement. A **snapshot** is a development version such as `1.5.0-SNAPSHOT`. The name can stay the same while the build it refers to changes. That is useful when Billing needs to try an unfinished library change without cutting a release for each iteration. It is a poor input for a release you may need to rebuild after an incident.

You do not need a private repository just to try a library change locally. `mvn install` is enough for a short experiment on one machine. Add a shared repository when another build needs to retrieve the artifact independently, or when you need a controlled record of what was published. That gives you an independent handoff, but it also gives you a service whose credentials, storage, and availability now affect builds.

**Key points**
- The coordinates name the dependency; the JAR carries the code and the POM describes its dependencies.
- Upload to hosted stores and give consumers a separate read URL.
- Treat releases as write-once inputs and snapshots as moving development inputs.

## Configure the Publisher and the Consumer

The examples use Maven 3.9+ running on JDK 25. Put `money-rules` and `billing-preview` in sibling directories, each with its own `pom.xml`. The repository URLs are examples: replace `repo.example.com` and the paths with the actual endpoints provisioned by your repository administrator. The release and snapshot paths must accept uploads; the Builds Group path must serve downloads.

### Publisher: Declare Where Uploads Go

In `money-rules/src/main/java/com/example/money/MoneyAmounts.java`, keep the library small enough that you can tell whether Billing has exercised it. This method handles amounts with two decimal places. It refuses values that would need rounding, rather than deciding a rounding policy for every caller.

```java
package com.example.money;

import java.math.BigDecimal;
import java.math.RoundingMode;

public final class MoneyAmounts {
    private MoneyAmounts() {
    }

    public static long toMinorUnits(BigDecimal amount) {
        return amount.setScale(2, RoundingMode.UNNECESSARY)
                .movePointRight(2)
                .longValueExact();
    }
}
```

The wrong place to configure an upload is `<repositories>`. Even if this URL accepts writes, the block only makes it a candidate for downloads, including dependencies and parent POMs. It does not tell `mvn deploy` where to publish.

```xml
<repositories>
  <repository>
    <id>acme-release-write</id>
    <!-- Wrong: this configures downloads, not deploy. -->
    <url>https://repo.example.com/repository/maven-releases/</url>
  </repository>
</repositories>
```

Use `<distributionManagement>` in `money-rules/pom.xml`. Its two entries give Maven a release target and a snapshot target. The example pins the compiler and deploy plugin versions rather than relying on the versions supplied by Maven’s default bindings.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>com.example.money</groupId>
  <artifactId>money-rules</artifactId>
  <version>1.4.0</version>
  <packaging>jar</packaging>

  <properties>
    <maven.compiler.release>25</maven.compiler.release>
    <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
  </properties>

  <distributionManagement>
    <repository>
      <id>acme-release-write</id>
      <!-- Right: Maven deploys releases to this endpoint. -->
      <url>https://repo.example.com/repository/maven-releases/</url>
    </repository>
    <snapshotRepository>
      <id>acme-snapshot-write</id>
      <url>https://repo.example.com/repository/maven-snapshots/</url>
    </snapshotRepository>
  </distributionManagement>

  <build>
    <plugins>
      <plugin>
        <groupId>org.apache.maven.plugins</groupId>
        <artifactId>maven-compiler-plugin</artifactId>
        <version>3.14.1</version>
      </plugin>
      <plugin>
        <groupId>org.apache.maven.plugins</groupId>
        <artifactId>maven-deploy-plugin</artifactId>
        <version>3.1.4</version>
      </plugin>
    </plugins>
  </build>
</project>
```

### Credentials: Match the ID, Not the URL

A repository **ID** is a local configuration name. Maven matches it to a `<server>` entry in `settings.xml` to find credentials. The ID is not the hostname, the username, or the last segment of the URL. A wrong ID can make a valid token look broken because Maven never selects it for that request.

```mermaid
flowchart LR
    Version["Project Version"] --> Target["Distribution Management Target"]
    Target --> Match["Matching Server ID"]
    Match --> Upload["Authenticated Upload"]
```
1. **Project Version** determines whether Maven selects the release or the snapshot entry.
2. **Distribution Management Target** supplies the upload URL and the repository ID. For `1.4.0`, that ID is `acme-release-write`.
3. **Matching Server ID** selects credentials from `settings.xml` using that exact ID.
4. **Authenticated Upload** sends requests to the selected URL. The repository server, not the ID, decides whether the account may write there.

For example, this server entry does not match the publisher’s release target:

```xml
<server>
  <id>maven-releases</id> <!-- Wrong: the URL segment is not the repository ID. -->
  <username>${env.MAVEN_RELEASE_USER}</username>
  <password>${env.MAVEN_RELEASE_TOKEN}</password>
</server>
```

Use the matching IDs in `~/.m2/settings.xml`, Maven’s default user settings file. Here the server accepts a username and a token in the password field. Maven substitutes the values of the environment variables when it reads the file. The settings file can list all three entries without giving every job all three tokens: inject only the variables the job needs.

```xml
<settings xmlns="http://maven.apache.org/SETTINGS/1.0.0">
  <servers>
    <server>
      <id>acme-release-write</id> <!-- Right: matches the release target. -->
      <username>${env.MAVEN_RELEASE_USER}</username>
      <password>${env.MAVEN_RELEASE_TOKEN}</password>
    </server>
    <server>
      <id>acme-snapshot-write</id>
      <username>${env.MAVEN_SNAPSHOT_USER}</username>
      <password>${env.MAVEN_SNAPSHOT_TOKEN}</password>
    </server>
    <server>
      <id>acme-builds</id>
      <username>${env.MAVEN_READ_USER}</username>
      <password>${env.MAVEN_READ_TOKEN}</password>
    </server>
  </servers>
</settings>
```

### Consumer: Declare What to Download

Billing declares the library like any other Maven dependency. Its `<repositories>` entry tells Maven where it can look for the library, not where Billing itself should publish. This example explicitly disables snapshot downloads from the group for the release build. Adding the group does not by itself remove Maven Central from the effective repository configuration.

Put this in `billing-preview/pom.xml`:

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>com.example.billing</groupId>
  <artifactId>billing-preview</artifactId>
  <version>1.0.0</version>

  <properties>
    <maven.compiler.release>25</maven.compiler.release>
    <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
  </properties>

  <repositories>
    <repository>
      <id>acme-builds</id>
      <url>https://repo.example.com/repository/maven-builds/</url>
      <releases>
        <enabled>true</enabled>
      </releases>
      <snapshots>
        <enabled>false</enabled>
      </snapshots>
    </repository>
  </repositories>

  <dependencies>
    <dependency>
      <groupId>com.example.money</groupId>
      <artifactId>money-rules</artifactId>
      <version>1.4.0</version>
    </dependency>
  </dependencies>

  <build>
    <plugins>
      <plugin>
        <groupId>org.apache.maven.plugins</groupId>
        <artifactId>maven-compiler-plugin</artifactId>
        <version>3.14.1</version>
      </plugin>
    </plugins>
  </build>
</project>
```

Put this entry point in `billing-preview/src/main/java/com/example/billing/BillingPreview.java`. The import makes the handoff observable: Billing cannot compile without the library, and the program cannot run without it on the class path, the list of locations the JVM searches for classes.

```java
package com.example.billing;

import com.example.money.MoneyAmounts;
import java.math.BigDecimal;

public final class BillingPreview {
    private BillingPreview() {
    }

    public static void main(String[] args) {
        BigDecimal invoiceTotal = new BigDecimal("12.40");
        System.out.println(MoneyAmounts.toMinorUnits(invoiceTotal));
    }
}
```

**Key points**
- `<distributionManagement>` routes uploads; `<repositories>` lists candidates for downloads.
- A `<server>` ID must match the repository ID Maven actually contacts.
- Keep credentials out of the POM and give each build only the credentials it needs.

## Under the Hood

`mvn clean deploy` starts a Maven process, not a publisher that lives inside your Java application. `org.apache.maven.cli.MavenCli` is the command-line entry point. Maven reads its settings and builds the **effective model**, the project description after combining the POM with inherited values, defaults, and active configuration. Maven represents the buildable project as a `MavenProject` and constructs an execution plan from the requested lifecycle phases and their bound plugin goals.

A **phase** is a named step in Maven’s build lifecycle. A **goal** is an operation implemented by a plugin. `clean` runs from a separate lifecycle; Maven then works through the default lifecycle up to `deploy`. The JAR packaging type supplies the default goal bindings that make `package`, `install`, and `deploy` do distinct jobs.

```mermaid
sequenceDiagram
    participant Core as Maven Core
    participant Install as InstallMojo
    participant Mojo as DeployMojo
    participant Resolver as Resolver
    participant Local as Local Repo
    participant Remote as Remote Repo
    Core->>Core: Build model and plan
    Core->>Core: Run goals through package
    Core->>Install: Run install goal
    Install->>Resolver: Submit POM and JAR for local installation
    Resolver->>Local: Install POM and JAR
    Resolver-->>Install: Report installation result
    Install-->>Core: Complete install goal
    Core->>Mojo: Run deploy goal
    Mojo->>Resolver: Submit files and target
    Resolver->>Remote: Transfer files and metadata
    Remote-->>Resolver: Return transfer results
    Resolver-->>Mojo: Report deployment result
    Mojo-->>Core: Complete or fail goal
```
1. **Maven Core** builds the model and plan so it knows the version, packaging type, and goals for this invocation.
2. **Maven Core** runs the bound goals through `package`. For this project, `jar:jar` creates the main artifact in `target/`.
3. **Maven Core** runs `install:install`, which puts the POM and JAR in **Local Repo**. This happens before any remote publication, so a later deployment failure does not undo the local install.
4. **Maven Core** invokes **DeployMojo**, the implementation of the Maven Deploy Plugin’s `deploy` goal.
5. **DeployMojo** hands **Resolver** the artifacts to publish and the selected target. That handoff separates the files made by the build from the transport used to upload them.
6. **Resolver** transfers files and repository metadata to **Remote Repo**. The server can accept some operations and reject a later one; the arrow is not a single atomic upload.
7. **Remote Repo** returns results for the transfer operations. **Resolver** reports the deployment result to **DeployMojo**.
8. **DeployMojo** completes or fails the goal; **Maven Core** uses that outcome to report whether the build succeeded.

At the repository layer, Maven Resolver’s `org.eclipse.aether.RepositorySystem` exposes deployment and resolution operations. A `DeployRequest` describes the artifacts and target for deployment. A `RemoteRepository` describes a remote endpoint; the repository session supplies the Maven-side configuration used during the operation. This separation lets the same build deploy to a different server without changing the Java classes or their JAR.

The upload path comes from the coordinates, not from your source directory. Maven turns the dots in `com.example.money` into path separators and uses the artifact ID and version in the remaining directory and file names. These are the two paths beneath the release repository URL:

```text
com/example/money/money-rules/1.4.0/money-rules-1.4.0.jar
com/example/money/money-rules/1.4.0/money-rules-1.4.0.pom
```

Repository **metadata** is XML that describes what is available. The group-and-artifact directory can have a `maven-metadata.xml` listing versions. For a snapshot, metadata inside `1.5.0-SNAPSHOT/` can map each extension and classifier combination to its current timestamped version. Those entries need not all point to the same deployment. For example, `1.5.0-SNAPSHOT` can resolve to `money-rules-1.5.0-20261130.143200-2.jar`. The declared version stays the same, but the file selected on a later resolution can change. An exact release such as `1.4.0` already determines the file name and does not need snapshot metadata to choose it.

On the consumer side, Maven Resolver reads dependency POMs to build the **dependency graph**, the set of dependencies and the relationships between them. Its `LocalRepositoryManager` helps determine whether a usable artifact is already available locally and where downloaded files should go. The local repository contains both downloaded artifacts and locally installed builds; Maven can track the origins of downloads. This is why a new local repository is a stronger publication check than a second build on the publisher’s laptop.

For a normal invocation without `-T`, Maven schedules project builds serially. That does not make a deployment a single network operation: transfer work can use separate threads, and the JAR, POM, and metadata are separate files. Even without concurrent projects in one Maven process, two CI jobs can still race to publish the same version. The repository server needs to enforce the write policy.

### See It Yourself

After publishing `1.4.0`, run the consumer build with a new local repository and Maven’s debug logging. You can repeat this without attempting another release upload.

```bash
debug_repo="$(mktemp -d)"
mvn -B -X -f billing-preview/pom.xml \
  -Dmaven.repo.local="$debug_repo" clean package
```

Find the transfer for `money-rules-1.4.0.pom` and the one for `money-rules-1.4.0.jar`. Check that the URL points to Builds Group, then look for both files under `"$debug_repo/com/example/money/money-rules/1.4.0"`. The debug log also contains unrelated plugin downloads. Inspect it locally and remove sensitive environment or infrastructure details before sharing it.

**Key points**
- `deploy` follows `install`, so local success does not prove remote publication.
- Release coordinates determine the file paths; snapshot metadata selects timestamped files.
- A deployment uses multiple transfers, not a single all-or-nothing operation.

## Production Guardrails

### Make Release Writes Safe to Recover

Suppose the release job uploaded the JAR for `1.4.0` and lost its connection before the job reported success. You do not know whether the server received the POM, wrote metadata, or completed the whole deployment. A timeout tells you the client did not get the result it expected. It does not tell you which writes happened.

```mermaid
flowchart TD
    Failure["Deploy Reports Failure"] --> Check["Check Target and Metadata"]
    Check -->|confirmed absent| Retry["Fix Cause and Retry"]
    Check -->|present or unknown| Hold["Stop and Verify State"]
```
1. **Deploy Reports Failure** sends you to **Check Target and Metadata**. Inspect the actual write target or staging area, not just the group that readers use.
2. If you confirm the version is absent, **Fix Cause and Retry**. Correct the error first and make sure another job is not publishing the same version.
3. If anything is present or you cannot establish the state, **Stop and Verify State**. Determine whether the release is complete, partial, or still staged before choosing a recovery action.

For important releases, consider **staging**: upload to a location that consumers cannot see yet, verify the expected files, then make them visible through the repository manager’s release procedure. The visibility guarantee depends on the manager. Maven’s `deploy` phase alone does not provide it.

If `1.4.0` is already published and the code needs a correction, the wrong fix is to change the source and deploy `1.4.0` again. Builds that cached the original JAR could keep using it while new builds get different bytes at the same coordinates. Publish a new version instead:

```diff
-  <version>1.4.0</version>
+  <version>1.4.1</version>
```

Then update Billing’s dependency to `1.4.1` as a separate change. The version bump is an explicit handoff: Billing can test the correction, and operators can still identify which library version went into an earlier build.

### Limit Who Can Publish

Use a dedicated release identity in the protected release job. Use a different identity for snapshot writes, and give Billing only read permission. These must be actual server-side permissions. Renaming an ID in `settings.xml` does not turn a write token into a read token.

Do not give publish credentials to jobs that run unreviewed contributions. Cache the artifact directory if it helps build times, but do not cache all of `~/.m2`, which can include settings. Scope caches containing private artifacts to jobs allowed to see those artifacts. Treat cache access and repository access as two ways to obtain the same files.

When an upload fails, inspect the URL, repository ID, and HTTP response together. A `401` points you toward missing or rejected credentials. A `403` often points you toward permissions or a server policy. A successful download proves neither that the account can upload nor that you selected the right write target.

### Plan for Cold Caches and Snapshot Staleness

A cold cache is a cache without the files the next build needs. When many new CI workers start together, they can all ask Builds Group for the same POMs, JARs, and plugin files. The proxy can reduce requests to public upstreams, but your repository service still handles the workers’ requests. Watch request latency, errors, and storage growth before raising build parallelism or retry counts. Retrying every request immediately during an outage gives the struggling service more work.

Snapshot readers can also see different builds because Maven checks for updates according to repository policy, and a group or proxy may have its own cached metadata. If a development branch deliberately tests a snapshot, change the dependency version and enable snapshot reads from the group on that branch:

```xml
<dependency>
  <groupId>com.example.money</groupId>
  <artifactId>money-rules</artifactId>
  <version>1.5.0-SNAPSHOT</version> <!-- Development build only. -->
</dependency>
```

```xml
<snapshots>
  <enabled>true</enabled> <!-- In the development branch's read repository. -->
</snapshots>
```

Use `-U` when diagnosing freshness:

```bash
mvn -B -U -f billing-preview/pom.xml clean package
```

`-U` asks Maven to check for updated snapshots and previously missing releases. It is not a way to replace a release already cached successfully, and it cannot make a group expose a version that the group cannot see. If the result is still stale, check the metadata served by the read endpoint as well as Maven’s local state.

**Key points**
- Enforce write-once releases on the server and inspect uncertain outcomes before retrying.
- Separate release, snapshot, and read permissions.
- Budget for bursts of downloads and keep snapshots out of release inputs.

## What Publishing Artifacts Is NOT

The word *deploy* can mean several things in a build pipeline. Distinguish them by what each operation changes.

```mermaid
flowchart LR
    Install["Install Goal"] --> Local["Local Repository"]
    Deploy["Deploy Goal"] --> Remote["Remote Artifact Store"]
    Download["Dependency Download"] -->|mirror route| Group["Builds Group"]
    Run["Application Runner"] --> Java["Running JVM"]
```
1. **Install Goal** writes files to **Local Repository** for builds that use that location.
2. **Deploy Goal** writes the publication to **Remote Artifact Store** for other builds to retrieve.
3. **Dependency Download** follows a mirror route to **Builds Group** when Maven’s download settings select that mirror.
4. **Application Runner** starts a **Running JVM**. Neither installing nor publishing starts it.

### Not a Local Install

`install` can validate a change across two projects on your machine. It cannot validate the remote handoff. Running Billing immediately after installing `money-rules` into the same local repository can hide a missing upload, bad read credentials, or a group that does not include the release store.

```bash
# Wrong as proof of publication: the artifacts stay local.
mvn -B -f money-rules/pom.xml clean install

# Right for publishing an unreleased version to the configured server.
mvn -B -f money-rules/pom.xml clean deploy
```

A clean consumer build is still needed after the second command. A successful write to Release Store does not prove Builds Group serves that release.

### Not a Mirror Configuration

A **mirror** replaces a download repository URL with another URL. Where all dependency and plugin downloads must go through the company service, configure a mirror in `settings.xml`. It does not replace the targets under `<distributionManagement>`.

This alternative uses a separate ID, `acme-mirror`, so its credentials match the mirror Maven will contact. Merge the entries into the existing `<servers>` and `<mirrors>` sections rather than removing the publish credentials.

```xml
<settings xmlns="http://maven.apache.org/SETTINGS/1.0.0">
  <servers>
    <server>
      <id>acme-mirror</id>
      <username>${env.MAVEN_READ_USER}</username>
      <password>${env.MAVEN_READ_TOKEN}</password>
    </server>
  </servers>
  <mirrors>
    <mirror>
      <id>acme-mirror</id>
      <mirrorOf>*</mirrorOf> <!-- Route download repositories through the group. -->
      <url>https://repo.example.com/repository/maven-builds/</url>
    </mirror>
  </mirrors>
</settings>
```

With this setting, Builds Group must serve the public plugins the build needs as well as private libraries. A mirror does not turn on snapshot reads for a repository whose download policy disables them.

### Not an Application Deployment

Publishing `money-rules` supplies an input to Billing’s build. It does not rebuild Billing, restart its JVM, or put a new version into service. Even a JAR that contains a `main` method is only a file until a separate action runs it. Keeping publication separate lets Billing test and adopt a release on its own schedule.

**Key points**
- Local installation is useful for experiments, not for proving the remote handoff.
- Mirrors route downloads; distribution management routes uploads.
- Publishing a library does not update or start the applications that use it.

## Putting It All Together

Make the handoff a two-job check. The release job uses a write identity and publishes `1.4.0` once. The verification job uses a read-only identity and a new local repository. In the second job, use the transfer check in “See It Yourself” to confirm that both the POM and JAR came from Builds Group. Then run Billing Preview to verify that Billing can use the library.

```mermaid
flowchart LR
    Publish["Release Job"] -->|upload| Store["Release Store"]
    Store -->|serve files| Group["Builds Group"]
    Group -->|download| Clean["Clean Consumer Build"]
    Clean -->|run| Preview["Billing Preview"]
```
1. **Release Job** builds `money-rules` and uploads the POM and JAR to **Release Store**.
2. **Release Store** makes the files available to **Builds Group**. This is a read route, not a second publication.
3. **Builds Group** serves the dependency to **Clean Consumer Build**, which starts with no local copy to mask a missing remote artifact.
4. **Clean Consumer Build** produces the Billing JAR. Running **Billing Preview** with both JARs on the class path exercises the published library.

From the parent directory of both projects, run this in the release job for an unpublished `1.4.0`. Supply the release credentials through the job’s secret configuration.

```bash
mvn -B -f money-rules/pom.xml clean deploy
```

In the verification job, supply only the read credentials. Use a fresh local repository, and do not install the producer into it. These commands assume a Unix-style shell and class path separator:

```bash
set -e
consumer_repo="$(mktemp -d)"

mvn -B -f billing-preview/pom.xml \
  -Dmaven.repo.local="$consumer_repo" clean package

app_jar="billing-preview/target/billing-preview-1.0.0.jar"
library_dir="$consumer_repo/com/example/money/money-rules/1.4.0"
library_jar="$library_dir/money-rules-1.4.0.jar"

java -cp "$app_jar:$library_jar" com.example.billing.BillingPreview
```

The program prints:

```text
1240
```

If publication succeeds but the clean build cannot resolve `money-rules`, start with the group membership, read credentials, and requested coordinates. If Maven resolves the library but the `java` command fails, inspect the class path separately rather than republishing. The two checks answer different questions: can a consumer retrieve the release, and can it actually use it?

**Key points**
- Verify releases from the reader’s side with an empty local repository.
- Use the ordinary read endpoint and read-only credentials in the verification job.
- A release handoff is complete when an independent consumer can resolve and use the version.
