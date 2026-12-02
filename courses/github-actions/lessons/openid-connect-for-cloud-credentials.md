# OpenID Connect for Cloud Credentials

The `acme/orders` team deploys a Java 25 service from GitHub Actions. Its publishing job uploads `orders.jar` to an Amazon S3 bucket using an AWS access key stored in GitHub. That key is a credential that can remain usable after the job ends. If it leaks, the team has to revoke it rather than just cancel the run.

What the team actually wants is narrower: after a push to `main`, one job can publish one release file. Code in a pull request should be able to build and test the service without being able to publish it. And no GitHub secret should carry a reusable AWS key.

The team gives an AWS role, an identity with permissions that a caller can take on temporarily, access to one part of the bucket. The publishing job asks GitHub for a signed statement about where it is running. AWS checks that statement before giving the job temporary credentials for the role.

The Java build still produces the same JAR. What changes is the answer to two questions: which job may become the publisher, and what may that publisher do? GitHub supplies evidence for the first question. AWS makes both decisions.

**OpenID Connect (OIDC) is an identity protocol that lets a GitHub Actions job present a signed identity token to a cloud provider and, if the provider trusts that identity, exchange it for temporary cloud credentials.**

## Decide What AWS Should Trust

A token is a compact statement with named fields called *claims*. GitHub signs the token so AWS can verify who issued it and whether its contents were altered. Three claims matter for this example: the issuer (`iss`) identifies GitHub's token service, the audience (`aud`) identifies the intended recipient, and the subject (`sub`) identifies the job's context in a form AWS can match.

The job in this lesson runs after a push to `main` in `acme/orders`. It does not declare a GitHub environment, a named deployment target that can add approval and branch rules. With GitHub's default subject format, the subject for this branch job is `repo:acme/orders:ref:refs/heads/main`. The audience is `sts.amazonaws.com`, and the issuer is `https://token.actions.githubusercontent.com`.

AWS Security Token Service (STS) is the service that exchanges the GitHub token for temporary AWS credentials. To accept tokens from GitHub, the AWS account needs an IAM OIDC provider. IAM, or Identity and Access Management, is where AWS stores the provider, the role, and its policies. Registering the provider tells AWS about the issuer and its accepted audiences. It does not, by itself, give a GitHub job any access.

A role's *trust policy* decides who can assume it. To assume a role is to get temporary credentials for that role. A separate *permissions policy* decides what those credentials can do. `acme/orders` needs both policies: the first admits the job; the second lets it upload to a specific destination.

```mermaid
flowchart LR
    Job["Publish job"] --> Token["GitHub identity token"]
    Token --> Trust["Role trust policy"]
    Trust -->|Match| Session["Temporary role session"]
    Trust -->|No match| Denied["Exchange denied"]
    Session --> Permissions["Role permissions policy"]
    Permissions --> Object["S3 release object"]
```

1. The **Publish job** asks GitHub for a **GitHub identity token**. The token carries evidence about the job, not permission to write to S3.
2. The **GitHub identity token** goes to STS, which checks it and applies the **Role trust policy**. The policy compares the job's claims with the expected audience and subject.
3. On **Match**, STS issues credentials for a **Temporary role session**, the time-limited use of the role. On **No match**, the result is **Exchange denied** and no AWS credentials are issued.
4. When the **Temporary role session** makes an AWS request, AWS evaluates the **Role permissions policy**. That policy supplies the grant for writing the **S3 release object**; it does not grant access to unrelated objects.

Choose the identity before writing the workflow. For this example, a protected `main` branch is the release boundary: changes to publishing code must pass the same review as changes to the service. The branch subject does not name a workflow file. Another workflow in the same repository and branch could qualify if it can request a token. If two publishing paths need different authority, don't assume that putting them in different YAML files creates that separation.

**Key points**
- The issuer says who signed the token; the audience says who should accept it; the subject says which job context it represents.
- The IAM OIDC provider registers the issuer; the role's trust policy decides which claims qualify.
- A branch subject identifies a repository and branch, not a single workflow file.

## Wire the Java Release Job

Start with the AWS side so the workflow has an exact role to assume. The example uses account `123456789012`, region `us-east-1`, and a pre-created bucket named `acme-orders-releases`. Substitute your account and bucket consistently. The bucket is private, with S3-managed encryption for this example; a bucket that requires an AWS KMS key needs additional policy design.

Create the IAM OIDC provider in the account that owns the role. This is administrator setup, not a command the publishing job should run. If the provider already exists, inspect it and confirm that `sts.amazonaws.com` is an accepted audience rather than trying to create a duplicate.

```bash
aws iam create-open-id-connect-provider \
  --url https://token.actions.githubusercontent.com \
  --client-id-list sts.amazonaws.com
```

Save this trust policy as `github-release-trust.json`. An ARN, or Amazon Resource Name, is AWS's identifier for a resource. The federated principal here is the ARN of the IAM OIDC provider in the role's account, not the ARN of the role itself. `StringEquals` means the two claim values must match literally.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": {
        "Federated": "arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com"
      },
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Condition": {
        "StringEquals": {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
          "token.actions.githubusercontent.com:sub": "repo:acme/orders:ref:refs/heads/main"
        }
      }
    }
  ]
}
```

Save the permissions policy as `orders-release-write.json`. The resource ends in `orders/*`, so `s3:PutObject` applies to object keys starting with `orders/`, not to every key in the bucket. The policy does not grant reading, listing, or deleting. It does allow writing an existing key in that prefix, which is why the upload command will explicitly require a new key.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "s3:PutObject",
      "Resource": "arn:aws:s3:::acme-orders-releases/orders/*"
    }
  ]
}
```

Create the role and attach the permissions policy. The session maximum controls what STS can issue for the role; the job will request a shorter duration.

```bash
aws iam create-role \
  --role-name github-orders-release \
  --assume-role-policy-document file://github-release-trust.json \
  --max-session-duration 3600

aws iam put-role-policy \
  --role-name github-orders-release \
  --policy-name write-orders-release \
  --policy-document file://orders-release-write.json
```

The repository has a Maven Wrapper (`./mvnw`) and is configured to build a runnable JAR at `target/orders.jar` on Java 25. Give `.github/workflows/publish.yml` two jobs. The build job runs the application's tests and creates a workflow artifact, a file GitHub stores for another job to download. The publishing job runs on a separate GitHub-hosted runner and receives only that artifact. It does not check out or execute the application.

```mermaid
flowchart LR
    Push["Push to main"] --> Build["Build and test"]
    Build --> Artifact["JAR artifact"]
    Artifact --> Publish["Publish job"]
    Publish --> Identity["Exchange identity"]
    Identity --> Upload["Upload JAR"]
```

1. **Push to main** starts **Build and test**. That job can read the repository, but it cannot request an OIDC token.
2. **Build and test** produces the **JAR artifact** only after Maven verification succeeds and the expected file exists.
3. The **JAR artifact** is downloaded by the **Publish job** from the same workflow run. The publishing job depends on the build job's success.
4. The **Publish job** reaches **Exchange identity** after the download. GitHub issues the identity token and the AWS action exchanges it for temporary credentials.
5. **Exchange identity** makes credentials available to **Upload JAR**. The upload uses a key specific to this run and attempt and asks S3 not to replace an existing object.

The action references below include release tags to make the examples readable. Before adopting the workflow, pin every `uses:` reference to a reviewed full commit SHA. This matters especially in `publish`: `id-token: write` is available to the job, not just to the step that exchanges the token.

```yaml
name: Publish orders release

on:
  push:
    branches: [main]

permissions: {}

jobs:
  build:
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
      - name: Build and test
        run: ./mvnw --batch-mode verify
      - uses: actions/upload-artifact@v7
        with:
          name: orders-jar
          path: target/orders.jar
          if-no-files-found: error

  publish:
    needs: build
    runs-on: ubuntu-latest
    permissions:
      id-token: write # Only this job can request an OIDC token.
    steps:
      - uses: actions/download-artifact@v7
        with:
          name: orders-jar
          path: release
      - uses: aws-actions/configure-aws-credentials@v5
        with:
          aws-region: us-east-1
          audience: sts.amazonaws.com
          role-to-assume: arn:aws:iam::123456789012:role/github-orders-release
          role-duration-seconds: 900
          role-session-name: orders-${{ github.run_id }}-${{ github.run_attempt }}
          allowed-account-ids: '123456789012'
      - name: Upload release
        env:
          RELEASE_KEY: orders/${{ github.sha }}/${{ github.run_id }}-${{ github.run_attempt }}/orders.jar
        run: |
          aws s3api put-object \
            --bucket acme-orders-releases \
            --key "$RELEASE_KEY" \
            --body release/orders.jar \
            --if-none-match '*' # Reject a write if this key already exists.
```

Use an AWS CLI v2 installation that supports `put-object --if-none-match`. This example sends the JAR with a single `PutObject` request. S3 checks the condition when it handles the write, so two callers cannot both use the absence of the same key as permission to replace each other's results. This is a property of the request shown here, not a restriction that the role's permissions policy imposes on every caller.

The two uses of “write” are easy to confuse. GitHub's `id-token: write` lets the job request an identity token; it does not let the job write to S3. AWS's `s3:PutObject` lets the assumed role write to the selected prefix. The workflow needs both, for different reasons.

**Key points**
- Build and test in a job that has no permission to request an OIDC token.
- Give the publishing role only the AWS actions and resources it needs.
- Download the artifact before the exchange to save credential lifetime, not to isolate that step from OIDC.

## Under the Hood

Follow the line `uses: aws-actions/configure-aws-credentials@v5`. At that point, the IAM provider and policies already exist. There is no pre-issued AWS key waiting in the repository. The proof of job identity and the AWS role credentials are both obtained during the run, but from different services and at different times.

```mermaid
sequenceDiagram
    participant Run as Runner
    participant GH as GitHub
    participant STS as STS
    participant CLI as AWS CLI
    participant S3 as S3
    Run->>GH: Request OIDC token
    GH-->>Run: Signed JWT
    Run->>STS: AssumeRoleWithWebIdentity
    STS-->>Run: Temporary credentials
    Run->>CLI: Start upload process
    CLI->>S3: Signed PutObject
    S3-->>CLI: Upload result
```

1. **Runner** runs the credentials action. The action asks **GitHub** for an OIDC token with the audience `sts.amazonaws.com`. The request uses the token request endpoint and authorization value GitHub provides to the eligible job.
2. **GitHub** sends **Runner** a **Signed JWT**. A JSON Web Token, or JWT, is a compact representation of claims. GitHub issues it in signed form. The claims include the issuer, the requested audience, the subject derived from the job context, and an expiration time.
3. The credentials action on **Runner** calls **STS** with `AssumeRoleWithWebIdentity`, sending the JWT, role ARN, session name, and requested duration. This specific STS operation uses the web identity token as proof; it doesn't require the runner to sign the call with an existing AWS access key.
4. **STS** verifies the token and evaluates the role's trust policy. Only on success does it return **Temporary credentials** to **Runner**: an access key ID, a secret access key, a session token, and an expiration for the credentials.
5. **Runner** starts the upload step. The credentials action has exported the credential values so the **AWS CLI** process can read them from its environment.
6. The **AWS CLI** sends a **Signed PutObject** to **S3**. The CLI uses the temporary AWS credentials, not the GitHub JWT, to sign the request and includes the AWS session token.
7. **S3** checks the request's identity, permission, and write condition. Its **Upload result** tells the **AWS CLI** whether the object was written. The CLI reports failure to the shell if the request fails.

### How the exchange is checked

For a job with the required permission, GitHub exposes `ACTIONS_ID_TOKEN_REQUEST_URL` and `ACTIONS_ID_TOKEN_REQUEST_TOKEN`. The latter is authorization for the token request; it is not itself the JWT for STS. The credentials action calls `core.getIDToken` from the GitHub Actions Toolkit (`@actions/core`) with the audience instead of making you handle these variables in shell code. GitHub derives the job claims from the run. Changing a shell variable named `GITHUB_REF` does not change the subject that GitHub signs.

A signed JWT has an encoded header, claim set, and signature. Encoding isn't encryption: anyone who obtains the token can read the claims. The signature is what stops a caller from changing `refs/heads/topic` to `refs/heads/main` and presenting the result as GitHub's statement. AWS verifies the signature using GitHub's published signing keys for the configured issuer. It also checks token validity, including expiration and the accepted audience. The role's conditions then require the expected `aud` and `sub` values. A valid signature proves origin, not entitlement to this role.

The action keeps the GitHub token long enough to make the STS call. The token is not a permanent secret, but it is a bearer credential: possession of a valid token can be enough to present it for an exchange that satisfies the role's trust rules. Don't print it, put it in an artifact, or send it to a token-decoding website.

### What crosses the step boundary

With its default credential export behavior, the action writes `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, and `AWS_SESSION_TOKEN` through GitHub's step environment mechanism. The runner reads the environment file referenced by `GITHUB_ENV` and sets those values when it starts subsequent steps in the job. This is a process boundary, not a Java thread boundary: the credentials action and the upload shell run as separate steps, and the shell launches an `aws` process. Maven ran in a different job and does not inherit any of those values.

For the upload, the AWS CLI uses Signature Version 4, the AWS request-signing scheme. It uses the key ID to identify the credential, the secret key to calculate a signature over request data, and the session token to identify the temporary session. S3 checks authorization for the particular bucket, key, and action. AWS can grant the role session yet still deny the upload, for example because a bucket policy explicitly denies the request. The write condition is separate again: a fully authorized request still fails if the object already exists.

The GitHub JWT and the AWS session expire independently. Once STS issues the AWS credentials, the CLI doesn't need a live GitHub JWT to use them. Conversely, writing a new JWT into the shell does not refresh an AWS session. The workflow above exports a fixed set of credentials. If the upload happens after their expiration, it needs a new exchange, not a retry with the same values.

### See It Yourself

Temporarily add this step immediately after the credentials action. `GetCallerIdentity` reports the identity in use without printing credential values. `--query Arn` limits the output to the caller ARN. For this workflow, look for account `123456789012`, role `github-orders-release`, and the `orders-` session name.

```yaml
- name: Verify publishing identity
  run: aws sts get-caller-identity --query Arn --output text
```

Then, from an administrator or audit identity, find the corresponding `AssumeRoleWithWebIdentity` event in AWS CloudTrail, the AWS API audit log. Correlate the role session name with the GitHub run ID and attempt. An auditor can use that record to check the exchange even when the publishing role has no permission to read audit logs. An identity check confirms which role is in use; the `PutObject` result is still the test of permission to write the chosen object.

**Key points**
- GitHub signs a JWT at run time; STS verifies it and issues a separate AWS credential set.
- The trust policy controls the exchange; S3 authorization controls the upload.
- The runner passes exported credentials to later processes in the same job, not to the build job.
- Use the caller ARN and role session name to trace the exchange without exposing credentials.

## Keep the Boundary Intact in Production

The most common design mistake is to make the role trust more contexts than the workflow needs. The following trust conditions are valid policy syntax but too broad for publishing. `StringLike` interprets `*` as a wildcard. Here it admits any matching subject in `acme/orders`, including branch, pull request, and environment contexts with the repository prefix, if a job in one of those contexts can obtain an eligible token.

```json
{
  "StringEquals": {
    "token.actions.githubusercontent.com:aud": "sts.amazonaws.com"
  },
  "StringLike": {
    "token.actions.githubusercontent.com:sub": "repo:acme/orders:*"
  }
}
```

The right branch policy uses the literal `repo:acme/orders:ref:refs/heads/main` shown earlier. Don't widen the subject to get a failing workflow through. Check the workflow event and whether the job declares an environment first. If you choose to require approval through a GitHub environment called `production`, the default subject changes. Match the new subject exactly:

```json
{
  "StringEquals": {
    "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
    "token.actions.githubusercontent.com:sub": "repo:acme/orders:environment:production"
  }
}
```

The corresponding job change is `environment: production` on `publish`. The environment subject does not also assert `refs/heads/main`. In that design, restrict deployments to `main` in the environment's deployment branch rules and configure the reviewers there. The AWS policy trusts the environment name; GitHub must enforce who can reach that environment. If a trusted publisher role is switched from branch-based to environment-based trust, update the workflow and policy together. A mismatch should fail the release rather than prompt a wildcard workaround.

```yaml
publish:
  needs: build
  runs-on: ubuntu-latest
  environment: production # The default subject now names this environment.
  permissions:
    id-token: write
```

Keep untrusted execution out of the publishing job. For example, a job triggered by `pull_request_target` runs in the context of the pull request's base repository. Do not make that job check out and execute a contributor's changes while giving it release authority. In this design, pull requests get a separate build-only workflow without `id-token: write`. The publishing workflow builds the reviewed commit on `main` and transfers only the JAR. A pinned publishing action still needs review: a step with access to the job's token request mechanism can ask GitHub for a token even before your named credential step runs.

```mermaid
flowchart TD
    Request["Release attempt"] --> Token{"GitHub token issued?"}
    Token -->|No| Job["Check job permission"]
    Token -->|Yes| Credentials{"AWS credentials step succeeds?"}
    Credentials -->|No| Diagnose["Check action error and failure stage"]
    Credentials -->|Yes| Write{"S3 write succeeds?"}
    Write -->|No| Object["Check write error and key"]
    Write -->|Yes| Published["Release object created"]
```

1. A **Release attempt** first reaches **GitHub token issued?** If **No**, **Check job permission**: verify that `id-token: write` applies to `publish` and that a caller hasn't restricted it if the job is in a reusable workflow.
2. If **Yes**, the attempt reaches **AWS credentials step succeeds?** If **No**, **Check action error and failure stage**. For an STS identity or trust rejection, verify the role account, issuer, audience, subject, and token validity. Diagnose connection errors, throttling, and action-side account validation separately.
3. If **Yes**, the session reaches **S3 write succeeds?** If **No**, **Check write error and key**: distinguish expired credentials from a denied action or resource, and distinguish both from a failed write condition.
4. If **Yes**, **Release object created** means S3 accepted the request. Record the object key so a later deployment can use that exact release rather than looking for whichever file arrived most recently.

A busy release pipeline puts more pressure on the exchange and the upload than a single manual run. A matrix of builds that each assumes the same publisher role multiplies STS requests and grants release credentials to jobs that do not need them. Keep the exchange in one publisher per release. Allow bounded retries with increasing delays for transient failures or throttling; don't retry a policy denial as if it were a network problem. If a fixed session expires, obtain new credentials in a job that is still authorized to publish.

Parallel successful runs also have an ordering problem. The older commit can finish after the newer one. The path in the example includes commit, run, and attempt, so the two uploads do not overwrite each other. That choice costs storage; set a retention policy that fits your rollback window. If another system tracks a single “current” release, updating that pointer is a separate operation with its own ordering rule. OIDC doesn't supply one.

Finally, removing role trust stops new exchanges; it does not make a set of issued credentials disappear. In an incident, cut off new assumptions and contain existing sessions using AWS controls that deny their access while you investigate. Also revoke the old IAM access key after a verified cutover: deleting a GitHub secret removes that copy, not the credential in AWS.

**Key points**
- Match the exact branch or environment subject you intend to trust.
- Put review gates around the code and actions that run with OIDC permission.
- Diagnose token issuance, role assumption, and the S3 write as separate operations.
- Short sessions limit exposure; unique object keys prevent parallel runs from overwriting each other.

## What OIDC Is NOT

```mermaid
flowchart LR
    OIDC["OIDC exchange"] --> Session["Temporary credentials"]
    OIDC -->|Does not set| Access["AWS permissions"]
    OIDC -->|Does not verify| JAR["JAR contents"]
    OIDC -->|Does not isolate| Runner["Runner processes"]
```

1. The **OIDC exchange**, when accepted by STS, produces **Temporary credentials** for the requested role.
2. The **OIDC exchange** **Does not set** **AWS permissions**. IAM and resource policies determine what those credentials can do.
3. The **OIDC exchange** **Does not verify** **JAR contents**. It identifies where the request came from, not what bytecode the file contains.
4. The **OIDC exchange** **Does not isolate** **Runner processes**. Steps in the authorized job can request tokens, and subsequent steps can receive credentials exported to their environment.

### Not an AWS Permissions Policy

OIDC helps AWS decide who is asking for a role. It doesn't make an administrator role safe to use in a publishing job. The trust policy can be perfectly scoped to `acme/orders` on `main`, and a stolen session can still do everything the role is allowed to do. Start from the operation downstream, here one S3 write, and work backward to the permissions it requires.

### Not Proof of What You Built

The JWT says something about the publisher's job, not that `orders.jar` came from trustworthy source code or passed the tests you think ran. The artifact download ties the file to this workflow run, but a compromised build step could still create the wrong file. If consumers need proof about how the artifact was built, use an artifact attestation, a verifiable statement about the artifact and its build, and verify it as a separate control.

### Not Runner Isolation

Short-lived credentials reduce the time a stolen credential is useful. They don't stop malicious code from using it immediately. Don't place the credentialed job on a shared runner that also executes untrusted work. Also don't copy job credentials into an application configuration file. When the deployed Java service eventually needs AWS access, give the running service its own identity for its own tasks; the release role is for publishing only.

**Key points**
- OIDC changes how a job gets credentials, not how much power the credentials have.
- Publisher identity and artifact provenance answer different questions.
- Protect the publishing runner and keep release credentials out of the application.

## Putting It All Together

Migrate one repository and one release destination first. Set up the role and provider, then exercise the workflow with the narrow trust policy. Verify both directions: the intended job gets the role and writes to the intended prefix, while an ordinary test job has no permission to request a token. You can test a forbidden subject by using a separate, nonproduction workflow with token permission on a branch that does not match a test role's trust policy. Hold the audience constant, and do not relax production trust to perform the test.

```mermaid
flowchart LR
    Setup["Create scoped test role"] --> Allow["Verify allowed release"]
    Allow --> Deny["Verify denied context"]
    Deny --> Cutover["Switch production publisher"]
    Cutover --> Revoke["Revoke old AWS key"]
```

1. **Create scoped test role** with a test bucket prefix and an exact branch subject. Use the same policy shape you intend to use in production.
2. **Verify allowed release** by running the publisher on the trusted branch. Check the caller ARN, the S3 object key, and the audit record for the exchange.
3. **Verify denied context** by trying to assume the test role from an untrusted branch. The test must get as far as the STS trust check and receive no role credentials. A failure to request a GitHub token checks a different boundary.
4. **Switch production publisher** to the exact production role and run a reviewed release. Confirm that the workflow succeeds without reading the old AWS key.
5. **Revoke old AWS key** in AWS and remove the corresponding GitHub secrets. Check whether any other workflow still relies on that key before revoking it.

Record the intended answer to each security question in the repository: which context can publish, which role it can assume, which prefix it can write, and how an operator traces a run. When you later rename the repository, change its default release branch, or introduce an approval environment, review the policy as part of that change. A subject mismatch after a rename is a normal failure of the old contract, not a reason to trust a broader one.

The goal is not just to remove two secret names. It's to make a release credential obtainable only where it's needed, useful only for the release write, and traceable to the run that used it.

**Key points**
- Test successful access and deliberate denial before switching the production publisher.
- Revoke replaced AWS keys after cutover; deleting stored copies is not revocation.
- Review role trust whenever the repository, release branch, or environment changes.
